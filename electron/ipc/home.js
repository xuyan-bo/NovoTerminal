/**
 * 首页仪表盘通道：监控资产、本地资源信息、AI 用量
 * 由 electron/main.js 的 registerIpc 拆出，通道、参数与返回形状与拆分前完全一致。
 */
const os = require('os');
const { app } = require('electron');

module.exports = function registerHomeIpc(ctx) {
  const {
    handle, logger, store, homeMonitor, aiSessionsStore, isMainWindow, resolveAdvanced,
  } = ctx;
  // ---- 首页仪表盘 ----
  /** 监控资产清单与采样间隔。凭证在主进程按资产库解析，无需交互的才建连接。 */
  handle('home:monitor-set', (sender, cfg) => {
    if (!isMainWindow(sender)) return { ok: false, code: 'SSH_OWNER' };
    const assets = [];
    const skipped = [];
    for (const id of Array.isArray(cfg && cfg.assetIds) ? cfg.assetIds : []) {
      if (typeof id !== 'string') continue;
      const hit = store.findAsset(id);
      if (!hit || !hit.asset.methods || !hit.asset.methods.ssh) continue;
      const method = hit.asset.methods.ssh;
      const auth = store.resolveAssetAuth(hit.asset, 'ssh');
      if (auth.needsPrompt) {
        skipped.push({ assetId: id, name: hit.asset.name || hit.asset.host });
        continue;
      }
      assets.push({
        assetId: id,
        name: hit.asset.name || hit.asset.host,
        host: hit.asset.host,
        port: method.port || 22,
        username: auth.username,
        password: auth.password,
        privateKey: auth.privateKey,
        passphrase: auth.passphrase,
        advanced: resolveAdvanced('ssh', method.advanced),
      });
    }
    const refresh = cfg?.refresh === true;
    const states = homeMonitor.setConfig({ assets, intervalSec: cfg?.intervalSec, refresh });
    logger.info('ssh', 'home monitor config applied', {
      assets: assets.length,
      skipped: skipped.length,
      refresh,
      intervalSec: cfg && cfg.intervalSec,
    });
    return { ok: true, states, skipped };
  }, true);
  handle('home:monitor-retry', (sender, assetId) => {
    if (!isMainWindow(sender)) return { ok: false, code: 'SSH_OWNER' };
    return { ok: true, states: homeMonitor.retry(String(assetId || '')) };
  }, true);
  let lastLocalCpu = null;
  handle('home:local-info', () => {
    const cpus = os.cpus();
    const aggregate = cpus.reduce(
      (acc, c) => {
        acc.user += c.times.user;
        acc.nice += c.times.nice;
        acc.sys += c.times.sys;
        acc.idle += c.times.idle;
        acc.irq += c.times.irq;
        return acc;
      },
      { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 }
    );
    let cpuPercent = null;
    if (lastLocalCpu) {
      const total = Object.keys(aggregate).reduce((s, k) => s + (aggregate[k] - lastLocalCpu[k]), 0);
      const idle = aggregate.idle - lastLocalCpu.idle;
      if (total > 0) cpuPercent = Math.round(((total - idle) / total) * 1000) / 10;
    }
    lastLocalCpu = aggregate;
    return {
      hostname: os.hostname(),
      platform: process.platform,
      release: os.release(),
      arch: os.arch(),
      cpuModel: cpus[0] ? cpus[0].model : '',
      cores: cpus.length,
      totalMemGB: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
      freeMemGB: Math.round((os.freemem() / 1024 ** 3) * 10) / 10,
      uptimeSec: Math.round(os.uptime()),
      appVersion: app.getVersion(),
      cpuPercent,
      ts: Date.now(),
    };
  });
  /** 首页 AI 用量统计：按模型聚合整轮 usage，时间窗口由渲染端传入（sinceMs=0 表示全部）。 */
  handle('home:ai-usage', async (sender, payload) => {
    if (!isMainWindow(sender)) return { ok: false, code: 'SSH_OWNER' };
    const sinceMs = payload && Number.isFinite(payload.sinceMs) ? payload.sinceMs : 0;
    try {
      return { ok: true, ...(await aiSessionsStore.usageStats({ sinceMs })) };
    } catch (error) {
      return { ok: false, code: error.code || 'AI_USAGE', message: error.message };
    }
  }, true);
};
