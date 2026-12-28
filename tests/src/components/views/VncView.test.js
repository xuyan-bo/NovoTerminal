import { afterEach, expect, it, vi } from 'vitest';
import { api } from '@/src/store';
import VncView from '@/src/components/views/VncView.vue';

vi.mock('@/src/store', () => ({
  api: {
    vncConnect: vi.fn(), sessionAuth: vi.fn(), onVncState: vi.fn(), vncDisconnect: vi.fn(),
    clipboardReadText: vi.fn(), clipboardWriteText: vi.fn(), logWrite: vi.fn(),
  },
  store: {},
  refresh: async () => {},
  unwrap: (value) => value,
  connectionErrorMessage: (error) => error.message,
}));

vi.mock('@novnc/novnc', () => ({
  default: class extends EventTarget {
    disconnect() {}
  },
}));

afterEach(() => vi.unstubAllGlobals());

it('本机读取剪贴板失败仍按顺序转发远端粘贴按键', async () => {
  api.clipboardReadText.mockResolvedValue(null);
  const element = { contains: () => true, addEventListener() {}, removeEventListener() {} };
  vi.stubGlobal('document', { hasFocus: () => true, activeElement: element });
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
  const forward = vi.fn();
  const keyboard = { onkeyevent: forward, _allKeysUp() {} };
  const rfb = { _keyboard: keyboard, addEventListener() {}, removeEventListener() {} };
  const view = { active: true, _rfb: rfb, $refs: { screenEl: element } };
  const clean = VncView.methods._setupClipboard.call(view, rfb);
  try {
    keyboard.onkeyevent(1, 'ControlLeft', true);
    keyboard.onkeyevent(2, 'KeyV', true);
    keyboard.onkeyevent(2, 'KeyV', false);
    await vi.waitFor(() => expect(forward.mock.calls).toEqual([
      [1, 'ControlLeft', true], [2, 'KeyV', true], [2, 'KeyV', false],
    ]));
  } finally {
    clean();
  }
});

it('VNC 剪贴板写入失败时可以重试同样的文本，成功后才合并重复事件', async () => {
  const element = Object.assign(new EventTarget(), { contains: () => true });
  vi.stubGlobal('document', { hasFocus: () => true, activeElement: element });
  vi.stubGlobal('window', new EventTarget());
  api.clipboardReadText.mockResolvedValue(null);
  api.clipboardWriteText.mockReset().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  api.logWrite.mockClear();
  const rfb = Object.assign(new EventTarget(), { _keyboard: { _allKeysUp() {} } });
  const view = { active: true, _rfb: rfb, $refs: { screenEl: element } };
  const cleanup = VncView.methods._setupClipboard.call(view, rfb);
  try {
    for (let i = 0; i < 3; i++) rfb.dispatchEvent(new CustomEvent('clipboard', { detail: { text: 'fixture' } }));
    await new Promise(setImmediate);
    expect(api.clipboardWriteText.mock.calls).toEqual([['fixture'], ['fixture']]);
    expect(api.logWrite).toHaveBeenCalledOnce();
  } finally {
    cleanup();
  }
});

it('VNC 客户端断开时回收代理与订阅，并忽略旧客户端的桌面名称', async () => {
  const off = vi.fn();
  api.sessionAuth.mockResolvedValue({});
  api.vncConnect.mockResolvedValue({ sessionId: 'vnc-ended' });
  api.onVncState.mockReturnValueOnce(off);
  api.vncDisconnect.mockClear().mockResolvedValue({});
  const view = { ...VncView.methods, _connectVersion: 0, $refs: { screenEl: {} } };
  await view.connect();
  const rfb = view._rfb;
  rfb.dispatchEvent(new CustomEvent('desktopname', { detail: { name: 'first desktop' } }));
  expect(view.desktopName).toBe('first desktop');
  rfb.dispatchEvent(new Event('disconnect'));
  rfb.dispatchEvent(new CustomEvent('desktopname', { detail: { name: 'late desktop' } }));
  expect(view.status).toBe('ended');
  expect(view.liveSessionId).toBeNull();
  expect(view._rfb).toBeNull();
  expect(view.desktopName).toBe('');
  expect(off).toHaveBeenCalledOnce();
  expect(api.vncDisconnect).toHaveBeenCalledExactlyOnceWith('vnc-ended');
});

it('VNC 页签激活后在下一帧前换线时忽略旧的聚焦请求', () => {
  const old = { focus: vi.fn() };
  const current = { focus: vi.fn() };
  const view = { active: true, _rfb: old, $nextTick: vi.fn() };
  VncView.watch.active.call(view, true);
  view._rfb = current;
  view.$nextTick.mock.calls[0][0]();
  expect(old.focus).not.toHaveBeenCalled();
  expect(current.focus).not.toHaveBeenCalled();
});

it('VNC 重连和关闭时依次释放每条连接的尺寸观察器', async () => {
  const disconnect = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() { disconnect(); }
  });
  api.sessionAuth.mockResolvedValue({});
  api.vncConnect.mockResolvedValue({ sessionId: 'vnc-fixture' });
  api.onVncState.mockReturnValue(() => {});
  api.vncDisconnect.mockResolvedValue({});
  const view = { ...VncView.methods, _connectVersion: 0, $refs: { screenEl: {} } };
  await view.connect();
  expect(disconnect).not.toHaveBeenCalled();
  await view.connect();
  expect(disconnect).toHaveBeenCalledTimes(1);
  VncView.beforeUnmount.call(view);
  expect(disconnect).toHaveBeenCalledTimes(2);
});
