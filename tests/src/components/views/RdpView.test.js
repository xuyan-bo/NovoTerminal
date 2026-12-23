import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '@/src/store';
import RdpView from '@/src/components/views/RdpView.vue';

vi.mock('@/src/store', () => ({
  api: {
    clipboardReadText: vi.fn(), clipboardWriteText: vi.fn(), sessionAuth: vi.fn(), onRdpState: vi.fn(), rdpDisconnect: vi.fn(), rdpConnect: vi.fn(),
  },
  connectionErrorMessage: (error) => error.message,
  unwrap: (value) => value,
  refresh: async () => {},
  findAsset: vi.fn(),
  enabledMethods: vi.fn(),
  store: {},
}));

const { run } = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock('ironrdp-wasm', () => ({
  default: vi.fn(),
  DesktopSize: class {},
  Extension: class {},
  SessionBuilder: class {
    username() {}
    password() {}
    destination() {}
    proxyAddress() {}
    authToken() {}
    renderCanvas() {}
    desktopSize() {}
    extension() {}
    setCursorStyleCallbackContext() {}
    setCursorStyleCallback() {}
    canvasResizedCallback() {}
    remoteClipboardChangedCallback() {}
    forceClipboardUpdateCallback() {}
    async connect() {
      return { desktopSize: () => ({ width: 800, height: 600 }), run, shutdown: vi.fn() };
    }
  },
  ClipboardData: class {
    addText(mime, value) { this.text = { mime, value }; }
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let view;
let session;

beforeEach(() => {
  api.clipboardReadText.mockReset();
  api.clipboardWriteText.mockReset();
  session = { onClipboardPaste: vi.fn() };
  view = {
    session, _connectVersion: 1, _clipboardEnabled: true, _lastClipText: '',
    _canClipboard: vi.fn(() => true),
  };
});

it.each(['reconnect', 'blur', 'disable'])('剪贴板读取期间失去授权条件时丢弃结果 (%s)', async (change) => {
  const reply = Promise.withResolvers();
  api.clipboardReadText.mockReturnValue(reply.promise);
  const reading = RdpView.methods._syncLocalToRemote.call(view, false);
  const replacement = { onClipboardPaste: vi.fn() };
  if (change === 'reconnect') {
    view.session = replacement;
    view._connectVersion += 1;
  } else if (change === 'blur') {
    view._canClipboard.mockReturnValue(false);
  } else {
    view._clipboardEnabled = false;
  }
  reply.resolve('fixture');
  await reading;
  expect(session.onClipboardPaste).not.toHaveBeenCalled();
  expect(replacement.onClipboardPaste).not.toHaveBeenCalled();
  expect(view._lastClipText).toBe('');
});

it('选中并聚焦的原会话继续同步剪贴板，轮询跳过已推送文本', async () => {
  const sending = Promise.withResolvers();
  session.onClipboardPaste.mockReturnValueOnce(sending.promise);
  api.clipboardReadText.mockResolvedValue('fixture');
  const first = RdpView.methods._syncLocalToRemote.call(view, false);
  await RdpView.methods._syncLocalToRemote.call(view, false);
  sending.resolve();
  await first;
  expect(session.onClipboardPaste).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    text: { mime: 'text/plain', value: 'fixture' },
  }));
});

it('推送失败保留旧基线，同样的内容可重试，清空剪贴板后会推送空文本', async () => {
  api.clipboardReadText.mockResolvedValueOnce('fixture').mockResolvedValueOnce('fixture').mockResolvedValueOnce('');
  session.onClipboardPaste.mockRejectedValueOnce(new Error('try again'));
  await RdpView.methods._syncLocalToRemote.call(view, false);
  expect(view._lastClipText).toBe('');
  await RdpView.methods._syncLocalToRemote.call(view, false);
  expect(view._lastClipText).toBe('fixture');
  await RdpView.methods._syncLocalToRemote.call(view, false);
  expect(session.onClipboardPaste).toHaveBeenCalledTimes(3);
  expect(session.onClipboardPaste).toHaveBeenLastCalledWith(expect.objectContaining({ text: { mime: 'text/plain', value: '' } }));
});

it('远端空文本会清空本机剪贴板，非文本内容保留本机状态', async () => {
  view._lastClipText = 'old';
  api.clipboardWriteText.mockResolvedValue(true);
  const read = RdpView.methods._onRemoteClipboard.bind(view);
  await read({ isEmpty: () => false, items: () => [{ mimeType: () => 'image/png' }] });
  expect(api.clipboardWriteText).not.toHaveBeenCalled();
  await read({ isEmpty: () => false, items: () => [{ mimeType: () => 'text/plain', value: () => '' }] });
  expect(api.clipboardWriteText).toHaveBeenCalledExactlyOnceWith('');
  expect(view._lastClipText).toBe('');
});

it('内置 RDP 首次发送数字键前同步 Num Lock，失焦后重新同步', () => {
  const canvas = new EventTarget();
  const calls = [];
  const rdp = {
    session: {
      synchronizeLockKeys: (...states) => calls.push(['sync', ...states]),
      releaseAllInputs: vi.fn(),
    },
    _sendKey: (code, down) => calls.push(['key', code, down]),
  };
  const key = (type, code, numLock) => {
    const event = new Event(type, { cancelable: true });
    event.code = code;
    event.getModifierState = (modifier) => modifier === 'NumLock' && numLock;
    canvas.dispatchEvent(event);
  };
  RdpView.methods.setupInput.call(rdp, canvas, rdp.session);

  key('keydown', 'Numpad1', true);
  key('keydown', 'Numpad2', true);
  key('keydown', 'NumLock', true);
  key('keyup', 'NumLock', false);
  canvas.dispatchEvent(new Event('blur'));
  key('keydown', 'Numpad3', true);
  rdp._disposeInput();
  key('keydown', 'Numpad4', true);

  expect(calls).toEqual([
    ['sync', false, true, false, false],
    ['key', 'Numpad1', true],
    ['key', 'Numpad2', true],
    ['key', 'NumLock', true],
    ['key', 'NumLock', false],
    ['sync', false, false, false, false],
    ['sync', false, true, false, false],
    ['key', 'Numpad3', true],
  ]);
  expect(rdp.session.releaseAllInputs).toHaveBeenCalledOnce();
});

it('RDP 运行失败后释放输入、代理状态订阅和尺寸观察器', async () => {
  const running = Promise.withResolvers();
  const disposeInput = vi.fn();
  const offState = vi.fn();
  const disconnectObserver = vi.fn();
  run.mockReturnValue(running.promise);
  api.rdpConnect.mockResolvedValue({ sessionId: 'rdp-fixture', host: 'fixture.invalid' });
  api.sessionAuth.mockResolvedValue({});
  api.onRdpState.mockReturnValue(offState);
  api.rdpDisconnect.mockResolvedValue({});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('window', { screen: { width: 800, height: 600 } });
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() { disconnectObserver(); }
  });
  const screen = {
    ...RdpView.methods, _connectVersion: 0, $refs: { canvas: {}, screenEl: {} },
    _startClipPoll: vi.fn(), _applyScale: vi.fn(), _clearScreen: vi.fn(),
    setupInput() { this._disposeInput = disposeInput; },
  };
  await screen.connect();
  expect(screen.status).toBe('connected');
  running.reject(new Error('runtime failure'));
  await vi.waitFor(() => expect(screen.status).toBe('error'));
  expect(screen.liveSessionId).toBeNull();
  expect(disposeInput).toHaveBeenCalledOnce();
  expect(offState).toHaveBeenCalledOnce();
  expect(disconnectObserver).toHaveBeenCalledOnce();
  expect(api.rdpDisconnect).toHaveBeenCalledExactlyOnceWith('rdp-fixture');
});
