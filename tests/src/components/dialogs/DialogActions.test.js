import { beforeEach, expect, it, vi } from 'vitest';
import { api, store, findAsset, updateGroup, updateCredential, applyGroupTabs, layoutSetSplitRatio } from '@/src/store';
import AssetDialog from '@/src/components/dialogs/AssetDialog.vue';
import BackupDialog from '@/src/components/dialogs/BackupDialog.vue';
import ConnectAuthDialog from '@/src/components/dialogs/ConnectAuthDialog.vue';
import CredentialDialog from '@/src/components/dialogs/CredentialDialog.vue';
import ClosePromptDialog from '@/src/components/dialogs/ClosePromptDialog.vue';
import SettingsShortcuts from '@/src/components/dialogs/settings/SettingsShortcuts.vue';
import SettingsGeneral from '@/src/components/dialogs/settings/SettingsGeneral.vue';
import SettingsData from '@/src/components/dialogs/settings/SettingsData.vue';
import SettingsAbout from '@/src/components/dialogs/settings/SettingsAbout.vue';
import GroupDialog from '@/src/components/dialogs/GroupDialog.vue';
import MethodAuthDialog from '@/src/components/dialogs/MethodAuthDialog.vue';
import MethodAdvancedDialog from '@/src/components/dialogs/MethodAdvancedDialog.vue';
import SettingsAi from '@/src/components/dialogs/settings/SettingsAi.vue';
import SettingsAppearance from '@/src/components/dialogs/settings/SettingsAppearance.vue';
import AiRulesDialog from '@/src/components/dialogs/settings/AiRulesDialog.vue';
import PaneLayout from '@/src/components/session/PaneLayout.vue';
import { reactive, watch } from 'vue';
import SessionWindow from '@/src/components/views/SessionWindow.vue';
import AiAssistantPanel from '@/src/components/panels/AiAssistantPanel.vue';

vi.mock('@/src/store', () => ({
  api: {
    aiWorkspaceDraft: vi.fn(), aiSessionList: vi.fn(), aiSend: vi.fn(),
    sessionAuthReply: vi.fn(), backupImport: vi.fn(), verifySystemAuth: vi.fn(), browseCredentialKey: vi.fn(),
    proxyTest: vi.fn(), clipboardWriteText: vi.fn(), rdpPickClientBinary: vi.fn(), rdpProbeClient: vi.fn(),
    aiModels: vi.fn(), aiSearchTest: vi.fn(), browseFileEditor: vi.fn(), uploadBackgroundImage: vi.fn(), onSessionGroup: vi.fn(), sessionGroupTabs: vi.fn(),
    sshDefaultStatus: vi.fn(), setSshDefault: vi.fn(),
    onClosePrompt: vi.fn(), resolveClose: vi.fn(),
    sessionTest: vi.fn(),
  },
  store: {},
  findAsset: vi.fn(),
  findTab: vi.fn(),
  unwrap: (value) => value,
  refresh: vi.fn(),
  checkForUpdates: vi.fn(),
  updateAsset: vi.fn(),
  updateGroup: vi.fn(),
  updateCredential: vi.fn(),
  applyGroupTabs: vi.fn(),
  layoutSetSplitRatio: vi.fn(),
  setHostedGroup: vi.fn(),
  connectionErrorMessage: (error) => error.message,
}));

function makeView(component, fields) {
  return { ...component.methods, $message: { error: vi.fn(), warning: vi.fn(), success: vi.fn() }, ...fields };
}

it('新建资产默认允许 AI 控制，编辑或复制沿用原值', async () => {
  const previous = store.assetDialog;
  const group = { id: 'group' };
  const asset = { id: 'asset', name: 'Fixture', aiAccess: 'deny' };
  const view = makeView(AssetDialog, { ...AssetDialog.data(), groups: [group], $nextTick: vi.fn() });
  try {
    expect(view.form.aiAccess).toBe('allow');
    for (const key of ['editId', 'cloneId']) {
      store.assetDialog = { visible: true, [key]: asset.id };
      findAsset.mockReturnValueOnce({ group, asset });
      await view.load();
      expect(view.form.aiAccess).toBe('deny');
    }
    store.assetDialog = { visible: true };
    await view.load();
    expect(view.form.aiAccess).toBe('allow');
  } finally {
    store.assetDialog = previous;
  }
});

