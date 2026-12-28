import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import Module from 'node:module';
import net from 'node:net';

const require = Module.createRequire(import.meta.url);
const { ExternalSsh } = require('@/electron/session/ExternalSsh');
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

it.each(['unknown', 'constructor', '__proto__', ''])('未知协议 %s 的连接测试不发起 TCP 探测', async (protocol) => {
  const connect = vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function () {
    queueMicrotask(() => this.emit('connect'));
    return this;
  });
  const log = { warn: vi.fn() };
  const manager = new SessionManager({ log });
  try {
    await expect(manager.testConnection({ asset: request.asset, method: { protocol, port: 23 } }))
      .resolves.toMatchObject({ ok: false, code: 'UNKNOWN_PROTOCOL' });
    expect(connect).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledOnce();
  } finally {
    connect.mockRestore();
  }
});

it.each([undefined, 2323])('Telnet 连接测试保留 TCP 探测并使用正确端口 (%s)', async (port) => {
  const connect = vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function () {
    queueMicrotask(() => this.emit('connect'));
    return this;
  });
  try {
    const manager = new SessionManager({});
    await expect(manager.testConnection({ asset: request.asset, method: { protocol: 'telnet', port } }))
      .resolves.toMatchObject({ ok: true });
    expect(connect).toHaveBeenCalledExactlyOnceWith(port || 23, request.asset.host);
  } finally {
    connect.mockRestore();
  }
});

it.each(['telnet', 'vnc', 'rdp'])('%s 端口拒绝连接时保留拒连错误码', async (protocol) => {
  const connect = vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function () {
    queueMicrotask(() => this.emit('error', Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })));
    return this;
  });
  const log = { warn: vi.fn() };
  try {
    const manager = new SessionManager({ log });
    await expect(manager.testConnection({ asset: request.asset, method: { protocol } }))
      .resolves.toMatchObject({ ok: false, code: 'ECONNREFUSED' });
    expect(log.warn).toHaveBeenCalledWith(protocol, expect.any(String), expect.objectContaining({ code: 'ECONNREFUSED' }));
  } finally {
    connect.mockRestore();
  }
});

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
    externalSsh: new ExternalSsh(),
    handle: (channel, fn) => handlers.set(channel, fn),
    detachedGroups: new Map(), groupOf: () => null, liveState: {},
    canQueryGlobalCursor: () => false, logger: { info: vi.fn() },
  });
  await expect(handlers.get('session:detach')({}, { tab: { id: 'tab', kind: 'ssh' }, fromDrag: true }))
    .resolves.toEqual({ ok: true, cancelled: true });
  expect(screen.getCursorScreenPoint).not.toHaveBeenCalled();
});

it('独立窗口重排拒绝重复页签并保留原成员', () => {
  const registerSessionIpc = require('@/electron/ipc/session');
  const handlers = new Map();
  const sender = {};
  const group = { tabIds: ['one', 'two'], window: { isDestroyed: () => false, webContents: sender } };
  registerSessionIpc({
    externalSsh: new ExternalSsh(),
    handle: (channel, fn) => handlers.set(channel, fn),
    detachedGroups: new Map([['group', group]]),
  });

  const order = handlers.get('session:group-order');
  expect(order(sender, { tabIds: ['one', 'one'] })).toEqual({ ok: false });
  expect(group.tabIds).toEqual(['one', 'two']);
  expect(order(sender, { tabIds: ['two', 'one'] })).toEqual({ ok: true });
  expect(group.tabIds).toEqual(['two', 'one']);
});

it('关闭中的独立窗口不接收外来页签，原连接保持归属', () => {
  const register = require('@/electron/ipc/sessionWindows');
  const handlers = new Map();
  const src = { id: 1, send: vi.fn() };
  const dst = { id: 2 };
  const windowOf = (webContents) => ({ isDestroyed: () => false, webContents });
  const source = { id: 'source', tabIds: ['tab', 'other'], window: windowOf(src) };
  const target = { id: 'target', tabIds: [], window: windowOf(dst), reason: 'window' };
  const tab = { id: 'tab', kind: 'telnet', liveSessionId: 'ssh-live' };
  const membership = new Map([['tab', source.id]]);
  const transferOwner = vi.fn();
  register({
    handle: (name, fn) => handlers.set(name, fn),
    BrowserWindow: { fromWebContents: () => target.window },
    detachedGroups: new Map([[source.id, source], [target.id, target]]),
    detachedTabs: new Map([['tab', tab]]), tabGroup: membership, groupOf: () => source,
    liveState: {}, logger: { info: vi.fn() }, restoreDockTargets: vi.fn(), sendGroup: vi.fn(),
    terminalOf: () => ({ owns: () => true, transferOwner }),
  });
  expect(() => handlers.get('session:tab-move')(dst, { tabId: 'tab', to: 'self' }))
    .toThrow(expect.objectContaining({ code: 'SSH_OWNER' }));
  expect(transferOwner).not.toHaveBeenCalled();
  expect(membership.get(tab.id)).toBe(source.id);
  expect(target.tabIds).toEqual([]);
});

