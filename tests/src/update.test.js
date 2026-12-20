import { expect, it, vi } from 'vitest';
import { api, bindUpdateEvents, checkForUpdates, downloadUpdate, ignoreUpdateVersion, installUpdate, store } from '@/src/store';

vi.mock('@/src/api', async (load) => ({
  ...await load(),
  api: { checkUpdate: vi.fn(), downloadUpdate: vi.fn(), installUpdate: vi.fn(), onUpdateEvent: vi.fn(), updateSettings: vi.fn() },
}));

it('迟到的自动检查不能清除手动检查找到的版本', async () => {
  const stale = Promise.withResolvers();
  api.checkUpdate.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ hasUpdate: true, version: '2.0.0' });
  const automatic = checkForUpdates(true);
  await checkForUpdates();
  stale.resolve({ hasUpdate: false });
  await expect(automatic).resolves.toBeNull();
  expect(store.updateDialog).toBe(true);
  expect(store.update.version).toBe('2.0.0');
});

it('检查到不同版本时重置旧安装状态，并忽略旧下载的晚到事件和回包', async () => {
  const pending = Promise.withResolvers();
  api.onUpdateEvent.mockReturnValue(() => {});
  api.checkUpdate
    .mockResolvedValueOnce({ hasUpdate: true, latest: 'v2.0.0', version: '2.0.0' })
    .mockResolvedValueOnce({ hasUpdate: true, latest: 'v3.0.0', version: '3.0.0' });
  api.downloadUpdate.mockReturnValueOnce(pending.promise);
  api.installUpdate.mockResolvedValue({ ok: true });
  bindUpdateEvents();
  const [[receive]] = api.onUpdateEvent.mock.calls;

  await checkForUpdates();
  const downloading = downloadUpdate();
  receive({ type: 'start', version: '2.0.0' });
  await checkForUpdates();
  receive({ type: 'progress', version: '2.0.0', percent: 99 });
  receive({ type: 'downloaded', version: '2.0.0' });
  pending.resolve({ version: '2.0.0', state: 'downloaded', file: 'old.exe' });
  await downloading;
  expect(store.updateJob).toMatchObject({ state: 'idle', version: '3.0.0' });
  await installUpdate();
  expect(api.installUpdate).not.toHaveBeenCalled();

  api.downloadUpdate.mockResolvedValueOnce({ version: '3.0.0', state: 'downloaded', file: 'new.exe' });
  await downloadUpdate();
  expect(api.downloadUpdate.mock.calls).toEqual([['2.0.0'], ['3.0.0']]);
  await installUpdate();
  expect(api.installUpdate).toHaveBeenCalledExactlyOnceWith('3.0.0');
});

it('发行源撤回更新后清除已下载的安装状态', async () => {
  api.checkUpdate.mockResolvedValueOnce({ hasUpdate: true, version: '2.0.0' });
  api.downloadUpdate.mockResolvedValueOnce({ version: '2.0.0', state: 'downloaded' });
  await checkForUpdates();
  await downloadUpdate();
  expect(store.updateJob.state).toBe('downloaded');
  api.checkUpdate.mockResolvedValueOnce({ hasUpdate: false });
  await checkForUpdates();
  expect(store.updateDialog).toBe(false);
  expect(store.update).toBeNull();
  expect(store.updateJob).toMatchObject({ state: 'idle', version: '' });
  api.installUpdate.mockClear();
  await installUpdate();
  expect(api.installUpdate).not.toHaveBeenCalled();
});

it('忽略版本落盘失败时返回真实错误', async () => {
  api.updateSettings.mockResolvedValue({ __error: true, code: 'STORE_ENCRYPT_UNAVAILABLE' });
  await expect(ignoreUpdateVersion('2.0.0')).rejects.toMatchObject({ code: 'STORE_ENCRYPT_UNAVAILABLE' });
});
