import { expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';

it('Windows 安装器启动失败时返回错误并保留应用，重试确认启动后只退出一次', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-updater-'));
  const quit = vi.fn();
  const spawn = vi.fn(() => Object.assign(new EventEmitter(), { unref: vi.fn() }));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const load = Module._load;
  let updater;
  try {
    Module._load = function (name, parent, ...args) {
      if (path.basename(parent?.filename || '') === 'updater.js') {
        if (name === 'electron') return { app: { isPackaged: true, quit }, net: { fetch: async () => new Response('installer') } };
        if (name === 'os') return { tmpdir: () => root };
        if (name === 'child_process') return { spawn };
      }
      return load.call(this, name, parent, ...args);
    };
    try {
      updater = Module.createRequire(import.meta.url)('./updater');
    } finally {
      Module._load = load;
    }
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
