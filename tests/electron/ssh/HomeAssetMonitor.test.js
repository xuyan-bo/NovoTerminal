import { expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { HomeAssetMonitor } = require('@/electron/ssh/HomeAssetMonitor');

it('大批监控连接限并发，撤销排队的资产不会连接', async () => {
  const monitor = new HomeAssetMonitor();
  const gate = Promise.withResolvers();
  const start = vi.spyOn(monitor, 'startRunner').mockImplementation(() => gate.promise);
  const assets = Array.from({ length: 12 }, (_, index) => ({ assetId: `fixture-${index}`, host: 'fixture.invalid' }));
  try {
    monitor.setConfig({ assets });
    expect(start).toHaveBeenCalledTimes(8);
    monitor.setConfig({ assets: assets.slice(0, 10) });
    gate.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(start.mock.calls.map(([runner]) => runner.assetId)).toEqual(assets.slice(0, 10).map(({ assetId }) => assetId));
  } finally {
    monitor.destroyAll();
  }
});

it('断线后的旧采样不发快照，也不改新连接的重试和采样状态', async () => {
  const send = vi.fn();
  const monitor = new HomeAssetMonitor({ send });
  const late = Promise.withResolvers();
  const parsePoll = vi.fn(() => ({ prev: {}, snapshot: { cpu: { overall: 10 } } }));
  const runner = {
    assetId: 'fixture', host: 'fixture.invalid', status: 'ok', autoRetries: 1, conn: { close: vi.fn() },
    shell: { alive: true, run: () => late.promise, destroy: vi.fn() },
    collector: { resident: true, parsePoll },
  };
  monitor.runners.set(runner.assetId, runner);
  const pending = monitor.pollOnce(runner);
  try {
    monitor.markFail(runner, Object.assign(new Error('closed'), { code: 'SSH_ENDED' }));
    runner.conn = { close: vi.fn() };
    runner.busy = true;
    late.resolve('old frame');
    await expect(pending).resolves.toBeNull();
    expect(parsePoll).not.toHaveBeenCalled();
    expect(runner.autoRetries).toBe(2);
    expect(runner.busy).toBe(true);
    expect(send.mock.calls.map(([, event]) => event.type)).toEqual(['state']);
  } finally {
    monitor.destroyAll();
  }
});

it('连接参数改变后停止旧采样，后续刷新只采集新主机', () => {
  const monitor = new HomeAssetMonitor();
  const start = vi.spyOn(monitor, 'startRunner').mockImplementation(async (runner) => {
    runner.status = 'ok';
  });
  const poll = vi.spyOn(monitor, 'pollOnce').mockResolvedValue(null);
  const asset = { assetId: 'asset-1', host: 'old.invalid', advanced: { charset: 'UTF-8' } };
  monitor.setConfig({ assets: [asset] });
  const previous = monitor.runners.get(asset.assetId);
  previous.aiSamples = [{ ts: 1, values: { cpuPercent: 50 } }];
  previous.conn = { close: vi.fn() };
  const close = previous.conn.close;

  const updated = { ...asset, host: 'new.invalid' };
  monitor.setConfig({ assets: [updated] });
  const current = monitor.runners.get(asset.assetId);
  expect(close).toHaveBeenCalledOnce();
  expect(previous.stopRequested).toBe(true);
  expect(current.host).toBe('new.invalid');
  expect(monitor.metrics(asset.assetId)).toEqual([]);

  monitor.setConfig({ assets: [{ ...updated, advanced: { charset: 'UTF-8' } }], refresh: true });
  expect(start).toHaveBeenCalledTimes(2);
  expect(poll).toHaveBeenCalledExactlyOnceWith(current);
  monitor.setConfig({ assets: [] });
  expect(monitor.states()).toEqual([]);
  monitor.destroyAll();
});

it('撤销订阅后重建复用同一连接，不重复建连', () => {
  vi.useFakeTimers();
  try {
    const monitor = new HomeAssetMonitor();
    const start = vi.spyOn(monitor, 'startRunner').mockImplementation(async (runner) => {
      runner.status = 'ok';
    });
    vi.spyOn(monitor, 'pollOnce').mockResolvedValue(null);
    const asset = { assetId: 'asset-1', host: 'same.invalid', advanced: { charset: 'UTF-8' } };

    monitor.setConfig({ assets: [asset] });
    const original = monitor.runners.get(asset.assetId);
    const close = vi.fn();
    original.conn = { close };

    monitor.setConfig({ assets: [] });
    expect(monitor.states()).toEqual([]);
    expect(monitor.runners.get(asset.assetId)).toBe(original);
    expect(close).not.toHaveBeenCalled();

    monitor.setConfig({ assets: [asset] });
    expect(monitor.runners.get(asset.assetId)).toBe(original);
    expect(start).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();

    vi.advanceTimersByTime(3000);
    expect(monitor.runners.get(asset.assetId)).toBe(original);
    expect(close).not.toHaveBeenCalled();

    monitor.destroyAll();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['SSH_EXEC_TIMEOUT', 'SSH_CHANNEL_QUEUE_TIMEOUT', 'SSH_MONITOR_TIMEOUT'])(
  '采样连续超时后自动重建连接 (%s)',
  async (code) => {
    vi.useFakeTimers();
    const monitor = new HomeAssetMonitor();
    const start = vi.spyOn(monitor, 'startRunner').mockImplementation(async (runner) => {
      runner.status = 'ok';
      runner.conn = { close: vi.fn() };
    });
    try {
      monitor.setConfig({ assets: [{ assetId: 'fixture', host: 'fixture.invalid' }] });
      const runner = monitor.runners.get('fixture');
      const oldConnection = runner.conn;
      const error = Object.assign(new Error('timed out'), { code });

      monitor.handleFailure(runner, error);
      monitor.handleFailure(runner, error);
      expect(runner.status).toBe('ok');
      expect(oldConnection.close).not.toHaveBeenCalled();

      monitor.handleFailure(runner, error);
      expect(runner.status).toBe('fail');
      expect(oldConnection.close).toHaveBeenCalledOnce();
      expect(runner.conn).toBeNull();

      await vi.advanceTimersByTimeAsync(29999);
      expect(start).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(start).toHaveBeenCalledTimes(2);
      expect(runner.conn).not.toBe(oldConnection);
      expect(runner.status).toBe('ok');
      expect(runner.autoRetries).toBe(1);
    } finally {
      monitor.destroyAll();
      vi.useRealTimers();
    }
  },
);

it('抖动连接采到一帧就断开不会刷回自动重连额度', () => {
  vi.useFakeTimers();
  try {
    const monitor = new HomeAssetMonitor();
    const send = vi.fn();
    monitor.send = send;
    vi.spyOn(monitor, 'startRunner').mockImplementation(async (runner) => {
      runner.status = 'ok';
    });
    const asset = { assetId: 'asset-1', host: 'flap.invalid', advanced: { charset: 'UTF-8' } };
    monitor.setConfig({ assets: [asset] });
    const runner = monitor.runners.get(asset.assetId);
    runner.autoRetries = 2;

    monitor.applySnapshot(runner, { cpu: { overall: 10 } });
    expect(runner.autoRetries).toBe(2);

    vi.advanceTimersByTime(60000);
    monitor.applySnapshot(runner, { cpu: { overall: 10 } });
    expect(runner.autoRetries).toBe(0);
    monitor.destroyAll();
  } finally {
    vi.useRealTimers();
  }
});

it('撤销订阅超过宽限期后真正停止连接', () => {
  vi.useFakeTimers();
  try {
    const monitor = new HomeAssetMonitor();
    vi.spyOn(monitor, 'startRunner').mockImplementation(async (runner) => {
      runner.status = 'ok';
    });
    const stop = vi.spyOn(monitor, 'stopRunner');
    const asset = { assetId: 'asset-1', host: 'same.invalid', advanced: { charset: 'UTF-8' } };

    monitor.setConfig({ assets: [asset] });
    const original = monitor.runners.get(asset.assetId);
    monitor.setConfig({ assets: [] });
    vi.advanceTimersByTime(3000);

    expect(stop).toHaveBeenCalledWith(original);
    expect(monitor.runners.has(asset.assetId)).toBe(false);
    monitor.destroyAll();
  } finally {
    vi.useRealTimers();
  }
});
