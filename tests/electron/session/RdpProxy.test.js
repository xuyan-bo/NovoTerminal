import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Duplex } from 'node:stream';
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { compileFunction } from 'node:vm';

const require = createRequire(import.meta.url);
const { RdpProxy } = require('@/electron/session/RdpProxy');

it.each([
  ['rdp', 'reload'], ['rdp', 'shutdown'], ['vnc', 'reload'], ['vnc', 'shutdown'],
])('%s 监听启动后若遇到 %s，迟到的监听会被释放', async (protocol, reason) => {
  const title = protocol === 'rdp' ? 'Rdp' : 'Vnc';
  const filename = require.resolve(`@/electron/${protocol}/${title}SessionManager`);
  const mod = { exports: {} };
  const listening = Promise.withResolvers();
  const stop = vi.fn();
  compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })((id) => {
    if (id === 'electron') return { webContents: { fromId: () => ({ isDestroyed: () => false }) } };
    if (id === `@/electron/session/${title}Proxy`) {
      return { [title + 'Proxy']: class { start() { return listening.promise; } stop() { stop(); } } };
    }
    return require(id);
  }, mod);
  const manager = new mod.exports[title + 'SessionManager']({});
  const connecting = manager.connect({ ownerId: 1, asset: { host: 'fixture.invalid' } });
  if (reason === 'reload') manager.closeOwner(1);
  else manager.destroyAll();
  listening.resolve({ wsUrl: 'ws://127.0.0.1:12345', port: 12345 });
  await expect(connecting).rejects.toMatchObject({ code: protocol.toUpperCase() + '_CANCELED' });
  expect(stop).toHaveBeenCalledOnce();
  expect(manager.sessions.size).toBe(0);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function handshakeFixture() {
  vi.useFakeTimers();
  const tcp = Object.assign(new EventEmitter(), { write: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn(), unshift: vi.fn() });
  const secure = Object.assign(new EventEmitter(), { getPeerCertificate: () => ({}), destroy: vi.fn() });
  vi.spyOn(net, 'createConnection').mockReturnValue(tcp);
  const connect = vi.spyOn(tls, 'connect').mockReturnValue(secure);
  const filename = require.resolve('@/electron/session/RdpProxy');
  const handshake = compileFunction(fs.readFileSync(filename, 'utf8') + '\nreturn tryRDPHandshake;',
    ['require', 'module'], { filename })(require, { exports: {} });
  return { tcp, secure, connect, handshake };
}

it('RDP 代理收到完整 X.224 响应后才启动 TLS，并保留同包尾部数据', async () => {
  const { tcp, connect, handshake } = handshakeFixture();
  const packet = Buffer.from([3, 0, 0, 19, 14, 0xd0, 0, 0, 0, 0, 0, 2, 0, 8, 0, 2, 0, 0, 0]);
  const pending = handshake('fixture.invalid', 3389, Buffer.from('fixture'), false);
  expect(net.createConnection).toHaveBeenCalledExactlyOnceWith(
    { host: 'fixture.invalid', port: 3389, noDelay: true }, expect.any(Function)
  );
  tcp.emit('data', packet.subarray(0, 11));
  expect(connect).not.toHaveBeenCalled();
  const tail = Buffer.from('tail');
  tcp.emit('data', Buffer.concat([packet.subarray(11), tail]));
  expect(connect).toHaveBeenCalledOnce();
  expect(tcp.unshift).toHaveBeenCalledExactlyOnceWith(tail);
  connect.mock.calls[0][1]();
  await expect(pending).resolves.toMatchObject({ x224Response: packet });
});

it('RDP 代理等待 X.224 时对端关闭会结束握手', async () => {
  const { tcp, handshake } = handshakeFixture();
  let failure;
  const pending = handshake('fixture.invalid', 3389, Buffer.from('fixture'), false).catch((error) => { failure = error; });
  tcp.emit('close');
  await Promise.resolve();
  expect(failure).toBeInstanceOf(Error);
  await pending;
});

it('RDP 代理保留目标拒绝 TCP 连接的错误码', async () => {
  const { tcp, connect, handshake } = handshakeFixture();
  const pending = handshake('fixture.invalid', 3389, Buffer.from('fixture'), false);
  tcp.emit('error', Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }));
  await expect(pending).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  expect(connect).not.toHaveBeenCalled();
});

it('RDP 代理在 TLS 建立时立即登记资源，关闭时释放超时计时器', async () => {
  vi.useFakeTimers();
  const { tcp, secure, handshake } = handshakeFixture();
  let failure;
  const register = vi.fn();
  const pending = handshake('fixture.invalid', 3389, Buffer.from('fixture'), false, register).catch((error) => { failure = error; });
  tcp.emit('data', Buffer.from([3, 0, 0, 11, 6, 0xd0, 0, 0, 0, 0, 0]));
  expect(register.mock.calls).toEqual([[tcp], [secure]]);
  secure.emit('close');
  await Promise.resolve();
  expect(failure).toBeInstanceOf(Error);
  expect(vi.getTimerCount()).toBe(0);
  await pending;
});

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
