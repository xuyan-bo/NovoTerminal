const fs = require('fs');
const { formatSize } = require('@/electron/sftp/files/size');

const DRIVE_PATH = /^[A-Za-z]:(?:\/|$)/;
const ROOTED_DRIVE_PATH = /^\/[A-Za-z]:(?:\/|$)/;

function remoteServerPath(value, c) {
  return c.windowsPaths && ROOTED_DRIVE_PATH.test(value) ? value.slice(1) : value;
}

/** Remote paths are POSIX-style; Windows servers still accept forward slashes under a drive root. */
function joinRemotePath(dir, name) {
  if (!dir) return '/' + name;
  return dir.endsWith('/') ? dir + name : dir + '/' + name;
}

/** Upper bound of the per-connection "remote directory exists" cache. */
const DIR_CACHE_MAX = 20000;
/** Ceiling for a head read, so a caller asking for megabytes still costs one small round trip. */
const HEAD_MAX_BYTES = 64 * 1024;
/** A directory read must answer within this, or the panel spins forever on a wedged remote mount. */
const LIST_TIMEOUT_MS = 20000;

class RemoteFiles {
  constructor(log, connection) {
    this.log = log;
    this.connection = connection;
  }

  /** ssh2 的数值状态码对界面没有意义：统一换成 SFTP_* 错误码，原始信息只进日志。 */
  remoteError(kind, err, logMessage, meta) {
    const error = Object.assign(new Error((err && err.message) || kind), {
      code: `SFTP_${kind}`,
      detail: err && err.code !== undefined ? String(err.code) : '',
    });
    this.log &&
      this.log.error('sftp', logMessage, { ...meta, code: err && err.code, message: error.detail || error.message });
    return error;
  }

  list(connId, remotePath, mode) {
    const scanning = mode === 'scan';
    const started = Date.now();
    return new Promise((resolve, reject) => {
      let c;
      try {
        c = this.connection(connId);
      } catch (e) {
        return reject(e);
      }
      const target = remoteServerPath(remotePath || '/', c);
      const meta = { connId, host: c.host, port: c.port, path: target };
      // 远端目录在卡死的挂载点上、或这条通道已经不收包时，readdir 永远不会回调，
      // 面板就一直转圈且没有任何日志可查：到点按失败收尾，把耗时和路径记下来。
      // 超时后晚到的回调必须丢弃，否则会再打一条 list done，日志自相矛盾。
      let settled = false;
      let timer;
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const failed = (err) => this.remoteError(
        err?.code === 2 || err?.code === 'ENOENT' ? 'DIR_NOT_FOUND' : 'LIST',
        err, 'sftp list failed', { ...meta, ms: Date.now() - started },
      );
      timer = setTimeout(() => {
        if (settled) return;
        this.log &&
          this.log.warn('sftp', 'sftp list timed out', { ...meta, ms: Date.now() - started });
        settle(reject, Object.assign(new Error('Remote directory listing timed out'), { code: 'SFTP_LIST_TIMEOUT' }));
      }, LIST_TIMEOUT_MS);
      const read = (dir) => {
        if (settled) return;
        c.sftp.readdir(dir, (err, list) => {
          if (settled) return;
          if (err) return settle(reject, failed(err));
          const items = (list || [])
            .map((it) => {
              const attrs = it.attrs || {};
              const isDir = attrs.isDirectory ? attrs.isDirectory() : false;
              if (scanning) return { name: it.filename, isDir, size: isDir ? 0 : Number(attrs.size) || 0 };
              return {
                name: it.filename,
                isDir,
                size: Number(attrs.size) || 0,
                sizeText: isDir ? '—' : formatSize(attrs.size),
                mtime: attrs.mtime ? new Date(attrs.mtime * 1000).toLocaleString() : '',
                mtimeMs: attrs.mtime ? Number(attrs.mtime) * 1000 : 0,
                mode: attrs.mode || 0,
              };
            })
            .sort((a, b) => {
              if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
              return String(a.name).localeCompare(String(b.name));
            });
          this.log &&
            this.log.info('sftp', 'sftp list done', { ...meta, count: items.length, ms: Date.now() - started });
          settle(resolve, { path: dir, items });
        });
      };
      try {
        // 让服务器处理相对路径和 ..，保留符号链接参与路径解析时的目录语义。
        const relative = !target.startsWith('/') && !(c.windowsPaths && DRIVE_PATH.test(target));
        if (relative || /(?:^|\/)\.{1,2}(?:\/|$)/.test(target)) {
          c.sftp.realpath(target, (err, dir) => {
            if (settled) return;
            if (err || !dir) return settle(reject, failed(err));
            try {
              read(remoteServerPath(String(dir), c));
            } catch (error) {
              settle(reject, failed(error));
            }
          });
        } else {
          read(target);
        }
      } catch (error) {
        settle(reject, failed(error));
      }
    });
  }

