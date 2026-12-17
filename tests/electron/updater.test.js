import { expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';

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
    const filename = require.resolve('../../electron/updater');
    delete require.cache[filename];
    return require(filename);
  } finally {
    Module._load = load;
  }
}

it('Windows 安装器启动失败时返回错误并保留应用，重试确认启动后只退出一次', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-updater-'));
  const quit = vi.fn();
  const spawn = vi.fn(() => Object.assign(new EventEmitter(), { unref: vi.fn() }));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    const updater = loadUpdater(root, { app: { isPackaged: true, quit }, net: { fetch: async () => new Response('installer') } }, spawn);
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const downloaded = await updater.downloadInstaller({ url: 'mock:installer', name: 'setup.exe' });

    const failed = updater.install();
    await new Promise(setImmediate);
    expect(quit).not.toHaveBeenCalled();
    spawn.mock.results[0].value.emit('error', Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    await expect(failed).rejects.toMatchObject({ code: 'UPDATE_LAUNCH_FAILED', message: 'permission denied' });
    expect(quit).not.toHaveBeenCalled();

    const retry = updater.install();
    expect(updater.install()).toBe(retry);
    const child = spawn.mock.results[1].value;
    expect(child.unref).not.toHaveBeenCalled();
    child.emit('spawn');
    await expect(retry).resolves.toEqual(downloaded);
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
    const asset = { url: 'mock:installer', name: 'setup.exe', size: 128 };
    await expect(updater.downloadInstaller(asset)).rejects.toThrow('incomplete download (4/128)');
    expect(fs.readdirSync(path.join(root, 'novoterminal-update'))).toEqual([]);
    expect(send.mock.calls.some(([, event]) => event.type === 'downloaded' || event.percent === 100)).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
