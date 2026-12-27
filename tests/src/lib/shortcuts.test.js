import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ElMessageBox } from 'element-plus';
import { currentBindings, installShortcuts, IS_MAC } from '@/src/lib/shortcuts';
import {
  api, applyDetached, applyGroupTabs, closeTab, focusSessionTab, layoutRegionOfTab,
  layoutSplitTab, openTab, setHostedGroup, store,
} from '@/src/store';

vi.mock('element-plus', () => ({ ElMessage: { info: vi.fn(), error: vi.fn() }, ElMessageBox: { confirm: vi.fn() } }));
vi.mock('@/src/api', () => ({
  api: { sessionTabCopy: vi.fn(), sshDisconnect: vi.fn() },
  unwrap: (value) => value,
}));

let uninstall;
let keydown;
function press(code, shiftKey = false, altKey = false, overrides = {}) {
  keydown({
    code, shiftKey, altKey, ctrlKey: !altKey && !IS_MAC, metaKey: !altKey && IS_MAC,
    preventDefault() {}, stopPropagation() {},
    ...overrides,
  });
}

function ssh(id) {
  return { id, kind: 'ssh', assetId: 'demo', connState: 'ready', liveSessionId: id, closable: true };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('window', { addEventListener: (_, handler) => { keydown = handler; }, removeEventListener() {} });
  uninstall = installShortcuts();
  api.sshDisconnect.mockResolvedValue({});
  api.sessionTabCopy.mockResolvedValue({ ok: true });
  store.snapshot.groups = [{ nodes: [{ id: 'demo', methods: { ssh: {} } }] }];
  store.tabs = [{ id: 'home', closable: false }];
  store.activeTab = 'home';
});

afterEach(() => {
  uninstall();
  vi.unstubAllGlobals();
  setHostedGroup('');
});

it('关闭中间页签后快捷键只关闭当前可见的下一枚', () => {
  for (const id of ['a', 'b', 'c', 'd']) openTab(ssh(id));
  focusSessionTab('b');
  closeTab('b');
  expect(store.layout.active).toBe('c');
  expect(store.activeTab).toBe('c');
  press('KeyW', true);
  expect(api.sshDisconnect.mock.calls).toEqual([['b'], ['c']]);
});

it('快捷键切回首页时保留首页组件和监控状态', () => {
  openTab(ssh('first'));
  const previous = store.tabRefreshKeys.home;
  press('KeyT');
  expect(store.activeTab).toBe('home');
  expect(store.tabRefreshKeys.home).toBe(previous);
});

it('按住强制关闭组合键时只关闭一条页签', () => {
  openTab(ssh('first'));
  openTab(ssh('second'));
  press('KeyW', true);
  press('KeyW', true, false, { repeat: true });
  expect(api.sshDisconnect.mock.calls).toEqual([['second']]);
  expect(store.activeTab).toBe('first');
});

it('子窗口的设置快捷键不会阻止后续页签快捷键', () => {
  uninstall();
  uninstall = installShortcuts(undefined, { isMainWindow: () => false });
  const previous = store.settingsDialog;
  store.settingsDialog = false;
  try {
    setHostedGroup('group');
    applyGroupTabs([ssh('first')]);
    press('KeyS', false, true, { ctrlKey: !IS_MAC, metaKey: IS_MAC });
    expect(store.settingsDialog).toBe(false);
    press('KeyW', true);
    expect(api.sshDisconnect.mock.calls).toEqual([['first']]);
  } finally {
    store.settingsDialog = previous;
  }
});

it('AltGr 输入不触发配置中的 Ctrl+Alt 组合键', () => {
  const settings = store.snapshot.settings;
  const hidden = store.treeHidden;
  try {
    store.snapshot.settings = { shortcuts: { 'sidebar.toggle': ['Ctrl+Alt+Q'] } };
    press('KeyQ', false, true, { ctrlKey: true, getModifierState: (key) => key === 'AltGraph' });
    expect(store.treeHidden).toBe(hidden);
    press('KeyQ', false, true, { ctrlKey: true, getModifierState: () => false });
    expect(store.treeHidden).toBe(!hidden);
  } finally {
    store.snapshot.settings = settings;
    store.treeHidden = hidden;
  }
});

it('快捷键配置未变化时复用解析结果，嵌套编辑和整体替换后立即生效', () => {
  const previous = store.snapshot.settings;
  try {
    store.snapshot.settings = { shortcuts: { 'sidebar.toggle': ['Ctrl+Alt+Q'] } };
    const first = currentBindings();
    expect(currentBindings()).toBe(first);
    store.snapshot.settings.shortcuts['sidebar.toggle'][0] = 'Ctrl+Alt+Z';
    expect(currentBindings()['sidebar.toggle']).toEqual(['Ctrl+Alt+Z']);
    expect(currentBindings()).not.toBe(first);
    store.snapshot.settings = { shortcuts: { 'sidebar.toggle': ['Ctrl+Alt+X'] } };
    expect(currentBindings()['sidebar.toggle']).toEqual(['Ctrl+Alt+X']);
  } finally {
    store.snapshot.settings = previous;
  }
});

