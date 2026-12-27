import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { EditManager } = require('@/electron/sftp/EditManager');
const request = { ownerId: 1, connId: 'sftp-1', remotePath: '/demo.txt' };
let root;
let manager;
let sftp;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-edit-'));
  sftp = {
    stat: async () => ({ exists: true }),
    readHead: async () => Buffer.from('original'),
    fetchToLocal: vi.fn(async ({ localPath }) => fs.writeFileSync(localPath, 'original')),
    tasks: new Map(),
    upload: vi.fn(async () => ({ taskId: 'next' })),
  };
  manager = new EditManager({
    store: { dataDir: () => root, getSettings: () => ({ fileEditor: 'mock-editor' }) },
    sftp,
  });
  vi.spyOn(manager, '_launch').mockResolvedValue();
});

afterEach(() => {
  manager.destroyAll();
  fs.rmSync(root, { recursive: true, force: true });
});

it('macOS 用应用包打开编辑副本，并等待系统返回结果', async () => {
  const load = Module._load;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const execFile = vi.fn();
  const modulePath = require.resolve('@/electron/sftp/EditManager');
  const cached = require.cache[modulePath];
  try {
    delete require.cache[modulePath];
    Module._load = function (name, parent, ...args) {
      if (name === 'child_process' && parent?.filename === modulePath) return { execFile };
      return load.call(this, name, parent, ...args);
    };
    const { EditManager: MacEditManager } = require(modulePath);
    Module._load = load;
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    const editor = path.join(root, 'Sample Editor.app');
    const file = path.join(root, 'sample.txt');
    const opened = new MacEditManager({})._launch(file, editor);
    expect(execFile).toHaveBeenCalledExactlyOnceWith('/usr/bin/open', ['-a', editor, file], expect.any(Object), expect.any(Function));
    execFile.mock.calls[0][3](null);
    await expect(opened).resolves.toBeUndefined();
  } finally {
    Module._load = load;
    Object.defineProperty(process, 'platform', platform);
    require.cache[modulePath] = cached;
  }
});

it('合并同一远端文件的并发打开请求，之后重新打开也使用同一份副本', async () => {
  const first = manager.openRemote(request);
  const concurrent = manager.openRemote(request);
  await expect(first).resolves.toEqual({ ok: true });
  await expect(concurrent).resolves.toEqual({ ok: true, reused: true });
  expect(sftp.fetchToLocal).toHaveBeenCalledOnce();
  expect(manager._launch).toHaveBeenCalledOnce();
  const copy = sftp.fetchToLocal.mock.calls[0][0].localPath;

  await expect(manager.openRemote(request)).resolves.toEqual({ ok: true, reused: true });
  expect(manager._launch).toHaveBeenNthCalledWith(2, copy, 'mock-editor');
  expect(manager.edits.size).toBe(1);
});

it.each(['CON.txt', 'aux', 'LPT1.log', 'COM¹.txt', 'name. ', '...'])('远端文件 %s 使用兼容 Windows 的编辑副本名', async (name) => {
  await manager.openRemote({ ...request, remotePath: '/' + name });
  const copy = path.basename(sftp.fetchToLocal.mock.calls[0][0].localPath);
  expect(copy).not.toMatch(/[. ]$/);
  expect(copy).not.toMatch(/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i);
  expect(copy).not.toBe('');
});

it.each(['stat', 'readHead'])('关闭会话后停止编辑副本的准备工作 (%s)', async (step) => {
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  vi.spyOn(sftp, step).mockImplementationOnce(() => {
    started.resolve();
    return pending.promise;
  });
  if (step === 'stat') vi.spyOn(sftp, 'readHead');
  const opening = manager.openRemote(request);
  await started.promise;
  manager.closeOwner(request.ownerId);
  pending.resolve(step === 'stat' ? { exists: true } : Buffer.from('original'));
  await expect(opening).rejects.toMatchObject({ code: 'SFTP_CANCELED' });
  if (step === 'stat') expect(sftp.readHead).not.toHaveBeenCalled();
  expect(sftp.fetchToLocal).not.toHaveBeenCalled();
  expect(fs.existsSync(manager.tempRoot())).toBe(false);
  expect(manager._launch).not.toHaveBeenCalled();
});

