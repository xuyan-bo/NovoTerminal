const fs = require('fs');
const os = require('os');
const path = require('path');
const { formatSize } = require('@/electron/sftp/files/size');

const LOCAL_STAT_CONCURRENCY = 16;

class LocalFiles {
  constructor(log) {
    this.log = log;
  }

  /**
   * 本地目录改用异步 IO：原来逐项 statSync 会在主进程事件循环上阻塞，
   * 大目录（尤其是被实时扫描的盘符）会把同一条循环里的 SSH/SFTP 收包一起卡住。
   */
  async localList(localPath, mode) {
    const scanning = mode === 'scan';
    const dir = localPath || os.homedir();
    const started = Date.now();
    try {
      const names = await fs.promises.readdir(dir, { withFileTypes: true });
      const items = new Array(names.length);
      let next = 0;
      const readStats = async () => {
        while (next < names.length) {
          const index = next++;
          const entry = names[index];
          const isDir = entry.isDirectory();
          if (scanning && isDir) {
            items[index] = { name: entry.name, isDir, size: 0 };
            continue;
          }
          let size = 0;
          let mtime = '';
          let mtimeMs = 0;
          try {
            const st = await fs.promises.stat(path.join(dir, entry.name));
            size = st.size;
            if (!scanning) {
              mtime = st.mtime.toLocaleString();
              mtimeMs = st.mtimeMs || 0;
            }
          } catch (_) {}
          items[index] = scanning ? { name: entry.name, isDir, size }
            : { name: entry.name, isDir, size, sizeText: isDir ? '—' : formatSize(size), mtime, mtimeMs };
        }
      };
      await Promise.all(Array.from({ length: Math.min(names.length, LOCAL_STAT_CONCURRENCY) }, readStats));
      items.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return String(a.name).localeCompare(String(b.name));
      });
      if (Date.now() - started >= 250) {
        this.log?.info('sftp', 'local list done', { count: items.length, ms: Date.now() - started });
      }
      return { path: dir, items, home: os.homedir() };
    } catch (e) {
      this.log && this.log.error('sftp', 'local list failed', { path: dir, code: e.code, message: e.message });
      throw Object.assign(new Error('local list failed'), {
        code: e.code === 'ENOENT' ? 'SFTP_DIR_NOT_FOUND' : 'LOCAL_LIST',
      });
    }
  }

  /** Enumerate Windows logical drives for the "This PC" view; [] on other platforms. */
  drives() {
    if (process.platform !== 'win32') return [];
    const out = [];
    for (let i = 65; i <= 90; i++) {
      const letter = String.fromCharCode(i);
      try {
        if (fs.existsSync(letter + ':\\')) {
          out.push({ name: letter + ':', path: letter + ':\\', isDir: true, sizeText: '—', mtime: '', isDrive: true });
        }
      } catch (_) {}
    }
    return out;
  }

  localMkdir(dirPath, name) {
    const target = path.join(dirPath || os.homedir(), name);
    const created = fs.mkdirSync(target, { recursive: true }) !== undefined;
    this.log?.info('sftp', 'local directory ready', { created });
    return { ok: true, path: target, created };
  }

  /** 新建空文件：同名目标已存在时直接失败，绝不截断已有内容。 */
  localCreateFile(dirPath, name) {
    const target = path.join(dirPath || os.homedir(), name);
    try {
      fs.writeFileSync(target, '', { flag: 'wx' });
    } catch (error) {
      this.log?.warn('sftp', 'local file create failed', { path: target, code: error.code });
      if (error.code === 'EEXIST') {
        throw Object.assign(new Error('target already exists'), { code: 'LOCAL_EXISTS' });
      }
      throw error;
    }
    this.log?.info('sftp', 'local file created', { path: target });
    return { ok: true, path: target };
  }

  localRename(oldPath, newPath) {
    const existing = fs.lstatSync(newPath, { throwIfNoEntry: false });
    if (existing) {
      const sameEntry = process.platform === 'win32'
        && oldPath.toLowerCase() === newPath.toLowerCase()
        && fs.realpathSync.native(oldPath) === fs.realpathSync.native(newPath);
      if (!sameEntry) throw Object.assign(new Error('target already exists'), { code: 'LOCAL_EXISTS' });
    }
    fs.renameSync(oldPath, newPath);
    return { ok: true };
  }

  async localUnlink(p, isDir) {
    try {
      if (isDir) await fs.promises.rm(p, { recursive: true, force: true });
      else await fs.promises.unlink(p);
    } catch (error) {
      this.log?.warn('sftp', 'local delete failed', { path: p, code: error.code });
      throw error;
    }
    this.log?.info('sftp', 'local entry deleted', { path: p, isDir });
    return { ok: true };
  }

  localExists(p) {
    try {
      const st = fs.statSync(p);
      return { exists: true, isDir: st.isDirectory(), size: st.size };
    } catch (error) {
      if (error.code === 'ENOENT') return { exists: false };
      this.log?.warn('sftp', 'local stat failed', { path: p, code: error.code });
      throw Object.assign(error, { code: 'LOCAL_READ' });
    }
  }
}

module.exports = { LocalFiles };