it('资产弹窗重开后忽略旧探测结果，保留新请求的加载状态', async () => {
  const previous = store.assetDialog;
  store.assetDialog = { visible: true };
  const first = Promise.withResolvers();
  const started = Promise.withResolvers();
  const second = Promise.withResolvers();
  api.sessionTest.mockImplementationOnce(() => {
    started.resolve();
    return first.promise;
  }).mockReturnValueOnce(second.promise);
  const view = makeView(AssetDialog, {
    visible: true, form: { host: 'fixture.invalid', auth: { mode: 'none' } }, draft: {},
    $refs: { form: { validateField: vi.fn().mockResolvedValue(true) } },
  });
  const row = { id: 'telnet', conf: { port: 23 }, meta: { nameKey: 'asset.test' } };
  try {
    const pending = view.testMethod(row);
    await view.testMethod(row);
    await started.promise;
    expect(api.sessionTest).toHaveBeenCalledOnce();

    view.visible = false;
    AssetDialog.watch.visible.call(view, false);
    store.assetDialog = { visible: true };
    view.visible = true;
    const next = view.testMethod(row);
    first.resolve({ ok: false, code: 'ECONNREFUSED' });
    await pending;
    expect(view.$message.error).not.toHaveBeenCalled();
    expect(view.testing).toBe(true);

    second.resolve({ ok: true, latencyMs: 10 });
    await next;
    expect(view.$message.success).toHaveBeenCalledOnce();
    expect(view.testing).toBe(false);
  } finally {
    store.assetDialog = previous;
  }
});

it('关窗询问重复到达时保留用户选项，确认动画期间不重新打开', async () => {
  const response = Promise.withResolvers();
  api.onClosePrompt.mockClear();
  api.resolveClose.mockClear().mockReturnValueOnce(response.promise);
  const view = makeView(ClosePromptDialog, ClosePromptDialog.data());
  ClosePromptDialog.created?.call(view);
  ClosePromptDialog.mounted.call(view);
  const prompt = api.onClosePrompt.mock.calls[0][0];
  prompt();
  view.choice = 'quit';
  view.remember = true;
  prompt();
  expect(view.choice).toBe('quit');
  expect(view.remember).toBe(true);
  view.confirm();
  prompt();
  expect(view.visible).toBe(false);
  const closing = view.onCloseFinished();
  prompt();
  expect(view.visible).toBe(false);
  response.resolve(true);
  await closing;
  expect(api.resolveClose).toHaveBeenCalledExactlyOnceWith('quit', true);
  prompt();
  expect(view.visible).toBe(true);
  expect(view.choice).toBe('minimize');
});

it('快捷键录制在设置窗口失焦时取消，不接收返回窗口后的按键', () => {
  const window = new EventTarget();
  const document = new EventTarget();
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  const view = makeView(SettingsShortcuts, { shortcuts: {}, $emit: vi.fn() });
  try {
    view.startScRecord('app.settings', 0);
    expect(view.scRecorder).toMatchObject({ id: 'app.settings' });
    window.dispatchEvent(new Event('blur'));
    expect(view.scRecorder).toBeNull();
    window.dispatchEvent(Object.assign(new Event('keydown'), { code: 'KeyQ', ctrlKey: true, key: 'q' }));
    expect(view.$emit).not.toHaveBeenCalled();
  } finally {
    view.stopScRecord();
    vi.unstubAllGlobals();
  }
});

it('递归分屏只让根实例深度监听整棵布局树', () => {
  const previous = store.layout;
  store.layout = reactive({ type: 'split', ratio: 0.5 });
  const root = vi.fn();
  const child = vi.fn();
  const stops = [
    watch(() => PaneLayout.computed.layoutTree.call({ root: true }), root, { deep: true, flush: 'sync' }),
    watch(() => PaneLayout.computed.layoutTree.call({ root: false }), child, { deep: true, flush: 'sync' }),
  ];
  try {
    store.layout.ratio = 0.6;
    expect(root).toHaveBeenCalledOnce();
    expect(child).not.toHaveBeenCalled();
  } finally {
    stops.forEach((stop) => stop());
    store.layout = previous;
  }
});

