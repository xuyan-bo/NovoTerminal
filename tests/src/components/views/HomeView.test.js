import { beforeEach, expect, it, vi } from 'vitest';
import { dashboard, saveDashboard, findAsset, enabledMethods, connectAsset } from '@/src/store';
import HomeView from '@/src/components/views/HomeView.vue';
import HomeAssetPickerDialog from '@/src/components/home/HomeAssetPickerDialog.vue';
import HomeRecentWidget from '@/src/components/home/HomeRecentWidget.vue';

vi.mock('@/src/store', () => ({
  api: { logWrite: vi.fn().mockResolvedValue() }, dashboard: {}, monitoredAssets: () => [], saveDashboard: vi.fn(), sshAssets: () => [],
  findAsset: vi.fn(), enabledMethods: vi.fn(), connectAsset: vi.fn(),
}));

beforeEach(() => {
  Object.assign(dashboard, {
    layout: [{ id: 'monitor', x: 0, y: 0, w: 6, h: 4 }],
    cfg: { monitor: ['old'] }, monitorIntervalSec: 4, carouselSec: 20,
  });
  saveDashboard.mockReset().mockImplementation(async (config) => {
    Object.assign(dashboard, config);
  });
});

it.each(['cancel', 'save'])('编辑看板期间监控配置只改草稿，完成时才一并保存 (%s)', async (action) => {
  const view = { ...HomeView.data(), ...HomeView.methods, cfgWidget: 'monitor' };
  Object.defineProperties(view, {
    cfgSource: { get: () => HomeView.computed.cfgSource.call(view) },
    cfgSelected: { get: () => HomeView.computed.cfgSelected.call(view) },
  });
  view.enterEditing();
  view.applyLayout([{ ...dashboard.layout[0], x: 1 }]);
  await view.onCfgSave({ ids: ['new'], intervalSec: 8, carouselSec: 30 });
  expect(view.cfgSelected).toEqual(['new']);
  expect(view.cfgSource).toMatchObject({ monitorIntervalSec: 8, carouselSec: 30 });
  expect(dashboard).toMatchObject({ cfg: { monitor: ['old'] }, monitorIntervalSec: 4, carouselSec: 20 });
  expect(saveDashboard).not.toHaveBeenCalled();
  if (action === 'cancel') {
    view.cancelEdit();
    expect(dashboard.layout[0].x).toBe(0);
    expect(view.cfgSelected).toEqual(['old']);
    expect(saveDashboard).not.toHaveBeenCalled();
  } else {
    await view.finishEdit();
    expect(dashboard.layout[0].x).toBe(1);
    expect(dashboard).toMatchObject({ cfg: { monitor: ['new'] }, monitorIntervalSec: 8, carouselSec: 30 });
    expect(saveDashboard).toHaveBeenCalledOnce();
  }
  expect(view.draftConfig).toBeNull();
});

it('保存失败后保留布局和监控草稿，以原数据重试并在成功后退出编辑', async () => {
  const pending = Promise.withResolvers();
  saveDashboard.mockReturnValueOnce(pending.promise);
  const view = { ...HomeView.data(), ...HomeView.methods, $message: { error: vi.fn() } };
  view.enterEditing();
  view.applyLayout([{ ...dashboard.layout[0], x: 2 }]);
  view.draftConfig = { cfg: { monitor: ['new'] }, monitorIntervalSec: 8, carouselSec: 30 };
  const saving = view.finishEdit();
  expect(view.saving).toBe(true);
  await view.finishEdit();
  expect(saveDashboard).toHaveBeenCalledTimes(1);
  expect(dashboard.layout[0].x).toBe(0);
  pending.reject(new Error('disk unavailable'));
  await saving;
  expect(view.$message.error).toHaveBeenCalledExactlyOnceWith('disk unavailable');
  expect(view).toMatchObject({ editing: true, saving: false, draft: [{ x: 2 }], draftConfig: { cfg: { monitor: ['new'] } } });
  expect(dashboard).toMatchObject({ layout: [{ x: 0 }], cfg: { monitor: ['old'] } });
  await view.finishEdit();
  expect(saveDashboard.mock.calls[1]).toEqual(saveDashboard.mock.calls[0]);
  expect(dashboard).toMatchObject({ layout: [{ x: 2 }], cfg: { monitor: ['new'] } });
  expect(view).toMatchObject({ editing: false, draft: null, draftConfig: null });
});

it('监控配置草稿中移除的资产可以重新选择', () => {
  const picker = { list: [{ id: 'asset' }], selected: ['asset'] };
  const selectedIds = () => HomeAssetPickerDialog.computed.selectedIds.call(picker);
  expect(selectedIds().has('asset')).toBe(true);
  HomeAssetPickerDialog.methods.removeAt.call(picker, 0);
  expect(selectedIds().has('asset')).toBe(false);
});

it('从最近记录连接时重新读取访问方式，并分别跟踪并发连接', async () => {
  const widget = { ...HomeRecentWidget.data(), ...HomeRecentWidget.methods };
  const asset = { id: 'asset' };
  const first = { id: asset.id, key: 'asset-ssh', methodId: 'ssh', method: { id: 'ssh', port: 22 } };
  const second = { id: asset.id, key: 'asset-rdp', methodId: 'rdp', method: { id: 'rdp', port: 3389 } };
  const pending = Promise.withResolvers();
  findAsset.mockReturnValue({ asset });
  enabledMethods.mockReturnValue([{ id: 'ssh', port: 2222 }, second.method]);
  connectAsset.mockClear().mockReturnValueOnce(pending.promise).mockResolvedValueOnce();
  const connecting = widget.connectRecent(first);
  await widget.connectRecent(second);
  await widget.connectRecent(first);
  expect(widget.busyKeys.has(first.key)).toBe(true);
  expect(connectAsset.mock.calls).toEqual([[asset, { id: 'ssh', port: 2222 }], [asset, second.method]]);
  pending.resolve();
  await connecting;
  expect(widget.busyKeys.size).toBe(0);

  enabledMethods.mockReturnValue([]);
  await widget.connectRecent(first);
  expect(connectAsset).toHaveBeenCalledTimes(2);
});

it('最近连接仅显示当前资产树中还存在的资产', () => {
  const widget = {
    assetsById: new Map([['kept', { id: 'kept', name: 'new name', host: 'new.invalid' }]]),
    recent: [{ id: 'deleted', method: 'ssh' }, { id: 'kept', method: 'ssh', name: 'old name', host: 'old.invalid' }],
  };
  enabledMethods.mockReturnValue([{ id: 'ssh', port: 2222 }]);
  expect(HomeRecentWidget.computed.recentRows.call(widget)).toMatchObject([
    { id: 'kept', name: 'new name', host: 'new.invalid', port: 2222 },
  ]);
});
