import { expect, it, vi } from 'vitest';
import Module from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';

const require = Module.createRequire(import.meta.url);
const { ExternalSsh, parseExternalSsh } = require('@/electron/session/ExternalSsh');

it.each([
  [['ssh://user@gateway.example.com:2222'], { host: 'gateway.example.com', username: 'user', port: 2222 }],
  [['SSH://user%40account@gateway.example.com'], { host: 'gateway.example.com', username: 'user@account', port: 22 }],
  [['ssh://user@[2001:db8::1]:2222/'], { host: '2001:db8::1', username: 'user', port: 2222 }],
  [['ssh', 'user@gateway.example.com', '-p', '2222'], { host: 'gateway.example.com', username: 'user', port: 2222 }],
  [['-ssh', 'gateway.example.com', '-P', '2222', '-l', 'user'], { host: 'gateway.example.com', username: 'user', port: 2222 }],
  [['gateway.example.com', '-p2222', '-luser', '-i', 'example_key'], { host: 'gateway.example.com', username: 'user', port: 2222, identityFile: 'example_key' }],
  [['gateway.example.com', '-l', 'user', '-pw', '-fixture'], { host: 'gateway.example.com', username: 'user', port: 22, password: '-fixture' }],
  [['--allow-file-access-from-files', 'gateway.example.com', '-pw', '--fixture'],
    { host: 'gateway.example.com', username: '', port: 22, password: '--fixture' }],
  [['-2', '-t', 'gateway.example.com'], { host: 'gateway.example.com', username: '', port: 22 }],
  [['--original-process-start-time=133', 'gateway.example.com', '--allow-file-access-from-files', '-p', '2222'],
    { host: 'gateway.example.com', username: '', port: 2222 }],
])('解析外部 SSH 参数 %j', (args, expected) => {
  expect(parseExternalSsh(args)).toEqual(expected);
});

it.each([
  ['ssh://user:fixture@gateway.example.com'], ['ssh://gateway.example.com?command=id'],
  ['ssh://gateway.example.com/run'], ['ssh://gateway.example.com#fragment'],
  ['ssh://user%0a@gateway.example.com'], ['ssh://gateway.example.com:65536'],
  ['ssh://gateway.example.com:0'], ['ssh://gateway.example.com:bad'],
  ['ssh://user%zz@gateway.example.com'], ['gateway.example.com', 'id'],
  ['gateway.example.com', '-o', 'ProxyCommand=example'], ['gateway.example.com', '-F', 'config'],
  ['gateway.example.com', '-p', '0'], ['gateway.example.com', '-p', '22', '-P', '23'],
  ['gateway.example.com', '-l'], ['-ssh'], ['-bad'], ['gateway.example.com\n'],
  ['gateway.example.com', '-i', 'example_key', '-pw', 'fixture'],
].map((args) => [args]))('拒绝非法参数且错误不回显外部内容 %j', (args) => {
  expect(() => parseExternalSsh(args)).toThrow(expect.objectContaining({ code: 'SSH_EXTERNAL_ARGS' }));
});

it('无参数或仅含 Chromium 启动开关时不创建会话', () => {
  const registry = new ExternalSsh();
  expect(registry.enqueue([])).toBeNull();
  expect(parseExternalSsh(['--original-process-start-time=133', '--allow-file-access-from-files'])).toBeNull();
  const asset = registry.enqueue(['gateway.example.com', '-l', 'user', '-pw', 'fixture']);
  expect(asset).toMatchObject({ temporary: true, host: 'gateway.example.com', methods: { ssh: { port: 22 } } });
  expect(registry.takePending()).toEqual([asset]);
  expect(JSON.stringify(asset)).not.toContain('fixture');
  expect(registry.takePending()).toEqual([]);
  expect(registry.get(asset.id).request.password).toBe('fixture');
  registry.forgetTab(`ssh-${asset.id}-ssh`);
  expect(registry.get(asset.id)).toBeUndefined();
});

it('热启动私钥相对路径按发起进程工作目录解析，重载不收回拆分窗会话', () => {
  const registry = new ExternalSsh();
  const root = path.resolve('tmp');
  const a = registry.enqueue(['gateway.example.com', '-i', 'example_key'], root);
  const b = registry.enqueue(['other.example.com']);
  expect(registry.get(a.id).request.identityFile).toBe(path.join(root, 'example_key'));
  registry.takePending();
  registry.requeueHost((id) => id === `ssh-${b.id}-ssh`);
  expect(registry.takePending()).toEqual([a]);
  registry.clear();
  expect(registry.records.size).toBe(0);
  expect(registry.takePending()).toEqual([]);
});

