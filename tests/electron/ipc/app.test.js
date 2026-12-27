import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Module, { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { compileFunction } from 'node:vm';

const require = createRequire(import.meta.url);
const filename = require.resolve('@/electron/ipc/app');
const load = Module._load;
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
let app;
let shell;
let handlers;
let logger;
let sender;

function setPlatform(value) {
  Object.defineProperty(process, 'platform', { configurable: true, value });
}

function quitHandler(overrides) {
  const mainPath = require.resolve('@/electron/main');
  const source = fs.readFileSync(mainPath, 'utf8');
  const start = source.indexOf("let quitState = 'idle';");
  const end = source.indexOf("app.on('window-all-closed'", start);
  const nextQuit = vi.fn();
  const context = {
    app: { on: (_, handler) => { nextQuit.handler = handler; }, quit: nextQuit },
    appQuitting: false, logger, resetAuthCache: vi.fn(), destroyTray: vi.fn(),
    vncSessions: null, rdpSessions: null, sshSessions: null, telnetSessions: null,
    sshMonitor: null, homeMonitor: null, aiAssistant: null, editManager: null, sshTests: new Map(),
    sshPrompts: { destroyAll: vi.fn() }, authRequests: { destroyAll: vi.fn() }, externalSsh: { clear: vi.fn() },
    sftpManager: null, sessions: null, store: null, logStore: null,
    ...overrides,
  };
  compileFunction(source.slice(start, end), Object.keys(context), { filename: mainPath })(...Object.values(context));
  return { handler: nextQuit.handler, quit: nextQuit };
}

it('退出时先停远端编辑轮询，等待 SFTP 清理并释放 Telnet，重复请求只清理一次', async () => {
  vi.useFakeTimers();
  const draining = Promise.withResolvers();
  const editManager = { destroyAll: vi.fn() };
  const sftpManager = { destroyAll: vi.fn(() => draining.promise) };
  const telnetSessions = { destroyAll: vi.fn() };
  const { handler, quit } = quitHandler({ editManager, sftpManager, telnetSessions });
  const event = { preventDefault: vi.fn() };
  try {
    handler(event);
    handler(event);
    await vi.advanceTimersByTimeAsync(0);
    expect(quit).not.toHaveBeenCalled();
    draining.resolve();
    await vi.runAllTimersAsync();
    expect(editManager.destroyAll).toHaveBeenCalledBefore(sftpManager.destroyAll);
    expect(sftpManager.destroyAll).toHaveBeenCalledOnce();
    expect(telnetSessions.destroyAll).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
    event.preventDefault.mockClear();
    handler(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
  } finally {
    draining.resolve();
    vi.useRealTimers();
  }
});

it('外部会话清理同步报错后，仍刷新资产库与日志并完成退出', async () => {
  vi.useFakeTimers();
  const sessions = { destroyAll: vi.fn(() => { throw new Error('cleanup failed'); }) };
  const store = { flushPersist: vi.fn(async () => {}) };
  const logStore = { flush: vi.fn(async () => {}) };
  const { handler, quit } = quitHandler({ sessions, store, logStore });
  try {
    expect(() => handler({ preventDefault: vi.fn() })).not.toThrow();
    await vi.runAllTimersAsync();
    expect(store.flushPersist).toHaveBeenCalledOnce();
    expect(logStore.flush).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith('rdp', expect.any(String), expect.objectContaining({ message: 'cleanup failed' }));
  } finally {
    vi.useRealTimers();
  }
});

it('SFTP 清理超过等待上限且日志刷新失败时，仍完成退出', async () => {
  vi.useFakeTimers();
  const draining = Promise.withResolvers();
  const sftpManager = { destroyAll: vi.fn(() => draining.promise) };
  const logStore = { flush: vi.fn(async () => { throw new Error('flush failed'); }) };
  const destroyTray = vi.fn();
  const { handler, quit } = quitHandler({ sftpManager, logStore, destroyTray });
  try {
    const quitting = handler({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(2499);
    expect(quit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await quitting;
    expect(destroyTray).toHaveBeenCalledOnce();
    expect(logStore.flush).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith('log', expect.any(String), expect.objectContaining({ message: 'flush failed' }));
    expect(quit).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    draining.resolve();
    vi.useRealTimers();
  }
});

beforeEach(() => {
  handlers = new Map();
  sender = { id: 1 };
  app = {
    isPackaged: true,
    isDefaultProtocolClient: vi.fn(() => false),
    setAsDefaultProtocolClient: vi.fn(() => true),
    removeAsDefaultProtocolClient: vi.fn(() => true),
    getApplicationInfoForProtocol: vi.fn(async () => ({ path: 'C:\\Other\\ssh.exe' })),
  };
  shell = { openExternal: vi.fn(async () => {}) };
  logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  Module._load = function (name, ...args) {
    if (name === 'electron') return { app, shell, BrowserWindow: {}, clipboard: {}, ipcMain: { on: vi.fn() } };
    return load.call(this, name, ...args);
  };
  delete require.cache[filename];
  const registerAppIpc = require('@/electron/ipc/app');
  registerAppIpc({
    handle: (channel, fn) => handlers.set(channel, fn),
    logger,
    store: { getSettings: () => ({}) },
    isMainWindow: (s) => s === sender,
    untrustedSenderError: () => Object.assign(new Error('untrusted'), { code: 'UNTRUSTED' }),
  });
});

afterEach(() => {
  Module._load = load;
  delete require.cache[filename];
  if (platform) Object.defineProperty(process, 'platform', platform);
  else delete process.platform;
});

it('Windows 打开开关只登记协议处理器，不跳转系统设置页，按真实默认回显开关状态', async () => {
  setPlatform('win32');
  await expect(handlers.get('app:ssh-default-set')(sender, true)).resolves.toEqual({ enabled: false });
  expect(app.setAsDefaultProtocolClient).toHaveBeenCalledWith('ssh');
  expect(shell.openExternal).not.toHaveBeenCalled();
  app.getApplicationInfoForProtocol.mockResolvedValue({ path: process.execPath });
  await expect(handlers.get('app:ssh-default-status')(sender)).resolves.toEqual({
    available: true, enabled: true,
  });
});

it('非主窗口不能读写 SSH 默认终端状态', async () => {
  await expect(handlers.get('app:ssh-default-status')({ id: 2 })).rejects.toMatchObject({ code: 'UNTRUSTED' });
  await expect(handlers.get('app:ssh-default-set')({ id: 2 }, true)).rejects.toMatchObject({ code: 'UNTRUSTED' });
});

it('开发态不提供默认终端开关', async () => {
  app.isPackaged = false;
  await expect(handlers.get('app:ssh-default-status')(sender)).resolves.toEqual({
    available: false, enabled: false,
  });
  await expect(handlers.get('app:ssh-default-set')(sender, true)).rejects.toMatchObject({ code: 'SSH_PROTOCOL_INSTALL' });
});

it('Linux 关闭时只删除本应用写入的 mimeapps.list 默认项', async () => {
  setPlatform('linux');
  fs.mkdirSync(path.resolve('tmp'), { recursive: true });
  const root = fs.mkdtempSync(path.resolve('tmp/novo-ssh-default-'));
  const configHome = path.join(root, 'config');
  const file = path.join(configHome, 'mimeapps.list');
  const xdg = process.env.XDG_CONFIG_HOME;
  const desktop = process.env.CHROME_DESKTOP;
  fs.mkdirSync(configHome, { recursive: true });
  fs.writeFileSync(file, [
    '[Default Applications]',
    'x-scheme-handler/ssh=novoterminal.desktop;other.desktop;',
    'x-scheme-handler/http=other.desktop;',
    '',
  ].join('\n'));
  process.env.XDG_CONFIG_HOME = configHome;
  process.env.CHROME_DESKTOP = 'novoterminal.desktop';
  try {
    await handlers.get('app:ssh-default-set')(sender, false);
    expect(fs.readFileSync(file, 'utf8')).toBe([
      '[Default Applications]',
      'x-scheme-handler/ssh=other.desktop;',
      'x-scheme-handler/http=other.desktop;',
      '',
    ].join('\n'));
    expect(app.removeAsDefaultProtocolClient).not.toHaveBeenCalled();
  } finally {
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
    if (desktop === undefined) delete process.env.CHROME_DESKTOP;
    else process.env.CHROME_DESKTOP = desktop;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('macOS 关闭时调用 Electron 移除默认协议处理器', async () => {
  setPlatform('darwin');
  await handlers.get('app:ssh-default-set')(sender, false);
  expect(app.removeAsDefaultProtocolClient).toHaveBeenCalledWith('ssh');
  app.removeAsDefaultProtocolClient.mockReturnValueOnce(false);
  await expect(handlers.get('app:ssh-default-set')(sender, false)).rejects.toMatchObject({ code: 'SSH_PROTOCOL_UNREGISTER' });
});
