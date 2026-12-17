import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import Module from 'node:module';

const require = Module.createRequire(import.meta.url);
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
const execFile = vi.fn();
const spawn = vi.fn();
const load = Module._load;
Module._load = function (name, parent, ...args) {
  if (name === 'child_process' && parent?.filename.endsWith('RdpWindowsMstscAdapter.js')) return { execFile, spawn };
  return load.call(this, name, parent, ...args);
};
let SessionManager;
try {
  ({ SessionManager } = require('../../../electron/session/SessionManager'));
} finally {
  Module._load = load;
}

const request = {
  assetId: 'fixture', asset: { host: 'fixture.invalid' },
  method: { protocol: 'rdp', port: 3389, advanced: { client: 'mstsc' } },
  auth: { username: 'fixture', password: 'fixture' }, display: {},
};

beforeEach(() => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  execFile.mockReset().mockImplementation((_command, _args, callback) => setImmediate(callback));
  spawn.mockReset().mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { pid: 101 + spawn.mock.calls.length, unref: vi.fn() });
    setImmediate(() => child.emit('spawn'));
    return child;
  });
});

afterEach(() => Object.defineProperty(process, 'platform', platform));

it('同主机的并发 mstsc 会话提示输入凭证，避免覆盖或删除其他会话的临时凭证', async () => {
  const manager = new SessionManager({ store: { findAsset: () => null } });
  const first = await manager.connect(request);
  const other = await manager.connect({ ...request, method: { ...request.method, port: 3390 } });
  expect(spawn.mock.calls[0][1]).not.toContain('/prompt');
  expect(spawn.mock.calls[1][1]).toContain('/prompt');
  expect(execFile.mock.calls.filter(([, args]) => args[0].startsWith('/generic:'))).toHaveLength(1);
  await manager.disconnect(other.sessionId);
  expect(execFile.mock.calls.filter(([, args]) => args[0].startsWith('/delete:'))).toHaveLength(0);
  await manager.disconnect(first.sessionId);
  expect(execFile.mock.calls.filter(([, args]) => args[0].startsWith('/delete:'))).toHaveLength(1);
});

it('写凭证失败时仍可提示输入，随后关闭不会删除未写入的凭证', async () => {
  execFile.mockImplementationOnce((_command, _args, callback) => setImmediate(() => callback(new Error('fixture failure'))));
  const manager = new SessionManager({ store: { findAsset: () => null } });
  const session = await manager.connect(request);
  expect(spawn.mock.calls[0][1]).toContain('/prompt');
  await manager.disconnect(session.sessionId);
  expect(execFile.mock.calls.some(([, args]) => args[0].startsWith('/delete:'))).toBe(false);
});

it('退出会等待已启动但尚未发出 spawn 事件的进程结束', async () => {
  const launching = Promise.withResolvers();
  const child = Object.assign(new EventEmitter(), { pid: 107, unref: vi.fn() });
  spawn.mockImplementationOnce(() => { launching.resolve(); return child; });
  const manager = new SessionManager({ store: { findAsset: () => null } });
  const opening = manager.connect(request);
  const canceled = expect(opening).rejects.toMatchObject({ code: 'RDP_CANCELED' });
  await launching.promise;
  const drained = vi.fn();
  const quitting = manager.destroyAll().then(drained);
  await new Promise(setImmediate);
  expect(drained).not.toHaveBeenCalled();
  child.emit('spawn');
  await Promise.all([quitting, canceled]);
  expect(manager.active.size).toBe(0);
  expect(execFile).toHaveBeenCalledWith('taskkill.exe', ['/PID', '107', '/T'], expect.any(Function));
  expect(execFile).toHaveBeenCalledWith('cmdkey.exe', ['/delete:TERMSRV/fixture.invalid'], expect.any(Function));
  await expect(manager.connect(request)).rejects.toMatchObject({ code: 'RDP_CANCELED' });
  expect(spawn).toHaveBeenCalledOnce();
});

it('退出发生在写凭证期间时，写入完成后回收临时凭证并取消启动', async () => {
  const writing = Promise.withResolvers();
  execFile.mockImplementationOnce((_command, _args, callback) => writing.resolve(callback));
  const manager = new SessionManager({ store: { findAsset: () => null } });
  const opening = manager.connect(request);
  const canceled = expect(opening).rejects.toMatchObject({ code: 'RDP_CANCELED' });
  const finishWrite = await writing.promise;
  const quitting = manager.destroyAll();
  finishWrite(null);
  await Promise.all([quitting, canceled]);
  expect(spawn).not.toHaveBeenCalled();
  expect(execFile).toHaveBeenCalledWith('cmdkey.exe', ['/delete:TERMSRV/fixture.invalid'], expect.any(Function));
});
