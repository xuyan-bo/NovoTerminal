const fs = require('fs');
const path = require('path');
const { randomUUID } = require('node:crypto');
const { createSshConnection } = require('@/electron/ssh/connection');
const { TransferScheduler, isFinished, XFER_MIN_FLIGHT, XFER_PACKET_BYTES, XFER_INITIAL_REQUESTS } = require('@/electron/sftp/transfer/TransferScheduler');
const { runUpload } = require('@/electron/sftp/transfer/upload');
const { runDownload } = require('@/electron/sftp/transfer/download');
const { PartPlacement } = require('@/electron/sftp/transfer/PartPlacement');

const { LOCAL_METHODS, REMOTE_METHODS } = require('@/electron/sftp/workerMethods');
const { sessionConfig } = require('@/electron/sftp/sessionConfig');
const { formatSize, formatSpeed } = require('@/electron/sftp/files/size');
const { LocalFiles } = require('@/electron/sftp/files/LocalFiles');
const { RemoteFiles, DRIVE_PATH, ROOTED_DRIVE_PATH } = require('@/electron/sftp/files/RemoteFiles');

/** Terminal tasks are dropped this long after the renderer received their final event. */
const TASK_PRUNE_MS = 5000;
/** Minimum gap between two progress broadcasts of the same running task. 大量小文件并发时，
 *  中间百分比刷新过密会让渲染端反复触发表格重渲染；完成/失败等终态事件不受此节流。 */
const PROGRESS_INTERVAL_MS = 500;
const PROGRESS_BATCH_MS = 16;
const PROGRESS_BATCH_SIZE = 128;
/** Window for sampling a transfer's instantaneous speed; short enough for small files. */
const SPEED_SAMPLE_MS = 200;
/** Concurrent partial-target cleanups while cancelling a folder subtree. */
const CLEANUP_POOL = 16;
/**
 * SFTP sessions + transfer tasks for the external SFTP window.
 */
class SftpManager {
  constructor({ send, store, log, onClose, onTask, onForgetTask }) {
    this.send = send || (() => {});
    this.store = store;
    this.log = log;
    this.onClose = onClose;
    this.onTask = onTask;
    this.onForgetTask = onForgetTask;
    this.conns = new Map(); // connId -> { client, sftp, assetId, host, port }
    this.pending = new Map();
    this.tasks = new Map(); // taskId -> state
    this.scheduler = new TransferScheduler(this.tasks);
    const local = new LocalFiles(log);
    const remote = new RemoteFiles(log, (id) => this._conn(id));
    for (const method of LOCAL_METHODS) this[method] = local[method].bind(local);
    for (const method of REMOTE_METHODS) this[method] = remote[method].bind(remote);
    this.transfer = {
      log, scheduler: this.scheduler,
      placement: new PartPlacement(log, remote.remoteError.bind(remote)),
      progress: (task) => this._progress(task),
      mkdirp: (conn, dir) => remote.ensureDirectory(conn, dir),
      isMissingEntry: this._isMissingEntry,
    };
    this.reportedTasks = new Map();
    this.progressBatch = [];
    this.progressTimer = null;
    this._seq = 0;
  }

