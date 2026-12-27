const fs = require('fs');
const path = require('path');
const { XFER_PACKET_BYTES } = require('@/electron/sftp/transfer/TransferScheduler');

function runDownload(c, task, { scheduler, progress, log, placement }) {
  const remotePath = task.sourcePath;
  const localPath = task.targetPath;
  if (task.status === 'canceled') return;

  // Distinguish an authoritative length (from stat) from a size inferred
  // from received bytes, so the loop/completion only trusts the real size.
  let knownSize = false;

  c.sftp.stat(remotePath, async (statErr, st) => {
    if (!statErr && st) {
      const stSize = Number(st.size) || 0;
      task.size = stSize;
      if (stSize > 0) knownSize = true;
      progress(task);
    }

    const sftp = c.transferSftp;
    const CHUNK = c.tune.chunkBytes;
    let queued = 0;
    let inFlight = 0;
    let eof = false;
    let finished = false;
    let handle = null;
    let localFile = null;

    const closeLocal = () => {
      if (localFile) {
        task._localClose = localFile.close();
        localFile = null;
      }
      return task._localClose;
    };

    const release = () => {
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
      // 同上：取消后的在途读回调不能再把状态改回 error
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

    // 与上传同一条口径：先写 .part，整份齐了才改名，取消不会毁掉本机既有同名文件
    task.partPath = path.join(path.dirname(localPath), task.partName);
    try {
      task._openingPart = fs.promises.open(task.partPath, 'wx').then((handle) => {
        localFile = handle;
        task._touched = true;
      });
      await task._openingPart;
    } catch (e) {
      return fail(
        Object.assign(new Error('cannot write local file: ' + `${e.code || ''} ${e.message}`.trim()), {
          code: 'LOCAL_WRITE',
        })
      );
    } finally {
      task._openingPart = null;
    }
    if (task.status === 'canceled') return release();

    sftp.open(remotePath, 'r', (err, h) => {
      if (err) return fail(err);
      handle = h;
      const shortReads = [];
      const readRange = (buffer, start, offset, pump, request) => {
        const remaining = buffer.length - offset;
        request.start();
        sftp.read(handle, buffer, offset, Math.min(remaining, XFER_PACKET_BYTES), start + offset, async (rerr, br) => {
          request.finish(!rerr);
          if (finished) return;
          if (task.status === 'canceled') return release();
          if (rerr) return fail(rerr);
          if (!br && knownSize) {
            return fail(new Error(`remote file ended at byte ${start + offset}, expected ${task.size} bytes`));
          }
          if (br && knownSize && br < remaining) {
            inFlight--;
            shortReads.push({ buffer, start, offset: offset + br });
            scheduler.schedulePump(task, pump);
            return;
          }
          const length = offset + br;
          if (length > 0) {
            try {
              let offset = 0;
              while (offset < length) {
                if (finished || task.status === 'canceled') return;
                const { bytesWritten } = await localFile.write(buffer, offset, length - offset, start + offset);
                if (!bytesWritten) throw new Error(`wrote ${offset} of ${length} downloaded bytes`);
                offset += bytesWritten;
              }
            } catch (error) {
              if (finished || task.status === 'canceled') return;
              return fail(Object.assign(error, { code: 'LOCAL_WRITE' }));
            }
            if (finished || task.status === 'canceled') return;
            task.transferred += length;
            if (!knownSize) task.size = task.transferred;
            progress(task);
          }
          inFlight--;
          if (!knownSize) {
            queued = start + length;
            eof = !br;
          }
          scheduler.schedulePump(task, pump);
        });
      };
      const pump = async () => {
        if (finished) return;
        if (task.status === 'canceled') {
          release();
          return;
        }
        if (task.status !== 'running') {
          task._resume = pump;
          return;
        }
        while (shortReads.length && inFlight < task.flight) {
          const next = shortReads[shortReads.length - 1];
          const request = scheduler.takeTransferRequest(c, task, pump, Math.min(XFER_PACKET_BYTES, next.buffer.length - next.offset));
          if (!request) break;
          const { buffer, start, offset } = shortReads.pop();
          inFlight++;
          readRange(buffer, start, offset, pump, request);
        }
        // 大小未知时按实际收到的字节推进，避免短读在并行区间之间留下空洞。
        while (!eof && (knownSize ? inFlight < task.flight && queued < task.size : inFlight === 0)) {
          const want = knownSize ? Math.min(CHUNK, task.size - queued) : CHUNK;
          const request = scheduler.takeTransferRequest(c, task, pump, Math.min(want, XFER_PACKET_BYTES));
          if (!request) break;
          const start = queued;
          queued += want;
          inFlight++;
          readRange(Buffer.allocUnsafe(want), start, 0, pump, request);
        }
        if (inFlight === 0 && !shortReads.length && (eof || (knownSize && queued >= task.size))) {
          finished = true;
          try {
            await closeLocal();
          } catch (error) {
            return fail(Object.assign(error, { code: 'LOCAL_WRITE' }));
          }
          if (task.status === 'canceled') return release();
          sftp.close(handle, (ce) => {
            handle = null;
            if (ce) return fail(ce);
            if (task.status === 'canceled' || task.status === 'error') return;
            placement.placeLocalPart(task, () => {
              // 改名之前也可能被取消：行已经摘掉就不要把它报成完成
              if (task.status === 'canceled' || task.status === 'error') return;
              task.status = 'done';
              task.speed = 0;
              progress(task);
            }, fail);
          });
        }
      };
      pump();
    });
  });
}

module.exports = { runDownload };
