import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import net from 'node:net';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { compileFunction } from 'node:vm';

const require = createRequire(import.meta.url);
const { tcpProbe, testVnc, testRdp } = require('@/electron/session/testers');
let socket;

beforeEach(() => {
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function () {
    socket = this;
    socket.write = vi.fn().mockReturnValue(true);
    return this;
  });
});
afterEach(() => {
  socket?.destroy();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([['TCP', tcpProbe], ['VNC', testVnc], ['RDP', testRdp]])('对端正常关闭时 %s 探测立即结束', async (_name, probe) => {
  let result;
  const pending = (probe === tcpProbe ? probe('fixture.invalid', 23) : probe({ host: 'fixture.invalid' }))
    .then((value) => { result = value; });
  socket.emit('close');
  await Promise.resolve();
  expect(result).toMatchObject({ ok: false });
  await pending;
});

const response = () => Buffer.from([3, 0, 0, 19, 14, 0xd0, 0, 0, 0, 0, 0, 2, 0, 8, 0, 2, 0, 0, 0]);

it('RDP 探测等完整响应到达后才返回协商结果', async () => {
  let result;
  const pending = testRdp({ host: 'fixture.invalid' }).then((value) => { result = value; });
  const packet = response();
  socket.emit('data', packet.subarray(0, 11));
  await Promise.resolve();
  expect(result).toBeUndefined();
  socket.emit('data', packet.subarray(11));
  await pending;
  expect(result).toMatchObject({ ok: true, protocol: 2, nla: true });
});

it.each(['version', 'length', 'confirmation', 'negotiation'])('RDP 探测拒绝损坏的 %s 响应', async (kind) => {
  const packet = response();
  if (kind === 'version') packet[0] = 4;
  if (kind === 'length') packet.writeUInt16BE(10, 2);
  if (kind === 'confirmation') packet[5] = 0xe0;
  if (kind === 'negotiation') packet[11] = 3;
  const pending = testRdp({ host: 'fixture.invalid' });
  socket.emit('data', packet);
  await expect(pending).resolves.toMatchObject({ ok: false, code: 'RDP_BAD_RESPONSE' });
});

it('RDP 探测兼容没有扩展协商字段的完整响应，收尾日志只写一次', async () => {
  const packet = Buffer.from([3, 0, 0, 11, 6, 0xd0, 0, 0, 0, 0, 0]);
  const log = { info: vi.fn(), warn: vi.fn() };
  const pending = testRdp({ host: 'fixture.invalid', log });
  for (const byte of packet) socket.emit('data', Buffer.from([byte]));
  await expect(pending).resolves.toMatchObject({ ok: true, protocol: 0, nla: false });
  socket.emit('close');
  expect(log.info).toHaveBeenCalledOnce();
  expect(log.warn).not.toHaveBeenCalled();
});

it('SFTP 子系统同步启动失败时立即清理探测计时器', async () => {
  vi.useFakeTimers();
  const client = { sftp: () => { throw new Error('Not connected'); } };
  const connection = { ready: Promise.resolve(client), close: vi.fn() };
  const filename = require.resolve('@/electron/session/testers');
  const load = (name) => name === '@/electron/ssh/connection'
    ? { createSshConnection: () => connection } : require(name);
  const probes = compileFunction(fs.readFileSync(filename, 'utf8') + '\nreturn module.exports;',
    ['require', 'module'], { filename })(load, { exports: {} });
  await expect(probes.testSftp({ host: 'fixture.invalid' })).resolves.toMatchObject({ ok: false, code: 'SFTP_ERROR' });
  expect(connection.close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