  _progress(task, opts) {
    // 任务已被删除（取消/关会话）：在途回调的晚到事件不能再发给渲染端，否则删掉的行会复活
    if (!this.tasks.has(task.taskId)) return;
    if (task.status === 'queued') this.reportedTasks.get(task.connId)?.delete(task);
    else {
      if (!this.reportedTasks.has(task.connId)) this.reportedTasks.set(task.connId, new Set());
      this.reportedTasks.get(task.connId).add(task);
    }
    const now = Date.now();
    if (!task._lastT) {
      task._lastT = now;
      task._lastBytes = task.transferred;
      task._startT = now;
    }
    const dt = now - task._lastT;
    if (task.status === 'running') {
      const db = task.transferred - (task._lastBytes || 0);
      if (dt >= SPEED_SAMPLE_MS) {
        task.speed = db > 0 ? (db / dt) * 1000 : 0;
        task._lastT = now;
        task._lastBytes = task.transferred;
      } else if (!task.speed && task.transferred > 0) {
        // 小文件活不到一个采样窗口，先用「启动至今的均速」兜底，至少不是 0
        const since = Math.max(now - task._startT, 1);
        task.speed = (task.transferred / since) * 1000;
      }
    } else if (task.status !== 'running') {
      task.speed = 0;
    }
    const settled = isFinished(task);
    if (task.status === 'error' && task._touched && !task._partialCleanup) this._cleanupCanceledTasks([task]);
    // Chunk callbacks run per request; without this bound a folder of tiny files
    // floods the renderer with one IPC event per chunk per task.
    if (!settled && !(opts && opts.force) && task._lastSent && now - task._lastSent < PROGRESS_INTERVAL_MS) {
      return;
    }
    task._lastSent = now;
    const progress = {
      taskId: task.taskId,
      connId: task.connId,
      name: task.name,
      size: task.size,
      transferred: task.transferred,
      percent:
        task.size > 0
          ? Math.min(100, Math.round((task.transferred / task.size) * 100))
          : task.status === 'done'
            ? 100
            : 0,
      sizeText: formatSize(task.size),
      transferredText: formatSize(task.transferred),
      speed: task.speed || 0,
      speedText: task.status === 'running' ? formatSpeed(task.speed) : '—',
      direction: task.direction,
      sourcePath: task.sourcePath,
      targetPath: task.targetPath,
      status: task.status,
      error: task.error || '',
      errorCode: task.errorCode || '',
    };
    if (!task._removeAfterPlacement) {
      this.progressBatch.push(progress);
      if (this.progressBatch.length >= PROGRESS_BATCH_SIZE) this.flushProgress();
      else if (!this.progressTimer) this.progressTimer = setTimeout(() => this.flushProgress(), PROGRESS_BATCH_MS);
    }
    if (settled) {
      const onSettled = task._onSettled;
      task._onSettled = null;
      if (onSettled) {
        const status = task.status;
        const finishingLocal = task._openingLocal || task._localClose;
        if (finishingLocal) {
          finishingLocal.catch(() => {}).then(() => task._localClose).catch(() => {}).then(() => onSettled(status)).catch((error) => {
            this.log?.warn('sftp', 'transfer completion callback failed', { connId: task.connId, code: error.code });
          });
        } else onSettled(status);
      }
      const owner = this.conns.get(task.connId);
      if (task.status === 'done') {
        const elapsedMs = Math.max(1, now - (task._transferStartedAt || task._startT));
        this.log &&
          this.log.info('sftp', 'sftp transfer done', {
            connId: task.connId,
            direction: task.direction,
            sourcePath: task.sourcePath,
            targetPath: task.targetPath,
            size: task.size,
            elapsedMs,
            averageBytesPerSecond: Math.round(task.transferred * 1000 / elapsedMs),
            requestWindow: owner?.flow?.limit,
            minRequestRttMs: owner?.flow?.minRtt,
          });
      }
      if (owner) this.scheduler.freeSlot(owner, task);
      this._drainConn(task.connId);
      this._pruneLater(task);
    }
  }

  flushProgress() {
    clearTimeout(this.progressTimer);
    this.progressTimer = null;
    if (!this.progressBatch.length) return;
    const batch = this.progressBatch;
    this.progressBatch = [];
    this.send('sftp:progress', batch);
  }

  /** Finished tasks must not pile up: listTasks and the task Map are polled every second. */
  _pruneLater(task) {
    if (task._pruneTimer || task.status === 'canceled') return;
    task._pruneTimer = setTimeout(() => {
      task._pruneTimer = null;
      this._forgetTask(task);
    }, TASK_PRUNE_MS);
  }

  _forgetTask(task) {
    this.tasks.delete(task.taskId);
    this.scheduler.cancelPump(this.conns.get(task.connId), task);
    this.onForgetTask?.(task.taskId);
    const reported = this.reportedTasks.get(task.connId);
    if (!reported) return;
    reported.delete(task);
    if (!reported.size) this.reportedTasks.delete(task.connId);
  }

  _queueTask(c, task, begin) {
    task._begin = begin;
    c.xferQueue.add(task.taskId);
    this._drainConn(c.connId);
  }

