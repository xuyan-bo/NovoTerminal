const fs = require('fs');
const { XFER_PACKET_BYTES } = require('@/electron/sftp/transfer/TransferScheduler');

function runUpload(c, task, { scheduler, progress, log, placement, mkdirp, isMissingEntry }) {
  const localPath = task.sourcePath;
  const remotePath = task.targetPath;
  const size = task.size;
  const sftp = c.transferSftp;
  let localFile = null;
  let handle = null;
  const CHUNK = c.tune.chunkBytes;
  const localBlocks = new Map();
  let queued = 0;
  let inFlight = 0;
  let finished = false;

  const closeLocal = () => {
    if (localFile) {
      task._localClose = localFile.close();
      localFile = null;
    }
    return task._localClose;
  };
  const release = () => {
    localBlocks.clear();
    closeLocal()?.catch(() => {});
    try {
      if (handle != null) {
        const h = handle;
        handle = null;
        sftp.close(h, () => {});
      }
    } catch (_) {}
  };
  task._release = release;

  const fail = (err) => {
    finished = true;
    // 取消已关掉 handle，在途回调随后带错回来；这时不能把 canceled 覆盖成 error
    if (task.status === 'canceled') {
      release();
      return;
    }
    task.status = 'error';
    task.error = (err && (err.message || err.code)) || String(err);
    task.errorCode = (err && typeof err.code === 'string' && err.code) || 'SFTP_TRANSFER';
    log &&
      log.error('sftp', 'sftp transfer failed', {
        connId: task.connId,
        direction: task.direction,
        sourcePath: task.sourcePath,
        code: task.errorCode,
        message: task.error,
      });
    release();
    progress(task);
  };

  if (task.status === 'canceled') return;

  const readLocal = async (buffer, start) => {
    const blockStart = Math.floor(start / CHUNK) * CHUNK;
    const blockSize = Math.min(CHUNK, size - blockStart);
    let reading = localBlocks.get(blockStart);
    if (!reading) {
      reading = (async () => {
        const data = Buffer.allocUnsafe(blockSize);
        let offset = 0;
        while (offset < data.length) {
          if (finished || task.status === 'canceled') break;
          const { bytesRead } = await localFile.read(data, offset, data.length - offset, blockStart + offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        return data.subarray(0, offset);
      })();
      localBlocks.set(blockStart, reading);
    }
    const data = await reading;
    const offset = start - blockStart;
    const length = Math.max(0, Math.min(buffer.length, data.length - offset));
    if (length) data.copy(buffer, 0, offset, offset + length);
    if (start + buffer.length >= blockStart + blockSize) localBlocks.delete(blockStart);
    return length;
  };

  const pump = () => {
    if (finished) return;
    if (task.status === 'canceled') {
      release();
      return;
    }
    if (task.status !== 'running') {
      task._resume = pump;
      return;
    }
    while (inFlight < task.flight && queued < size) {
      const start = queued;
      const n = Math.min(XFER_PACKET_BYTES, CHUNK - start % CHUNK, size - start);
      const request = scheduler.takeTransferRequest(c, task, pump, n);
      if (!request) break;
      queued += n;
      const cbuf = Buffer.allocUnsafe(n);
      inFlight++;
      readLocal(cbuf, start).then((bytesRead) => {
        if (finished || task.status === 'canceled') return request.finish(false);
        if (bytesRead < n) {
          request.finish(false);
          finished = true;
          return fail(Object.assign(new Error(`local file shrank during transfer: expected ${n} bytes, read ${bytesRead}`), { code: 'LOCAL_READ' }));
        }
        request.start();
        sftp.write(handle, cbuf, 0, n, start, (werr) => {
          request.finish(!werr);
          if (finished || task.status === 'canceled') return;
          inFlight--;
          if (werr) {
            finished = true;
            return fail(werr);
          }
          task.transferred += n;
          progress(task);
          if (queued >= size && inFlight === 0) pump();
          else scheduler.schedulePump(task, pump);
        });
      }, (error) => {
        request.finish(false);
        if (finished || task.status === 'canceled') return;
        finished = true;
        fail(Object.assign(error, { code: 'LOCAL_READ' }));
      }).catch((error) => { request.finish(false); fail(error); });
    }
    if (queued >= size && inFlight === 0) {
      finished = true;
      closeLocal()?.catch(() => {});
      const closePart = (error) => {
        if (task.status === 'canceled') return;
        if (error) return fail(error);
        sftp.close(handle, (closeError) => {
          handle = null;
          if (closeError) return fail(closeError);
          if (task.status === 'canceled' || task.status === 'error') return;
          placement.placeRemotePart(c, task, () => {
            if (task.status === 'canceled' || task.status === 'error') return;
            task.status = 'done';
            task.speed = 0;
            progress(task);
          }, fail);
        });
      };
      if (task.overwrite) placement.preserveRemotePermissions(c, task, handle, closePart);
      else closePart();
    }
  };

  // ensure remote parent directory exists (avoid ENOENT / "No such file")
  const separator = remotePath.lastIndexOf('/');
  const remoteParent = remotePath.slice(0, separator + 1).replace(/\/+$/, '');
  // 全程写 .part，整份落完才改名到位：取消或失败都不碰远端既有文件，它不会被截成半份
  task.partPath = remotePath.slice(0, separator + 1) + task.partName;
  let retried = false;
  const openRemote = async () => {
    await mkdirp(c, remoteParent);
    if (task.status === 'canceled') return;
    task._openingPart = new Promise((resolve, reject) => {
      sftp.open(task.partPath, 'wx', (err, h) => {
        if (err) return reject(err);
        handle = h;
        task._touched = true;
        resolve();
      });
    });
    try {
      await task._openingPart;
    } catch (err) {
      // The directory cache goes stale when the remote tree changes underneath us
      if (task.status !== 'canceled' && !retried && isMissingEntry(err)) {
        retried = true;
        c.dirs.clear();
        return openRemote();
      }
      throw err;
    } finally {
      task._openingPart = null;
    }
    pump();
  };
  const open = async () => {
    try {
      task._openingLocal = fs.promises.open(localPath, 'r').then((file) => { localFile = file; });
      await task._openingLocal;
      if (task.status === 'canceled') return release();
      // Windows 上某些文件可以打开，但读时才会返回占用错误。
      await localFile.read(Buffer.alloc(1), 0, 1, 0);
    } catch (error) {
      return fail(Object.assign(new Error('cannot read local file: ' + error.message), { code: 'LOCAL_READ' }));
    } finally {
      task._openingLocal = null;
    }
    if (task.status === 'canceled') return release();
    await openRemote();
  };
  open().catch(fail);
}

module.exports = { runUpload };
