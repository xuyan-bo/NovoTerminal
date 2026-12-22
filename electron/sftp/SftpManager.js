const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('node:crypto');
const { createSshConnection } = require('@/electron/ssh/connection');

const DRIVE_PATH = /^[A-Za-z]:(?:\/|$)/;
const ROOTED_DRIVE_PATH = /^\/[A-Za-z]:(?:\/|$)/;

function remoteServerPath(value, c) {
  return c.windowsPaths && ROOTED_DRIVE_PATH.test(value) ? value.slice(1) : value;
}

function formatSize(n) {
  const num = Number(n) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / 1024 / 1024).toFixed(1)} MB`;
  return `${(num / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatSpeed(bps) {
  const n = Number(bps) || 0;
  if (n <= 0) return '—';
  return `${formatSize(n)}/s`;
}

/** Remote paths are POSIX-style; Windows servers still accept forward slashes under a drive root. */
function joinRemotePath(dir, name) {
  if (!dir) return '/' + name;
  return dir.endsWith('/') ? dir + name : dir + '/' + name;
}

/** Chunk requests one SFTP channel may have outstanding; running transfers share this budget. */
const XFER_REQUEST_BUDGET = 64;
/** Deepest pipeline a single transfer may use, however much of the budget is free. */
const XFER_MAX_FLIGHT = 64;
/** Floor per active transfer so no file starves when many run at once. */
const XFER_MIN_FLIGHT = 4;
/** File-level cap implied by the budget: the smallest share still admits this many transfers. */
const XFER_ACTIVE_LIMIT = Math.floor(XFER_REQUEST_BUDGET / XFER_MIN_FLIGHT);
/** Upload/download block size when the asset leaves it unset. */
const XFER_CHUNK_BYTES = 64 * 1024;
const XFER_PACKET_BYTES = 32 * 1024;
const XFER_INITIAL_REQUESTS = 4;
/** Handshake + subsystem timeout when the asset leaves it unset. */
const XFER_READY_TIMEOUT_MS = 20000;
/** Terminal tasks are dropped this long after the renderer received their final event. */
const TASK_PRUNE_MS = 5000;
/** Minimum gap between two progress broadcasts of the same running task. 大量小文件并发时，
 *  中间百分比刷新过密会让渲染端反复触发表格重渲染；完成/失败等终态事件不受此节流。 */
const PROGRESS_INTERVAL_MS = 500;
const PROGRESS_BATCH_MS = 16;
const PROGRESS_BATCH_SIZE = 128;
/** Window for sampling a transfer's instantaneous speed; short enough for small files. */
const SPEED_SAMPLE_MS = 200;
/** Upper bound of the per-connection "remote directory exists" cache. */
const DIR_CACHE_MAX = 20000;
/** Concurrent partial-target cleanups while cancelling a folder subtree. */
const CLEANUP_POOL = 16;
/** Ceiling for a head read, so a caller asking for megabytes still costs one small round trip. */
const HEAD_MAX_BYTES = 64 * 1024;
/** A directory read must answer within this, or the panel spins forever on a wedged remote mount. */
const LIST_TIMEOUT_MS = 20000;
const LOCAL_STAT_CONCURRENCY = 16;

function tunedInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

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
    const settled = this._isFinished(task);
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
      if (owner) this._freeSlot(owner, task);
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
    this.conns.get(task.connId)?.flow?.waiting.delete(task.taskId);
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
      if (!task || task.paused || this._isFinished(task) || c.running.has(id)) continue;
      this._takeSlot(c, task);
      task.status = 'running';
      this._progress(task, { force: true });
      if (task._started) {
        this._resumePump(task);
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

  _takeSlot(c, task) {
    c.running.add(task.taskId);
    this._shareBudget(c);
  }

  _freeSlot(c, task) {
    if (!c.running.delete(task.taskId)) return;
    c.flow?.waiting.delete(task.taskId);
    this._wakeTransferRequests(c);
    this._shareBudget(c);
  }

  /** Split the channel's request budget over the running transfers. */
  _shareBudget(c) {
    const share = c.running.size
      ? Math.max(XFER_MIN_FLIGHT, Math.min(XFER_MAX_FLIGHT, Math.floor(XFER_REQUEST_BUDGET / c.running.size)))
      : XFER_MAX_FLIGHT;
    c.running.forEach((id) => {
      const task = this.tasks.get(id);
      if (task) task.flight = share;
    });
  }

  _resumePump(task) {
    const resume = task._resume;
    task._resume = null;
    if (typeof resume === 'function') this._schedulePump(task, resume);
  }

  _schedulePump(task, pump) {
    if (task._pumpScheduled) return;
    task._pumpScheduled = setImmediate(() => {
      task._pumpScheduled = null;
      if (this.tasks.has(task.taskId)) pump();
    });
  }

  _takeTransferRequest(c, task, pump, bytes = XFER_PACKET_BYTES) {
    const flow = c.flow ||= { limit: XFER_INITIAL_REQUESTS, active: 0, activeBytes: 0, minRtt: Infinity, adjustedAt: 0, waiting: new Map() };
    const firstWaiting = flow.waiting.keys().next().value;
    if ((firstWaiting && firstWaiting !== task.taskId)
      || flow.active >= XFER_REQUEST_BUDGET || flow.activeBytes + bytes > flow.limit * XFER_PACKET_BYTES) {
      task._resume = pump;
      flow.waiting.set(task.taskId, { task, pump });
      return null;
    }
    flow.waiting.delete(task.taskId);
    if (task._resume === pump) task._resume = null;
    flow.active++;
    flow.activeBytes += bytes;
    let sentAt;
    let released = false;
    return {
      start: () => { sentAt = Date.now(); },
      finish: (success) => {
        if (released) return;
        released = true;
        const full = flow.activeBytes >= flow.limit * XFER_PACKET_BYTES || flow.waiting.size > 0;
        flow.active--;
        flow.activeBytes -= bytes;
        if (success && sentAt != null && !this._isFinished(task)) {
          const now = Date.now();
          const rtt = Math.max(1, now - sentAt);
          flow.minRtt = Math.min(flow.minRtt, rtt);
          // Delay feedback grows the pipeline on fast paths without filling a slow tunnel's queue.
          if (full && now - flow.adjustedAt >= Math.max(50, flow.minRtt)) {
            const queued = flow.limit * (1 - flow.minRtt / rtt);
            if (queued > 1.5) flow.limit = Math.max(1, flow.limit - 1);
            else if (queued < 0.5) flow.limit = Math.min(XFER_REQUEST_BUDGET, flow.limit + 1);
            flow.adjustedAt = now;
          }
        }
        this._wakeTransferRequests(c);
      },
    };
  }

  _wakeTransferRequests(c) {
    for (const { task, pump } of c.flow?.waiting.values() || []) this._schedulePump(task, pump);
  }

  /** SSH_FX_NO_SUCH_FILE, or the generic FAILURE some servers return for a missing parent. */
  _isMissingEntry(err) {
    const code = err && err.code;
    if (code === 2 || code === 4) return true;
    return /no such file|failure/i.test(String((err && err.message) || ''));
  }

  /**
   * SFTP 的端口与传输参数取资产自己的 sftp 行；跳板机与主机密钥策略沿用同一资产的 ssh 行，
   * 因此只有 SSH 配置的资产（从终端进入 SFTP）也能连接，此时用 SFTP 默认传输参数。
   * 认证走 sftp 行自己的凭证配置（未自定义即主凭证），由 openSession 经 store 解析。
   */
  _sessionConfig(asset) {
    const methods = asset.methods || {};
    const sftp = methods.sftp || null;
    const ssh = methods.ssh || null;
    if (!sftp && !ssh) {
      throw Object.assign(new Error('SFTP or SSH method not configured'), { code: 'SFTP_DISABLED' });
    }
    const advanced = { ...((ssh && ssh.advanced) || {}), ...((sftp && sftp.advanced) || {}) };
    const port = Number((sftp && sftp.port) || (ssh && ssh.port)) || 22;
    return {
      advanced,
      port,
      tune: {
        activeLimit: tunedInt(advanced.concurrentTransfers, 1, XFER_ACTIVE_LIMIT, XFER_ACTIVE_LIMIT),
        chunkBytes: tunedInt(advanced.chunkSize, 32, 1024, XFER_CHUNK_BYTES / 1024) * 1024,
        readyTimeout: tunedInt(advanced.connectTimeout, 5, 300, XFER_READY_TIMEOUT_MS / 1000) * 1000,
      },
    };
  }

  /** 控制面板页签与窗口标题用的只读视图；端口解析与 openSession 共用同一实现。 */
  sessionMeta(asset) {
    const { port } = this._sessionConfig(asset);
    return { assetId: asset.id, host: asset.host || '', port, name: asset.name || '' };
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
      config = this._sessionConfig(asset);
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

  /** ssh2 的数值状态码对界面没有意义：统一换成 SFTP_* 错误码，原始信息只进日志。 */
  _remoteError(kind, err, logMessage, meta) {
    const error = Object.assign(new Error((err && err.message) || kind), {
      code: `SFTP_${kind}`,
      detail: err && err.code !== undefined ? String(err.code) : '',
    });
    this.log &&
      this.log.error('sftp', logMessage, { ...meta, code: err && err.code, message: error.detail || error.message });
    return error;
  }

  list(connId, remotePath) {
    const started = Date.now();
    return new Promise((resolve, reject) => {
      let c;
      try {
        c = this._conn(connId);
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
      const failed = (err) => this._remoteError('LIST', err, 'sftp list failed', {
        ...meta, ms: Date.now() - started,
      });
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

  /**
   * 本地目录改用异步 IO：原来逐项 statSync 会在主进程事件循环上阻塞，
   * 大目录（尤其是被实时扫描的盘符）会把同一条循环里的 SSH/SFTP 收包一起卡住。
   */
  async localList(localPath) {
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
          let size = 0;
          let mtime = '';
          let mtimeMs = 0;
          try {
            const st = await fs.promises.stat(path.join(dir, entry.name));
            size = st.size;
            mtime = st.mtime.toLocaleString();
            mtimeMs = st.mtimeMs || 0;
          } catch (_) {}
          const isDir = entry.isDirectory();
          items[index] = { name: entry.name, isDir, size, sizeText: isDir ? '—' : formatSize(size), mtime, mtimeMs };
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
      throw Object.assign(new Error('local list failed'), { code: 'LOCAL_LIST' });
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

  mkdir(connId, remotePath) {
    const c = this._conn(connId);
    return new Promise((resolve, reject) => {
      c.sftp.mkdir(remotePath, (err) => {
        if (err) reject(this._remoteError('MKDIR', err, 'sftp mkdir failed', { connId, host: c.host, port: c.port, path: remotePath }));
        else {
          this._rememberDir(c, remotePath);
          resolve({ ok: true });
        }
      });
    });
  }

  /** 新建空文件：同名目标已存在时直接失败，绝不截断已有内容。 */
  createFile(connId, remotePath) {
    const c = this._conn(connId);
    const meta = { connId, host: c.host, port: c.port, path: remotePath };
    return new Promise((resolve, reject) => {
      c.sftp.stat(remotePath, (err) => {
        if (!err) {
          this.log?.warn('sftp', 'sftp create file target exists', meta);
          return reject(Object.assign(new Error('target already exists'), { code: 'SFTP_EXISTS' }));
        }
        if (err.code !== 2 && err.code !== 'ENOENT') {
          return reject(this._remoteError('CREATE', err, 'sftp create file stat failed', meta));
        }
        c.sftp.open(remotePath, 'wx', (openErr, handle) => {
          if (openErr) {
            return reject(this._remoteError('CREATE', openErr, 'sftp create file failed', meta));
          }
          c.sftp.close(handle, (closeErr) => {
            if (closeErr) return reject(this._remoteError('CREATE', closeErr, 'sftp create file close failed', meta));
            this.log?.info('sftp', 'sftp file created', meta);
            resolve({ ok: true });
          });
        });
      });
    });
  }

  /** 改远端权限：mode 由 IPC 入口收敛成 0~07777 的整数，具体位的含义交给服务器。 */
  chmod(connId, remotePath, mode) {
    const c = this._conn(connId);
    return new Promise((resolve, reject) => {
      c.sftp.chmod(remotePath, mode, (err) => {
        if (err) {
          return reject(
            this._remoteError('CHMOD', err, 'sftp chmod failed', {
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
    const c = this._conn(connId);
    const dir = remoteServerPath(remoteDir, c);
    if (c.dirs.has(dir)) {
      const target = await this.stat(connId, dir);
      if (target.exists && target.isDir) return { ok: true };
      c.dirs.clear();
    }
    await this._mkdirp(c, dir);
    return { ok: true };
  }

  async _mkdirp(c, remoteDir) {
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
        if (!exists) throw this._remoteError('MKDIR', mkdirError, 'sftp mkdir failed', meta);
      }
      this._rememberDir(c, dir);
    }
    this._rememberDir(c, remoteDir);
  }

  rename(connId, oldPath, newPath) {
    const c = this._conn(connId);
    return new Promise((resolve, reject) => {
      c.sftp.rename(oldPath, newPath, (err) => {
        if (err) reject(this._remoteError('RENAME', err, 'sftp rename failed', { connId, host: c.host, port: c.port }));
        else {
          c.dirs.clear();
          resolve({ ok: true });
        }
      });
    });
  }

  unlink(connId, remotePath, isDir) {
    const c = this._conn(connId);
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
        if (err) reject(this._remoteError('UNLINK', err, 'sftp delete entry failed', { host: c.host, port: c.port, path: p }));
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
        if (err) reject(this._remoteError('UNLINK', err, 'sftp lstat failed', { host: c.host, port: c.port, path: p }));
        else resolve(st && st.isDirectory ? st.isDirectory() : false);
      });
    });
  }

  /** Delete a directory and its contents depth-first; a plain rmdir on a non-empty folder always fails. */
  async _removeDir(c, dir) {
    const entries = await new Promise((resolve, reject) => {
      c.sftp.readdir(dir, (err, list) => {
        if (err) reject(this._remoteError('UNLINK', err, 'sftp delete readdir failed', { host: c.host, port: c.port, path: dir }));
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

  localUnlink(p, isDir) {
    if (isDir) fs.rmSync(p, { recursive: true, force: true });
    else fs.unlinkSync(p);
    return { ok: true };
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

  stat(connId, remotePath) {
    return new Promise((resolve, reject) => {
      const c = this._conn(connId);
      c.sftp.stat(remotePath, (err, st) => {
        if (err?.code === 2 || err?.code === 'ENOENT') return resolve({ exists: false });
        if (err || !st) {
          return reject(this._remoteError('STAT', err, 'sftp stat failed', {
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
        c = this._conn(connId);
      } catch (e) {
        return reject(e);
      }
      const length = Math.floor(Math.max(0, Math.min(Number(bytes) || 0, HEAD_MAX_BYTES)));
      const fail = (err) =>
        reject(this._remoteError('READ', err, 'sftp read head failed', { connId, host: c.host, port: c.port }));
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
      c = this._conn(connId);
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
            this._remoteError('READ', err, 'sftp fetch to local failed', {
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
    this._queueTask(c, task, () => this._runUpload(c, task));
    return Promise.resolve({ taskId: task.taskId, status: task.status });
  }

  _runUpload(c, task) {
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
      this.log &&
        this.log.error('sftp', 'sftp transfer failed', {
          connId: task.connId,
          direction: task.direction,
          sourcePath: task.sourcePath,
          code: task.errorCode,
          message: task.error,
        });
      release();
      this._progress(task);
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
        const request = this._takeTransferRequest(c, task, pump, n);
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
            this._progress(task);
            if (queued >= size && inFlight === 0) pump();
            else this._schedulePump(task, pump);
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
            this._placeRemotePart(c, task, () => {
              if (task.status === 'canceled' || task.status === 'error') return;
              task.status = 'done';
              task.speed = 0;
              this._progress(task);
            }, fail);
          });
        };
        if (task.overwrite) this._preserveRemotePermissions(c, task, handle, closePart);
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
      await this._mkdirp(c, remoteParent);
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
        if (task.status !== 'canceled' && !retried && this._isMissingEntry(err)) {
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
    this._queueTask(c, task, () => this._runDownload(c, task));
    // 排队中的下载也要如实回给渲染端，否则页面只能自己猜一个 running
    return Promise.resolve({ taskId: task.taskId, status: task.status });
  }

  _runDownload(c, task) {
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
        this._progress(task);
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
        this.log &&
          this.log.error('sftp', 'sftp transfer failed', {
            connId: task.connId,
            direction: task.direction,
            sourcePath: task.sourcePath,
            code: task.errorCode,
            message: task.error,
          });
        release();
        this._progress(task);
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
              this._schedulePump(task, pump);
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
              this._progress(task);
            }
            inFlight--;
            if (!knownSize) {
              queued = start + length;
              eof = !br;
            }
            this._schedulePump(task, pump);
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
            const request = this._takeTransferRequest(c, task, pump, Math.min(XFER_PACKET_BYTES, next.buffer.length - next.offset));
            if (!request) break;
            const { buffer, start, offset } = shortReads.pop();
            inFlight++;
            readRange(buffer, start, offset, pump, request);
          }
          // 大小未知时按实际收到的字节推进，避免短读在并行区间之间留下空洞。
          while (!eof && (knownSize ? inFlight < task.flight && queued < task.size : inFlight === 0)) {
            const want = knownSize ? Math.min(CHUNK, task.size - queued) : CHUNK;
            const request = this._takeTransferRequest(c, task, pump, Math.min(want, XFER_PACKET_BYTES));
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
              this._placeLocalPart(task, () => {
                // 改名之前也可能被取消：行已经摘掉就不要把它报成完成
                if (task.status === 'canceled' || task.status === 'error') return;
                task.status = 'done';
                task.speed = 0;
                this._progress(task);
              }, fail);
            });
          }
        };
        pump();
      });
    });
  }

  pauseTask(taskId, pause) {
    const task = this.tasks.get(taskId);
    if (!task || task._placement || this._isFinished(task)) return { ok: false };
    if (task.paused === pause) return { ok: true, status: task.status };
    const c = this.conns.get(task.connId);
    if (pause) {
      task.paused = true;
      task.status = 'paused';
      task.speed = 0;
      if (c) {
        this._freeSlot(c, task);
        c.xferQueue.delete(taskId);
        this._drainConn(task.connId);
      }
    } else {
      task.paused = false;
      task.status = 'queued';
      if (c) {
        this._freeSlot(c, task);
        c.xferQueue.add(taskId);
        this._drainConn(task.connId);
      } else {
        // Session is gone; nothing will schedule it, so hand the pump back directly
        task.status = 'running';
        this._resumePump(task);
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

  _isFinished(task) {
    return !task || task.status === 'done' || task.status === 'error' || task.status === 'canceled';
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
    task._resume = null;
    clearImmediate(task._pumpScheduled);
    task._pumpScheduled = null;
    const c = this.conns.get(task.connId);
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

  _preserveRemotePermissions(c, task, handle, done) {
    const meta = { connId: c.connId, host: c.host, port: c.port, path: task.targetPath };
    c.sftp.lstat(task.targetPath, (error, attrs) => {
      if (task.status === 'canceled') return;
      if (error?.code === 2 || error?.code === 'ENOENT') return done();
      if (error) return done(this._remoteError('STAT', error, 'sftp overwrite stat failed', meta));
      if (!attrs?.isFile?.() || !Number.isInteger(attrs.mode)) return done();
      // Set the access bits on the open part after writing so the server umask cannot trim them.
      c.transferSftp.fchmod(handle, attrs.mode & 0o777, (err) => {
        if (err) return done(this._remoteError('CHMOD', err, 'sftp overwrite permissions failed', meta));
        done();
      });
    });
  }

  /** 覆盖只使用服务器支持的原子改名。标准改名失败时保留原文件和 .part。 */
  _placeRemotePart(c, task, onDone, onError) {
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

  async _placeLocalPart(task, onDone, onError) {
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
  listTasks(connId) {
    const live = [...(this.reportedTasks.get(connId) || [])].filter((task) => task.status !== 'queued');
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
