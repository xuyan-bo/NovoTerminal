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
  ({ SessionManager } = require('@/electron/session/SessionManager'));
} finally {
  Module._load = load;
}

const request = {
  assetId: 'fixture', asset: { host: 'fixture.invalid' },
  method: { protocol: 'rdp', port: 3389, advanced: { client: 'mstsc' } },
  auth: { username: 'fixture', password: 'fixture' }, display: {},
};

it('Wayland 上未收到真实落点的拖拽不会查询屏幕坐标或创建会话窗', async () => {
  const screen = { getCursorScreenPoint: vi.fn() };
  let registerSessionIpc;
  try {
    Module._load = function (name, parent, ...args) {
      if (name === 'electron' && parent?.filename.endsWith('ipc' + require('node:path').sep + 'session.js')) {
        return { BrowserWindow: { fromWebContents: () => ({}) }, screen };
      }
      return load.call(this, name, parent, ...args);
    };
    registerSessionIpc = require('@/electron/ipc/session');
  } finally {
    Module._load = load;
  }
  const handlers = new Map();
  registerSessionIpc({
    handle: (channel, fn) => handlers.set(channel, fn),
    detachedGroups: new Map(), groupOf: () => null, liveState: {},
    canQueryGlobalCursor: () => false, logger: { info: vi.fn() },
  });
  await expect(handlers.get('session:detach')({}, { tab: { id: 'tab', kind: 'ssh' }, fromDrag: true }))
    .resolves.toEqual({ ok: true, cancelled: true });
  expect(screen.getCursorScreenPoint).not.toHaveBeenCalled();
});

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

it.each(['ssh', 'telnet'])('先交接 %s 连接，再关闭原来只有一个页签的独立窗口', async (kind) => {
  let windowId = 0;
  class FakeWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = Object.assign(new EventEmitter(), { id: ++windowId, window: this, send: vi.fn() });
    }
    static fromWebContents(sender) { return sender.window; }
    isDestroyed() { return !!this.dead; }
    destroy() {
      this.dead = true;
      this.webContents.emit('destroyed');
      this.emit('closed');
    }
  }

  const modulePath = require.resolve('@/electron/ipc/session');
  const cached = require.cache[modulePath];
  let register;
  try {
    delete require.cache[modulePath];
    Module._load = function (name, parent, ...args) {
      if (name === 'electron' && parent?.filename === modulePath) return { BrowserWindow: FakeWindow };
      return load.call(this, name, parent, ...args);
    };
    register = require(modulePath);
  } finally {
    Module._load = load;
    require.cache[modulePath] = cached;
  }

  const tab = { id: 'tab', kind, liveSessionId: 'ssh-fixture', connState: 'ready' };
  const source = new FakeWindow();
  const sessions = new Map([[tab.liveSessionId, source.webContents.id]]);
  const manager = {
    sessions, owns: (id, ownerId) => sessions.get(id) === ownerId,
    transferOwner: (id, ownerId) => sessions.set(id, ownerId),
    tail: () => ({ chunks: ['original output'], ready: true }), resize: vi.fn(),
  };
  source.webContents.on('destroyed', () => {
    if (manager.owns(tab.liveSessionId, source.webContents.id)) sessions.delete(tab.liveSessionId);
  });
  const groups = new Map([['old', { id: 'old', window: source, tabIds: [tab.id] }]]);
  const membership = new Map([[tab.id, 'old']]);
  const handlers = new Map();
  const groupOf = (id) => groups.get(membership.get(id));
  register({
    handle: (name, fn) => handlers.set(name, fn),
    liveState: {}, logger: { info: vi.fn() },
    detachedGroups: groups, tabGroup: membership, detachedTabs: new Map([[tab.id, tab]]), tabbarRects: new Map(),
    groupOf, sessionHostWindow: (id) => groupOf(id)?.window,
    sshSessions: kind === 'ssh' ? manager : undefined, telnetSessions: kind === 'telnet' ? manager : undefined,
    mainWinSize: () => ({}), sizedTo: () => ({ width: 800, height: 600 }),
    bindWindowChrome: vi.fn(), loadIndexWithRetry: vi.fn(), sendGroup: vi.fn(), restoreDockTargets: vi.fn(),
  });

  const result = await handlers.get('session:detach')(source.webContents, { tab });
  expect(result.ok).toBe(true);
  const target = groups.get(result.groupId).window.webContents;
  expect(source.isDestroyed()).toBe(true);
  expect(manager.owns(tab.liveSessionId, target.id)).toBe(true);
  expect(source.webContents.send).toHaveBeenCalledWith('session:handover', { tabId: tab.id });
  expect(handlers.get('ssh:attach')(target, { tabId: tab.id, sessionId: tab.liveSessionId }).ok).toBe(true);
  expect(target.send).toHaveBeenCalledWith('ssh:data:ssh-fixture', expect.objectContaining({ chunks: ['original output'] }));
});
