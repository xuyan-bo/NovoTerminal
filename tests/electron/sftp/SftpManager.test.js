import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Module, { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SftpManager } = require('@/electron/sftp/SftpManager');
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

function sftpHandlers(clipboard) {
  const load = Module._load;
  let registerSftpIpc;
  try {
    Module._load = function (name, parent, ...args) {
      if (name === 'electron' && path.basename(parent?.filename || '') === 'sftp.js') return { clipboard };
      return load.call(this, name, parent, ...args);
    };
    registerSftpIpc = require('@/electron/ipc/sftp');
  } finally {
    Module._load = load;
    delete require.cache[require.resolve('@/electron/ipc/sftp')];
  }
  const handlers = new Map();
  registerSftpIpc({ handle: (channel, fn) => handlers.set(channel, fn), sftpManager: manager });
  return handlers;
}

it('创建本地下载目录时保留有效空格并拒绝无法按原名创建的目录', () => {
  const handlers = sftpHandlers();
  const mkdir = handlers.get('sftp:local-mkdir');

  mkdir(null, root, ' draft');
  expect(fs.readdirSync(root)).toContain(' draft');
  expect(() => mkdir(null, root, '../other')).toThrow(expect.objectContaining({ code: 'LOCAL_PATH' }));
  if (process.platform === 'win32') {
    expect(() => mkdir(null, root, 'draft ')).toThrow(expect.objectContaining({ code: 'LOCAL_PATH' }));
  } else {
    mkdir(null, root, 'draft ');
    expect(fs.readdirSync(root)).toContain('draft ');
  }
  expect(fs.readdirSync(root)).not.toContain('draft');
});

it('通过 Electron 45 剪贴板读取多个文件 URI 并保留文件名', async () => {
  const directory = path.join(root, ' 示例 #');
  fs.mkdirSync(directory);
  const urls = [localPath, directory].map((file) => pathToFileURL(file).href);
  const readText = vi.fn();
  const handlers = sftpHandlers({
    readText,
    read: async () => [{
      types: ['text/uri-list'],
      getType: async () => new Blob([['# comment', ...urls, urls[0], 'https://invalid.example'].join('\r\n')]),
    }],
  });
  await expect(handlers.get('sftp:clipboard-files')()).resolves.toEqual([localPath, directory]);
  expect(readText).not.toHaveBeenCalled();
});

it('递归删除时使用正斜杠拼接反斜杠结尾的远端目录', async () => {
  const remoteDir = '/folder\\';
  conn.sftp.lstat = vi.fn((_name, cb) => cb(null, { isDirectory: () => true }));
  conn.sftp.readdir = vi.fn((_name, cb) => cb(null, [{ filename: 'note.txt' }]));
  conn.sftp.rmdir = vi.fn((_name, cb) => cb());

  await manager.unlink(conn.connId, remoteDir, true);

  expect(conn.sftp.unlink).toHaveBeenCalledExactlyOnceWith(remoteDir + '/note.txt', expect.any(Function));
  expect(conn.sftp.rmdir).toHaveBeenCalledExactlyOnceWith(remoteDir, expect.any(Function));
});