it('独立窗口关闭一条页签时，主进程释放归属该页签的终端', () => {
  const registerSessionIpc = require('@/electron/ipc/session');
  const handlers = new Map();
  const sender = { id: 11 };
  const sid = 'ssh-closing';
  const group = { id: 'group', tabIds: ['tab', 'other'], window: { isDestroyed: () => false, webContents: sender } };
  const disconnect = vi.fn();
  const manager = { sessions: new Map([[sid, {}]]), owns: (id, owner) => id === sid && owner === sender.id, disconnect };
  registerSessionIpc({
    externalSsh: new ExternalSsh(),
    handle: (name, fn) => handlers.set(name, fn),
    telnetSessions: manager, tabGroup: new Map([['tab', group.id]]),
    detachedGroups: new Map([[group.id, group]]),
    detachedTabs: new Map([['tab', { id: 'tab', kind: 'telnet', liveSessionId: sid }]]),
    sendGroup: vi.fn(), sendToHost: vi.fn(), logger: { info: vi.fn() },
  });
  expect(handlers.get('session:tab-close')(sender, { tabId: 'tab' })).toEqual({ ok: true });
  expect(disconnect).toHaveBeenCalledExactlyOnceWith(sid);
  expect(group.tabIds).toEqual(['other']);
});

it.each(['ssh', 'telnet'])('跨窗口交接等待凭证的 %s 页签时取消原请求', async (kind) => {
  const registerSessionIpc = require('@/electron/ipc/session');
  const handlers = new Map();
  const auth = Promise.withResolvers();
  const sender = { id: 11, isDestroyed: () => false, send: vi.fn() };
  const win = { isDestroyed: () => false, webContents: sender };
  const next = { id: 12 };
  const target = { isDestroyed: () => false, webContents: next };
  const first = { id: 'first', tabIds: ['tab', 'remaining'], window: win };
  const second = { id: 'second', tabIds: [], window: target };
  const groups = new Map([[first.id, first], [second.id, second]]);
  const membership = new Map([['tab', first.id]]);
  const sid = 'ssh-waiting';
  const manager = { sessions: new Map(), connect: vi.fn(async () => ({ sessionId: sid })) };
  const resolveAuthForWindow = vi.fn(() => auth.promise);
  registerSessionIpc({
    externalSsh: new ExternalSsh(),
    handle: (channel, fn) => handlers.set(channel, fn),
    detachedGroups: groups, tabGroup: membership, groupOf: (tabId) => groups.get(membership.get(tabId)),
    detachedTabs: new Map([['tab', { id: 'tab', kind, liveSessionId: sid }]]),
    sshSessions: kind === 'ssh' ? manager : undefined, telnetSessions: kind === 'telnet' ? manager : undefined,
    store: { findAsset: () => ({ asset: { id: 'fixture', host: 'fixture.invalid', methods: { [kind]: {} } } }) },
    resolveAuthForWindow, sshRequestContext: () => ({}), recordRecent: vi.fn(),
    liveState: { win: target }, sendGroup: vi.fn(), sendToHost: vi.fn(), restoreDockTargets: vi.fn(),
    logger: { info: vi.fn() },
  });
  const connecting = handlers.get('ssh:connect')(sender, { requestId: sid, assetId: 'fixture', methodId: kind });
  const settled = connecting.catch((error) => error);
  expect(handlers.get('session:tab-move')(sender, { tabId: 'tab', to: 'host' })).toEqual({ ok: true });
  auth.resolve({ auth: {} });
  expect(await settled).toMatchObject({ code: kind.toUpperCase() + '_CANCELED' });
  expect(resolveAuthForWindow.mock.calls[0][5].aborted).toBe(true);
  expect(manager.connect).not.toHaveBeenCalled();
  expect(win.isDestroyed()).toBe(false);
});