it('分屏拖动中卸载会清除鼠标监听并恢复原有全局样式', () => {
  const document = Object.assign(new EventTarget(), { body: { style: { cursor: 'crosshair', userSelect: 'text' } } });
  vi.stubGlobal('document', document);
  layoutSetSplitRatio.mockReturnValue(true);
  const view = makeView(PaneLayout, {
    root: false, node: { type: 'split', dir: 'row', ratio: 0.5 },
    $el: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) },
  });
  PaneLayout.created.call(view);
  try {
    view.startDivider({ button: 0, preventDefault() {} });
    PaneLayout.beforeUnmount.call(view);
    document.dispatchEvent(Object.assign(new Event('mousemove'), { clientX: 80 }));
    expect(view.node.ratio).toBe(0.5);
    expect(layoutSetSplitRatio).not.toHaveBeenCalled();
    expect(document.body.style).toEqual({ cursor: 'crosshair', userSelect: 'text' });
  } finally {
    document.dispatchEvent(new Event('mouseup'));
    vi.unstubAllGlobals();
  }
});

it.each(['close', 'reopen', 'unmount', 'change input'])('AI 规则校验迟到时不应用过期的修改 (%s)', async (change) => {
  let validate;
  const view = makeView(AiRulesDialog, {
    ...AiRulesDialog.data(), modelValue: true, rules: [], $emit: vi.fn(),
    $refs: { editorForm: { validate: (callback) => { validate = callback; } } },
  });
  AiRulesDialog.created.call(view);
  view.editing = { mode: 'add', action: 'shell', resource: 'fixture', effect: 'ask' };
  const pending = view.apply();
  if (change === 'unmount') AiRulesDialog.beforeUnmount.call(view);
  else if (change === 'change input') view.editing.resource = 'changed';
  else {
    view.close();
    view.modelValue = false;
    if (change === 'reopen') {
      view.modelValue = true;
      view.prepare();
    }
  }
  validate(true);
  await pending;
  await Promise.resolve();
  expect(view.draft).toEqual([]);
  expect(view.$emit.mock.calls.some(([event]) => event === 'apply')).toBe(false);
});

it('AI 规则重复点击应用只提交一次，并保留正常校验与关闭行为', async () => {
  let validate;
  const form = { validate: vi.fn((callback) => { validate = callback; }) };
  const view = makeView(AiRulesDialog, {
    ...AiRulesDialog.data(), modelValue: true, rules: [], $emit: vi.fn(), $refs: { editorForm: form },
  });
  AiRulesDialog.created.call(view);
  view.editing = { mode: 'add', action: 'shell', resource: 'fixture', effect: 'ask' };
  const pending = view.apply();
  view.apply();
  expect(form.validate).toHaveBeenCalledOnce();
  validate(true);
  await pending;
  expect(view.draft).toMatchObject([{ action: 'shell', resource: 'fixture', effect: 'ask' }]);
  expect(view.$emit.mock.calls.map(([event]) => event)).toEqual(['apply', 'update:modelValue']);
});

it('代理测试防止重复请求，失效的旧结果不会覆盖当前加载状态或弹出提示', async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  api.proxyTest.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const view = makeView(SettingsGeneral, { ...SettingsGeneral.data(), active: true, network: { proxyMode: 'manual' } });
  SettingsGeneral.created.call(view);
  const old = view.test();
  const duplicate = view.test();
  expect(api.proxyTest).toHaveBeenCalledTimes(1);
  SettingsGeneral.watch.network.handler.call(view);
  view.network = { proxyMode: 'none' };
  const current = view.test();
  first.resolve({ ok: true, reachable: true, status: 200 });
  await Promise.all([old, duplicate]);
  expect(view.testing).toBe(true);
  expect(view.$message.success).not.toHaveBeenCalled();
  second.resolve({ ok: true, reachable: true, status: 200 });
  await current;
  expect(view.testing).toBe(false);
  expect(view.$message.success).toHaveBeenCalledOnce();
});

it.each(['inactive', 'unmount'])('代理测试的迟到错误在 %s 后不再提示', async (change) => {
  const response = Promise.withResolvers();
  api.proxyTest.mockReturnValue(response.promise);
  const view = makeView(SettingsGeneral, { ...SettingsGeneral.data(), active: true, network: { proxyMode: 'none' } });
  SettingsGeneral.created.call(view);
  const pending = view.test();
  if (change === 'inactive') {
    view.active = false;
    SettingsGeneral.watch.active.call(view, false);
  } else SettingsGeneral.beforeUnmount.call(view);
  response.reject(new Error('old failure'));
  await pending;
  expect(view.testing).toBe(false);
  expect(view.$message.error).not.toHaveBeenCalled();
});

