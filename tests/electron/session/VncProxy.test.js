import { expect, it, vi } from 'vitest';
import net from 'node:net';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { WebSocket } from 'ws';

const require = createRequire(import.meta.url);
const { VncSessionManager } = require('../../../electron/vnc/VncSessionManager');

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
    if (!acknowledged) expect(send).toHaveBeenCalledWith('vnc:state', expect.objectContaining({ code: 'VNC_TIMEOUT' }));
  } finally {
    ws?.terminate();
    manager.destroyAll();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => remote.close(resolve));
    vi.useRealTimers();
  }
});
