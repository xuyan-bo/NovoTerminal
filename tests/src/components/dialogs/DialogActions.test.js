import { beforeEach, expect, it, vi } from 'vitest';
import { api, store, updateGroup, updateCredential, applyGroupTabs } from '@/src/store';
import AssetDialog from '@/src/components/dialogs/AssetDialog.vue';
import BackupDialog from '@/src/components/dialogs/BackupDialog.vue';
import ConnectAuthDialog from '@/src/components/dialogs/ConnectAuthDialog.vue';
import CredentialDialog from '@/src/components/dialogs/CredentialDialog.vue';
import SettingsGeneral from '@/src/components/dialogs/settings/SettingsGeneral.vue';
import GroupDialog from '@/src/components/dialogs/GroupDialog.vue';
import MethodAuthDialog from '@/src/components/dialogs/MethodAuthDialog.vue';
import MethodAdvancedDialog from '@/src/components/dialogs/MethodAdvancedDialog.vue';
import SettingsAi from '@/src/components/dialogs/settings/SettingsAi.vue';
import SettingsAppearance from '@/src/components/dialogs/settings/SettingsAppearance.vue';
import SessionWindow from '@/src/components/views/SessionWindow.vue';
import AiAssistantPanel from '@/src/components/panels/AiAssistantPanel.vue';

vi.mock('@/src/store', () => ({
  api: {
    aiWorkspaceDraft: vi.fn(), aiSessionList: vi.fn(), aiSend: vi.fn(),
    sessionAuthReply: vi.fn(), backupImport: vi.fn(), verifySystemAuth: vi.fn(), browseCredentialKey: vi.fn(),
    proxyTest: vi.fn(), clipboardWriteText: vi.fn(), rdpPickClientBinary: vi.fn(),
    aiModels: vi.fn(), uploadBackgroundImage: vi.fn(), onSessionGroup: vi.fn(), sessionGroupTabs: vi.fn(),
  },
  store: {},
  unwrap: (value) => value,
  refresh: vi.fn(),
  updateAsset: vi.fn(),
  updateGroup: vi.fn(),
  updateCredential: vi.fn(),
  applyGroupTabs: vi.fn(),
  setHostedGroup: vi.fn(),
  connectionErrorMessage: (error) => error.message,
}));

function makeView(component, fields) {
  return { ...component.methods, $message: { error: vi.fn(), warning: vi.fn(), success: vi.fn() }, ...fields };
}

beforeEach(() => vi.clearAllMocks());

it('纯草稿未认领会话 ID 时也能持久化清空', async () => {
  const view = makeView(AiAssistantPanel, {
    workspace: true, sessionId: 'ai-workspace', convKey: 'ws:ais-draft', recordId: '',
    _aiLibraryRevision: store.aiLibraryRevision, _savedDraftKeys: new Set(),
    historyRows: [], drafts: {}, attachments: [], refreshHistory: vi.fn(),
  });
  api.aiWorkspaceDraft.mockResolvedValue({ ok: true, recordId: 'ais-draft' });
  await view.persistDraft('kept across restart');
  await view.persistDraft('');
  expect(api.aiWorkspaceDraft.mock.calls.map(([req]) => req.draft)).toEqual(['kept across restart', '']);
  expect(view._savedDraftKeys.size).toBe(0);
});

it('工作台保留服务端纯草稿的历史入口，隐藏无内容的配置记录', async () => {
  api.aiSessionList.mockResolvedValue({ sessions: [
    { id: 'ais-draft', hasDraft: true, messages: 0, steps: 0 },
    { id: 'ais-empty', hasDraft: false, messages: 0, steps: 0 },
  ] });
  const view = makeView(AiAssistantPanel, {
    workspace: true, available: true, seenRecords: {}, runningConvs: {}, _pendingSends: {},
  });
  await view.refreshHistory();
  expect(view.historyRows.map(({ id }) => id)).toEqual(['ais-draft']);
});

it('已删除会话的迟到附件被清理，不重建草稿', () => {
  const view = makeView(AiAssistantPanel, {
    workspace: true, convKey: 'ws:ais-current', sessionId: 'ai-workspace',
    _aiLibraryRevision: store.aiLibraryRevision, _deletedConvs: new Set(['ws:ais-deleted']),
    _restoredConvs: new Map(), drafts: {}, persistDraft: vi.fn(), dropAttachmentIds: vi.fn(),
  });
  view.applyAttachments({ files: [{ id: 'fixture' }] }, 'ws:ais-deleted', view.sessionId);
  expect(view.dropAttachmentIds).toHaveBeenCalledExactlyOnceWith(['fixture']);
  expect(view.persistDraft).not.toHaveBeenCalled();
  expect(view.drafts).toEqual({});
});

