import { expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { HomeAssetMonitor } = require('../../../electron/ssh/HomeAssetMonitor');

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
});
