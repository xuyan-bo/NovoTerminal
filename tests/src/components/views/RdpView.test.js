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
  InputTransaction: class {
    events = [];
    addEvent(event) { this.events.push(event); }
  },
  DeviceEvent: {
    mouseMove: (x, y) => ['move', x, y],
    mouseButtonPressed: (button) => ['button', button, true],
    mouseButtonReleased: (button) => ['button', button, false],
    wheelRotations: (vertical, amount) => ['wheel', vertical, amount],
  },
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
  canvas.ownerDocument = { defaultView: new EventTarget() };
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

it('RDP 每帧使用最后一个移动坐标，在外部松开鼠标时仍先发送位置再释放按键', () => {
  const host = new EventTarget();
  const frames = new Map();
  let seq = 0;
  host.requestAnimationFrame = (callback) => {
    frames.set(++seq, callback);
    return seq;
  };
  host.cancelAnimationFrame = (id) => frames.delete(id);
  const canvas = Object.assign(new EventTarget(), {
    ownerDocument: { defaultView: host }, width: 200, height: 100, focus: vi.fn(),
    getBoundingClientRect: vi.fn(() => ({ left: 0, top: 0, width: 100, height: 50 })),
  });
  const calls = [];
  const rdp = {
    session: {
      synchronizeLockKeys: vi.fn(), releaseAllInputs: vi.fn(),
      applyInputs: (tx) => calls.push(tx.events),
    },
    _sendInput: RdpView.methods._sendInput,
  };
  const mouse = (target, type, x, y) => target.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), {
    button: 0, clientX: x, clientY: y, deltaY: 1, deltaX: 0, getModifierState: () => false,
  }));
  RdpView.methods.setupInput.call(rdp, canvas, rdp.session);
  mouse(canvas, 'mousedown', 1, 1);
  mouse(canvas, 'mousemove', 5, 5);
  mouse(canvas, 'mousemove', 18, 20);
  expect(frames.size).toBe(1);
  expect(canvas.getBoundingClientRect).toHaveBeenCalledOnce();
  mouse(host, 'mouseup', 101, 52);
  expect(calls).toEqual([
    [['move', 2, 2], ['button', 0, true]],
    [['move', 199, 99], ['button', 0, false]],
  ]);
  mouse(host, 'mouseup', 101, 52);
  mouse(canvas, 'mousemove', 20, 24);
  mouse(canvas, 'mousemove', 22, 25);
  frames.values().next().value();
  expect(calls.at(-1)).toEqual([['move', 44, 50]]);
  mouse(canvas, 'mousemove', 70, 35);
  mouse(canvas, 'wheel', 30, 20);
  expect(calls.at(-1)).toEqual([['move', 60, 40], ['wheel', true, -1]]);
  mouse(canvas, 'mousemove', 100, 50);
  rdp._disposeInput();
  expect(calls).toHaveLength(4);
  expect(frames.size).toBe(0);
});

it.each(['runtime error', 'proxy ended', 'auth error after proxy ended', 'auth error after reconnect'])('RDP 会话结束时释放资源并只重试当前会话的认证失败 (%s)', async (reason) => {
  const running = Promise.withResolvers();
  const disposeInput = vi.fn();
  const offState = vi.fn();
  const disconnectObserver = vi.fn();
  run.mockReturnValue(running.promise);
  api.rdpConnect.mockResolvedValue({ sessionId: 'rdp-fixture', host: 'fixture.invalid' });
  api.sessionAuth.mockResolvedValue({});
  api.onRdpState.mockReturnValue(offState);
  api.rdpDisconnect.mockClear().mockResolvedValue({});
  api.onRdpState.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('window', { screen: { width: 800, height: 600 } });
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() { disconnectObserver(); }
  });
  const screen = {
    ...RdpView.methods, _connectVersion: 0, $refs: { canvas: {}, screenEl: {} },
    _startClipPoll: vi.fn(), _applyScale: vi.fn(), _clearScreen: vi.fn(),
    retryAuth: vi.fn(),
    setupInput() { this._disposeInput = disposeInput; },
  };
  await screen.connect();
  expect(screen.status).toBe('connected');
  if (reason === 'runtime error') {
    running.reject(new Error('runtime failure'));
    await vi.waitFor(() => expect(screen.status).toBe('error'));
  } else {
    api.onRdpState.mock.calls[0][0]({ sessionId: 'rdp-fixture', type: 'ended' });
    expect(screen.status).toBe('ended');
    if (reason === 'proxy ended') running.resolve();
    else {
      if (reason === 'auth error after reconnect') {
        screen._connectVersion++;
        screen.status = 'connecting';
      }
      running.reject(Object.assign(new Error('logon failure'), { kind: () => 2 }));
      await new Promise(setImmediate);
      if (reason === 'auth error after proxy ended') {
        expect(screen.status).toBe('error');
        expect(screen.retryAuth).toHaveBeenCalledOnce();
      } else {
        expect(screen.status).toBe('connecting');
        expect(screen.retryAuth).not.toHaveBeenCalled();
      }
    }
  }
  expect(screen.liveSessionId).toBeNull();
  expect(disposeInput).toHaveBeenCalledOnce();
  expect(offState).toHaveBeenCalledOnce();
  expect(disconnectObserver).toHaveBeenCalledOnce();
  expect(api.rdpDisconnect).toHaveBeenCalledExactlyOnceWith('rdp-fixture');
});

it('RDP 代理在认证期间报错时立即清理，迟到的认证回复不能启动会话', async () => {
  const auth = Promise.withResolvers();
  const off = vi.fn();
  run.mockClear();
  api.rdpConnect.mockResolvedValueOnce({ sessionId: 'rdp-failed', host: 'fixture.invalid' });
  api.rdpDisconnect.mockClear().mockResolvedValue({});
  api.onRdpState.mockClear().mockReturnValueOnce(off);
  api.sessionAuth.mockClear().mockReturnValueOnce(auth.promise);
  vi.stubGlobal('window', { screen: { width: 800, height: 600 } });
  const screen = {
    ...RdpView.methods, _connectVersion: 0, $refs: { canvas: {}, screenEl: {} },
    _startClipPoll: vi.fn(), _applyScale: vi.fn(), _clearScreen: vi.fn(), setupInput: vi.fn(),
  };
  const connecting = screen.connect();
  await vi.waitFor(() => expect(api.sessionAuth).toHaveBeenCalledOnce());
  const notify = api.onRdpState.mock.calls[0][0];
  notify({ sessionId: 'rdp-failed', type: 'error', message: 'proxy closed' });
  notify({ sessionId: 'rdp-failed', type: 'ended' });
  auth.resolve({});
  await connecting;
  expect(screen.status).toBe('error');
  expect(screen.statusDetail).toBe('proxy closed');
  expect(screen.liveSessionId).toBeNull();
  expect(off).toHaveBeenCalledOnce();
  expect(api.rdpDisconnect).toHaveBeenCalledExactlyOnceWith('rdp-failed');
  expect(run).not.toHaveBeenCalled();
});
