const fs = require('fs');

class PartPlacement {
  constructor(log, remoteError) {
    this.log = log;
    this.remoteError = remoteError;
  }

  preserveRemotePermissions(c, task, handle, done) {
    const meta = { connId: c.connId, host: c.host, port: c.port, path: task.targetPath };
    c.sftp.lstat(task.targetPath, (error, attrs) => {
      if (task.status === 'canceled') return;
      if (error?.code === 2 || error?.code === 'ENOENT') return done();
      if (error) return done(this.remoteError('STAT', error, 'sftp overwrite stat failed', meta));
      if (!attrs?.isFile?.() || !Number.isInteger(attrs.mode)) return done();
      // Set the access bits on the open part after writing so the server umask cannot trim them.
      c.transferSftp.fchmod(handle, attrs.mode & 0o777, (err) => {
        if (err) return done(this.remoteError('CHMOD', err, 'sftp overwrite permissions failed', meta));
        done();
      });
    });
  }

  /** 覆盖只使用服务器支持的原子改名。标准改名失败时保留原文件和 .part。 */
  placeRemotePart(c, task, onDone, onError) {
    const { sftp } = c;
    const { partPath, targetPath } = task;
    // 改名请求发出后无法撤回。删除任务或关闭会话要等服务器应答。
    const { promise, resolve } = Promise.withResolvers();
    task._placement = promise;
    const finish = (error) => {
      task._placement = null;
      resolve(!error);
      if (!error) return onDone();
      onError(Object.assign(
        new Error('cannot move the uploaded part into place: ' + error.message),
        { code: 'SFTP_TRANSFER' }
      ));
    };
    try {
      if (task.overwrite) sftp.ext_openssh_rename(partPath, targetPath, finish);
      else sftp.rename(partPath, targetPath, finish);
    } catch (error) {
      if (!task.overwrite) return finish(error);
      try {
        sftp.rename(partPath, targetPath, finish);
      } catch (error) {
        finish(error);
      }
    }
  }

  async placeLocalPart(task, onDone, onError) {
    const { promise, resolve } = Promise.withResolvers();
    task._placement = promise;
    let error;
    try {
      if (task.overwrite) await fs.promises.rename(task.partPath, task.targetPath);
      else {
        try {
          await fs.promises.link(task.partPath, task.targetPath);
        } catch (error) {
          if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(error.code)) throw error;
          await fs.promises.copyFile(task.partPath, task.targetPath, fs.constants.COPYFILE_EXCL);
        }
        try {
          await fs.promises.unlink(task.partPath);
        } catch (error) {
          this.log?.warn('sftp', 'download partial cleanup failed', { connId: task.connId, code: error.code });
        }
      }
    } catch (cause) {
      error = cause;
    } finally {
      task._placement = null;
      resolve(!error);
    }
    if (error) {
      this.log && this.log.warn('sftp', 'local rename into place failed', {
        path: task.targetPath, code: error.code, message: error.message,
      });
      return onError(Object.assign(new Error('cannot move the downloaded part into place', { cause: error }), {
        code: error.code === 'EEXIST' ? 'LOCAL_EXISTS' : 'LOCAL_WRITE',
      }));
    }
    onDone();
  }
}

module.exports = { PartPlacement };
