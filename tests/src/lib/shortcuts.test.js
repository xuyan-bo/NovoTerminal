import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ElMessageBox } from 'element-plus';
import { installShortcuts, IS_MAC } from '@/src/lib/shortcuts';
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
function press(code, shiftKey = false, altKey = false) {
  keydown({
    code, shiftKey, altKey, ctrlKey: !altKey && !IS_MAC, metaKey: !altKey && IS_MAC,
    preventDefault() {}, stopPropagation() {},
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
  expect(api.sessionTabCopy).toHaveBeenCalledExactlyOnceWith({ tabId: source.id });
  expect(store.tabs).toHaveLength(1);
  const copy = ssh('ssh-demo-ssh-3');
  applyGroupTabs([source, copy]);
  applyGroupTabs([source, copy]);
  expect(store.activeTab).toBe(copy.id);
  expect(layoutRegionOfTab(source.id) !== layoutRegionOfTab(copy.id)).toBe(split);
  expect(store.tabs.map((tab) => tab.id)).toEqual([source.id, copy.id]);
});
