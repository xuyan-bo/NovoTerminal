const { isDeepStrictEqual } = require('node:util');
const collectors = require('@/electron/ssh/monitor/collectors');
const { PowerShellChannel } = require('@/electron/ssh/monitor/PowerShellChannel');
const { exec, platformOf } = require('@/electron/ssh/exec');
const { createSshConnection } = require('@/electron/ssh/connection');

const PROBE_TIMEOUT_MS = 6000;
const POLL_TIMEOUT_MS = 8000;
const BOOT_TIMEOUT_MS = 20000;
const FRAME_TIMEOUT_MS = 8000;
const SEED_GAP_MS = 1000;
const MAX_FAILURE_COUNT = 3;
/** 断线后自动重连的次数上限：用完就停在失败态，等用户点「重试」，不再自己反复连 */
const MAX_AUTO_RETRY = 3;
const RETRY_BACKOFF_MS = 30000;
const DEFAULT_INTERVAL_MS = 4000;

/** 监控连接是看板自己的后台轮询，不是用户会话：日志统一打这个标记，首页会话审计据此排除。 */
const LOG_ORIGIN = 'home-monitor';

/** 这些多半是网络抖动或对端重启，退避后自动重连；认证与主机密钥类必须留给人处理。 */
const NETWORK_ERRORS = new Set(['SSH_TIMEOUT', 'SSH_ERROR', 'SSH_ENDED', 'TCP_TIMEOUT']);

function monitorError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** 采样期间的所有日志（含底层 SSH 建连/断开）都带上来历标记，日志查看器照常可见，审计不再当成用户会话。 */
function tagLog(log) {
  if (!log) return null;
  const wrap = (level) => (source, message, meta) => {
    if (typeof log[level] !== 'function') return;
    try {
      log[level](source, message, { ...(meta || {}), origin: LOG_ORIGIN });
    } catch (_) {
      // 日志失败不能影响采样
    }
  };
  return { info: wrap('info'), warn: wrap('warn'), error: wrap('error') };
}

function intervalMsOf(sec, fallback) {
  const value = Number(sec);
  if (!Number.isFinite(value)) return fallback || DEFAULT_INTERVAL_MS;
  return Math.min(60000, Math.max(2000, Math.round(value * 1000)));
}

/**
 * 首页资产性能监控：按资产持有独立 SSH 连接并周期采样，与打开的终端会话无关。
 * 凭证由主进程从资产库解析后传入，全程非交互；采集器复用监控面板的三平台实现。
 */
class HomeAssetMonitor {
  constructor({ send, log, verifyHostKey } = {}) {
    this.send = send || (() => {});
    this.log = tagLog(log);
    this.verifyHostKey = verifyHostKey;
    this.runners = new Map();
    this.intervalMs = DEFAULT_INTERVAL_MS;
  }

  /** assets 为空数组即全部停掉；连接参数变更或手动重试失败项时重建连接。 */
  setConfig({ assets, intervalSec, refresh = false } = {}) {
    this.intervalMs = intervalMsOf(intervalSec, this.intervalMs);
    const wanted = new Map();
    for (const item of Array.isArray(assets) ? assets : []) {
      if (!item || typeof item.assetId !== 'string' || !item.assetId) continue;
      if (typeof item.host !== 'string' || !item.host.trim()) continue;
      wanted.set(item.assetId, item);
    }
    for (const [id, runner] of [...this.runners]) {
      if (wanted.has(id)) continue;
      this.stopRunner(runner);
      this.runners.delete(id);
    }
    for (const item of wanted.values()) {
      const existing = this.runners.get(item.assetId);
      const connection = {
        host: item.host,
        port: Number(item.port) || 22,
        username: item.username || '',
        password: item.password || '',
        privateKey: item.privateKey || '',
        passphrase: item.passphrase || '',
        advanced: item.advanced || null,
        charset: item.advanced?.charset || 'UTF-8',
      };
      const sameConnection = existing && Object.entries(connection).every(([key, value]) => isDeepStrictEqual(existing[key], value));
      if (sameConnection && (!refresh || existing.status !== 'fail')) {
        existing.name = item.name || item.host;
        if (existing.intervalMs !== this.intervalMs) {
          existing.intervalMs = this.intervalMs;
          if (existing.status === 'ok') this.resetTimer(existing);
        }
        if (refresh && existing.status === 'ok') this.pollOnce(existing).catch(() => {});
        continue;
      }
      if (existing) this.stopRunner(existing);
      const runner = {
        ...connection,
        assetId: item.assetId,
        name: item.name || item.host,
        status: 'connecting',
        error: '',
        intervalMs: this.intervalMs,
        conn: null,
        client: null,
        shell: null,
        collector: null,
        platform: null,
        state: null,
        timer: null,
        retryTimer: null,
        busy: false,
        failures: 0,
        autoRetries: 0,
        stopRequested: false,
        aiSamples: sameConnection ? existing.aiSamples : undefined,
      };
      this.runners.set(item.assetId, runner);
      this.startRunner(runner, !sameConnection).catch(() => {});
    }
    return this.states();
  }

