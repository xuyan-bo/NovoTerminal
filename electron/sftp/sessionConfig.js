const { XFER_ACTIVE_LIMIT } = require('@/electron/sftp/transfer/TransferScheduler');

/** Upload/download block size when the asset leaves it unset. */
const XFER_CHUNK_BYTES = 64 * 1024;
/** Handshake + subsystem timeout when the asset leaves it unset. */
const XFER_READY_TIMEOUT_MS = 20000;

function tunedInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * SFTP 的端口与传输参数取资产自己的 sftp 行；跳板机与主机密钥策略沿用同一资产的 ssh 行，
 * 因此只有 SSH 配置的资产（从终端进入 SFTP）也能连接，此时用 SFTP 默认传输参数。
 * 认证走 sftp 行自己的凭证配置（未自定义即主凭证），由 openSession 经 store 解析。
 */
function sessionConfig(asset) {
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

module.exports = { sessionConfig };