it.each(['replace', 'reset', 'choose again'])('旧完全访问确认不改变新的设置意图 (%s)', async (change) => {
  const confirm = Promise.withResolvers();
  const view = makeView(SettingsAi, { ...SettingsAi.data(), $confirm: () => confirm.promise });
  SettingsAi.created.call(view);
  view.setAiPermission('full');
  if (change === 'replace') view.applySeed({ permission: 'ask' });
  else if (change === 'reset') view.reset();
  else view.setAiPermission('auto');
  const expected = view.ai.permission;
  confirm.resolve();
  await confirm.promise;
  expect(view.ai.permission).toBe(expected);
});

it.each([true, false])('当前完全访问确认仍按用户答复生效 (%s)', async (confirmed) => {
  const answer = Promise.withResolvers();
  const view = makeView(SettingsAi, { ...SettingsAi.data(), $confirm: () => answer.promise });
  SettingsAi.created.call(view);
  const previous = view.ai.permission;
  view.setAiPermission('full');
  if (confirmed) answer.resolve();
  else answer.reject(new Error('canceled'));
  await answer.promise.catch(() => {});
  expect(view.ai.permission).toBe(confirmed ? 'full' : previous);
});

it.each([false, true])('重置设置后旧搜索测试不覆盖新请求的提示和加载状态 (%s)', async (failed) => {
  const previous = Promise.withResolvers();
  const current = Promise.withResolvers();
  api.aiSearchTest.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
  const view = makeView(SettingsAi, { ...SettingsAi.data() });
  SettingsAi.created.call(view);
  view.ai.search = { provider: 'tavily', apiKey: 'fixture-only' };
  const old = view.testSearch();
  view.reset();
  const next = view.testSearch();
  try {
    if (failed) previous.reject(new Error('previous request failed'));
    else previous.resolve({});
    await old;
    expect(view.searchTesting).toBe(true);
    expect(view.$message.success).not.toHaveBeenCalled();
    expect(view.$message.error).not.toHaveBeenCalled();
  } finally {
    current.resolve({});
    await next;
  }
  expect(view.searchTesting).toBe(false);
  expect(view.$message.success).toHaveBeenCalledOnce();
});

it.each([false, true])('重置设置后旧编辑器选择不写入新草稿 (%s)', async (failed) => {
  const previous = Promise.withResolvers();
  const current = Promise.withResolvers();
  api.browseFileEditor.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
  const view = makeView(SettingsData, { ...SettingsData.data(), $emit: vi.fn() });
  SettingsData.created.call(view);
  const old = view.browseEditor();
  view.reset();
  const next = view.browseEditor();
  try {
    if (failed) previous.reject(new Error('previous picker failed'));
    else previous.resolve({ path: 'previous-editor' });
    await old;
    expect(view.$emit).not.toHaveBeenCalled();
    expect(view.$message.error).not.toHaveBeenCalled();
    expect(view.pickingEditor).toBe(true);
  } finally {
    current.resolve({ path: 'current-editor' });
    await next;
  }
  expect(view.$emit).toHaveBeenCalledExactlyOnceWith('update:file-editor', 'current-editor');
  expect(view.pickingEditor).toBe(false);
});

it('切换搜索服务商后忽略旧测试结果', async () => {
  const response = Promise.withResolvers();
  api.aiSearchTest.mockReturnValueOnce(response.promise);
  const view = makeView(SettingsAi, { ...SettingsAi.data() });
  SettingsAi.created.call(view);
  view.ai.search = { provider: 'tavily', apiKey: 'fixture-only', baseUrl: 'https://fixture.invalid' };
  const testing = view.testSearch();
  view.ai.search.provider = 'brave';
  view.onSearchProviderChange();
  response.resolve({});
  await testing;
  expect(view.searchTesting).toBe(false);
  expect(view.ai.search.baseUrl).toBe('');
  expect(view.$message.success).not.toHaveBeenCalled();
});

it.each([false, true])('数据设置卸载后忽略编辑器选择结果 (%s)', async (failed) => {
  const response = Promise.withResolvers();
  api.browseFileEditor.mockReturnValueOnce(response.promise);
  const view = makeView(SettingsData, { ...SettingsData.data(), $emit: vi.fn() });
  SettingsData.created.call(view);
  const picking = view.browseEditor();
  SettingsData.beforeUnmount.call(view);
  if (failed) response.reject(new Error('picker closed'));
  else response.resolve({ path: 'previous-editor' });
  await picking;
  expect(view.$emit).not.toHaveBeenCalled();
  expect(view.$message.error).not.toHaveBeenCalled();
});