it('下载途中关会话时清理副本，并允许同一个文件重新打开', async () => {
  const started = Promise.withResolvers();
  const download = Promise.withResolvers();
  sftp.fetchToLocal.mockImplementationOnce(async ({ localPath }) => {
    started.resolve(localPath);
    await download.promise;
    fs.writeFileSync(localPath, 'original');
  });
  const first = manager.openRemote(request);
  const oldCopy = await started.promise;
  manager.closeConn(request.connId);
  await manager.openRemote(request);

  download.resolve();
  await expect(first).rejects.toMatchObject({ code: 'SFTP_CANCELED' });
  expect(fs.existsSync(oldCopy)).toBe(false);
  expect(manager._launch).toHaveBeenCalledOnce();
  expect(manager.edits.size).toBe(1);
});

it('回传任务排队、运行或暂停时保留同一任务，完成后才回传后续保存', async () => {
  await manager.openRemote(request);
  const rec = manager.edits.values().next().value;
  const task = { taskId: 'first', status: 'queued' };
  const queued = Promise.withResolvers();
  const started = Promise.withResolvers();
  sftp.upload.mockImplementationOnce(() => {
    started.resolve();
    return queued.promise;
  });
  sftp.tasks.set(task.taskId, task);
  fs.appendFileSync(rec.tempPath, ' first save');
  const saving = manager._tick(rec.key);
  await started.promise;

  fs.appendFileSync(rec.tempPath, ' second save');
  await manager._tick(rec.key);
  expect(sftp.upload).toHaveBeenCalledOnce();
  queued.resolve({ taskId: task.taskId });
  await saving;

  for (const status of ['queued', 'running', 'paused']) {
    task.status = status;
    await manager._tick(rec.key);
    await manager._tick(rec.key);
    expect(rec.uploadTaskId).toBe(task.taskId);
    expect(sftp.upload).toHaveBeenCalledOnce();
  }
  task.status = 'done';
  await manager._tick(rec.key);
  expect(sftp.upload).toHaveBeenCalledTimes(2);
  expect(fs.readFileSync(sftp.upload.mock.calls[1][0].localPath, 'utf8')).toBe('original first save second save');
});

it('排队的回传内容保持不变，即使编辑器后来改变并恢复同一版本', async () => {
  await manager.openRemote(request);
  const rec = manager.edits.values().next().value;
  fs.writeFileSync(rec.tempPath, 'B');
  await manager._tick(rec.key);

  const { localPath, onSettled } = sftp.upload.mock.calls[0][0];
  expect(localPath).not.toBe(rec.tempPath);
  fs.writeFileSync(rec.tempPath, 'C');
  expect(fs.readFileSync(localPath, 'utf8')).toBe('B');
  fs.writeFileSync(rec.tempPath, 'B');
  sftp.tasks.set('next', { status: 'done' });
  onSettled();
  await manager._tick(rec.key);

  expect(sftp.upload).toHaveBeenCalledOnce();
  expect(fs.existsSync(path.dirname(localPath))).toBe(false);
  expect(fs.readFileSync(rec.tempPath, 'utf8')).toBe('B');
});

it('任务入队失败时清理上传快照并保留编辑副本', async () => {
  await manager.openRemote(request);
  const rec = manager.edits.values().next().value;
  sftp.upload.mockRejectedValueOnce(Object.assign(new Error('closed'), { code: 'SFTP_NO_CONN' }));
  fs.writeFileSync(rec.tempPath, 'unsent');
  await manager._tick(rec.key);

  const { localPath } = sftp.upload.mock.calls[0][0];
  expect(fs.existsSync(path.dirname(localPath))).toBe(false);
  expect(fs.readFileSync(rec.tempPath, 'utf8')).toBe('unsent');
  expect(manager.edits.has(rec.key)).toBe(false);
});

