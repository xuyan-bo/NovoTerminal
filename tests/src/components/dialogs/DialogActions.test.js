import { beforeEach, expect, it, vi } from 'vitest';
import { api, store } from '@/src/store';
import AssetDialog from '@/src/components/dialogs/AssetDialog.vue';
import BackupDialog from '@/src/components/dialogs/BackupDialog.vue';
import CredentialDialog from '@/src/components/dialogs/CredentialDialog.vue';
import SettingsGeneral from '@/src/components/dialogs/settings/SettingsGeneral.vue';
import AiAssistantPanel from '@/src/components/panels/AiAssistantPanel.vue';

vi.mock('@/src/store', () => ({
  api: {
    backupImport: vi.fn(), verifySystemAuth: vi.fn(), browseCredentialKey: vi.fn(),
    proxyTest: vi.fn(), clipboardWriteText: vi.fn(),
  },
  store: {},
  unwrap: (value) => value,
  refresh: vi.fn(),
  updateAsset: vi.fn(),
  connectionErrorMessage: (error) => error.message,
}));

function makeView(component, fields) {
  return { ...component.methods, $message: { error: vi.fn(), warning: vi.fn(), success: vi.fn() }, ...fields };
}

beforeEach(() => vi.clearAllMocks());

it('备份导入在确认前锁住提交并固定文件和口令', async () => {
  const confirm = Promise.withResolvers();
  const view = makeView(BackupDialog, {
    mode: 'import', busy: false, password: 'original-fixture', $confirm: vi.fn(() => confirm.promise),
    file: { arrayBuffer: async () => Uint8Array.of(1).buffer },
  });
  api.backupImport.mockResolvedValue({ summary: { settings: true } });
  store.restoredSettingsRevision = 0;
  const importing = view.submit();
  await view.submit();
  view.file = { arrayBuffer: async () => Uint8Array.of(2).buffer };
  view.password = 'replacement-fixture';
  confirm.resolve();
  await importing;

  expect(view.$confirm).toHaveBeenCalledOnce();
  expect(api.backupImport).toHaveBeenCalledExactlyOnceWith({ data: Uint8Array.of(1), password: 'original-fixture' });
  expect(store.restoredSettingsRevision).toBe(1);
  expect(view.busy).toBe(false);
});

it('资产表单切换后丢弃以前的校验结果', async () => {
  const { updateAsset } = await import('@/src/store');
  const validation = Promise.withResolvers();
  store.assetDialog = { editId: 'previous', visible: true };
  const view = makeView(AssetDialog, {
    visible: true, $refs: { form: { validate: () => validation.promise } },
    form: { name: 'original', host: 'original.invalid', auth: {} }, draft: {},
  });
  const saving = view.save();
  store.assetDialog = { editId: 'replacement', visible: true };
  view.form = { name: 'replacement', host: 'replacement.invalid', auth: {} };
  validation.resolve(true);
  await saving;
  expect(updateAsset).not.toHaveBeenCalled();
  expect(view.visible).toBe(true);
  expect(view.saving).toBe(false);
});

it('旧资产的认证成功不会打开新表单里的密码', async () => {
  const auth = Promise.withResolvers();
  api.verifySystemAuth.mockReturnValue(auth.promise);
  store.assetDialog = { viewId: 'previous', visible: true };
  const view = makeView(AssetDialog, { isView: true, visible: true, passVisible: false, form: { auth: {} } });
  const reveal = view.onTogglePassVisible();
  store.assetDialog = { viewId: 'replacement', visible: true };
  view.form = { auth: {} };
  auth.resolve({ ok: true });
  await reveal;
  expect(view.passVisible).toBe(false);
});

it('切换凭证时晚到的私钥选择结果不覆盖当前草稿', async () => {
  const reply = Promise.withResolvers();
  api.browseCredentialKey.mockReturnValue(reply.promise);
  const view = makeView(CredentialDialog, {
    form: { privateKey: '' }, formOpen: true, _keyPickSeq: 0, $refs: {},
  });
  const picking = view.pickKeyFile();
  view.form = { privateKey: 'current input' };
  reply.resolve({ content: 'previous fixture' });
  await picking;
  expect(view.form.privateKey).toBe('current input');
});

it('代理探针返回 HTTP 失败时显示状态码', async () => {
  api.proxyTest.mockResolvedValue({ ok: true, reachable: false, status: 503 });
  const view = makeView(SettingsGeneral, { network: { proxyMode: 'manual' } });
  await view.test();
  expect(view.$message.success).not.toHaveBeenCalled();
  expect(view.$message.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('HTTP 503'));
});

it('AI 复制没有写入剪贴板时显示失败', async () => {
  api.clipboardWriteText.mockResolvedValue(false);
  const view = makeView(AiAssistantPanel, {});
  await view.copyMessage({ text: 'sample' });
  expect(view.$message.success).not.toHaveBeenCalled();
  expect(view.$message.warning).toHaveBeenCalledOnce();
});