  /** 失败状态的手动重试；连接中或正常轮询中的忽略。 */
  retry(assetId) {
    const runner = this.runners.get(String(assetId || ''));
    if (!runner || runner.status === 'connecting' || runner.status === 'ok') return this.states();
    this.teardownTransport(runner);
    runner.stopRequested = false;
    runner.failures = 0;
    runner.autoRetries = 0;
    runner.error = '';
    this.startRunner(runner).catch(() => {});
    return this.states();
  }

  states() {
    return [...this.runners.values()].map((r) => ({
      assetId: r.assetId,
      name: r.name,
      host: r.host,
      port: r.port,
      status: r.status,
      error: r.error,
    }));
  }

  emitState(runner, resetSamples = false) {
    this.send('home:monitor', {
      type: 'state',
      assetId: runner.assetId,
      name: runner.name,
      host: runner.host,
      port: runner.port,
      status: runner.status,
      error: runner.error,
      resetSamples,
    });
  }

  emitSnapshot(runner, snapshot) {
    if (!snapshot) return;
    snapshot.platform = runner.platform;
    snapshot.ts = Date.now();
    const series = runner.aiSamples || (runner.aiSamples = []);
    const values = {};
    if (Number.isFinite(snapshot.cpu?.overall)) values.cpuPercent = snapshot.cpu.overall;
    if (Number.isFinite(snapshot.mem?.usedGB)) values.memoryUsedGB = snapshot.mem.usedGB;
    if (Number.isFinite(snapshot.mem?.totalGB)) values.memoryTotalGB = snapshot.mem.totalGB;
    if (Object.keys(values).length) series.push({ ts: snapshot.ts, values });
    if (series.length > 120) series.shift();
    this.send('home:monitor', { type: 'snapshot', assetId: runner.assetId, snapshot });
  }

  metrics(assetId) {
    return this.runners.get(assetId)?.aiSamples || [];
  }

  isCurrentTransport(runner, conn) {
    return !!conn && runner.conn === conn && !runner.stopRequested && this.runners.get(runner.assetId) === runner;
  }