  _drainConn(connId) {
    const c = this.conns.get(connId);
    if (!c || c.closing || c.canceling || c.changingPause) return;
    while (c.xferQueue.size && c.running.size < c.tune.activeLimit) {
      c.xferCursor ||= c.xferQueue.values();
      const { value: id } = c.xferCursor.next();
      c.xferQueue.delete(id);
      if (!c.xferQueue.size) c.xferCursor = null;
      const task = this.tasks.get(id);
      if (!task || task.paused || isFinished(task) || c.running.has(id)) continue;
      this.scheduler.takeSlot(c, task);
      task.status = 'running';
      this._progress(task, { force: true });
      if (task._started) {
        this.scheduler.resumePump(task);
        continue;
      }
      task._started = true;
      task._transferStartedAt = Date.now();
      try {
        task._begin();
      } catch (e) {
        task.status = 'error';
        task.error = (e && e.message) || String(e);
        this._progress(task, { force: true });
      }
    }
  }

  /** SSH_FX_NO_SUCH_FILE, or the generic FAILURE some servers return for a missing parent. */
  _isMissingEntry(err) {
    const code = err && err.code;
    if (code === 2 || code === 4) return true;
    return /no such file|failure/i.test(String((err && err.message) || ''));
  }

  ownedTasks(ownerId, ids) {
    const list = (Array.isArray(ids) ? ids : [ids]).filter((id) => typeof id === 'string' && id.length > 0);
    for (const id of list) {
      const task = this.tasks.get(id);
      if (!task) continue;
      const c = this._conn(task.connId);
      if (c.ownerId !== ownerId) throw Object.assign(new Error('SFTP session is not owned by this window'), { code: 'SFTP_OWNER' });
    }
    return list;
  }

