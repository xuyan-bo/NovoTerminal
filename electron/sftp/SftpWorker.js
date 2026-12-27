const { parentPort } = require('node:worker_threads');
const path = require('node:path');
const Module = require('node:module');
const projectRoot = path.resolve(__dirname, '../..');
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request.startsWith('@/')) return resolveFilename.call(this, path.join(projectRoot, request.slice(2)), ...args);
  return resolveFilename.call(this, request, ...args);
};
const { SftpManager } = require('@/electron/sftp/SftpManager');
const { SFTP_WORKER_METHODS } = require('@/electron/sftp/workerMethods');
const methods = new Set([...SFTP_WORKER_METHODS, 'openSession', 'upload', 'closeSession', 'closeOwner', 'destroyAll']);
const challenges = new Map();
let challengeSeq = 0;
const post = (message, transferList) => parentPort.postMessage(message, transferList);
const errorData = (error) => ({ message: error.message, code: error.code, detail: error.detail });
const log = Object.fromEntries(['info', 'warn', 'error'].map((level) => [level,
  (source, message, meta) => post({ type: 'log', level, source, message, meta }),
]));
const manager = new SftpManager({
  log,
  send: (channel, payload) => post({ type: 'event', channel, payload }),
  onClose: (connId) => post({ type: 'closed', connId }),
  onTask: (task) => post({ type: 'task', task: { taskId: task.taskId, connId: task.connId, status: task.status } }),
  onForgetTask: (taskId) => post({ type: 'forget', taskId }),
});

function challenge(id, kind, { signal, isActive: _isActive, ...details }) {
  if (signal.aborted) return Promise.reject(Object.assign(new Error('SFTP canceled'), { code: 'SSH_CANCELED' }));
  const challengeId = ++challengeSeq;
  return new Promise((resolve, reject) => {
    const finish = (value, error) => {
      signal.removeEventListener('abort', abort);
      challenges.delete(challengeId);
      if (error) reject(Object.assign(new Error(error.message), { code: error.code }));
      else resolve(value);
    };
    const abort = () => {
      post({ type: 'challenge-cancel', challengeId });
      finish(null, { message: 'SFTP canceled', code: 'SSH_CANCELED' });
    };
    challenges.set(challengeId, finish);
    signal.addEventListener('abort', abort, { once: true });
    post({ type: 'challenge', id, challengeId, kind, details });
  });
}

parentPort.on('message', async (message) => {
  if (message.type === 'challenge-reply') {
    challenges.get(message.challengeId)?.(message.value, message.error);
    return;
  }
  if (message.type !== 'request') return;
  const { id, method, args } = message;
  try {
    if (!methods.has(method)) throw Object.assign(new Error('Unsupported SFTP operation'), { code: 'SFTP_WORKER' });
    if (method === 'openSession') {
      Object.assign(args[0], {
        verifyHostKey: (details) => challenge(id, 'verifyHostKey', details),
        promptKeyboard: (details) => challenge(id, 'promptKeyboard', details),
      });
    }
    if (method === 'upload') args[0].onSettled = (status) => post({ type: 'settled', id, status });
    const value = await manager[method](...args);
    if (method === 'openSession') {
      const conn = manager.conns.get(value.connId);
      if (!conn || conn.closing) throw Object.assign(new Error('SFTP canceled'), { code: 'SFTP_CANCELED' });
      post({ type: 'opened', id, conn: { connId: conn.connId, ownerId: conn.ownerId, assetId: conn.assetId } });
    }
    if ((method === 'list' && args[2] === true) || (method === 'localList' && args[1] === true)) {
      const { items, ...rest } = value;
      const listing = items.map(({ name, isDir, size, sizeText, mtime, mtimeMs, mode }) => [name, isDir, size, sizeText, mtime, mtimeMs, mode]);
      const rows = new TextEncoder().encode(JSON.stringify(listing));
      const sortLocale = Intl.Collator().resolvedOptions().locale;
      post({ type: 'response', id, value: { ...rest, rows, sortLocale } }, [rows.buffer]);
      return;
    }
    post({ type: 'response', id, value });
  } catch (error) {
    post({ type: 'response', id, error: errorData(error) });
  }
});
