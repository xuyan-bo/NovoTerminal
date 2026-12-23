import { afterEach, expect, it, vi } from 'vitest';
import { api } from '@/src/store';
import VncView from '@/src/components/views/VncView.vue';

vi.mock('@/src/store', () => ({
  api: { vncConnect: vi.fn(), sessionAuth: vi.fn(), onVncState: vi.fn(), vncDisconnect: vi.fn(), clipboardReadText: vi.fn() },
  store: {},
  refresh: async () => {},
  unwrap: (value) => value,
  connectionErrorMessage: (error) => error.message,
}));

vi.mock('@novnc/novnc', () => ({
  default: class {
    addEventListener() {}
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
