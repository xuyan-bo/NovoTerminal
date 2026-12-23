const { Worker } = require('node:worker_threads');
const { SftpManager } = require('@/electron/sftp/SftpManager');

const SFTP_WORKER_METHODS = [
  'list', 'stat', 'readHead', 'fetchToLocal', 'localExists', 'localList', 'drives',
  'mkdir', 'mkdirp', 'rename', 'unlink', 'chmod', 'localMkdir', 'createFile',
  'localCreateFile', 'localRename', 'localUnlink', 'download', 'pauseTask',
  'markCanceled', 'pauseTasks', 'cancelTasks', 'listTasks', 'ownedTasks',
];

function workerError(error) {
  return Object.assign(new Error(error.message || 'SFTP worker failed'), { code: error.code || 'SFTP_WORKER', detail: error.detail });
}

class SftpWorkerClient {
  constructor({ store, send, log, onClose }) {
    this.store = store;
    this.send = send;
    this.log = log;
    this.onClose = onClose;
    this.conns = new Map();
    this.tasks = new Map();
    this.requests = new Map();
    this.authContexts = new Map();
    this.settlers = new Map();
    this.challenges = new Map();
    this.seq = 0;
    this.worker = null;
    this.stopping = false;
  }

  sessionMeta(asset) {
    // The config resolver is pure and shared with the worker's session implementation.
    const { port } = SftpManager.prototype._sessionConfig(asset);
    return { assetId: asset.id, host: asset.host || '', port, name: asset.name || '' };
  }

  _startWorker() {
    if (this.worker) return this.worker;
    const worker = new Worker(require.resolve('@/electron/sftp/SftpWorker'), { execArgv: [] });
    this.worker = worker;
    worker.on('message', (message) => this._message(worker, message));
    worker.on('error', (error) => this._failed(worker, error));
    worker.on('exit', (code) => this._failed(worker, workerError({ message: `SFTP worker exited (${code})` })));
    this.log?.info('sftp', 'sftp worker started');
    return worker;
  }