it('临时认证只使用内存凭据，重连复用，拒绝凭据库选择且不接受保存请求', async () => {
  const registry = new ExternalSsh();
  const asset = registry.enqueue(['user@gateway.example.com']);
  const authRequests = { request: vi.fn(async () => ({ mode: 'inline', user: 'user', pass: 'fixture', remember: true })) };
  const context = { sender: { isDestroyed: () => false }, authRequests };
  const first = await registry.resolveAuth(asset.id, context);
  expect(authRequests.request).toHaveBeenCalledWith(context.sender, expect.objectContaining({ temporary: true, user: 'user' }));
  expect(first.auth).toMatchObject({ username: 'user', password: 'fixture' });
  expect(await registry.resolveAuth(asset.id, context)).toMatchObject({ auth: first.auth });
  expect(authRequests.request).toHaveBeenCalledOnce();
  authRequests.request.mockResolvedValue({ mode: 'credential', credentialId: 'saved' });
  await expect(first.askAgain()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  registry.forgetTab(`ssh-${asset.id}-ssh`);
  await expect(registry.resolveAuth(asset.id, context)).rejects.toMatchObject({ code: 'SSH_EXTERNAL_GONE' });
});

it('取消临时认证后不缓存回答', async () => {
  const registry = new ExternalSsh();
  const asset = registry.enqueue(['user@gateway.example.com']);
  const controller = new AbortController();
  const authRequests = { request: async () => {
    controller.abort();
    return { mode: 'inline', user: 'user', pass: 'fixture' };
  } };
  await expect(registry.resolveAuth(asset.id, { sender: {}, authRequests, signal: controller.signal }))
    .rejects.toMatchObject({ code: 'AUTH_CANCELED' });
  expect(registry.get(asset.id).auth).toBeUndefined();
});

it('命令行私钥只在主进程读取，加密私钥通过现有交互请求取得口令', async () => {
  const privateKey = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs1', cipher: 'aes-256-cbc', passphrase: 'fixture' },
    publicKeyEncoding: { format: 'pem', type: 'pkcs1' },
  }).privateKey;
  const file = { stat: async () => ({ isFile: () => true, size: privateKey.length }), readFile: async () => privateKey, close: vi.fn() };
  const open = vi.spyOn(fs.promises, 'open').mockResolvedValue(file);
  try {
    const registry = new ExternalSsh();
    const asset = registry.enqueue(['user@gateway.example.com', '-i', 'example_key']);
    const sshPrompts = { request: vi.fn(async () => ['fixture']) };
    const authRequests = { request: vi.fn() };
    const { auth } = await registry.resolveAuth(asset.id, { sender: {}, sshPrompts, authRequests, en: true });
    expect(auth).toMatchObject({ username: 'user', privateKey, passphrase: 'fixture', kind: 'key' });
    expect(sshPrompts.request).toHaveBeenCalledWith({}, expect.objectContaining({ prompts: [{ prompt: 'Key passphrase', echo: false }] }));
    expect(authRequests.request).not.toHaveBeenCalled();
    expect(file.close).toHaveBeenCalledOnce();
    expect(JSON.stringify(registry.takePending())).not.toContain('PRIVATE KEY');
  } finally { open.mockRestore(); }
});

const originalLoad = Module._load;
let registerSessionIpc;
try {
  Module._load = function (name, parent, ...args) {
    if (name === 'electron') return { BrowserWindow: {}, dialog: {}, screen: {} };
    return originalLoad.call(this, name, parent, ...args);
  };
  registerSessionIpc = require('@/electron/ipc/session');
} finally { Module._load = originalLoad; }

function terminalContext() {
  const sender = { id: 1, isDestroyed: () => false };
  const externalSsh = new ExternalSsh();
  const asset = externalSsh.enqueue(['gateway.example.com', '-l', 'user', '-pw', 'fixture']);
  const handlers = new Map();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const ctx = {
    handle: (channel, fn) => handlers.set(channel, fn), logger, externalSsh, externalSshLog: logger,
    sshSessions: { connect: vi.fn(async () => ({ sessionId: 'ssh-fixture' })), disconnect: vi.fn(), sessions: new Map() },
    store: { findAsset: vi.fn() }, recordRecent: vi.fn(),
    resolveAuthForWindow: vi.fn(async () => ({ auth: { username: 'user', password: 'fixture' } })),
    sshRequestContext: () => ({ ownerId: sender.id }), sessionHostWindow: () => ({ webContents: sender }),
    detachedGroups: new Map(), detachedTabs: new Map(), groupOf: () => null,
    isMainWindow: (s) => s === sender, SSH_AUTH_RETRY: 2,
  };
  registerSessionIpc(ctx);
  return { handlers, ctx, sender, asset };
}

it('临时连接复用 SSH 管理器，但不查询资产、不记录最近连接，并携带隔离标记', async () => {
  const { handlers, ctx, sender, asset } = terminalContext();
  await expect(handlers.get('ssh:connect')(sender, { requestId: 'ssh-fixture', assetId: asset.id, methodId: 'ssh' }))
    .resolves.toEqual({ sessionId: 'ssh-fixture' });
  expect(ctx.store.findAsset).not.toHaveBeenCalled();
  expect(ctx.recordRecent).not.toHaveBeenCalled();
  expect(ctx.sshSessions.connect).toHaveBeenCalledWith(expect.objectContaining({
    temporary: true, assetId: '', asset: { host: asset.host }, log: ctx.externalSshLog,
  }));
  await handlers.get('session:tab-forget')(sender, { tabId: `ssh-${asset.id}-ssh` });
  expect(ctx.externalSsh.get(asset.id)).toBeUndefined();
});

it('其他窗口不能使用临时连接记录，普通资产仍记录最近连接', async () => {
  const { handlers, ctx, sender, asset } = terminalContext();
  await expect(handlers.get('ssh:connect')({ id: 2 }, { assetId: asset.id, methodId: 'ssh' }))
    .rejects.toMatchObject({ code: 'SSH_OWNER' });
  expect(ctx.sshSessions.connect).not.toHaveBeenCalled();
  const saved = { id: 'saved', host: 'saved.example.com', methods: { ssh: { port: 22 } } };
  ctx.store.findAsset.mockReturnValue({ asset: saved });
  await handlers.get('ssh:connect')(sender, { assetId: saved.id, methodId: 'ssh' });
  expect(ctx.recordRecent).toHaveBeenCalledExactlyOnceWith(saved, 'ssh', 22);
});
