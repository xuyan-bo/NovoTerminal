import { beforeEach, expect, it, vi } from 'vitest';
import { api } from '../../../../src/store';
import RdpView from '../../../../src/components/views/RdpView.vue';

vi.mock('../../../../src/store', () => ({
  api: { clipboardReadText: vi.fn() },
  connectionErrorMessage: (error) => error.message,
  unwrap: (value) => value,
  refresh: vi.fn(),
  findAsset: vi.fn(),
  enabledMethods: vi.fn(),
  store: {},
}));

vi.mock('ironrdp-wasm', () => ({
  default: vi.fn(),
  ClipboardData: class {
    addText(mime, value) { this.text = { mime, value }; }
  },
}));

let view;
let session;

beforeEach(() => {
  api.clipboardReadText.mockReset();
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
