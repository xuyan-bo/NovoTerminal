const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { createHash } = require('crypto');

/** 编辑器不给退出/保存事件，按内容轮询本地副本。 */
const EDIT_POLL_MS = 1000;
const HEAD_BYTES = 8192;

/** UTF-16 BOM 里带 NUL，但记事本编辑这类文件没问题，不能误判成二进制。 */
function isBinaryHead(head) {
  if (head.length >= 2) {
    const bom = (head[0] << 8) | head[1];
    if (bom === 0xfffe || bom === 0xfeff) return false;
  }
  return head.includes(0);
}

/** 副本只影响传输队列里的显示名：远端文件名在本机非法时收敛成安全名。 */
function safeTempName(remotePath) {
  const base = String(remotePath || '').split('/').pop() || '';
  const clean = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+$/, '')
    .trim()
    .replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(clean)) return '_' + clean;
  return clean || 'file';
}

function fail(code, message) {
  return Object.assign(new Error(message || code), { code });
}

function sameFileVersion(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

async function fingerprint(file, signal) {
  const before = await fs.promises.stat(file);
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { signal })) hash.update(chunk);
  const after = await fs.promises.stat(file);
  if (!sameFileVersion(before, after)) return null;
  return { digest: hash.digest('hex'), size: after.size, version: after };
}

/**
 * 外部编辑器承载：本机文件直接拉起编辑器；远端文件先取回到数据存储目录下的 temp 副本，
 * 用户每次保存都复用传输队列回传原路径。编辑器可能在会话结束后继续写副本，已打开的副本保留供恢复。
 */
class EditManager {
  constructor({ store, log, sftp }) {
    this.store = store;
    this.log = log;
    this.sftp = sftp;
    this.edits = new Map(); // `connId|remotePath` -> 编辑会话
  }

  tempRoot() {
    return path.join(this.store.dataDir(), 'temp', 'sftp-edit');
  }

  /** 设置里的文件编辑器：没有值、路径不存在都算无可用编辑器，交给界面提示去设置。 */
  _editor() {
    const raw = (this.store.getSettings() || {}).fileEditor;
    const cmd = typeof raw === 'string' ? raw.trim() : '';
    if (!cmd) throw fail('NO_EDITOR');
    // 绝对路径当场判掉，免得白下载一份远端副本；裸命令只能等 spawn 报 ENOENT
    if (path.isAbsolute(cmd) && !fs.existsSync(cmd)) throw fail('NO_EDITOR');
    return cmd;
  }

  _launch(file, cmd) {
    return new Promise((resolve, reject) => {
      if (process.platform === 'darwin' && path.isAbsolute(cmd) && /\.app$/i.test(cmd)) {
        execFile('/usr/bin/open', ['-a', cmd, file], { timeout: 10000 }, (error) => {
          if (error) reject(fail('NO_EDITOR', error.message));
          else resolve();
        });
        return;
      }
      let child;
      try {
        // 记事本（Win11 已是 Store 应用）会继承 STARTUPINFO 的显示标志：windowsHide/detached
        // 会让窗口开成隐藏态，进程在但看不到编辑器，实测踩过，这里保持最普通的 spawn
        child = spawn(cmd, [file], { stdio: 'ignore' });
      } catch (e) {
        return reject(fail('NO_EDITOR', e && e.message));
      }
      child.once('error', (e) => reject(fail('NO_EDITOR', e && e.message)));
      child.once('spawn', () => {
        child.removeAllListeners('error');
        child.unref();
        resolve();
      });
    });
  }

  async openLocal(p) {
    const cmd = this._editor();
    let st;
    try {
      st = fs.statSync(p);
    } catch (e) {
      throw fail('SFTP_EDIT_MISSING', e && e.message);
    }
    if (st.isDirectory()) throw fail('SFTP_EDIT_DIR');
    if (isBinaryHead(this._readLocalHead(p))) throw fail('SFTP_EDIT_BINARY');
    await this._launch(p, cmd);
    this.log && this.log.info('sftp', 'sftp local file opened in editor', { path: p, editor: cmd, size: st.size });
    return { ok: true };
  }