it('编辑器在复制快照时改写内容，下一轮按最新内容重做快照', async () => {
  await manager.openRemote(request);
  const rec = manager.edits.values().next().value;
  const copyFile = fs.promises.copyFile;
  const copy = vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce((from, to) => {
    fs.writeFileSync(from, 'second');
    return copyFile(from, to);
  });
  try {
    fs.writeFileSync(rec.tempPath, 'first');
    await manager._tick(rec.key);
    expect(sftp.upload).not.toHaveBeenCalled();
    expect(fs.readdirSync(path.dirname(rec.tempPath))).toEqual([path.basename(rec.tempPath)]);
    await manager._tick(rec.key);
    expect(sftp.upload).toHaveBeenCalledOnce();
    expect(fs.readFileSync(sftp.upload.mock.calls[0][0].localPath, 'utf8')).toBe('second');
  } finally {
    copy.mockRestore();
  }
});

it('保存后时间和大小相同时仍回传真正的内容变化', async () => {
  const stamp = new Date('2025-02-01T00:00:00Z');
  sftp.fetchToLocal.mockImplementationOnce(async ({ localPath }) => {
    fs.writeFileSync(localPath, 'old data');
    fs.utimesSync(localPath, stamp, stamp);
  });
  await manager.openRemote(request);
  const rec = manager.edits.values().next().value;
  const before = fs.statSync(rec.tempPath);
  await manager._tick(rec.key);
  expect(sftp.upload).not.toHaveBeenCalled();

  fs.writeFileSync(rec.tempPath, 'new data');
  fs.utimesSync(rec.tempPath, stamp, stamp);
  expect(fs.statSync(rec.tempPath)).toMatchObject({ size: before.size, mtimeMs: before.mtimeMs });
  await Promise.all([manager._tick(rec.key), manager._tick(rec.key)]);
  expect(sftp.upload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    connId: request.connId, remotePath: request.remotePath,
  }));
  expect(fs.readFileSync(sftp.upload.mock.calls[0][0].localPath, 'utf8')).toBe('new data');
});

it('退出发生在轮询回传前，编辑副本在退出和下次打开文件后仍保留', async () => {
  const store = { dataDir: () => root, getSettings: () => ({ fileEditor: 'mock-editor' }) };
  await manager.openRemote(request);
  const oldCopy = sftp.fetchToLocal.mock.calls[0][0].localPath;
  fs.writeFileSync(oldCopy, 'unsent revision');
  manager.destroyAll();
  expect(sftp.upload).not.toHaveBeenCalled();
  expect(fs.readFileSync(oldCopy, 'utf8')).toBe('unsent revision');

  const restarted = new EditManager({ store, sftp });
  vi.spyOn(restarted, '_launch').mockResolvedValue();
  try {
    await restarted.openRemote(request);
    expect(sftp.fetchToLocal.mock.calls[1][0].localPath).not.toBe(oldCopy);
    expect(fs.readFileSync(oldCopy, 'utf8')).toBe('unsent revision');
  } finally {
    restarted.destroyAll();
  }
});

it('回传失败后重新保存相同内容可再次上传，完成状态在任务被回收后仍有效', async () => {
  await manager.openRemote(request);
  const rec = manager.edits.values().next().value;
  fs.writeFileSync(rec.tempPath, 'unsent');
  await manager._tick(rec.key);
  sftp.upload.mock.calls[0][0].onSettled('error');

  await manager._tick(rec.key);
  expect(rec.base.digest).not.toBe(rec.failedVersion.digest);
  expect(sftp.upload).toHaveBeenCalledOnce();

  fs.writeFileSync(rec.tempPath, 'unsent');
  const nextSave = new Date(Date.now() + 2000);
  fs.utimesSync(rec.tempPath, nextSave, nextSave);
  await manager._tick(rec.key);
  expect(sftp.upload).toHaveBeenCalledTimes(2);
  expect(fs.readFileSync(sftp.upload.mock.calls[1][0].localPath, 'utf8')).toBe('unsent');
  sftp.upload.mock.calls[1][0].onSettled('done');
  await manager._tick(rec.key);
  expect(sftp.upload).toHaveBeenCalledTimes(2);
  expect(rec.failedVersion).toBeNull();
});
