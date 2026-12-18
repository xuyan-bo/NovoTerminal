import { afterEach, expect, it, vi } from 'vitest';
import { api } from '@/src/store';
import VncView from '@/src/components/views/VncView.vue';

vi.mock('@/src/store', () => ({
  api: { vncConnect: vi.fn(), sessionAuth: vi.fn(), onVncState: vi.fn(), vncDisconnect: vi.fn() },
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
