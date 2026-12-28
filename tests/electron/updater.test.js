import { expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';

it('文本剪贴板等待 Electron 异步写入，并将拒绝报告为失败', async () => {
  const require = Module.createRequire(import.meta.url);
  const load = Module._load;
  const pending = Promise.withResolvers();
  const clipboard = { readText: vi.fn().mockRejectedValue(new Error('read failed')), writeText: vi.fn(() => pending.promise) };
  let registerAppIpc;
  try {
    Module._load = function (name, parent, ...args) {
      if (name === 'electron' && path.basename(parent?.filename || '') === 'app.js') return { clipboard, ipcMain: { on() {} } };
      return load.call(this, name, parent, ...args);
    };
    registerAppIpc = require('@/electron/ipc/app');
  } finally {
    Module._load = load;
    delete require.cache[require.resolve('@/electron/ipc/app')];
  }
  const handlers = new Map();
  const logger = { warn: vi.fn() };
  registerAppIpc({ handle: (channel, fn) => handlers.set(channel, fn), logger });
  const writing = handlers.get('clipboard:write-text')('sample');
  pending.reject(new Error('write failed'));
  await expect(writing).resolves.toBe(false);
  await expect(handlers.get('clipboard:read-text')()).resolves.toBeNull();
  expect(logger.warn).toHaveBeenCalledTimes(2);
});

function loadUpdater(root, electron, spawn) {
  const load = Module._load;
  Module._load = function (name, parent, ...args) {
    if (path.basename(parent?.filename || '') === 'updater.js') {
      if (name === 'electron') return electron;
      if (name === 'os') return { tmpdir: () => root };
      if (name === 'child_process') return { spawn };
    }
    return load.call(this, name, parent, ...args);
  };
  try {
    const require = Module.createRequire(import.meta.url);
    const filename = require.resolve('@/electron/updater');
    delete require.cache[filename];
    return require(filename);
  } finally {
    Module._load = load;
  }
}

it('清理上次的安装包完成后才开始下载新安装包', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-update-cleanup-'));
  const dir = path.join(root, 'novoterminal-update');
  const gate = Promise.withResolvers();
  const rm = fs.promises.rm;
  const mkdir = vi.spyOn(fs.promises, 'mkdir');
  const remove = vi.spyOn(fs.promises, 'rm').mockImplementationOnce(async (...args) => {
    await gate.promise;
    return rm(...args);
  });
  const fetch = vi.fn(async () => new Response('installer'));
  const updater = loadUpdater(root, { net: { fetch }, shell: { openPath: async () => '' } });
  updater.selectVersion('2.0.0');
  const cleanup = updater.cleanStaleInstaller();
  const download = updater.downloadInstaller({ url: 'mock:installer', name: 'setup.exe' }, '2.0.0');
  try {
    await new Promise(setImmediate);
    expect(mkdir).not.toHaveBeenCalled();
    gate.resolve();
    await cleanup;
    const { file } = await download;
    expect(path.dirname(path.dirname(file))).toBe(dir);
    expect(fs.readFileSync(file, 'utf8')).toBe('installer');
    expect(fetch).toHaveBeenCalledOnce();
  } finally {
    gate.resolve();
    await Promise.allSettled([cleanup, download]);
    remove.mockRestore();
    mkdir.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each(['version changed', 'launch failed', 'stage failed'])('Linux 安装准备后失败会保留原件并清理暂存包 (%s)', async (reason) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-update-stage-'));
  const target = path.join(root, 'NovoTerminal.AppImage');
  fs.writeFileSync(target, 'original');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const previousImage = process.env.APPIMAGE;
  const quit = vi.fn();
  const spawn = vi.fn(() => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    queueMicrotask(() => child.emit('error', new Error('launch failed')));
    return child;
  });
  let copy;
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    process.env.APPIMAGE = target;
    const updater = loadUpdater(root, { app: { isPackaged: true, quit }, net: { fetch: async () => new Response('installer') } }, spawn);
    updater.selectVersion('2.0.0');
    await updater.downloadInstaller({ url: 'mock:installer', name: 'update.AppImage' }, '2.0.0');
    const copyFile = fs.promises.copyFile;
    copy = vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async (...args) => {
      await copyFile(...args);
      if (reason === 'version changed') updater.selectVersion('3.0.0');
      if (reason === 'stage failed') throw Object.assign(new Error('copy failed'), { code: 'EACCES' });
    });
    const expected = { 'version changed': 'UPDATE_VERSION_CHANGED', 'launch failed': 'UPDATE_LAUNCH_FAILED', 'stage failed': 'UPDATE_NO_PERMISSION' };
    await expect(updater.install('2.0.0')).rejects.toMatchObject({
      code: expected[reason],
    });
    if (reason !== 'launch failed') expect(spawn).not.toHaveBeenCalled();
    expect(fs.existsSync(target + '.new')).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
    expect(quit).not.toHaveBeenCalled();
  } finally {
    copy?.mockRestore();
    Object.defineProperty(process, 'platform', platform);
    if (previousImage === undefined) delete process.env.APPIMAGE;
    else process.env.APPIMAGE = previousImage;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('Windows 安装器启动失败时返回错误并保留应用，重试确认启动后只退出一次', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-updater-'));
  const quit = vi.fn();
  const spawn = vi.fn(() => Object.assign(new EventEmitter(), { unref: vi.fn() }));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    const updater = loadUpdater(root, { app: { isPackaged: true, quit }, net: { fetch: async () => new Response('installer') } }, spawn);
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const version = '2.0.0';
    updater.selectVersion(version);
    const downloaded = await updater.downloadInstaller({ url: 'mock:installer', name: 'setup.exe' }, version);

    const failed = updater.install(version);
    await new Promise(setImmediate);
    expect(quit).not.toHaveBeenCalled();
    spawn.mock.results[0].value.emit('error', Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    await expect(failed).rejects.toMatchObject({ code: 'UPDATE_LAUNCH_FAILED', message: 'permission denied' });
    expect(quit).not.toHaveBeenCalled();

    const retry = updater.install(version);
    expect(updater.install(version)).toBe(retry);
    const child = spawn.mock.results[1].value;
    expect(child.unref).not.toHaveBeenCalled();
    child.emit('spawn');
    await expect(retry).resolves.toEqual({ file: downloaded.file });
    expect(child.unref).toHaveBeenCalledOnce();
    await new Promise(setImmediate);
    expect(quit).toHaveBeenCalledOnce();
  } finally {
    Object.defineProperty(process, 'platform', platform);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each([{}, { 'content-length': '4' }])('用发行资产大小识别并清理截断的安装包 (%j)', async (headers) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-updater-size-'));
  try {
    const updater = loadUpdater(root, { net: { fetch: async () => new Response('part', { headers }) } });
    const send = vi.fn();
    updater.configure({ send });
    const version = '2.0.0';
    updater.selectVersion(version);
    const asset = { url: 'mock:installer', name: 'setup.exe', size: 128 };
    await expect(updater.downloadInstaller(asset, version)).rejects.toThrow('incomplete download (4/128)');
    expect(fs.readdirSync(path.join(root, 'novoterminal-update'))).toEqual([]);
    expect(send.mock.calls.some(([, event]) => event.type === 'downloaded' || event.percent === 100)).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('检查到新版后拒绝启动旧安装包，只执行当前选定版本的安装包', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-updater-version-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const spawn = vi.fn(() => Object.assign(new EventEmitter(), { unref: vi.fn() }));
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const updater = loadUpdater(root, { app: { isPackaged: true, quit: vi.fn() }, net: { fetch: async () => new Response('installer') } }, spawn);
    const asset = { url: 'mock:installer', name: 'setup.exe' };
    updater.selectVersion('2.0.0');
    const old = await updater.downloadInstaller(asset, '2.0.0');
    updater.selectVersion('3.0.0');
    await expect(updater.install('2.0.0')).rejects.toMatchObject({ code: 'UPDATE_VERSION_CHANGED' });
    await expect(updater.install('3.0.0')).rejects.toMatchObject({ code: 'UPDATE_VERSION_CHANGED' });
    expect(spawn).not.toHaveBeenCalled();

    const current = await updater.downloadInstaller(asset, '3.0.0');
    expect(current.file).not.toBe(old.file);
    const installing = updater.install('3.0.0');
    spawn.mock.results[0].value.emit('spawn');
    await expect(installing).resolves.toEqual({ file: current.file });
    expect(spawn).toHaveBeenCalledExactlyOnceWith(current.file, [], expect.any(Object));
    await new Promise(setImmediate);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('更新 IPC 只下载界面选定的版本，跨源回退也要求版本相同', async () => {
  const require = Module.createRequire(import.meta.url);
  const load = Module._load;
  let registerAppIpc;
  try {
    Module._load = function (name, parent, ...args) {
      if (path.basename(parent?.filename || '') === 'app.js') {
        if (name === 'electron') return { app: { getVersion: () => '1.0.0' }, ipcMain: { on() {} } };
        if (name === '@/electron/auth/systemAuth') return {};
      }
      return load.call(this, name, parent, ...args);
    };
    registerAppIpc = require('@/electron/ipc/app');
  } finally {
    Module._load = load;
  }
  const handlers = new Map();
  const best = { version: [2, 0, 0], source: 'gitee', assets: [] };
  const probeReleases = vi.fn().mockResolvedValue({ best: { version: [1, 0, 0], tag: '1.0.0' } });
  const asset = { name: 'setup.exe' };
  const other = vi.fn()
    .mockResolvedValueOnce({ version: [3, 0, 0], source: 'github', assets: [asset] })
    .mockResolvedValueOnce({ version: best.version, source: 'github', assets: [asset] });
  const updater = {
    mode: () => 'auto',
    selectVersion: vi.fn(),
    pickInstallerAsset: (assets) => assets[0],
    downloadInstaller: vi.fn(),
    resolveLatestRelease: async () => best, fetchGithubRelease: other,
    probeReleases,
    parseVersion: () => [1, 0, 0], isNewerVersion: (latest, current) => latest[0] > current[0],
    install: vi.fn(),
  };
  registerAppIpc({
    updater, handle: (name, fn) => handlers.set(name, fn), logger: { info() {} },
    store: { getSettings: () => ({}) },
  });
  const download = (version) => handlers.get('update:download')({}, version);
  await expect(download('1.9.0')).rejects.toMatchObject({ code: 'UPDATE_VERSION_CHANGED' });
  await expect(download('2.0.0')).rejects.toMatchObject({ code: 'UPDATE_UNAVAILABLE' });
  expect(updater.downloadInstaller).not.toHaveBeenCalled();
  await download('2.0.0');
  expect(updater.downloadInstaller).toHaveBeenCalledExactlyOnceWith(asset, '2.0.0');
  await handlers.get('update:install')({}, '2.0.0');
  expect(updater.install).toHaveBeenCalledExactlyOnceWith('2.0.0');
  await expect(handlers.get('update:check')()).resolves.toMatchObject({ hasUpdate: false, version: '' });
  expect(updater.selectVersion).toHaveBeenLastCalledWith('');
  updater.selectVersion.mockClear();
  const stale = Promise.withResolvers();
  probeReleases.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ best });
  const check = handlers.get('update:check');
  const earlier = check();
  await expect(check()).resolves.toMatchObject({ hasUpdate: true, version: '2.0.0' });
  stale.resolve({ best: null });
  await earlier;
  expect(updater.selectVersion).toHaveBeenCalledExactlyOnceWith('2.0.0');
});

it('同一版本的并发下载共享一个请求和安装包', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-updater-shared-'));
  const fetch = vi.fn(async () => new Response('installer'));
  const openPath = vi.fn(async () => '');
  try {
    const updater = loadUpdater(dir, { net: { fetch }, shell: { openPath } });
    const asset = { name: 'setup.exe', url: 'mock:installer' };
    updater.selectVersion('2.0.0');
    const first = updater.downloadInstaller(asset, '2.0.0');
    const second = updater.downloadInstaller(asset, '2.0.0');
    expect(first).toBe(second);
    await Promise.all([first, second]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fs.readdirSync(path.join(dir, 'novoterminal-update'))).toHaveLength(1);
    expect(openPath.mock.calls.length).toBeLessThanOrEqual(1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('falls back to GitHub and selects the newest stable release', async () => {
  const fetch = vi.fn(async (url) => {
    if (url.includes('gitee.com')) throw new Error('offline');
    return new Response(JSON.stringify([
      { tag_name: 'v5', draft: true }, { tag_name: 'v4', prerelease: true },
      { tag_name: 'V2.1' }, { tag_name: '1.8.0' },
    ]));
  });
  const updater = loadUpdater(os.tmpdir(), { app: { getVersion: () => '1.0' }, net: { fetch } });
  const result = await updater.probeReleases();
  expect(result.best).toMatchObject({ source: 'github', version: [2, 1, 0] });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([true, false])('GitHub 返回 403 时保留可用镜像或报告 HTTP 状态 (镜像可用 %s)', async (mirrorAvailable) => {
  const fetch = vi.fn(async (url) => {
    if (url.includes('gitee.com')) {
      return mirrorAvailable ? Response.json([{ tag_name: 'v1.0.0' }]) : new Response(null, { status: 503 });
    }
    return new Response(null, { status: 403 });
  });
  const updater = loadUpdater(os.tmpdir(), { app: { getVersion: () => '1.0.0' }, net: { fetch } });
  const result = await updater.probeReleases();
  if (mirrorAvailable) {
    expect(result).toMatchObject({ best: { source: 'gitee', githubUnavailable: true }, failure: '' });
  } else {
    expect(result).toMatchObject({ best: null, status: 403, failure: 'GitHub releases HTTP 403' });
  }
});