it.each([
  ['AuthRequests', '@/electron/session/AuthRequests', 'request', {}],
  ['SshPrompts', '@/electron/ssh/SshPrompts', 'prompt', { prompts: [{ prompt: 'Fixture' }] }],
])('%s 发送失败时仍结算请求并清理等待队列', async (name, module, event, details) => {
  const Manager = require(module)[name];
  const manager = new Manager({ warn: vi.fn() });
  const sender = { id: 10, isDestroyed: () => false, send: vi.fn((channel) => {
    if (channel.endsWith('-cancel')) throw new Error('renderer went away');
  }) };
  const waiting = manager.request(sender, details);
  manager.closeOwner(sender.id);
  await expect(waiting).resolves.toBeNull();
  expect(manager.pending.size).toBe(0);

  sender.send.mockImplementation((channel) => {
    if (channel.endsWith(event)) throw new Error('cannot deliver prompt');
  });
  await expect(manager.request(sender, details)).resolves.toBeNull();
  expect(manager.pending.size).toBe(0);
});

it('回环 Telnet 连续接收 4 MiB 输出，背压恢复后逐字节完整且回放保持上限', async () => {
  const { TelnetSessionManager } = require('@/electron/telnet/TelnetSessionManager');
  const accepted = Promise.withResolvers();
  const server = net.createServer(accepted.resolve);
  const sessionId = 'telnet-pressure';
  const text = '0123456789abcdef'.repeat(256 * 1024);
  const parts = [];
  let received = 0;
  let ack = 0;
  let consume = false;
  const manager = new TelnetSessionManager({
    send(channel, payload) {
      if (channel !== 'ssh:data:' + sessionId) return;
      const chunk = typeof payload === 'string' ? payload : payload.text;
      received += chunk.length;
      parts.push(chunk);
      if (payload.ack) {
        ack = payload.ack;
        if (consume) queueMicrotask(() => manager.acknowledgeOutput(sessionId, payload.ack));
      }
    },
  });
  let peer;
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await manager.connect({ requestId: sessionId, asset: { host: '127.0.0.1' }, method: { port: server.address().port } });
    peer = await accepted.promise;
    peer.write(text);
    await vi.waitFor(() => expect(manager.sessions.get(sessionId)?.output.paused).toBe(true));
    expect(received).toBeLessThan(text.length);
    consume = true;
    manager.acknowledgeOutput(sessionId, ack);
    await vi.waitFor(() => expect(received).toBe(text.length), { timeout: 5000 });
    expect(parts.join('')).toBe(text);
    expect(manager.tail(sessionId).chunks.join('')).toBe(text.slice(-512 * 1024));
  } finally {
    manager.disconnect(sessionId);
    peer?.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
}, 10000);

it.each(['ssh', 'telnet'])('关闭等待凭证的 %s 会话后不再启动连接或写最近记录', async (methodId) => {
  const registerSessionIpc = require('@/electron/ipc/session');
  const handlers = new Map();
  const auth = Promise.withResolvers();
  const manager = { sessions: new Map(), connect: vi.fn() };
  const recordRecent = vi.fn();
  const resolveAuthForWindow = vi.fn(() => auth.promise);
  registerSessionIpc({
    externalSsh: new ExternalSsh(),
    handle: (channel, fn) => handlers.set(channel, fn),
    store: { findAsset: () => ({ asset: { id: 'fixture', host: 'fixture.invalid', methods: { [methodId]: {} } } }) },
    sshSessions: manager, telnetSessions: manager, resolveAuthForWindow, recordRecent,
  });
  const sender = { id: 11, isDestroyed: () => false };
  const sid = 'ssh-fixture';
  const connecting = handlers.get('ssh:connect')(sender, { requestId: sid, assetId: 'fixture', methodId });
  const signal = resolveAuthForWindow.mock.calls[0][5];
  handlers.get('ssh:disconnect')({ id: 12 }, sid);
  expect(signal.aborted).toBe(false);
  handlers.get('ssh:disconnect')(sender, sid);
  expect(signal.aborted).toBe(true);
  auth.resolve({ auth: {} });
  await expect(connecting).rejects.toMatchObject({ code: methodId === 'ssh' ? 'SSH_CANCELED' : 'TELNET_CANCELED' });
  expect(manager.connect).not.toHaveBeenCalled();
  expect(recordRecent).not.toHaveBeenCalled();
});

