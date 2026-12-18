import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Duplex } from 'node:stream';

const require = createRequire(import.meta.url);
const { RdpProxy } = require('@/electron/session/RdpProxy');

afterEach(() => vi.useRealTimers());

it('WebSocket 未发送首帧时结束等待并释放连接', async () => {
  vi.useFakeTimers();
  const onState = vi.fn();
  const onEnd = vi.fn();
  const proxy = new RdpProxy({ onState, onEnd });
  const ws = Object.assign(new EventEmitter(), { close: vi.fn() });

  proxy._onWsConnection(ws);
  await vi.advanceTimersByTimeAsync(14999);
  expect(onEnd).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(onState).toHaveBeenLastCalledWith('error', expect.objectContaining({ code: 'RDCLEANPATH_FAILED' }));
  expect(ws.close).toHaveBeenCalledOnce();
  expect(onEnd).toHaveBeenCalledExactlyOnceWith('request-timeout');
  ws.emit('close');
  expect(onEnd).toHaveBeenCalledOnce();
});

it('TLS 写入受阻时暂停读取 WebSocket，排空后继续转发', async () => {
  const proxy = new RdpProxy({});
  const ws = new EventEmitter();
  Object.assign(ws, {
    readyState: 1, CLOSED: 3, isPaused: false,
    pause: vi.fn(() => { ws.isPaused = true; }),
    resume: vi.fn(() => { ws.isPaused = false; }),
    send: vi.fn((_chunk, callback) => callback()),
    terminate: () => { ws.readyState = ws.CLOSED; ws.emit('close'); },
  });
  const pending = [];
  const socket = new Duplex({
    writableHighWaterMark: 1,
    read() {},
    write(chunk, _encoding, callback) { pending.push({ chunk, callback }); },
  });
  try {
    proxy._setupRelay(ws, socket);
    await new Promise(setImmediate);
    ws.emit('message', Buffer.alloc(64 * 1024, 1), true);
    ws.emit('message', Buffer.alloc(64 * 1024, 2), true);
    expect(pending).toHaveLength(1);
    expect(ws.pause).toHaveBeenCalledOnce();
    pending[0].callback();
    await new Promise(setImmediate);
    expect(ws.resume).toHaveBeenCalledOnce();
    expect(pending.map(({ chunk }) => chunk[0])).toEqual([1, 2]);
    pending[1].callback();
    socket.push(Buffer.from('response'));
    await new Promise(setImmediate);
    expect(ws.send).toHaveBeenCalledExactlyOnceWith(Buffer.from('response'), expect.any(Function));
  } finally {
    proxy.stop();
  }
});