it('备份恢复只刷新命中的 AI 会话并保留其他草稿', () => {
  const key = 'ws:ais-restored';
  const view = makeView(AiAssistantPanel, {
    workspace: true, convKey: key, drafts: { [key]: { input: 'old' }, 'ws:ais-else': { input: 'keep' } },
    _restoredConvs: new Map(), _deletedConvs: new Set(), _savedDraftKeys: new Set([key]),
    _pendingSends: {}, _lastSent: {}, liveRows: {}, _holdQueues: {}, queuedByConv: {}, queued: [],
    loadHistory: vi.fn(), refreshHistory: vi.fn(),
  });
  view.onSessionsRestored([{ id: 'ais-restored', assetId: 'a-workspace', protocol: 'workspace' }]);
  expect(view.drafts).toEqual({ 'ws:ais-else': { input: 'keep' } });
  expect(view._savedDraftKeys.has(key)).toBe(false);
  expect(view._restoredConvs.get(key)).toBe(1);
  expect(view.loadHistory).toHaveBeenCalledExactlyOnceWith(true);
  expect(view.refreshHistory).toHaveBeenCalledOnce();
});

it('SSH 重连后旧请求失败不改动新会话的状态', async () => {
  const response = Promise.withResolvers();
  api.aiSend.mockReturnValue(response.promise);
  const view = makeView(AiAssistantPanel, {
    sessionId: 'ssh-old', convKey: '', _terminalRevision: 0, _lastSent: {}, _pendingSends: {},
    _restoredConvs: new Map(), _aiLibraryRevision: store.aiLibraryRevision, items: [],
    screenText: () => '', flushTypewriter: vi.fn(), startTurn: vi.fn(() => ({})),
    markConvRunning: vi.fn(), scrollToEnd: vi.fn(), turnTargets: async () => [],
    removeTurn: vi.fn(), logFail: vi.fn(), markConvIdle: vi.fn(), flushQueue: vi.fn(),
  });
  const sending = view.sendText('fixture', [], [], 'fixture');
  await vi.waitFor(() => expect(api.aiSend).toHaveBeenCalledOnce());
  view.sessionId = 'ssh-new';
  view._terminalRevision += 1;
  view.error = null;
  response.reject(new Error('old host failed'));
  await sending;
  expect(view.running).toBe(true);
  expect(view.error).toBeNull();
  expect(view.removeTurn).not.toHaveBeenCalled();
});

it('凭证表单的迟到校验不能取走下一条请求', () => {
  const callbacks = [];
  const form = { mode: 'inline', user: 'fixture', pass: 'test-only' };
  const view = makeView(ConnectAuthDialog, {
    requests: [{ requestId: 'first' }, { requestId: 'second' }],
    form, $nextTick: vi.fn(), $refs: { form: { validate: (cb) => callbacks.push(cb) } },
  });
  Object.defineProperty(view, 'active', { get: () => view.requests[0] });
  view.submit();
  view.requests.shift();
  view.resetForm();
  callbacks.shift()(true);
  expect(api.sessionAuthReply).not.toHaveBeenCalled();
  expect(view.active.requestId).toBe('second');
  Object.assign(view.form, form);
  view.submit();
  callbacks.shift()(true);
  expect(api.sessionAuthReply).toHaveBeenCalledExactlyOnceWith('second', expect.objectContaining({ user: 'fixture' }));
});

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

it('旧分组校验完成后不会提交新分组', async () => {
  const pending = Promise.withResolvers();
  store.groupDialog = { editId: 'old' };
  const view = makeView(GroupDialog, {
    visible: true, form: { name: 'old' }, $refs: { form: { validate: () => pending.promise } },
  });
  const saving = view.save();
  store.groupDialog = { editId: 'new' };
  view.form.name = 'new';
  pending.resolve(true);
  await saving;
  expect(updateGroup).not.toHaveBeenCalled();
});

it('改选 RDP 客户端后忽略旧文件选择结果', async () => {
  const pending = Promise.withResolvers();
  api.rdpPickClientBinary.mockReturnValue(pending.promise);
  const view = makeView(MethodAdvancedDialog, { visible: true, dlg: {}, form: { client: 'xfreerdp' } });
  MethodAdvancedDialog.created.call(view);
  const picking = view.runClientBrowse();
  view.form.client = 'wfreerdp';
  pending.resolve({ ok: true, path: 'old-client' });
  await picking;
  expect(view.form.clientPath).toBeUndefined();
});

it('模型列表只写入请求所属的选择器', async () => {
  const slow = Promise.withResolvers();
  api.aiModels.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ models: ['model-b'] });
  const view = makeView(SettingsAi, {});
  const service = (id) => ({ id, baseUrl: 'https://fixture.invalid', apiKey: 'fixture', models: [] });
  const previous = view.openModelPicker(service('a'));
  await view.openModelPicker(service('b'));
  slow.resolve({ models: ['model-a'] });
  await previous;
  expect(view.picker.rows.map(({ id }) => id)).toEqual(['model-b']);
});

it('旧认证结果不会展开替换草稿的搜索 Key', async () => {
  const pending = Promise.withResolvers();
  api.verifySystemAuth.mockReturnValue(pending.promise);
  const view = makeView(SettingsAi, { searchKey: { visible: false }, ai: { search: { apiKey: 'old' } } });
  const revealing = view.onToggleSearchKeyVisible();
  view.searchKey = { visible: false };
  view.ai.search = { apiKey: 'new' };
  pending.resolve({ ok: true });
  await revealing;
  expect(view.searchKey.visible).toBe(false);
});