  _readLocalHead(p) {
    const fd = fs.openSync(p, 'r');
    try {
      const buf = Buffer.alloc(HEAD_BYTES);
      return buf.slice(0, fs.readSync(fd, buf, 0, HEAD_BYTES, 0));
    } finally {
      fs.closeSync(fd);
    }
  }

  async openRemote({ ownerId, connId, remotePath }) {
    const cmd = this._editor();
    const key = `${connId}|${remotePath}`;
    const existing = this.edits.get(key);
    if (existing) {
      existing.ownerId = ownerId;
      if (existing.opening) await existing.opening;
      else await this._launch(existing.tempPath, cmd);
      return { ok: true, reused: true };
    }
    const rec = {
      key, ownerId, connId, remotePath, checking: false, uploadTaskId: null, timer: null,
      abort: new AbortController(),
    };
    this.edits.set(key, rec);
    rec.opening = this._openRemoteCopy(rec, cmd);
    try {
      await rec.opening;
      return { ok: true };
    } catch (error) {
      this._stop(rec);
      throw error;
    } finally {
      rec.opening = null;
    }
  }

  async _openRemoteCopy(rec, cmd) {
    const { key, connId, remotePath } = rec;
    const tempRoot = this.tempRoot();
    const st = await this.sftp.stat(connId, remotePath);
    if (rec.abort.signal.aborted) throw fail('SFTP_CANCELED');
    if (!st.exists) throw fail('SFTP_EDIT_MISSING');
    if (st.isDir) throw fail('SFTP_EDIT_DIR');
    const head = await this.sftp.readHead(connId, remotePath, HEAD_BYTES);
    if (rec.abort.signal.aborted) throw fail('SFTP_CANCELED');
    if (isBinaryHead(head)) throw fail('SFTP_EDIT_BINARY');
    fs.mkdirSync(tempRoot, { recursive: true });
    const dir = fs.mkdtempSync(path.join(tempRoot, 'edit-'));
    const tempPath = path.join(dir, safeTempName(remotePath));
    try {
      await this.sftp.fetchToLocal({ connId, remotePath, localPath: tempPath });
      if (this.edits.get(key) !== rec) throw fail('SFTP_CANCELED');
      const base = await fingerprint(tempPath, rec.abort.signal);
      if (!base || this.edits.get(key) !== rec) throw fail('SFTP_CANCELED');
      rec.tempPath = tempPath;
      rec.base = base;
      await this._launch(tempPath, cmd);
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    if (this.edits.get(key) !== rec) throw fail('SFTP_CANCELED');
    rec.timer = setInterval(() => this._tick(key), EDIT_POLL_MS);
    this.log &&
      this.log.info('sftp', 'sftp edit opened', { connId, remotePath, editor: cmd, size: rec.base.size });
  }

  async _tick(key) {
    const rec = this.edits.get(key);
    if (!rec || rec.checking) return;
    if (rec.uploadTaskId && !this._checkUpload(rec)) return;
    rec.checking = true;
    try {
      const cur = await fingerprint(rec.tempPath, rec.abort.signal);
      if (this.edits.get(key) !== rec || !cur) return;
      const failed = rec.failedVersion;
      if (cur.digest !== rec.base.digest
        && (!failed || failed.digest !== cur.digest || !sameFileVersion(failed.version, cur.version))) {
        await this._startUpload(rec, cur);
      }
      rec.readErrorCode = '';
    } catch (error) {
      const code = error.code || 'LOCAL_READ';
      if (code !== 'ENOENT' && this.edits.get(key) === rec && rec.readErrorCode !== code) {
        this.log?.warn('sftp', 'sftp edit copy read failed', { connId: rec.connId, remotePath: rec.remotePath, code });
        rec.readErrorCode = code;
      }
    } finally {
      rec.checking = false;
    }
  }

  async _startUpload(rec, cur) {
    const dir = await fs.promises.mkdtemp(path.join(path.dirname(rec.tempPath), 'upload-'));
    const localPath = path.join(dir, path.basename(rec.tempPath));
    const cleanup = () => {
      try {
        fs.rmSync(localPath, { force: true });
        fs.rmdirSync(dir);
      } catch (error) {
        this.log?.warn('sftp', 'sftp edit upload snapshot cleanup failed', {
          connId: rec.connId, remotePath: rec.remotePath, code: error.code,
        });
      }
    };
    let queued = false;
    try {
      // 编辑器可能在复制时写入文件。只回传与刚检测到的内容一致的副本。
      await fs.promises.copyFile(rec.tempPath, localPath);
      const snapshot = await fingerprint(localPath, rec.abort.signal);
      if (this.edits.get(rec.key) !== rec || snapshot?.digest !== cur.digest) return;
      try {
        const upload = { content: cur, status: null };
        const { taskId } = await this.sftp.upload({
          connId: rec.connId, localPath, remotePath: rec.remotePath,
          onSettled: (status) => {
            upload.status = status;
            cleanup();
          },
        });
        queued = true;
        rec.uploadTaskId = taskId;
        rec.upload = upload;
        this.log?.info('sftp', 'sftp edit upload queued', {
          connId: rec.connId, remotePath: rec.remotePath, size: snapshot.size,
        });
      } catch (error) {
        if (this.edits.get(rec.key) === rec) this._abandon(rec, error);
      }
    } finally {
      if (!queued) cleanup();
    }
  }

  _checkUpload(rec) {
    const task = this.sftp.tasks.get(rec.uploadTaskId);
    const { content, status: settled } = rec.upload;
    const status = settled || task?.status;
    if (status === 'queued' || status === 'running' || status === 'paused') return false;
    rec.uploadTaskId = null;
    rec.upload = null;
    if (status === 'done') {
      rec.base = content;
      rec.failedVersion = null;
      this.log &&
        this.log.info('sftp', 'sftp edit upload done', {
          connId: rec.connId,
          remotePath: rec.remotePath,
          size: content.size,
        });
      // 当前轮询继续比对内容，回传期间发生的保存会再排一轮。
      return true;
    }
    rec.failedVersion = content;
    this.log &&
      this.log.warn('sftp', 'sftp edit upload unfinished', {
        remotePath: rec.remotePath,
        status: status || 'missing',
        errorCode: task?.errorCode || '',
      });
    return true;
  }

  _stop(rec) {
    rec.abort.abort();
    clearInterval(rec.timer);
    rec.timer = null;
    if (this.edits.get(rec.key) === rec) this.edits.delete(rec.key);
  }

  /** 停止回传后记录保留的副本位置。 */
  _abandon(rec, e) {
    this._stop(rec);
    this.log &&
      this.log.warn('sftp', 'sftp edit abandoned', {
        connId: rec.connId,
        remotePath: rec.remotePath,
        localPath: rec.tempPath,
        code: (e && e.code) || '',
        message: (e && e.message) || '',
      });
  }

  closeConn(connId) {
    [...this.edits.values()].forEach((rec) => {
      if (rec.connId === connId) this._abandon(rec);
    });
  }

  closeOwner(ownerId) {
    [...this.edits.values()].forEach((rec) => {
      if (rec.ownerId === ownerId) this._abandon(rec);
    });
  }

  destroyAll() {
    for (const rec of this.edits.values()) {
      this._stop(rec);
      if (rec.tempPath) {
        this.log?.info('sftp', 'sftp edit copy retained on quit', {
          connId: rec.connId, remotePath: rec.remotePath, localPath: rec.tempPath,
        });
      }
    }
  }
}

module.exports = { EditManager };
