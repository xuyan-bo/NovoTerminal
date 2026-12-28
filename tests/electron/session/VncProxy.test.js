import { expect, it, vi } from 'vitest';
import net from 'node:net';
import { EventEmitter, once } from 'node:events';
import { Duplex } from 'node:stream';
import { createRequire } from 'node:module';
import { WebSocket } from 'ws';

const require = createRequire(import.meta.url);
const { VncSessionManager } = require('@/electron/vnc/VncSessionManager');
const { VncProxy } = require('@/electron/session/VncProxy');

it('VNC 向慢速 TCP 端转发时暂停 WebSocket，排空后继续', async () => {
  const pending = [];
  const socket = new Duplex({
    writableHighWaterMark: 1,
    read() {},
    write(chunk, _encoding, callback) { pending.push({ chunk, callback }); },
  });
  socket.setTimeout = vi.fn();
  socket.setNoDelay = vi.fn();
  const ws = new EventEmitter();
  Object.assign(ws, {
    readyState: WebSocket.OPEN, CLOSED: WebSocket.CLOSED, isPaused: false,
    _socket: { setNoDelay: vi.fn() },
    pause: vi.fn(() => { ws.isPaused = true; }),
    resume: vi.fn(() => { ws.isPaused = false; }),
    send: vi.fn(),
    terminate: () => { ws.readyState = ws.CLOSED; ws.emit('close'); },
    close: vi.fn(),
  });
  const connect = vi.spyOn(net, 'createConnection').mockReturnValue(socket);
  const proxy = new VncProxy({});
  try {
    proxy._onWsConnection(ws);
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

    socket.push(Buffer.alloc(64 * 1024, 3));
    socket.push(Buffer.alloc(64 * 1024, 4));
    await new Promise(setImmediate);
    expect(socket.isPaused()).toBe(true);
    expect(ws.send).toHaveBeenCalledOnce();
    ws.send.mock.calls[0][1]();
    await new Promise(setImmediate);
    expect(ws.send.mock.calls.map(([chunk]) => chunk[0])).toEqual([3, 4]);
    ws.send.mock.calls[1][1]();
  } finally {
    proxy.stop();
    connect.mockRestore();
  }
});

it.each([false, true])('VNC 只在渲染端确认握手后解除超时 (%s)', async (acknowledged) => {
  const sockets = new Set();
  const remote = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  const ready = Promise.withResolvers();
  const send = vi.fn((_channel, event) => {
    if (event.type === 'ready') ready.resolve();
  });
  const manager = new VncSessionManager({ send });
  let ws;
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { wsUrl, sessionId } = await manager.connect({
      asset: { host: '127.0.0.1' }, method: { port: remote.address().port },
    });
    ws = new WebSocket(wsUrl);
    await ready.promise;
    if (acknowledged) expect(manager.noteHandshake(sessionId)).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(15001);
    expect(manager.sessions.has(sessionId)).toBe(acknowledged);
    const states = send.mock.calls.map(([, event]) => event.type);
    expect(states).toEqual(acknowledged ? ['connecting', 'ready'] : ['connecting', 'ready', 'error', 'ended']);
    if (!acknowledged) expect(send).toHaveBeenCalledWith('vnc:state', expect.objectContaining({ code: 'VNC_HANDSHAKE_TIMEOUT' }));
  } finally {
    ws?.terminate();
    manager.destroyAll();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => remote.close(resolve));
    vi.useRealTimers();
  }
});