beforeEach(() => vi.clearAllMocks());

it.each([false, true])('关于页重置后旧更新检查不覆盖新检查状态 (%s)', async (failed) => {
  const { checkForUpdates } = await import('@/src/store');
  const previous = Promise.withResolvers();
  const current = Promise.withResolvers();
  checkForUpdates.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
  const view = makeView(SettingsAbout, { ...SettingsAbout.data() });
  SettingsAbout.created.call(view);
  const old = view.checkUpdate();
  view.reset();
  const next = view.checkUpdate();
  try {
    if (failed) previous.reject(new Error('old check failed'));
    else previous.resolve({ hasUpdate: false, current: '1.0.0' });
    await old;
    expect(view.checkingUpdate).toBe(true);
    expect(view.$message.error).not.toHaveBeenCalled();
    expect(view.$message.success).not.toHaveBeenCalled();
  } finally {
    current.resolve({ hasUpdate: true });
    await next;
  }
  expect(view.checkingUpdate).toBe(false);
});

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
  SettingsGeneral.created.call(view);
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

it.each([false, true])('RDP 旧探测不影响同类型的新表单和加载状态（失败 %s）', async (failed) => {
  const previous = Promise.withResolvers();
  const current = Promise.withResolvers();
  api.rdpProbeClient.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
  const view = makeView(MethodAdvancedDialog, {
    visible: true, dlg: {}, form: { client: 'xfreerdp' }, clearFieldErrors: vi.fn(),
  });
  MethodAdvancedDialog.created.call(view);
  const old = view.runClientProbe();
  view.dlg = {};
  view.form = { client: 'xfreerdp' };
  view.probing = false;
  const next = view.runClientProbe();
  try {
    if (failed) previous.reject(new Error('previous probe failed'));
    else previous.resolve({ ok: true, path: 'previous-client' });
    await old;
    expect(view.form.clientPath).toBeUndefined();
    expect(view.probing).toBe(true);
    expect(view.$message.success).not.toHaveBeenCalled();
    expect(view.$message.warning).not.toHaveBeenCalled();
  } finally {
    current.resolve({ ok: true, path: 'current-client' });
    await next;
  }
  expect(view.form.clientPath).toBe('current-client');
  expect(view.probing).toBe(false);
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

it('SSH 默认终端开关读取系统状态并在窗口聚焦时同步', async () => {
  const add = vi.fn();
  const remove = vi.fn();
  globalThis.window = { addEventListener: add, removeEventListener: remove };
  try {
    api.sshDefaultStatus.mockResolvedValue({ available: true, enabled: false });
    const view = makeView(SettingsGeneral, { _disposed: false, sshDefaultBusy: false });
    SettingsGeneral.created.call(view);
    await vi.waitFor(() => expect(view.sshDefaultAvailable).toBe(true));
    api.sshDefaultStatus.mockResolvedValue({ available: true, enabled: true });
    const onFocus = add.mock.calls.find(([event]) => event === 'focus')[1];
    await onFocus.call(view);
    expect(view.sshDefault).toBe(true);
    SettingsGeneral.beforeUnmount.call(view);
    expect(remove).toHaveBeenCalledWith('focus', view.loadSshDefault);
  } finally {
    delete globalThis.window;
  }
});

it('SSH 默认终端开关按主进程回执显示真实状态', async () => {
  api.setSshDefault.mockResolvedValueOnce({ enabled: false }).mockResolvedValueOnce({ enabled: true });
  const view = makeView(SettingsGeneral, { _disposed: false, sshDefaultBusy: false });
  await SettingsGeneral.methods.setSshDefault.call(view, true);
  expect(api.setSshDefault).toHaveBeenCalledWith(true);
  expect(view.sshDefault).toBe(false);
  await SettingsGeneral.methods.setSshDefault.call(view, true);
  expect(view.sshDefault).toBe(true);
});

it.each([[1, 0], [0.75, 25], [0, 100]])('不透明度 %s 对应透明度百分比 %s', (uiOpacity, percent) => {
  const view = makeView(SettingsAppearance, { uiOpacity, $emit: vi.fn() });
  expect(SettingsAppearance.computed.transparencyPercent.call(view)).toBe(percent);
  expect(SettingsAppearance.methods.formatPercent(percent)).toBe(`${percent}%`);
  SettingsAppearance.methods.onTransparencyInput.call(view, percent);
  expect(view.$emit).toHaveBeenCalledWith('opacity-input', uiOpacity);
});
