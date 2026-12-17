import { beforeEach, expect, it, vi } from 'vitest';
import { api } from '../../../../src/store';
import SettingsDialog from '../../../../src/components/dialogs/SettingsDialog.vue';

vi.mock('../../../../src/store', () => ({
  store: {},
  api: { browseDataPath: vi.fn(), getSettings: vi.fn(), updateSettings: vi.fn() },
  unwrap: (value) => value,
  refresh: async () => {},
  connectionErrorMessage: (error) => error.message,
}));

function makeDialog() {
  const dialog = {
    ...SettingsDialog.data(),
    ...SettingsDialog.methods,
    applyAppearance: vi.fn(),
    $nextTick: async (fn) => fn(),
    $message: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
    $refs: { form: { validate: async () => true, clearValidate() {} } },
  };
  dialog.$refs.ai = {
    reset() {}, commitPending: () => true, checkServices: () => true,
    mergePersistedRules: async () => {}, payload: () => dialog.aiSeed,
  };
  SettingsDialog.created.call(dialog);
  return dialog;
}

beforeEach(() => {
  vi.resetAllMocks();
});

it('切到已有库后等待完整设置载入，再保存新库的设置与 AI 服务', async () => {
  const dialog = makeDialog();
  api.getSettings.mockResolvedValueOnce({ dataPath: '/library-a', lang: 'zh', ai: { services: [{ name: 'A' }] } });
  await dialog.load();

  const read = Promise.withResolvers();
  api.browseDataPath.mockResolvedValue({ dataPath: '/library-b', switchedLibrary: true });
  api.getSettings.mockReturnValueOnce(read.promise);
  const browsing = dialog.browseDataPath();
  await vi.waitFor(() => expect(api.getSettings).toHaveBeenCalledTimes(2));
  await dialog.save();
  expect(api.updateSettings).not.toHaveBeenCalled();

  const ai = { services: [{ name: 'B', apiKey: 'fixture-key' }] };
  read.resolve({ dataPath: '/library-b', lang: 'en', closeAction: 'ask', ai });
  await browsing;
  await dialog.save();
  expect(dialog.form.dataPath).toBe('/library-b');
  expect(api.updateSettings).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ lang: 'en', closeAction: 'ask', ai }));
});

it('迁移同一个库时保留未保存的表单草稿', async () => {
  const dialog = makeDialog();
  api.getSettings.mockResolvedValueOnce({ dataPath: '/library-a', lang: 'zh' });
  await dialog.load();
  dialog.form.lang = 'en';
  api.browseDataPath.mockResolvedValue({ dataPath: '/new-folder', switchedLibrary: false });
  await dialog.browseDataPath();
  expect(dialog.form).toMatchObject({ dataPath: '/new-folder', lang: 'en' });
  expect(api.getSettings).toHaveBeenCalledOnce();
});

it('部分迁移失败时显示原目录并保留已切换的新目录', async () => {
  const dialog = makeDialog();
  api.getSettings.mockResolvedValueOnce({ dataPath: '/library-a', lang: 'zh' });
  await dialog.load();
  api.browseDataPath.mockResolvedValue({
    dataPath: '/new-folder', switchedLibrary: false, remainingDataPath: '/library-a',
  });
  await dialog.browseDataPath();
  expect(dialog.form.dataPath).toBe('/new-folder');
  expect(dialog.$message.warning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('/library-a'));
});

it('读取新库失败后禁止保存旧库表单', async () => {
  const dialog = makeDialog();
  api.getSettings.mockResolvedValueOnce({ dataPath: '/library-a', lang: 'zh' });
  await dialog.load();
  api.browseDataPath.mockResolvedValue({ dataPath: '/library-b', switchedLibrary: true });
  api.getSettings.mockRejectedValueOnce(new Error('store read failed'));
  await dialog.browseDataPath();
  await dialog.save();
  expect(dialog.settingsLoaded).toBe(false);
  expect(api.updateSettings).not.toHaveBeenCalled();
});