  mkdir(connId, remotePath) {
    const c = this.connection(connId);
    return new Promise((resolve, reject) => {
      c.sftp.mkdir(remotePath, (err) => {
        if (err) reject(this.remoteError('MKDIR', err, 'sftp mkdir failed', { connId, host: c.host, port: c.port, path: remotePath }));
        else {
          this._rememberDir(c, remotePath);
          resolve({ ok: true });
        }
      });
    });
  }

  /** 新建空文件：同名目标已存在时直接失败，绝不截断已有内容。 */
  createFile(connId, remotePath) {
    const c = this.connection(connId);
    const meta = { connId, host: c.host, port: c.port, path: remotePath };
    return new Promise((resolve, reject) => {
      c.sftp.stat(remotePath, (err) => {
        if (!err) {
          this.log?.warn('sftp', 'sftp create file target exists', meta);
          return reject(Object.assign(new Error('target already exists'), { code: 'SFTP_EXISTS' }));
        }
        if (err.code !== 2 && err.code !== 'ENOENT') {
          return reject(this.remoteError('CREATE', err, 'sftp create file stat failed', meta));
        }
        c.sftp.open(remotePath, 'wx', (openErr, handle) => {
          if (openErr) {
            return reject(this.remoteError('CREATE', openErr, 'sftp create file failed', meta));
          }
          c.sftp.close(handle, (closeErr) => {
            if (closeErr) return reject(this.remoteError('CREATE', closeErr, 'sftp create file close failed', meta));
            this.log?.info('sftp', 'sftp file created', meta);
            resolve({ ok: true });
          });
        });
      });
    });
  }

  /** 改远端权限：mode 由 IPC 入口收敛成 0~07777 的整数，具体位的含义交给服务器。 */
  chmod(connId, remotePath, mode) {
    const c = this.connection(connId);
    return new Promise((resolve, reject) => {
      c.sftp.chmod(remotePath, mode, (err) => {
        if (err) {
          return reject(
            this.remoteError('CHMOD', err, 'sftp chmod failed', {
              connId,
              host: c.host,
              port: c.port,
              path: remotePath,
            })
          );
        }
        this.log &&
          this.log.info('sftp', 'sftp chmod applied', {
            host: c.host,
            port: c.port,
            path: remotePath,
            mode: mode.toString(8),
          });
        resolve({ ok: true, mode });
      });
    });
  }

  _rememberDir(c, dir) {
    if (!dir || dir === '/' || c.dirs.size >= DIR_CACHE_MAX) return;
    c.dirs.add(dir);
  }

  /** 显式建目录会验证缓存中的目标，文件传输沿用前缀缓存。 */
  async mkdirp(connId, remoteDir) {
    // 会话没了就如实报错：静默返回 ok:true 会让文件夹上传照常起步，最后只剩一屏逐文件失败，根因看不见
    const c = this.connection(connId);
    const dir = remoteServerPath(remoteDir, c);
    if (c.dirs.has(dir)) {
      const target = await this.stat(connId, dir);
      if (target.exists && target.isDir) return { ok: true };
      c.dirs.clear();
    }
    await this.ensureDirectory(c, dir);
    return { ok: true };
  }