  async startRunner(runner, resetSamples = false) {
    runner.status = 'connecting';
    runner.error = '';
    this.emitState(runner, resetSamples);
    let conn;
    try {
      conn = createSshConnection({
        host: runner.host,
        port: runner.port,
        username: runner.username,
        password: runner.password,
        privateKey: runner.privateKey,
        passphrase: runner.passphrase,
        advanced: runner.advanced,
        verifyHostKey: this.verifyHostKey,
        promptKeyboard: ({ prompts, isActive, signal }) => {
          if (!isActive() || (signal && signal.aborted)) return null;
          return prompts.map(() => runner.password);
        },
        log: this.log,
        readyTimeout: 15000,
      });
      runner.conn = conn;
      conn.once('closed', (err) => {
        if (!this.isCurrentTransport(runner, conn)) return;
        if (runner.status === 'ok') this.markFail(runner, err || monitorError('SSH_ENDED', 'SSH connection closed'));
      });
      const client = await conn.ready;
      if (!this.isCurrentTransport(runner, conn)) return;
      runner.client = client;

      const info = await platformOf(runner, PROBE_TIMEOUT_MS);
      if (!this.isCurrentTransport(runner, conn)) return;
      const collector = collectors[info.platform];
      if (!collector) {
        throw monitorError('SSH_MONITOR_PLATFORM', info.uname ? 'unsupported platform' : 'platform probe inconclusive');
      }
      runner.platform = info.platform;
      runner.collector = collector;

      let snapshot;
      if (collector.resident) {
        snapshot = await this.openResident(runner);
      } else {
        const seed = await exec(client, collector.pollCommand, runner.charset, POLL_TIMEOUT_MS);
        if (!this.isCurrentTransport(runner, conn)) return;
        const seeded = collector.parsePoll(seed.stdout, null);
        if (seeded) runner.state = seeded.prev;
        await new Promise((resolve) => setTimeout(resolve, SEED_GAP_MS));
        if (!this.isCurrentTransport(runner, conn)) return;
        const out = await exec(client, collector.pollCommand, runner.charset, POLL_TIMEOUT_MS);
        if (!this.isCurrentTransport(runner, conn)) return;
        snapshot = this.applyPoll(runner, out.stdout);
      }
      if (!this.isCurrentTransport(runner, conn)) return;
      if (!snapshot) throw monitorError('SSH_MONITOR_PARSE', 'monitor first frame unparseable');

      runner.status = 'ok';
      runner.failures = 0;
      runner.error = '';
      this.emitState(runner);
      this.resetTimer(runner);
      this.log && this.log.info('ssh', 'home monitor started', {
        assetId: runner.assetId,
        host: runner.host,
        port: runner.port,
        platform: runner.platform,
        intervalMs: runner.intervalMs,
      });
    } catch (e) {
      if (!conn || this.isCurrentTransport(runner, conn)) this.markFail(runner, e);
    }
  }

  resetTimer(runner) {
    if (runner.timer) clearInterval(runner.timer);
    runner.timer = setInterval(() => {
      this.pollOnce(runner).catch(() => {});
    }, runner.intervalMs);
  }

  async pollOnce(runner) {
    // 首帧采样发生在 connecting 阶段；失败态的定时器已在 teardownTransport 里清掉
    const conn = runner.conn;
    if (!this.isCurrentTransport(runner, conn) || runner.busy) return null;
    runner.busy = true;
    try {
      if (runner.collector.resident) return await this.pollResident(runner, conn);
      const out = await exec(runner.client, runner.collector.pollCommand, runner.charset, POLL_TIMEOUT_MS);
      return this.isCurrentTransport(runner, conn) ? this.applyPoll(runner, out.stdout) : null;
    } catch (e) {
      if (this.isCurrentTransport(runner, conn)) this.handleFailure(runner, e);
      return null;
    } finally {
      if (runner.conn === conn) runner.busy = false;
    }
  }

  async pollResident(runner, conn) {
    if (runner.shell && runner.shell.alive) {
      const block = await runner.shell.run(runner.collector.frameCommand, FRAME_TIMEOUT_MS);
      return this.isCurrentTransport(runner, conn) ? this.applyPoll(runner, block) : null;
    }
    this.dropShell(runner);
    this.log && this.log.warn('ssh', 'home monitor powershell channel lost, reopening', {
      assetId: runner.assetId,
      host: runner.host,
    });
    const snapshot = await this.openResident(runner);
    if (!snapshot) throw monitorError('SSH_MONITOR_PARSE', 'monitor boot output unparseable');
    return snapshot;
  }

  async openResident(runner) {
    const conn = runner.conn;
    const shell = await PowerShellChannel.open({ client: runner.client, charset: 'UTF-8', log: this.log });
    if (!this.isCurrentTransport(runner, conn)) {
      shell.destroy();
      return null;
    }
    runner.shell = shell;
    const block = await shell.run(runner.collector.bootCommand, BOOT_TIMEOUT_MS);
    if (!this.isCurrentTransport(runner, conn)) return null;
    const boot = runner.collector.parseBoot(block);
    if (boot && boot.error === 'counters') {
      throw monitorError('SSH_MONITOR_COUNTERS', 'perf counters unavailable, repair with: lodctr /R');
    }
    if (!boot) throw monitorError('SSH_MONITOR_PARSE', 'monitor boot output unparseable');
    runner.state = boot.prev;
    return this.applySnapshot(runner, boot.snapshot);
  }

