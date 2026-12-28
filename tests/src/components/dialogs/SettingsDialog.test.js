import { beforeEach, expect, it, vi } from 'vitest';
import { api, store } from '@/src/store';
import SettingsDialog from '@/src/components/dialogs/SettingsDialog.vue';

vi.mock('@/src/store', () => ({
  store: {},
  api: { browseDataPath: vi.fn(), getSettings: vi.fn(), updateSettings: vi.fn() },
  unwrap: (value) => value,
  refresh: async () => {},
  connectionErrorMessage: (error) => error.message,
}));

function makeDialog() {
  const dialog = {
    ...SettingsDialog.data(),
    visible: true,
    ...SettingsDialog.methods,
    applyAppearance: vi.fn(),
    $nextTick: async (fn) => fn(),
    $message: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
    $refs: { form: { validate: async () => true, validateField: () => {}, clearValidate() {} } },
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

it('取消备份或导出备份保留设置草稿，只有实际导入设置才重读', async () => {
  const dialog = makeDialog();
  api.getSettings.mockResolvedValue({ zoom: 100 });
  await dialog.load();
  dialog.form.zoom = 150;

  store.backupDialog = 'export';
  store.backupDialog = '';
  expect(SettingsDialog.computed.restoredSettingsRevision.call(dialog)).toBeUndefined();
  expect(dialog.form.zoom).toBe(150);
  expect(api.getSettings).toHaveBeenCalledOnce();

  api.getSettings.mockResolvedValue({ zoom: 125 });
  const load = vi.spyOn(dialog, 'load');
  SettingsDialog.watch.restoredSettingsRevision.call(dialog);
  await load.mock.results[0].value;
  expect(dialog.form.zoom).toBe(125);
});

it.each(['校验表单', '合并审批规则'])('重新打开后旧保存停止于%s', async (stage) => {
  const dialog = makeDialog();
  api.getSettings.mockResolvedValueOnce({ zoom: 100 }).mockResolvedValueOnce({ zoom: 125 });
  await dialog.load();
  const deferred = Promise.withResolvers();
  const target = stage === '校验表单' ? dialog.$refs.form : dialog.$refs.ai;
  const method = stage === '校验表单' ? 'validate' : 'mergePersistedRules';
  const waiting = vi.spyOn(target, method).mockReturnValueOnce(deferred.promise);

  const saving = dialog.save();
  await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
  SettingsDialog.computed.visible.set.call(dialog, false);
  await dialog.load();
  deferred.resolve(true);
  await saving;

  expect(api.updateSettings).not.toHaveBeenCalled();
  expect(dialog.visible).toBe(true);
  expect(dialog.form.zoom).toBe(125);
});

it('设置重新打开并读取期间，快照刷新不会恢复上一次取消的外观草稿', async () => {
  const dialog = makeDialog();
  api.getSettings.mockResolvedValueOnce({ theme: 'light' });
  await dialog.load();
  dialog.form.theme = 'dark';
  SettingsDialog.computed.visible.set.call(dialog, false);
  dialog.applyAppearance.mockClear();
  const response = Promise.withResolvers();
  api.getSettings.mockReturnValueOnce(response.promise);
  const loading = dialog.load();

  SettingsDialog.watch.persistedSettings.call(dialog);
  expect(dialog.applyAppearance).not.toHaveBeenCalled();

  response.resolve({ theme: 'light' });
  await loading;
  expect(dialog.applyAppearance).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ theme: 'light' }));
});

it('关闭设置后忽略尚未完成的加载，不重新应用临时外观', async () => {
  const dialog = makeDialog();
  store.snapshot = { settings: { theme: 'light' } };
  const response = Promise.withResolvers();
  api.getSettings.mockReturnValue(response.promise);
  const loading = dialog.load();
  SettingsDialog.computed.visible.set.call(dialog, false);
  response.resolve({ theme: 'dark' });
  await loading;
  expect(dialog.applyAppearance).toHaveBeenCalledExactlyOnceWith({ theme: 'light' });
  expect(dialog.settingsLoaded).toBe(false);
});

it('切换深浅主题时背景和主题色都回到对应明暗的第一项', () => {
  const dialog = makeDialog();
  dialog.form.theme = 'dark';
  dialog.form.bgPreset = 'ink';
  dialog.form.accentColor = '#3b82f6';
  dialog.form.accentCustom = '#123456';
  dialog.form.bgCustom = '#efe9dd';
  dialog.previewAppearance = vi.fn();
  SettingsDialog.methods.onTheme.call(dialog, 'light');
  expect(dialog.form.theme).toBe('light');
  expect(dialog.form.bgPreset).toBe('bright');
  expect(dialog.form.accentColor).toBe('');
  expect(dialog.previewAppearance).toHaveBeenCalledOnce();

  dialog.form.accentColor = '#123456';
  SettingsDialog.methods.onTheme.call(dialog, 'dark');
  expect(dialog.form.bgPreset).toBe('night');
  expect(dialog.form.accentColor).toBe('');
  expect(dialog.form.accentCustom).toBe('#123456');
  expect(dialog.form.bgCustom).toBe('#efe9dd');
});

it('切换预设或自定义背景时保留已选 UI 主题及主题色', () => {
  const dialog = makeDialog();
  dialog.form.theme = 'dark';
  dialog.form.bgPreset = 'night';
  dialog.form.accentColor = '#3fb950';
  dialog.previewAppearance = vi.fn();
  dialog.onBgPreset('teal');
  expect(dialog.form.theme).toBe('dark');
  expect(dialog.form.bgPreset).toBe('teal');
  expect(dialog.form.accentColor).toBe('#3fb950');
  dialog.onBgCustom('#ffffff');
  expect(dialog.form.theme).toBe('dark');
  expect(dialog.form.bgPreset).toBe('custom');
  expect(dialog.form.bgCustom).toBe('#ffffff');
  expect(dialog.form.accentColor).toBe('#3fb950');
});

it('切换预设或自定义主题色时保留背景', () => {
  const dialog = makeDialog();
  dialog.form.bgPreset = 'custom';
  dialog.form.bgCustom = '#122233';
  dialog.previewAppearance = vi.fn();
  dialog.onAccent('#2f9e44');
  dialog.onAccentCustomPick('#123456');
  dialog.onAccent('');
  expect(dialog.form.bgPreset).toBe('custom');
  expect(dialog.form.bgCustom).toBe('#122233');
});
