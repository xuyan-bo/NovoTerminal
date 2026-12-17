import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SftpManager } = require('./SftpManager');
let root;
let manager;
let conn;
let localPath;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-sftp-'));
  localPath = path.join(root, 'source.txt');
  fs.writeFileSync(localPath, 'new content');
  manager = new SftpManager({});
  conn = {
    connId: 'sftp-1', dirs: new Set(), xferQueue: [], running: new Set(),
    tune: { activeLimit: 1, chunkBytes: 32 },
    connection: { close: vi.fn() },
    sftp: {
      open: vi.fn(), write: vi.fn(), close: vi.fn((handle, cb) => cb()),
      unlink: vi.fn((name, cb) => cb()),
    },
  };
  manager.conns.set(conn.connId, conn);
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

it.each(['current', 'batch'])('取消等待远端 OPEN 的上传后删除半截文件，关会话会等清理完成 (%s)', async (mode) => {
  vi.useFakeTimers();
  const { taskId } = await manager.upload({ connId: conn.connId, localPath, remotePath: '/target.txt' });
  const [part, , reply] = conn.sftp.open.mock.calls[0];
  const canceled = mode === 'current' ? manager.markCanceled(taskId) : manager.cancelTasks([taskId]);
  const closing = manager.closeSession(conn.connId);
  const closingAgain = manager.closeSession(conn.connId);
  expect(conn.connection.close).not.toHaveBeenCalled();
  expect(conn.sftp.unlink).not.toHaveBeenCalled();

  const handle = Buffer.from('mock handle');
  reply(null, handle);
  await vi.advanceTimersByTimeAsync(40);
  await expect(canceled).resolves.toMatchObject({ ok: true });
  await Promise.all([closing, closingAgain]);
  expect(conn.sftp.close).toHaveBeenCalledExactlyOnceWith(handle, expect.any(Function));
  expect(conn.sftp.write).not.toHaveBeenCalled();
  expect(part).toMatch(/^\/target\.txt\..+\.part$/);
  expect(conn.sftp.unlink).toHaveBeenCalledExactlyOnceWith(part, expect.any(Function));
  expect(conn.sftp.unlink.mock.invocationCallOrder[0]).toBeLessThan(conn.connection.close.mock.invocationCallOrder[0]);
  expect(conn.connection.close).toHaveBeenCalledOnce();
});

it('取消等待远端 OPEN 的上传后，打开失败时不重试也不删除现有文件', async () => {
  const { taskId } = await manager.upload({ connId: conn.connId, localPath, remotePath: '/target.txt' });
  const reply = conn.sftp.open.mock.calls[0][2];
  const canceled = manager.markCanceled(taskId);
  reply(Object.assign(new Error('no such file'), { code: 2 }));
  await expect(canceled).resolves.toMatchObject({ ok: true });
  expect(conn.sftp.open).toHaveBeenCalledOnce();
  expect(conn.sftp.unlink).not.toHaveBeenCalled();
});

it('未取消的上传在目录缓存失效后重试，再将完整副本改名到目标路径', async () => {
  vi.useFakeTimers();
  const targetPath = '/folder/target.txt';
  conn.dirs.add('/folder');
  conn.sftp.mkdir = vi.fn((name, cb) => cb());
  conn.sftp.ext_openssh_rename = vi.fn((from, to, cb) => cb());
  const { taskId } = await manager.upload({ connId: conn.connId, localPath, remotePath: targetPath });
  const firstReply = conn.sftp.open.mock.calls[0][2];
  firstReply(Object.assign(new Error('no such file'), { code: 2 }));
  await vi.advanceTimersByTimeAsync(0);
  expect(conn.sftp.mkdir).toHaveBeenCalledExactlyOnceWith('/folder', expect.any(Function));

  const [part, , retryReply] = conn.sftp.open.mock.calls[1];
  retryReply(null, Buffer.from('mock handle'));
  await vi.advanceTimersByTimeAsync(0);
  const [, bytes, , length, offset, writeReply] = conn.sftp.write.mock.calls[0];
  expect(bytes.subarray(0, length).toString()).toBe('new content');
  expect(offset).toBe(0);
  writeReply();
  expect(conn.sftp.ext_openssh_rename).toHaveBeenCalledExactlyOnceWith(part, targetPath, expect.any(Function));
  expect(manager.tasks.get(taskId).status).toBe('done');
  await manager.closeSession(conn.connId);
});

it.each(['single', 'batch'])('改名已发出时等待结果，且不把上传标成已取消 (%s)', async (mode) => {
  vi.useFakeTimers();
  const send = vi.spyOn(manager, 'send');
  conn.sftp.ext_openssh_rename = vi.fn();
  const { taskId } = await manager.upload({ connId: conn.connId, localPath, remotePath: '/target.txt' });
  conn.sftp.open.mock.calls[0][2](null, Buffer.from('mock handle'));
  await vi.advanceTimersByTimeAsync(0);
  conn.sftp.write.mock.calls[0][5]();
  const [, , completeRename] = conn.sftp.ext_openssh_rename.mock.calls[0];
  const task = manager.tasks.get(taskId);

  const removing = mode === 'single' ? manager.markCanceled(taskId) : manager.cancelTasks([taskId]);
  const closing = manager.closeSession(conn.connId);
  await vi.advanceTimersByTimeAsync(0);
  expect(task.status).toBe('running');
  expect(conn.connection.close).not.toHaveBeenCalled();

  completeRename();
  await expect(removing).resolves.toMatchObject({ ok: true, finalizing: 1 });
  await closing;
  expect(task.status).toBe('done');
  expect(manager.tasks.has(taskId)).toBe(false);
  expect(send.mock.calls.some(([, event]) => event.status === 'canceled')).toBe(false);
  expect(conn.sftp.unlink).not.toHaveBeenCalled();
  expect(conn.connection.close).toHaveBeenCalledOnce();
});