it('旧关闭确认不能关闭复用相同 ID 的新会话', async () => {
  const confirm = Promise.withResolvers();
  ElMessageBox.confirm.mockReturnValueOnce(confirm.promise);
  openTab({ ...ssh('same-tab'), liveSessionId: 'old-session' });
  press('KeyW');
  closeTab('same-tab');
  openTab({ ...ssh('same-tab'), liveSessionId: 'new-session' });
  confirm.resolve();
  await confirm.promise;
  expect(api.sshDisconnect.mock.calls).toEqual([['old-session']]);
  expect(store.tabs.at(-1).liveSessionId).toBe('new-session');
});

it('独立窗口快照刷新后，关闭确认仍能关闭原会话', async () => {
  setHostedGroup('group');
  const source = ssh('source');
  applyGroupTabs([source]);
  const confirm = Promise.withResolvers();
  ElMessageBox.confirm.mockReturnValueOnce(confirm.promise);
  press('KeyW');
  applyGroupTabs([{ ...source }, ssh('incoming')]);
  confirm.resolve();
  await confirm.promise;
  expect(api.sshDisconnect.mock.calls).toEqual([['source']]);
  expect(store.tabs.map((tab) => tab.id)).toEqual(['incoming']);
});

it('移除独立分屏后焦点回到可见页签，跳过已拆出的副本', () => {
  for (const id of ['a', 'b', 'c']) openTab(ssh(id));
  applyDetached('b', true);
  layoutSplitTab('c', layoutRegionOfTab('c'), 'right');
  closeTab('c');
  expect(store.layout.active).toBe('a');
  expect(store.activeTab).toBe('a');
});

it.each(['vnc', 'rdp', 'ssh', 'telnet'])('%s 活动会话普通关闭可取消，强制关闭跳过确认', async (kind) => {
  ElMessageBox.confirm.mockRejectedValueOnce(new Error('cancel'));
  openTab({ id: 'test', kind, closable: true, connState: kind === 'ssh' ? 'connecting' : 'ready' });
  press('KeyW');
  await Promise.resolve();
  expect(ElMessageBox.confirm).toHaveBeenCalledOnce();
  expect(store.activeTab).toBe('test');
  press('KeyW', true);
  expect(store.activeTab).toBe('home');
  expect(ElMessageBox.confirm).toHaveBeenCalledOnce();
});

it.each([false, true])('独立窗口等主进程分配复制页签，再按需分屏 split=%s', async (split) => {
  setHostedGroup('group');
  const source = ssh('ssh-demo-ssh');
  applyGroupTabs([source]);
  press(split ? 'KeyR' : 'KeyD', true, split);
  await Promise.resolve();
  expect(api.sessionTabCopy).toHaveBeenCalledExactlyOnceWith({ tabId: source.id, requestId: expect.any(String) });
  expect(store.tabs).toHaveLength(1);
  const [{ requestId }] = api.sessionTabCopy.mock.calls[0];
  const unrelated = ssh('dropped');
  const copy = { ...ssh('ssh-demo-ssh-3'), copyRequestId: requestId };
  applyGroupTabs([source, unrelated]);
  expect(layoutRegionOfTab(unrelated.id)).toBe(layoutRegionOfTab(source.id));
  applyGroupTabs([source, unrelated, copy]);
  applyGroupTabs([source, unrelated, copy]);
  expect(store.activeTab).toBe(copy.id);
  expect(layoutRegionOfTab(source.id) !== layoutRegionOfTab(copy.id)).toBe(split);
  expect(layoutRegionOfTab(unrelated.id)).toBe(layoutRegionOfTab(source.id));
  expect(store.tabs.map((tab) => tab.id)).toEqual([source.id, unrelated.id, copy.id]);
});

it('并发复制按各自请求落位，即使两份结果一起到达', async () => {
  setHostedGroup('group');
  const source = ssh('ssh-demo-ssh');
  applyGroupTabs([source]);
  press('KeyR', true, true);
  press('KeyD', true);
  await Promise.resolve();
  const [[split], [duplicate]] = api.sessionTabCopy.mock.calls;
  const inline = { ...ssh('ssh-demo-ssh-2'), copyRequestId: duplicate.requestId };
  const side = { ...ssh('ssh-demo-ssh-3'), copyRequestId: split.requestId };
  applyGroupTabs([source, inline, side]);
  expect(store.layout.dir).toBe('row');
  expect(layoutRegionOfTab(inline.id)).toBe(layoutRegionOfTab(source.id));
  expect(layoutRegionOfTab(side.id)).not.toBe(layoutRegionOfTab(source.id));
});