  async ensureDirectory(c, remoteDir) {
    remoteDir = remoteServerPath(remoteDir, c);
    if (!remoteDir || remoteDir === '/' || c.dirs.has(remoteDir)) return;
    const parts = String(remoteDir).split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      if (current) current = joinRemotePath(current, part);
      else current = remoteDir.startsWith('/') ? '/' + part : part;
      if (c.dirs.has(current)) continue;
      const dir = current;
      const meta = { connId: c.connId, host: c.host, port: c.port, path: dir };
      try {
        await new Promise((resolve, reject) => c.sftp.mkdir(dir, (err) => err ? reject(err) : resolve()));
      } catch (mkdirError) {
        const exists = await new Promise((resolve, reject) => {
          c.sftp.stat(dir, (err, attrs) => {
            if (err) return reject(err);
            resolve(attrs?.isDirectory?.());
          });
        }).catch(() => false);
        if (!exists) throw this.remoteError('MKDIR', mkdirError, 'sftp mkdir failed', meta);
      }
      this._rememberDir(c, dir);
    }
    this._rememberDir(c, remoteDir);
  }

  rename(connId, oldPath, newPath) {
    const c = this.connection(connId);
    return new Promise((resolve, reject) => {
      c.sftp.rename(oldPath, newPath, (err) => {
        if (err) reject(this.remoteError('RENAME', err, 'sftp rename failed', { connId, host: c.host, port: c.port }));
        else {
          c.dirs.clear();
          resolve({ ok: true });
        }
      });
    });
  }

  unlink(connId, remotePath, isDir) {
    const c = this.connection(connId);
    const op = isDir
      ? this._isRealDir(c, remotePath).then((dir) =>
          dir ? this._removeDir(c, remotePath) : this._deleteEntry(c, 'unlink', remotePath)
        )
      : this._deleteEntry(c, 'unlink', remotePath);
    return op
      .then(() => {
        this.log &&
          this.log.info('sftp', isDir ? 'remote rmdir ok' : 'remote unlink ok', {
            host: c.host,
            port: c.port,
            path: remotePath,
          });
        return { ok: true };
      })
      .catch((err) => {
        if (!err.code || !String(err.code).startsWith('SFTP_')) {
          this.log &&
            this.log.error('sftp', isDir ? 'remote rmdir failed' : 'remote unlink failed', {
              host: c.host,
              port: c.port,
              path: remotePath,
              code: err.code,
              message: err.message,
            });
        }
        throw err;
      });
  }

  _deleteEntry(c, kind, p) {
    return new Promise((resolve, reject) => {
      const fn = kind === 'rmdir' ? c.sftp.rmdir.bind(c.sftp) : c.sftp.unlink.bind(c.sftp);
      fn(p, (err) => {
        if (err) reject(this.remoteError('UNLINK', err, 'sftp delete entry failed', { host: c.host, port: c.port, path: p }));
        else {
          if (kind === 'rmdir') c.dirs.clear();
          resolve();
        }
      });
    });
  }

  /** readdir attributes follow symlinks, so confirm with lstat before walking into an entry. */
  _isRealDir(c, p) {
    return new Promise((resolve, reject) => {
      c.sftp.lstat(p, (err, st) => {
        if (err) reject(this.remoteError('UNLINK', err, 'sftp lstat failed', { host: c.host, port: c.port, path: p }));
        else resolve(st && st.isDirectory ? st.isDirectory() : false);
      });
    });
  }

  /** Delete a directory and its contents depth-first; a plain rmdir on a non-empty folder always fails. */
  async _removeDir(c, dir) {
    const entries = await new Promise((resolve, reject) => {
      c.sftp.readdir(dir, (err, list) => {
        if (err) reject(this.remoteError('UNLINK', err, 'sftp delete readdir failed', { host: c.host, port: c.port, path: dir }));
        else resolve(list || []);
      });
    });
    for (const e of entries) {
      const child = joinRemotePath(dir, e.filename);
      const attrs = e.attrs || {};
      const looksDir = attrs.isDirectory ? attrs.isDirectory() : false;
      if (looksDir && (await this._isRealDir(c, child))) await this._removeDir(c, child);
      else await this._deleteEntry(c, 'unlink', child);
    }
    await this._deleteEntry(c, 'rmdir', dir);
  }

  stat(connId, remotePath) {
    return new Promise((resolve, reject) => {
      const c = this.connection(connId);
      c.sftp.stat(remotePath, (err, st) => {
        if (err?.code === 2 || err?.code === 'ENOENT') return resolve({ exists: false });
        if (err || !st) {
          return reject(this.remoteError('STAT', err, 'sftp stat failed', {
            connId, host: c.host, port: c.port, path: remotePath,
          }));
        }
        const isDir = typeof st.isDirectory === 'function' ? st.isDirectory() : false;
        resolve({ exists: true, isDir, size: Number(st.size) || 0 });
      });
    });
  }

  /** 只读文件开头若干字节，用于外部编辑前判定文本还是二进制。 */
  readHead(connId, remotePath, bytes) {
    return new Promise((resolve, reject) => {
      let c;
      try {
        c = this.connection(connId);
      } catch (e) {
        return reject(e);
      }
      const length = Math.floor(Math.max(0, Math.min(Number(bytes) || 0, HEAD_MAX_BYTES)));
      const fail = (err) =>
        reject(this.remoteError('READ', err, 'sftp read head failed', { connId, host: c.host, port: c.port }));
      c.sftp.open(remotePath, 'r', (err, handle) => {
        if (err) return fail(err);
        const buf = Buffer.alloc(length);
        let offset = 0;
        const finish = (error) => {
          c.sftp.close(handle, (closeError) => {
            if (error || closeError) return fail(error || closeError);
            resolve(buf.subarray(0, offset));
          });
        };
        const read = () => {
          if (offset === length) return finish();
          c.sftp.read(handle, buf, offset, length - offset, offset, (readErr, readLength) => {
            if (readErr) return finish(readErr);
            if (!readLength) return finish();
            offset += readLength;
            read();
          });
        };
        read();
      });
    });
  }

  /** 外部编辑用的整文件取回：不进传输队列，失败必须删掉半截副本。 */
  fetchToLocal({ connId, remotePath, localPath }) {
    let c;
    try {
      c = this.connection(connId);
    } catch (e) {
      return Promise.reject(e);
    }
    return new Promise((resolve, reject) => {
      c.transferSftp.fastGet(remotePath, localPath, (err) => {
        if (err) {
          try {
            fs.rmSync(localPath, { force: true });
          } catch (_) {}
          return reject(
            this.remoteError('READ', err, 'sftp fetch to local failed', {
              connId,
              host: c.host,
              port: c.port,
              remotePath,
            })
          );
        }
        resolve({ localPath });
      });
    });
  }
}

module.exports = { RemoteFiles, DRIVE_PATH, ROOTED_DRIVE_PATH };