it('独立窗口收到推送后不应用过期的初始快照', async () => {
  const pending = Promise.withResolvers();
  api.sessionGroupTabs.mockReturnValue(pending.promise);
  const view = makeView(SessionWindow, { groupId: 'fixture' });
  const load = vi.spyOn(view, 'loadGroup');
  SessionWindow.created.call(view);
  const receive = api.onSessionGroup.mock.calls[0][0];
  receive({ groupId: 'fixture', tabs: [{ id: 'current' }] });
  pending.resolve({ tabs: [{ id: 'removed' }] });
  await load.mock.results[0].value;
  expect(applyGroupTabs).toHaveBeenCalledExactlyOnceWith([{ id: 'current' }]);
});

it('独立窗口尚未收到页签快照时仍会确认关闭活动会话', async () => {
  const confirmation = Promise.withResolvers();
  store.tabs = [];
  const answerClose = vi.fn();
  const view = makeView(SessionWindow, { $confirm: vi.fn(() => confirmation.promise), answerClose });
  view.confirmClose({ tabIds: ['active', 'idle'], activeTabIds: ['active'] });
  expect(view.$confirm).toHaveBeenCalledOnce();
  expect(answerClose).not.toHaveBeenCalled();
  confirmation.reject();
  await confirmation.promise.catch(() => {});
  expect(answerClose).toHaveBeenCalledExactlyOnceWith(false, 1);
});

it('设置重置后忽略背景图上传回包', async () => {
  const pending = Promise.withResolvers();
  api.uploadBackgroundImage.mockReturnValue(pending.promise);
  vi.stubGlobal('FileReader', class {
    readAsDataURL() {
      this.result = 'data:image/png;base64,AA==';
      this.onload();
    }
  });
  const view = makeView(SettingsAppearance, { $emit: vi.fn() });
  SettingsAppearance.created.call(view);
  try {
    const uploading = view.uploadBgImage({ file: { name: 'fixture.png' } });
    await Promise.resolve();
    expect(api.uploadBackgroundImage).toHaveBeenCalledOnce();
    view.reset();
    pending.resolve({ name: 'old.png' });
    await uploading;
    expect(view.$emit).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('已有背景图时阻止上传，删除后才允许上传新图', async () => {
  api.uploadBackgroundImage.mockResolvedValue({ name: 'replacement.png' });
  vi.stubGlobal('FileReader', class {
    readAsDataURL() {
      this.result = 'data:image/png;base64,AA==';
      this.onload();
    }
  });
  const view = makeView(SettingsAppearance, { bgImage: 'original.png', $emit: vi.fn() });
  SettingsAppearance.created.call(view);
  try {
    const file = { name: 'fixture.png', type: 'image/png', size: 1 };
    await view.uploadBgImage({ file });
    expect(api.uploadBackgroundImage).not.toHaveBeenCalled();
    view.clearBgImage();
    expect(view.$emit).toHaveBeenCalledWith('update:bg-image', '');
    view.bgImage = '';
    await view.uploadBgImage({ file });
    expect(api.uploadBackgroundImage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ removedCurrent: true }));
    expect(view.$emit).toHaveBeenCalledWith('update:bg-image', 'replacement.png');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('旧凭证表单校验完成后不会更新新凭证', async () => {
  const response = Promise.withResolvers();
  const view = makeView(CredentialDialog, {
    formOpen: true, editId: 'old', form: { name: 'old', user: 'fixture' },
    $refs: { form: { validate: () => response.promise } },
  });
  const saving = view.save();
  view.editId = 'new';
  view.form = { name: 'new', user: 'fixture' };
  response.resolve(true);
  await saving;
  expect(updateCredential).not.toHaveBeenCalled();
  expect(view.formOpen).toBe(true);
});

it.each([
  [MethodAuthDialog, 'methodAuthResult'],
  [MethodAdvancedDialog, 'methodAdvancedResult'],
])('访问方式弹窗更换草稿后忽略旧校验', async (component, key) => {
  store[key] = null;
  const response = Promise.withResolvers();
  const view = makeView(component, {
    visible: true, dlg: { methodId: 'ssh' }, methodId: 'ssh', form: {},
    $refs: { form: { validate: () => response.promise } },
    validateForm: () => response.promise,
  });
  const saving = view.confirm();
  view.dlg = { methodId: 'rdp' };
  view.form = {};
  response.resolve(true);
  await saving;
  expect(view.visible).toBe(true);
  expect(store[key]).toBeNull();
});

it('旧访问方式的验证回包不显示新草稿口令', async () => {
  const response = Promise.withResolvers();
  api.verifySystemAuth.mockReturnValue(response.promise);
  const view = makeView(MethodAuthDialog, { visible: true, dlg: {}, passVisible: false, form: { pass: 'fixture' } });
  const revealing = view.onTogglePassVisible();
  view.dlg = {};
  view.form = { pass: 'new-fixture' };
  response.resolve({ ok: true });
  await revealing;
  expect(view.passVisible).toBe(false);
});