  _request(method, args, context) {
    if (this.stopping) return Promise.reject(workerError({ message: 'SFTP worker is shutting down', code: 'SFTP_CANCELED' }));
    let worker;
    try { worker = this._startWorker(); } catch (error) { return Promise.reject(error); }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.requests.set(id, { resolve, reject, ...context });
      if (context?.verifyHostKey) this.authContexts.set(id, context);
      if (context?.onSettled) this.settlers.set(id, context.onSettled);
      try { worker.postMessage({ type: 'request', id, method, args }); } catch (error) {
        this.requests.delete(id);
        this.authContexts.delete(id);
        this.settlers.delete(id);
        reject(error);
      }
    });
  }

  _message(worker, message) {
    if (this.worker !== worker) return;
    const { type, id } = message;
    if (type === 'response') {
      const rec = this.requests.get(id);
      if (!rec) return;
      this.requests.delete(id);
      if (message.error) {
        this.authContexts.delete(id);
        this.settlers.delete(id);
        rec.reject(workerError(message.error));
      } else rec.resolve(message.value);
    } else if (type === 'log') {
      this.log?.[message.level]?.(message.source, message.message, message.meta);
    } else if (type === 'event') {
      if (message.channel === 'sftp:progress') {
        for (const progress of message.payload) {
          const task = this.tasks.get(progress.taskId);
          if (task) Object.assign(task, progress);
        }
      }
      this.send?.(message.channel, message.payload);
    } else if (type === 'task') {
      this.tasks.set(message.task.taskId, message.task);
    } else if (type === 'forget') {
      this.tasks.delete(message.taskId);
    } else if (type === 'opened') {
      this.conns.set(message.conn.connId, { ...message.conn, authRequestId: id });
    } else if (type === 'closed') {
      this.authContexts.delete(this.conns.get(message.connId)?.authRequestId);
      this.conns.delete(message.connId);
      this.onClose?.(message.connId);
    } else if (type === 'settled') {
      const callback = this.settlers.get(id);
      this.settlers.delete(id);
      callback?.(message.status);
    } else if (type === 'challenge') {
      this._challenge(worker, message);
    } else if (type === 'challenge-cancel') {
      this.challenges.get(message.challengeId)?.controller.abort();
      this.challenges.delete(message.challengeId);
    }
  }

  async _challenge(worker, { id, challengeId, kind, details }) {
    const rec = this.requests.get(id) || this.authContexts.get(id);
    const controller = new AbortController();
    const challenge = { controller, ownerId: rec?.ownerId };
    this.challenges.set(challengeId, challenge);
    try {
      const callback = rec?.[kind];
      if (!callback) throw workerError({ code: 'SSH_CANCELED', message: 'SFTP authentication canceled' });
      const input = { ...details, signal: controller.signal, isActive: () => !controller.signal.aborted && this.worker === worker };
      if (input.key) input.key = Buffer.from(input.key);
      const value = await callback(input);
      if (!controller.signal.aborted && this.worker === worker) worker.postMessage({ type: 'challenge-reply', challengeId, value });
    } catch (error) {
      if (!controller.signal.aborted && this.worker === worker) {
        worker.postMessage({ type: 'challenge-reply', challengeId, error: { message: error.message, code: error.code } });
      }
    } finally {
      if (this.challenges.get(challengeId) === challenge) this.challenges.delete(challengeId);
    }
  }

  _abortPrompts(ownerId) {
    for (const { controller, ownerId: owner } of this.challenges.values()) {
      if (ownerId === undefined || owner === ownerId) controller.abort();
    }
  }

  _failed(worker, error, expected = false) {
    if (this.worker !== worker) return;
    this.worker = null;
    this._abortPrompts();
    this.challenges.clear();
    const failure = workerError(error);
    for (const { reject } of this.requests.values()) reject(failure);
    this.requests.clear();
    this.authContexts.clear();
    for (const callback of this.settlers.values()) callback('error');
    this.settlers.clear();
    for (const connId of this.conns.keys()) {
      this.onClose?.(connId);
      this.send?.('sftp:state', { type: 'disconnected', connId, code: failure.code });
    }
    this.conns.clear();
    this.tasks.clear();
    if (!expected) this.log?.error('sftp', 'sftp worker failed', { code: failure.code, message: failure.message });
  }

  openSession({ assetId, ownerId, auth, verifyHostKey, promptKeyboard }) {
    const hit = this.store.findAsset(assetId);
    if (!hit) return Promise.reject(workerError({ code: 'SFTP_NO_ASSET', message: 'asset not found' }));
    const { host, icon, methods = {} } = hit.asset;
    const asset = { host, icon, methods: {} };
    for (const protocol of ['ssh', 'sftp']) {
      if (methods[protocol]) asset.methods[protocol] = { port: methods[protocol].port, advanced: methods[protocol].advanced };
    }
    return this._request('openSession', [{ assetId, asset, ownerId, auth }], { ownerId, verifyHostKey, promptKeyboard });
  }

  upload({ onSettled, ...request }) {
    return this._request('upload', [request], { onSettled });
  }

  closeSession(connId) {
    return this._request('closeSession', [connId]);
  }

  closeOwner(ownerId) {
    this._abortPrompts(ownerId);
    if (!this.worker) return Promise.resolve();
    return this._request('closeOwner', [ownerId]);
  }

  async destroyAll() {
    if (this.shutdown) return this.shutdown;
    this._abortPrompts();
    if (!this.worker) {
      this.stopping = true;
      return;
    }
    const worker = this.worker;
    const cleanup = this._request('destroyAll', []);
    this.stopping = true;
    this.shutdown = cleanup.finally(async () => {
      this._failed(worker, workerError({ message: 'SFTP worker stopped', code: 'SFTP_CANCELED' }), true);
      await worker.terminate();
      this.log?.info('sftp', 'sftp worker stopped');
    });
    return this.shutdown;
  }
}

for (const method of SFTP_WORKER_METHODS) {
  SftpWorkerClient.prototype[method] = function (...args) {
    return this._request(method, args).then((result) => method === 'readHead' ? Buffer.from(result) : result);
  };
}

module.exports = { SftpWorkerClient, SFTP_WORKER_METHODS };