  dropShell(runner) {
    const shell = runner.shell;
    if (!shell) return;
    runner.shell = null;
    shell.destroy();
  }

  applyPoll(runner, text) {
    if (runner.stopRequested || this.runners.get(runner.assetId) !== runner) return null;
    const parsed = runner.collector.parsePoll(text, runner.state);
    if (!parsed) {
      this.handleFailure(runner, monitorError('SSH_MONITOR_PARSE', 'monitor output unparseable'));
      return null;
    }
    runner.state = parsed.prev;
    return this.applySnapshot(runner, parsed.snapshot);
  }

  applySnapshot(runner, snapshot) {
    if (!snapshot) return null;
    runner.failures = 0;
    // 真的采到数据才算这条路恢复健康，自动重连的次数额度随之重置
    runner.autoRetries = 0;
    this.emitSnapshot(runner, snapshot);
    return snapshot;
  }

  handleFailure(runner, error) {
    if (runner.stopRequested) return;
    runner.failures += 1;
    const meta = {
      assetId: runner.assetId,
      host: runner.host,
      code: error.code,
      message: error.message,
      failures: runner.failures,
    };
    if (runner.failures >= MAX_FAILURE_COUNT) {
      this.log && this.log.error('ssh', 'home monitor stopped after failures', meta);
      this.markFail(runner, error);
    } else {
      this.log && this.log.warn('ssh', 'home monitor poll failed', meta);
    }
  }

  markFail(runner, error) {
    if (runner.stopRequested) return;
    if (runner.status === 'fail' && runner.error) return;
    runner.status = 'fail';
    runner.error = (error && error.code ? error.code + ' · ' : '') + ((error && error.message) || 'connection failed');
    this.teardownTransport(runner);
    this.emitState(runner);
    this.log && this.log.warn('ssh', 'home monitor connection failed', {
      assetId: runner.assetId,
      host: runner.host,
      port: runner.port,
      code: error && error.code,
      message: error && error.message,
    });
    if (!error || !NETWORK_ERRORS.has(error.code)) return;
    if (runner.autoRetries >= MAX_AUTO_RETRY) {
      this.log && this.log.warn('ssh', 'home monitor auto retry exhausted', {
        assetId: runner.assetId,
        host: runner.host,
        port: runner.port,
        attempts: runner.autoRetries,
        code: error.code,
      });
      return;
    }
    runner.autoRetries += 1;
    this.log && this.log.info('ssh', 'home monitor auto retry scheduled', {
      assetId: runner.assetId,
      host: runner.host,
      port: runner.port,
      attempt: runner.autoRetries,
      max: MAX_AUTO_RETRY,
      delayMs: RETRY_BACKOFF_MS,
      code: error.code,
    });
    runner.retryTimer = setTimeout(() => {
      runner.retryTimer = null;
      if (!runner.stopRequested && this.runners.get(runner.assetId) === runner && runner.status === 'fail') {
        this.startRunner(runner).catch(() => {});
      }
    }, RETRY_BACKOFF_MS);
  }

  teardownTransport(runner) {
    if (runner.timer) {
      clearInterval(runner.timer);
      runner.timer = null;
    }
    if (runner.retryTimer) {
      clearTimeout(runner.retryTimer);
      runner.retryTimer = null;
    }
    this.dropShell(runner);
    const conn = runner.conn;
    runner.conn = null;
    runner.client = null;
    runner.busy = false;
    runner.state = null;
    if (conn) {
      try {
        conn.close();
      } catch (_) {}
    }
  }

  stopRunner(runner) {
    runner.stopRequested = true;
    this.teardownTransport(runner);
    this.log && this.log.info('ssh', 'home monitor stopped', {
      assetId: runner.assetId,
      host: runner.host,
      platform: runner.platform,
    });
  }

  destroyAll() {
    for (const runner of this.runners.values()) this.stopRunner(runner);
    this.runners.clear();
  }
}

module.exports = { HomeAssetMonitor };