it.each([
  ['ssh', true], ['ssh', false], ['telnet', true], ['telnet', false],
])('%s 握手期间原窗口关闭时仅保留已交接的会话 (已交接=%s)', async (methodId, transferred) => {
  const registerSessionIpc = require('@/electron/ipc/session');
  const handlers = new Map();
  const sender = { id: 11, isDestroyed: () => false };
  const sid = 'ssh-fixture';
  const sessions = new Map();
  const manager = {
    sessions,
    owns: (id, ownerId) => sessions.get(id) === ownerId,
    connect: async ({ ownerId }) => {
      sessions.set(sid, transferred ? 12 : ownerId);
      sender.isDestroyed = () => true;
      return { sessionId: sid };
    },
    disconnect: vi.fn(),
  };
  const recordRecent = vi.fn();
  registerSessionIpc({
    externalSsh: new ExternalSsh(),
    handle: (channel, fn) => handlers.set(channel, fn),
    store: { findAsset: () => ({ asset: { id: 'fixture', host: 'fixture.invalid', methods: { [methodId]: {} } } }) },
    sshSessions: manager, telnetSessions: manager, recordRecent, logger: { info: vi.fn() },
    sshRequestContext: () => ({ ownerId: sender.id }),
    resolveAuthForWindow: async () => ({ auth: {} }),
  });
  const connecting = handlers.get('ssh:connect')(sender, { requestId: sid, assetId: 'fixture', methodId });
  if (!transferred) {
    await expect(connecting).rejects.toMatchObject({ code: methodId === 'ssh' ? 'SSH_CANCELED' : 'TELNET_CANCELED' });
    expect(manager.disconnect).toHaveBeenCalledWith(sid);
    expect(recordRecent).not.toHaveBeenCalled();
    return;
  }
  await expect(connecting).resolves.toEqual({ sessionId: sid });
  expect(manager.disconnect).not.toHaveBeenCalled();
  expect(recordRecent).toHaveBeenCalledOnce();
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

it.each([
  { charset: 'ISO-8859-1', text: 'AÿB', binary: false, hex: '41ffff42' },
  { charset: 'UTF-8', text: 'AÿB', binary: false, hex: '41c3bf42' },
  { charset: 'UTF-8', text: 'AÿÿB', binary: true, hex: '41ffffffff42' },
])('Telnet 编码后只转义数据 IAC，并保留协商帧 ($charset, $binary)', async ({ charset, text, binary, hex }) => {
  const { TelnetSessionManager } = require('@/electron/telnet/TelnetSessionManager');
  const expected = Buffer.from(hex + 'fffa1f00ffff0020fff0', 'hex');
  const received = Promise.withResolvers();
  const sockets = new Set();
  let data = Buffer.alloc(0);
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('data', (chunk) => {
      data = Buffer.concat([data, chunk]);
      if (data.length >= expected.length) received.resolve(data);
    });
  });
  const manager = new TelnetSessionManager({});
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { sessionId } = await manager.connect({
      asset: { host: '127.0.0.1' },
      method: { port: server.address().port, advanced: { charset } },
    });
    expect(manager.write(sessionId, text, binary)).toBe(true);
    manager.resize(sessionId, 255, 32);
    expect(await received.promise).toEqual(expected);
    expect(data).toEqual(expected);
  } finally {
    for (const id of manager.sessions.keys()) manager.disconnect(id);
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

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

it.each([
  ['ssh', 'success'], ['telnet', 'success'], ['ssh', 'load failure'], ['ssh', 'concurrent'],
  ['ssh', 'load retry'], ['ssh', 'renderer crash'], ['ssh', 'source bar'], ['telnet', 'other bar'],
])('独立窗口拆分的归属与连接交接 (%s, %s)', async (kind, scenario) => {
  let windowId = 0;
  class FakeWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = Object.assign(new EventEmitter(), { id: ++windowId, window: this, send: vi.fn() });
    }
    static fromWebContents(sender) { return sender.window; }
    getBounds() { return { x: -1200, y: 20, width: 1100, height: 700 }; }
    isDestroyed() { return !!this.dead; }
    destroy() {
      this.dead = true;
      this.webContents.emit('destroyed');
      this.emit('closed');
    }
  }

  const modulePath = require.resolve('@/electron/ipc/session');
  const cached = require.cache[modulePath];
  const screen = { getCursorScreenPoint: () => ({ x: 120, y: 90 }), getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 900 } }) };
  let register;
  try {
    delete require.cache[modulePath];
    Module._load = function (name, parent, ...args) {
      if (name === 'electron' && parent?.filename === modulePath) return { BrowserWindow: FakeWindow, screen };
      return load.call(this, name, parent, ...args);
    };
    register = require(modulePath);
  } finally {
    Module._load = load;
    require.cache[modulePath] = cached;
  }

  const tab = { id: 'tab', kind, liveSessionId: 'ssh-fixture', connState: 'ready' };
  const source = new FakeWindow();
  const other = new FakeWindow();
  const sessions = new Map([[tab.liveSessionId, source.webContents.id]]);
  const manager = {
    sessions, owns: (id, ownerId) => sessions.get(id) === ownerId,
    transferOwner: (id, ownerId) => sessions.set(id, ownerId),
    tail: () => ({ chunks: ['original output'], ready: true }), resize: vi.fn(() => kind === 'ssh'),
  };
  source.webContents.on('destroyed', () => {
    if (manager.owns(tab.liveSessionId, source.webContents.id)) sessions.delete(tab.liveSessionId);
  });
  const groups = new Map([['old', { id: 'old', window: source, tabIds: [tab.id] }]]);
  source.once('closed', () => groups.delete('old'));
  const membership = new Map([[tab.id, 'old']]);
  const handlers = new Map();
  const groupOf = (id) => groups.get(membership.get(id));
  const detachedTabs = new Map([[tab.id, tab]]);
  const opening = Promise.withResolvers();
  const sendToHost = vi.fn();
  register({
    externalSsh: new ExternalSsh(),
    handle: (name, fn) => handlers.set(name, fn),
    liveState: {}, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    detachedGroups: groups, tabGroup: membership, detachedTabs, tabbarRects: new Map(),
    groupOf, sessionHostWindow: (id) => groupOf(id)?.window,
    sshSessions: kind === 'ssh' ? manager : undefined, telnetSessions: kind === 'telnet' ? manager : undefined,
    aiAssistant: { handoffState: () => ({ pending: true }) },
    windowBounds: () => ({ width: 800, height: 600 }),
    bindWindowChrome: vi.fn(), loadIndexWithRetry: () => opening.promise, sendGroup: vi.fn(), restoreDockTargets: vi.fn(),
    sendToHost,
    canQueryGlobalCursor: () => true,
    overBar: (win) => win === (scenario === 'source bar' ? source : other),
  });

  const detach = () => handlers.get('session:detach')(source.webContents, { tab, fromDrag: scenario.endsWith(' bar') });
  const first = detach();
  expect(membership.get(tab.id)).toBe('old');
  if (scenario === 'source bar') {
    await expect(first).resolves.toEqual({ ok: true, cancelled: true });
    expect(groups.size).toBe(1);
    return;
  }
  const targetGroup = [...groups.values()].find((group) => group.id !== 'old');
  expect(targetGroup.tabIds).toEqual([]);
  if (scenario === 'load failure') {
    opening.reject(new Error('window failed to load'));
    await expect(first).rejects.toThrow('window failed to load');
    expect(membership.get(tab.id)).toBe('old');
    expect(detachedTabs.get(tab.id)).toBe(tab);
    expect(groups.size).toBe(1);
    expect(source.isDestroyed()).toBe(false);
    return;
  }
  if (scenario === 'concurrent') await expect(detach()).resolves.toEqual({ ok: true, cancelled: true });
  if (scenario === 'load retry') {
    targetGroup.window.webContents.emit('did-fail-load', {}, -6, 'file not found', 'file:///fixture', true);
  }
  opening.resolve();
  const result = await first;
  expect(groups.size).toBe(1);
  expect(result.ok).toBe(true);
  const target = groups.get(result.groupId).window.webContents;
  expect(source.isDestroyed()).toBe(true);
  expect(manager.owns(tab.liveSessionId, target.id)).toBe(true);
  expect(source.webContents.send).toHaveBeenCalledWith('session:handover', { tabId: tab.id });
  const attached = handlers.get('ssh:attach')(target, { tabId: tab.id, sessionId: tab.liveSessionId });
  expect(attached).toEqual({
    ok: true, sessionId: tab.liveSessionId, resized: kind === 'ssh', ...(kind === 'ssh' ? { ai: { pending: true } } : {}),
  });
  expect(target.send).toHaveBeenCalledWith('ssh:data:ssh-fixture', expect.objectContaining({ chunks: ['original output'] }));
  if (scenario === 'renderer crash') {
    handlers.get('monitor:ui-set')(target, tab.id, { open: true });
    target.emit('render-process-gone');
    expect(targetGroup.window.isDestroyed()).toBe(true);
    expect(groups.size).toBe(0);
    expect(membership.has(tab.id)).toBe(false);
    expect(detachedTabs.has(tab.id)).toBe(false);
    expect(handlers.get('monitor:ui-get')(source.webContents, tab.id)).toBeNull();
    expect(sendToHost).toHaveBeenCalledWith('session:closed', { tabId: tab.id });
  }
});