it.each(['current', 'batch'])('取消等待远端 OPEN 的上传后删除半截文件，关会话会等清理完成 (%s)', async (mode) => {
  vi.useFakeTimers();
  const onSettled = vi.fn(() => fs.unlinkSync(localPath));
  const { taskId } = await manager.upload({ connId: conn.connId, localPath, remotePath: '/target.txt', onSettled });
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
  expect(onSettled).toHaveBeenCalledOnce();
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
  const onSettled = vi.fn(() => fs.unlinkSync(localPath));
  const { taskId } = await manager.upload({ connId: conn.connId, localPath, remotePath: targetPath, onSettled });
  const firstReply = conn.sftp.open.mock.calls[0][2];
  firstReply(Object.assign(new Error('no such file'), { code: 2 }));
  await vi.advanceTimersByTimeAsync(0);
  expect(conn.sftp.mkdir).toHaveBeenCalledExactlyOnceWith('/folder', expect.any(Function));
  expect(onSettled).not.toHaveBeenCalled();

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
  expect(onSettled).toHaveBeenCalledOnce();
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

it.each([
  { declaredSize: 8, contents: 'abcdefgh', status: 'done', expected: 'abcdefgh' },
  { declaredSize: null, contents: 'abcdefgh', status: 'done', expected: 'abcdefgh' },
  { declaredSize: 8, contents: 'abcdef', status: 'error', expected: 'original contents' },
])('下载按实际读取字节提交文件 ($declaredSize, $status)', async ({ declaredSize, contents, status, expected }) => {
  vi.useFakeTimers();
  const destination = path.join(root, 'download.txt');
  fs.writeFileSync(destination, 'original contents');
  const data = Buffer.from(contents);
  conn.tune.chunkBytes = 4;
  conn.sftp.stat = (_name, reply) => {
    if (declaredSize === null) reply(new Error('stat unavailable'));
    else reply(null, { size: declaredSize });
  };
  conn.sftp.open.mockImplementation((_name, _mode, reply) => reply(null, Buffer.from('handle')));
  conn.sftp.read = (_handle, buffer, offset, length, position, reply) => {
    // 一次最多回两个字节，且让后发出的区间先回包。
    const bytes = data.subarray(position, position + Math.min(length, 2));
    bytes.copy(buffer, offset);
    setTimeout(() => reply(null, bytes.length), position === 0 ? 5 : 1);
  };
  const { taskId } = await manager.download({ connId: conn.connId, remotePath: '/file.txt', localPath: destination });
  await vi.advanceTimersByTimeAsync(50);
  const task = manager.tasks.get(taskId);
  expect(task.status).toBe(status);
  if (status === 'error') {
    expect(task.partPath).toBeTruthy();
    expect(fs.existsSync(task.partPath)).toBe(false);
  }
  expect(task.transferred).toBeLessThanOrEqual(data.length);
  expect(fs.readFileSync(destination, 'utf8')).toBe(expected);
  await manager.closeSession(conn.connId);
});

it('任务在提交回包前已经按渲染端提供的 ID 注册，取消时可直接定位', async () => {
  const taskId = 't-ui-880d2c69-9c1c-499c-b2a9-9d473c6eafbf';
  conn.tune.activeLimit = 0;
  const request = { connId: conn.connId, localPath, remotePath: '/target.txt', taskId };
  const queued = manager.upload(request);
  expect(manager.tasks.has(taskId)).toBe(true);
  expect(() => manager.upload(request)).toThrow(/duplicate transfer ID/);
  await manager.markCanceled(taskId);
  expect(manager.tasks.has(taskId)).toBe(false);
  await expect(queued).resolves.toMatchObject({ taskId });
});

it('目标探测仅把文件不存在回报为不存在，权限或连接错误会返回失败', async () => {
  conn.sftp.stat = vi.fn()
    .mockImplementationOnce((_p, reply) => reply(Object.assign(new Error('missing'), { code: 2 })))
    .mockImplementationOnce((_p, reply) => reply(Object.assign(new Error('denied'), { code: 3 })));
  await expect(manager.stat(conn.connId, '/missing')).resolves.toEqual({ exists: false });
  await expect(manager.stat(conn.connId, '/denied')).rejects.toMatchObject({ code: 'SFTP_STAT', detail: '3' });
  await expect(manager.stat('closed', '/file')).rejects.toMatchObject({ code: 'SFTP_NO_CONN' });
  expect(manager.localExists(path.join(root, 'absent'))).toEqual({ exists: false });
});

it('终止失败下载并断开连接后没有残留临时文件', async () => {
  vi.useFakeTimers();
  const destination = path.join(root, 'download.txt');
  fs.writeFileSync(destination, 'original');
  conn.sftp.stat = (_p, reply) => reply(null, { size: 4 });
  const { taskId } = await manager.download({ connId: conn.connId, remotePath: '/file', localPath: destination });
  const task = manager.tasks.get(taskId);
  conn.sftp.open.mock.calls[0][2](new Error('remote open failed'));
  expect(task.status).toBe('error');
  const removing = manager.markCanceled(taskId);
  const closing = manager.closeSession(conn.connId);
  await vi.advanceTimersByTimeAsync(100);
  await Promise.all([removing, closing]);
  expect(fs.existsSync(task.partPath)).toBe(false);
  expect(fs.readFileSync(destination, 'utf8')).toBe('original');
});
