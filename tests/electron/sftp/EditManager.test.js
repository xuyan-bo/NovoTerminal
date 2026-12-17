import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { EditManager } = require('../../../electron/sftp/EditManager');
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
  sftp.upload.mockReturnValueOnce(queued.promise);
  sftp.tasks.set(task.taskId, task);
  fs.appendFileSync(rec.tempPath, ' first save');
  manager._tick(rec.key);

  fs.appendFileSync(rec.tempPath, ' second save');
  manager._tick(rec.key);
  expect(sftp.upload).toHaveBeenCalledOnce();
  queued.resolve({ taskId: task.taskId });
  await Promise.resolve();

  for (const status of ['queued', 'running', 'paused']) {
    task.status = status;
    manager._tick(rec.key);
    manager._tick(rec.key);
    expect(rec.uploadTaskId).toBe(task.taskId);
    expect(sftp.upload).toHaveBeenCalledOnce();
  }
  task.status = 'done';
  manager._tick(rec.key);
  expect(sftp.upload).toHaveBeenCalledTimes(2);
});
