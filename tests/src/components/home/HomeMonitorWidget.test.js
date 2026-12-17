import { expect, it, vi } from 'vitest';
import { api, dashboard, monitoredAssets } from '../../../../src/store';
import HomeMonitorWidget from '../../../../src/components/home/HomeMonitorWidget.vue';

vi.mock('../../../../src/store', () => ({
  api: { homeMonitorSet: vi.fn() },
  unwrap: (response) => response,
  dashboard: { monitorIntervalSec: 4 },
  store: { snapshot: { credentials: [] } },
  findAsset: () => null,
  monitoredAssets: vi.fn(),
}));

it('连接配置变化会重新配置监控，并清除主进程已移除的在线状态', async () => {
  const asset = { id: 'a', name: 'test', host: 'old.invalid', methods: { ssh: { port: 22 } } };
  const widget = {
    ...HomeMonitorWidget.methods,
    ids: ['a'],
    states: { a: { status: 'ok' } },
    snapshots: { a: { uptimeSec: 1 } },
    hist: { a: { rx: [1], tx: [2] } },
  };
  HomeMonitorWidget.created.call(widget);
  api.homeMonitorSet.mockResolvedValue({ ok: true, states: [], skipped: [] });
  monitoredAssets.mockReturnValue([asset]);
  const config = () => HomeMonitorWidget.computed.monitorConfig.call({ assets: HomeMonitorWidget.computed.assets() });
  const previous = config();
  HomeMonitorWidget.watch.monitorConfig.call(widget, config(), previous);
  expect(api.homeMonitorSet).not.toHaveBeenCalled();
  monitoredAssets.mockReturnValue([{ ...asset, host: 'new.invalid' }]);
  HomeMonitorWidget.watch.monitorConfig.call(widget, config(), previous);
  expect(api.homeMonitorSet).toHaveBeenCalledExactlyOnceWith({ assetIds: ['a'], intervalSec: dashboard.monitorIntervalSec, refresh: false });
  await vi.waitFor(() => {
    expect(widget.states).toEqual({});
    expect(widget.snapshots).toEqual({});
    expect(widget.hist).toEqual({});
  });
});