  async openSession({ assetId, asset: suppliedAsset, ownerId, auth, verifyHostKey, promptKeyboard }) {
    const hit = suppliedAsset ? { asset: suppliedAsset } : this.store.findAsset(assetId);
    if (!hit) throw Object.assign(new Error('asset not found'), { code: 'SFTP_NO_ASSET' });
    const asset = hit.asset;
    let config;
    try {
      config = sessionConfig(asset);
    } catch (error) {
      this.log && this.log.error('sftp', 'sftp config unavailable', { assetId, code: error.code });
      throw error;
    }
    const connId = `sftp-${Date.now()}-${(++this._seq).toString(36)}`;
    const connect = () => createSshConnection({
      host: asset.host, port: config.port, username: auth.username, password: auth.password,
      privateKey: auth.privateKey, passphrase: auth.passphrase,
      advanced: config.advanced, verifyHostKey, promptKeyboard, log: this.log,
      readyTimeout: config.tune.readyTimeout,
    });
    const connection = connect();
    const rec = {
      connId,
      connection,
      ownerId,
      assetId,
      host: asset.host,
      port: config.port,
      tune: config.tune,
      closedError: null,
      dirs: new Set(), // remote directories this session already created
      xferQueue: new Set(), // task ids waiting for a transfer slot, in FIFO order
      running: new Set(), // task ids currently holding a transfer slot
    };
    this.pending.set(connId, rec);
    let rejectClosed;
    const closed = new Promise((_, reject) => { rejectClosed = reject; });
    closed.catch(() => {});
    const onClosed = (error) => {
      rec.closedError = rec.closedError || error || Object.assign(new Error('SFTP connection closed'), { code: 'SFTP_CLOSED' });
      rejectClosed(rec.closedError);
      if (!this.conns.has(connId) || rec.closing) return;
      // 面板此时还挂着「已连接」，只能靠这条状态把页签标记为已断开
      this.log &&
        this.log.warn('sftp', 'sftp connection lost', {
          assetId: rec.assetId,
          host: rec.host,
          port: rec.port,
          connId,
          code: rec.closedError.code || 'SFTP_CLOSED',
        });
      this.flushProgress();
      this.send('sftp:state', { type: 'disconnected', connId, code: rec.closedError.code || 'SFTP_CLOSED' });
      this.closeSession(connId);
    };
    connection.on('closed', onClosed);
    let timer;
    try {
      const client = await Promise.race([connection.ready, closed]);
      if (rec.closedError) throw rec.closedError;
      if (!this.pending.has(connId)) throw Object.assign(new Error('SFTP canceled'), { code: 'SFTP_CANCELED' });
      rec.client = client;
      const openChannel = (client, field) => new Promise((resolve, reject) => {
        client.sftp((error, sftp) => {
          if (rec.closedError || !this.pending.has(connId)) {
            sftp?.end();
            return reject(rec.closedError || Object.assign(new Error('SFTP canceled'), { code: 'SFTP_CANCELED' }));
          }
          if (error) return reject(error);
          rec[field] = sftp;
          sftp.on('error', onClosed);
          sftp.on('close', () => onClosed(Object.assign(new Error('SFTP channel closed'), { code: 'SFTP_CLOSED' })));
          resolve(sftp);
        });
      });
      const initialize = async () => {
        const sftp = await openChannel(client, 'sftp');
        if (rec.closedError || !this.pending.has(connId)) throw rec.closedError || Object.assign(new Error('SFTP canceled'), { code: 'SFTP_CANCELED' });
        // Separate SSH/TCP transports keep bulk bytes out of the directory request queue.
        rec.transferConnection = connect();
        rec.transferConnection.on('closed', onClosed);
        const transferClient = await rec.transferConnection.ready;
        if (rec.closedError || !this.pending.has(connId)) throw rec.closedError || Object.assign(new Error('SFTP canceled'), { code: 'SFTP_CANCELED' });
        await openChannel(transferClient, 'transferSftp');
        return new Promise((resolve) => sftp.realpath('.', (err, abs) => resolve(!err && abs ? String(abs) : '/')));
      };
      const home = await Promise.race([
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('SFTP initialization timed out'), { code: 'SFTP_TIMEOUT' })), config.tune.readyTimeout);
          initialize().then(resolve, reject);
        }),
        closed,
      ]);
      if (rec.closedError) throw rec.closedError;
      if (!this.pending.has(connId)) throw Object.assign(new Error('SFTP canceled'), { code: 'SFTP_CANCELED' });
      rec.windowsPaths = DRIVE_PATH.test(home) || (asset.icon === 'win' && ROOTED_DRIVE_PATH.test(home));
      this.pending.delete(connId);
      this.conns.set(connId, rec);
      this.log && this.log.info('sftp', 'sftp connected', {
        assetId, host: rec.host, port: rec.port, connId,
        separateTransferChannel: rec.transferSftp !== rec.sftp,
        separateTransferConnection: true,
        transferPacketBytes: XFER_PACKET_BYTES,
        initialTransferRequests: XFER_INITIAL_REQUESTS,
      });
      return { connId, host: rec.host, port: rec.port, home, windowsPaths: rec.windowsPaths };
    } catch (error) {
      this.pending.delete(connId);
      connection.close();
      rec.transferConnection?.close();
      this.log && this.log.error('sftp', 'sftp connect failed', { assetId, host: rec.host, port: rec.port, code: error.code || 'SFTP_ERROR' });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  _conn(connId) {
    const c = this.conns.get(connId);
    if (!c || c.closing) throw Object.assign(new Error('SFTP session not found'), { code: 'SFTP_NO_CONN' });
    return c;
  }

  _startTask(meta) {
    const internalId = `t-${Date.now()}-${(++this._seq).toString(36)}`;
    const taskId = meta.taskId ?? internalId;
    if (meta.taskId != null && (typeof taskId !== 'string'
      || !/^t-ui-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(taskId) || this.tasks.has(taskId))) {
      throw Object.assign(new Error('invalid or duplicate transfer ID'), { code: 'SFTP_TRANSFER' });
    }
    const task = {
      taskId,
      partName: `.novo-${randomUUID()}.part`,
      overwrite: meta.overwrite !== false,
      name: meta.name,
      size: meta.size || 0,
      transferred: 0,
      direction: meta.direction,
      sourcePath: meta.sourcePath,
      targetPath: meta.targetPath,
      status: 'queued',
      paused: false,
      flight: XFER_MIN_FLIGHT,
      error: '',
      errorCode: '',
      rs: null,
      ws: null,
      connId: meta.connId,
      // 本次写出的 .part 路径：传输全程只碰它，成功才改名成 targetPath
      partPath: '',
      // .part 是否已被本次传输打开：没打开过就没有残留可清，取消时不能去动 targetPath
      _touched: false,
    };
    this.tasks.set(taskId, task);
    this.onTask?.(task);
    this.log &&
      this.log.info('sftp', 'sftp transfer start', {
        connId: meta.connId,
        direction: meta.direction,
        sourcePath: meta.sourcePath,
        targetPath: meta.targetPath,
        size: task.size,
      });
    this._progress(task);
    return task;
  }

  upload({ connId, localPath, remotePath, taskId, overwrite, onSettled }) {
    let c;
    try {
      c = this._conn(connId);
    } catch (e) {
      return Promise.reject(e);
    }
    let size = 0;
    try {
      const st = fs.statSync(localPath);
      if (st.isDirectory()) {
        return Promise.reject(
          Object.assign(
            new Error('path is a directory; use folder transfer'),
            { code: 'EISDIR' }
          )
        );
      }
      size = st.size;
    } catch (e) {
      return Promise.reject(
        Object.assign(new Error('cannot read local file: ' + `${e.code || ''} ${e.message}`.trim()), {
          code: 'LOCAL_READ',
        })
      );
    }
    const task = this._startTask({
      taskId,
      overwrite,
      name: path.basename(localPath),
      size,
      direction: 'upload',
      sourcePath: localPath,
      targetPath: remotePath,
      connId,
    });
    task._onSettled = onSettled;
    this._queueTask(c, task, () => runUpload(c, task, this.transfer));
    return Promise.resolve({ taskId: task.taskId, status: task.status });
  }

  download({ connId, remotePath, localPath, taskId, overwrite }) {
    let c;
    try {
      c = this._conn(connId);
    } catch (e) {
      return Promise.reject(e);
    }
    const task = this._startTask({
      taskId,
      overwrite,
      name: path.basename(remotePath),
      size: 0,
      direction: 'download',
      sourcePath: remotePath,
      targetPath: localPath,
      connId,
    });
    this._queueTask(c, task, () => runDownload(c, task, this.transfer));
    // 排队中的下载也要如实回给渲染端，否则页面只能自己猜一个 running
    return Promise.resolve({ taskId: task.taskId, status: task.status });
  }

  pauseTask(taskId, pause) {
    const task = this.tasks.get(taskId);
    if (!task || task._placement || isFinished(task)) return { ok: false };
    if (task.paused === pause) return { ok: true, status: task.status };
    const c = this.conns.get(task.connId);
    if (pause) {
      task.paused = true;
      task.status = 'paused';
      task.speed = 0;
      if (c) {
        this.scheduler.freeSlot(c, task);
        c.xferQueue.delete(taskId);
        this._drainConn(task.connId);
      }
    } else {
      task.paused = false;
      task.status = 'queued';
      if (c) {
        this.scheduler.freeSlot(c, task);
        c.xferQueue.add(taskId);
        this._drainConn(task.connId);
      } else {
        // Session is gone; nothing will schedule it, so hand the pump back directly
        task.status = 'running';
        this.scheduler.resumePump(task);
      }
    }
    this._progress(task, { force: true });
    return { ok: true, status: task.status };
  }

  pauseTasks(ids, pause) {
    let changed = 0;
    const list = Array.isArray(ids) ? ids : [];
    const conns = new Set(list.map((id) => this.conns.get(this.tasks.get(id)?.connId)).filter(Boolean));
    for (const conn of conns) conn.changingPause = true;
    try {
      list.forEach((id) => {
        if (this.pauseTask(id, pause).ok) changed += 1;
      });
    } finally {
      for (const conn of conns) {
        conn.changingPause = false;
        this._drainConn(conn.connId);
      }
    }
    this.log &&
      this.log.info('sftp', pause ? 'sftp pause batch' : 'sftp resume batch', { changed, requested: list.length });
    return { ok: true, changed };
  }

  /** 渲染端删任务时要连带清理半截目标文件，所以删除动作也由主进程统一发起（归属在 IPC 入口校验）。 */
  async markCanceled(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: true, cleaned: false };
    const { cleaned, cleanupFailed, finalizing } = await this._removeTasks([task]);
    return { ok: true, cleaned: cleaned > 0, cleanupFailed, finalizing };
  }

  /**
   * 会话开始回收：先标 closing 挡住新操作与新传输，取消全部任务并删掉半截远端文件；
   * 通道要留到这一步做完才关，否则 unlink 无处可发。
   */
  beginSessionClose(connId) {
    const c = this.conns.get(connId);
    if (!c) return Promise.resolve(false);
    if (c.closeCleanup) return c.closeCleanup;
    c.closing = true;
    this.onClose?.(connId);
    c.xferQueue.clear();
    c.xferCursor = null;
    const tasks = [...this.tasks.values()].filter((task) => task.connId === connId);
    this.log &&
      this.log.info('sftp', 'sftp closed', { assetId: c.assetId, host: c.host, port: c.port, connId });
    c.closeCleanup = Promise.all([
      ...(c.cancelCleanups || []),
      this._removeTasks(tasks),
    ]).then(() => true);
    return c.closeCleanup;
  }

  finishSessionClose(connId) {
    const c = this.conns.get(connId);
    this.conns.delete(connId);
    if (c) {
      c.connection.close();
      c.transferConnection?.close();
    }
  }

  /** Shared cancel path for one id or a whole folder subtree. */
  _markCanceled(task) {
    const needsCleanup = task.status !== 'done' && (task._touched || task._openingPart);
    task.status = 'canceled';
    task.paused = false;
    const c = this.conns.get(task.connId);
    this.scheduler.cancelPump(c, task);
    c?.xferQueue.delete(task.taskId);
    // release file handles before delete (Windows cannot unlink while fd is open)
    try {
      if (typeof task._release === 'function') task._release();
    } catch (_) {}
    if (task._pruneTimer) {
      clearTimeout(task._pruneTimer);
      task._pruneTimer = null;
    }
    this._progress(task);
    this.log &&
      this.log.info('sftp', 'sftp transfer canceled', {
        connId: task.connId,
        direction: task.direction,
        sourcePath: task.sourcePath,
        targetPath: task.targetPath,
      });
    return needsCleanup;
  }

  /** Cancel a batch without serializing each partial-target cleanup (they sleep and hit the network). */
  async cancelTasks(ids) {
    const list = [...new Set(Array.isArray(ids) ? ids : [])]
      .map((id) => this.tasks.get(id))
      .filter(Boolean);
    const result = await this._removeTasks(list);
    this.log && this.log.info('sftp', 'sftp cancel batch', result);
    return { ok: true, ...result };
  }

  async _removeTasks(tasks) {
    const needClean = [];
    const finalizing = [];
    const conns = new Set(tasks.map(({ connId }) => this.conns.get(connId)).filter(Boolean));
    for (const conn of conns) conn.canceling = true;
    try {
      for (const task of tasks) {
        if (task._placement || task._removeAfterPlacement) {
          task._removeAfterPlacement ??= task._placement.then(async (committed) => {
            clearTimeout(task._pruneTimer);
            const results = committed ? [] : await this._cleanupCanceledTasks([task]);
            this._forgetTask(task);
            return results;
          });
          finalizing.push(task._removeAfterPlacement);
          continue;
        }
        if (this._markCanceled(task)) needClean.push(task);
        this._forgetTask(task);
      }
    } finally {
      for (const conn of conns) {
        conn.canceling = false;
        this._drainConn(conn.connId);
      }
    }
    const [afterPlacement, direct] = await Promise.all([
      Promise.all(finalizing),
      this._cleanupCanceledTasks(needClean),
    ]);
    const results = direct.concat(afterPlacement.flat());
    return {
      canceled: tasks.length - finalizing.length,
      cleaned: results.filter((removed) => removed === true).length,
      cleanupFailed: results.filter((removed) => removed === false).length,
      finalizing: finalizing.length,
    };
  }

  _cleanupCanceledTasks(tasks) {
    const conns = new Set(tasks.map((task) => this.conns.get(task.connId)).filter(Boolean));
    const cleanup = this._runPool(tasks.map((task) => () => {
      task._partialCleanup ??= this.cleanupPartialTarget(task).then((removed) => {
        if (removed === false) task._partialCleanup = null;
        return removed;
      });
      return task._partialCleanup;
    }), CLEANUP_POOL);
    for (const c of conns) {
      c.cancelCleanups ??= new Set();
      c.cancelCleanups.add(cleanup);
    }
    return cleanup.finally(() => {
      for (const c of conns) c.cancelCleanups.delete(cleanup);
    });
  }

  async _runPool(fns, limit) {
    let next = 0;
    const results = [];
    const worker = async () => {
      while (next < fns.length) {
        const fn = fns[next++];
        try {
          results.push(await fn());
        } catch (error) {
          results.push(false);
          this.log?.warn('sftp', 'partial file cleanup failed', { code: error.code, message: error.message });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, fns.length) }, worker));
    return results;
  }

  /** Close fds first (Windows lock), then delete the leftover .part file — never the target */
  async cleanupPartialTarget(task) {
    if (!task) return;
    // 取消可能先于远端 OPEN 的回调，此时句柄和 .part 文件要等该回调才能清理。
    if (task._openingPart) await task._openingPart.catch(() => {});
    try {
      if (typeof task._release === 'function') task._release();
    } catch (_) {}
    if (task._localClose) await task._localClose.catch(() => {});
    // 没打开过 .part（还在排队、重连等握手阶段）就没有残留可清；去删 targetPath 会毁掉覆盖前已存在的文件
    if (!task._touched || !task.partPath) return;
    const p = task.partPath;
    // give Windows a moment to drop the handle lock
    await new Promise((r) => setTimeout(r, 40));
    if (task.direction === 'download') {
      for (let i = 0; i < 6; i++) {
        try {
          await fs.promises.unlink(p);
          this.log && this.log.info('sftp', 'removed partial local file', { path: p });
          return true;
        } catch (e) {
          if (e.code === 'ENOENT') return true;
          try {
            if (typeof task._release === 'function') task._release();
          } catch (_) {}
          await new Promise((r) => setTimeout(r, 60 * (i + 1)));
        }
      }
      this.log && this.log.warn('sftp', 'could not delete partial local file', { path: p });
      return false;
    }

    const c = this.conns.get(task.connId);
    if (!c?.sftp) {
      this.log?.warn('sftp', 'remote partial file cleanup lost its connection', { connId: task.connId, path: p });
      return false;
    }
    return new Promise((resolve) => {
      const finish = (err) => {
        if (err?.code === 2 || err?.code === 'ENOENT') return resolve(true);
        if (err) {
          this.log?.warn('sftp', 'unlink remote partial failed', {
            host: c.host, port: c.port, path: p, code: err.code, message: err.message,
          });
        } else {
          this.log?.info('sftp', 'removed partial remote file', { host: c.host, path: p });
        }
        resolve(!err);
      };
      try {
        c.sftp.unlink(p, finish);
      } catch (err) {
        finish(err);
      }
    });
  }

  /** Polled every second by each SFTP session, so only live tasks of that connection are
   *  reported; a queued task's row already exists in the tree and gets its running transition
   *  through the progress event. */
  listTasks(connId, finishedOnly = false) {
    const reported = this.reportedTasks.get(connId);
    if (!reported) return [];
    const live = [...reported].filter((task) => finishedOnly ? isFinished(task) : task.status !== 'queued');
    return live.map((task) => ({
      taskId: task.taskId,
      name: task.name,
      size: task.size,
      transferred: task.transferred,
      percent:
        task.size > 0
          ? Math.min(100, Math.round((task.transferred / task.size) * 100))
          : task.status === 'done'
            ? 100
            : 0,
      sizeText: formatSize(task.size),
      transferredText: formatSize(task.transferred),
      speed: task.speed || 0,
      speedText: task.status === 'running' ? formatSpeed(task.speed) : '—',
      direction: task.direction,
      sourcePath: task.sourcePath,
      targetPath: task.targetPath,
      status: task.status,
      error: task.error || '',
      errorCode: task.errorCode || '',
    }));
  }

  closeSession(connId) {
    return this.beginSessionClose(connId).then(() => {
      this.finishSessionClose(connId);
      return { ok: true };
    });
  }

  closeOwner(ownerId) {
    for (const [id, rec] of this.pending) {
      if (rec.ownerId !== ownerId) continue;
      this.pending.delete(id);
      rec.closedError ||= Object.assign(new Error('SFTP canceled'), { code: 'SFTP_CANCELED' });
      rec.connection.close();
      rec.transferConnection?.close();
    }
    const owned = [...this.conns.entries()].filter(([, rec]) => rec.ownerId === ownerId).map(([id]) => id);
    return Promise.all(owned.map((id) => this.beginSessionClose(id))).then(() => {
      owned.forEach((id) => this.finishSessionClose(id));
    });
  }

  destroyAll() {
    for (const rec of this.pending.values()) {
      rec.closedError ||= Object.assign(new Error('SFTP canceled'), { code: 'SFTP_CANCELED' });
      rec.connection.close();
      rec.transferConnection?.close();
    }
    this.pending.clear();
    const ids = [...this.conns.keys()];
    return Promise.all(ids.map((id) => this.beginSessionClose(id))).then(() => {
      ids.forEach((id) => this.finishSessionClose(id));
      this.flushProgress();
    });
  }
}

module.exports = { SftpManager };
