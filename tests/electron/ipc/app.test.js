import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Module, { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { compileFunction } from 'node:vm';
import { EventEmitter } from 'node:events';

const require = createRequire(import.meta.url);
const filename = require.resolve('@/electron/ipc/app');
const load = Module._load;
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
let app;
let shell;
let handlers;
let logger;
let sender;
let browserWindow;

function setPlatform(value) {
  Object.defineProperty(process, 'platform', { configurable: true, value });
}

function trayFixture({ failMenu = false, createMainWindow = vi.fn() } = {}) {
  const file = require.resolve('@/electron/system/tray');
  const instances = [];
  class Tray extends EventEmitter {
    constructor() {
      super();
      this.setToolTip = vi.fn();
      this.setContextMenu = vi.fn(() => {
        if (failMenu) throw new Error('menu unavailable');
      });
      this.destroy = vi.fn();
      instances.push(this);
    }
  }
  const mod = { exports: {} };
  const quit = vi.fn();
  compileFunction(fs.readFileSync(file, 'utf8'), ['require', 'module', '__dirname'], { filename: file })((id) => {
    if (id === 'electron') return {
      app: { quit }, Tray, Menu: { buildFromTemplate: (menu) => menu },
      nativeImage: { createFromPath: () => ({ isEmpty: () => false }) },
    };
    return require(id);
  }, mod, path.dirname(file));
  const win = {
    isDestroyed: () => false, isMinimized: () => false, minimize: vi.fn(), hide: vi.fn(), setSkipTaskbar: vi.fn(),
    webContents: { isDestroyed: () => false, send: vi.fn() },
  };
  const tray = mod.exports({ getMainWindow: () => win, getStore: () => ({ getSettings: () => ({}) }), createMainWindow, logger });
  return { instances, tray, win, quit };
}

it('重新创建主窗口时复用已有托盘，退出只销毁一个图标', () => {
  const { instances, tray } = trayFixture();
  tray.createTray();
  tray.createTray();
  tray.destroyTray();
  expect(instances).toHaveLength(1);
  expect(instances[0].destroy).toHaveBeenCalledOnce();
});

it('主窗口已关闭时，托盘菜单仍能重新打开主窗口', () => {
  const createMainWindow = vi.fn();
  const { instances, tray, win } = trayFixture({ createMainWindow });
  tray.createTray();
  win.isDestroyed = () => true;
  instances[0].setContextMenu.mock.calls[0][0][0].click();
  expect(createMainWindow).toHaveBeenCalledOnce();
});

it('等待保存退出偏好期间主窗口被替换时，不隐藏新窗口', async () => {
  const pending = Promise.withResolvers();
  const store = { updateSettings: () => pending.promise };
  const doMinimizeToTray = vi.fn();
  const visibleSender = { id: 'old' };
  let current = visibleSender;
  const localHandlers = new Map();
  require('@/electron/ipc/app')({
    handle: (channel, fn) => localHandlers.set(channel, fn),
    store, logger, doMinimizeToTray, isMainWindow: (value) => value === current,
  });
  const resolving = localHandlers.get('app:resolve-close')(visibleSender, { action: 'minimize', remember: true });
  current = { id: 'new' };
  pending.resolve();
  await expect(resolving).resolves.toBe(false);
  expect(doMinimizeToTray).not.toHaveBeenCalled();
});

it('托盘菜单初始化失败时销毁已创建的图标，隐藏请求改用系统最小化', () => {
  const { instances, tray, win } = trayFixture({ failMenu: true });
  tray.createTray();
  expect(tray.available).toBe(false);
  expect(instances[0].destroy).toHaveBeenCalledOnce();
  expect(logger.warn).toHaveBeenCalledWith('app', 'failed to create tray icon', expect.objectContaining({ message: 'menu unavailable' }));
  tray.doMinimizeToTray();
  expect(win.hide).not.toHaveBeenCalled();
  expect(win.setSkipTaskbar).not.toHaveBeenCalled();
  expect(win.minimize).toHaveBeenCalledOnce();
});

it('无法向渲染进程发出关窗询问时，仍可隐藏到可用托盘', () => {
  const { tray, win, quit } = trayFixture();
  tray.createTray();
  win.webContents.send.mockImplementationOnce(() => { throw new Error('renderer unavailable'); });
  expect(() => tray.handleCloseIntent()).not.toThrow();
  expect(win.hide).toHaveBeenCalledOnce();
  expect(quit).not.toHaveBeenCalled();
});

it('窗口切换按稳定顺序跳过隐藏窗口并恢复最小化窗口', async () => {
  const mockWindow = (id, visible, minimized = false) => ({
    id, isDestroyed: () => false, isVisible: () => visible, isMinimized: () => minimized,
    focus: vi.fn(), restore: vi.fn(),
  });
  const first = mockWindow(1, true);
  const hidden = { ...mockWindow(2, false, true), inTray: true };
  const minimized = mockWindow(3, false, true);
  const last = mockWindow(4, true);
  browserWindow.getAllWindows = () => [first, last, hidden, minimized];
  browserWindow.fromWebContents = () => first;
  await expect(handlers.get('app:cycle-window')(sender, 1)).resolves.toEqual({ ok: true });
  expect(minimized.restore).toHaveBeenCalledOnce();
  expect(minimized.focus).toHaveBeenCalledOnce();
  expect(last.focus).not.toHaveBeenCalled();
  expect(hidden.focus).not.toHaveBeenCalled();
});
it('旧主窗口提前关闭时，其显示兜底不会提前显示新窗口', () => {
  vi.useFakeTimers();
  const mainPath = require.resolve('@/electron/main');
  const source = fs.readFileSync(mainPath, 'utf8');
  const start = source.indexOf('function createWindow()');
  const end = source.indexOf('function isProgramPath(', start);
  const windows = [];
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = new EventEmitter();
      this.show = vi.fn();
      windows.push(this);
    }
    isDestroyed() { return !!this.closed; }
    loadFile() {}
    destroy() { this.closed = true; this.emit('closed'); }
  }
  const context = {
    win: null, BrowserWindow, windowBounds: () => ({}), resolveInitialTheme: () => 'dark',
    windowIcon: null, windowChrome: {}, __dirname: path.dirname(mainPath), path, logger,
    bindWindowChrome: vi.fn(), resetAuthCache: vi.fn(), isDev: false, INDEX_HTML_PATH: 'fixture',
  };
  const create = compileFunction(source.slice(start, end) + '\nreturn createWindow;', Object.keys(context), { filename: mainPath })(...Object.values(context));
  try {
    create();
    vi.advanceTimersByTime(1000);
    windows[0].destroy();
    create();
    vi.advanceTimersByTime(2000);
    expect(windows[1].show).not.toHaveBeenCalled();
    windows[1].emit('ready-to-show');
    expect(windows[1].show).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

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
  browserWindow = {};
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
    if (name === 'electron') return { app, shell, BrowserWindow: browserWindow, clipboard: {}, ipcMain: { on: vi.fn() } };
    return load.call(this, name, ...args);
  };
  delete require.cache[filename];
  const registerAppIpc = require('@/electron/ipc/app');
  registerAppIpc({
    handle: (channel, fn) => handlers.set(channel, fn),
    logger,
    store: { getSettings: () => ({}) },
    isHiddenToTray: (win) => !!win.inTray,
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
