import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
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
  manager = new SftpManager({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
  conn = {
    connId: 'sftp-1', dirs: new Set(), xferQueue: new Set(), running: new Set(),
    tune: { activeLimit: 1, chunkBytes: 32 },
    connection: { close: vi.fn() },
    sftp: {
      open: vi.fn(), write: vi.fn(), close: vi.fn((handle, cb) => cb()),
      unlink: vi.fn((name, cb) => cb()),
      lstat: vi.fn((name, cb) => cb(Object.assign(new Error('missing'), { code: 2 }))),
    },
  };
  conn.transferSftp = conn.sftp;
  manager.conns.set(conn.connId, conn);
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

it('补充传输请求让出事件循环，同一任务只安排一次，取消会撤销安排', async () => {
  const task = manager._startTask({ connId: conn.connId, name: 'file', direction: 'download' });
  const pump = vi.fn();
  manager.scheduler.schedulePump(task, pump);
  manager.scheduler.schedulePump(task, pump);
  expect(pump).not.toHaveBeenCalled();
  await new Promise((resolve) => setImmediate(resolve));
  expect(pump).toHaveBeenCalledOnce();
  manager.scheduler.schedulePump(task, pump);
  await manager.markCanceled(task.taskId);
  await new Promise((resolve) => setImmediate(resolve));
  expect(pump).toHaveBeenCalledOnce();
});

it('多个任务共用网络窗口，释放请求只唤醒等待任务一次', async () => {
  const pump = vi.fn();
  const tasks = Array.from({ length: 5 }, (_, i) => manager._startTask({ connId: conn.connId, name: `file-${i}`, direction: 'upload' }));
  const requests = tasks.slice(0, 4).map((task) => manager.scheduler.takeTransferRequest(conn, task, pump));
  expect(requests.every(Boolean)).toBe(true);
  expect(manager.scheduler.takeTransferRequest(conn, tasks[4], pump)).toBeNull();
  expect(conn.flow.active).toBe(4);
  requests[0].finish(false);
  requests[0].finish(false);
  expect(conn.flow.active).toBe(3);
  await new Promise((resolve) => setImmediate(resolve));
  expect(pump).toHaveBeenCalledOnce();
  for (const request of requests.slice(1)) request.finish(false);
  expect(conn.flow.active).toBe(0);
});

it('小文件按实际字节共享窗口，窗口收缩后仍保持多文件并发', () => {
  const tasks = Array.from({ length: 16 }, (_, i) => manager._startTask({ connId: conn.connId, name: `small-${i}`, direction: 'upload' }));
  const first = manager.scheduler.takeTransferRequest(conn, tasks[0], () => {}, 1024);
  conn.flow.limit = 1;
  const requests = [first, ...tasks.slice(1).map((task) => manager.scheduler.takeTransferRequest(conn, task, () => {}, 1024))];
  expect(requests.every(Boolean)).toBe(true);
  expect(conn.flow.active).toBe(16);
  expect(conn.flow.activeBytes).toBe(16 * 1024);
  for (const request of requests) request.finish(false);
  expect(conn.flow.activeBytes).toBe(0);
});

it('小文件不能持续插队饿住等待完整数据块的大文件', () => {
  const small = manager._startTask({ connId: conn.connId, name: 'small', direction: 'upload' });
  const large = manager._startTask({ connId: conn.connId, name: 'large', direction: 'upload' });
  const another = manager._startTask({ connId: conn.connId, name: 'another', direction: 'upload' });
  const request = manager.scheduler.takeTransferRequest(conn, small, () => {}, 1024);
  conn.flow.limit = 1;
  expect(manager.scheduler.takeTransferRequest(conn, large, () => {}, 32 * 1024)).toBeNull();
  expect(manager.scheduler.takeTransferRequest(conn, another, () => {}, 1024)).toBeNull();
  request.finish(false);
  const next = manager.scheduler.takeTransferRequest(conn, large, () => {}, 32 * 1024);
  expect(next).toBeTruthy();
  next.finish(false);
  const last = manager.scheduler.takeTransferRequest(conn, another, () => {}, 1024);
  expect(last).toBeTruthy();
  last.finish(false);
});

it('低延迟链路增长窗口，排队延迟上升时收缩窗口', () => {
  vi.useFakeTimers();
  vi.setSystemTime(100000);
  const task = manager._startTask({ connId: conn.connId, name: 'file', direction: 'upload' });
  const pump = vi.fn();
  const round = (rtt) => {
    const limit = conn.flow?.limit || 4;
    const requests = Array.from({ length: limit }, () => manager.scheduler.takeTransferRequest(conn, task, pump));
    requests.forEach((request) => request.start());
    vi.advanceTimersByTime(rtt);
    requests.forEach((request) => request.finish(true));
    vi.advanceTimersByTime(50);
  };
  for (let i = 0; i < 20; i++) round(10);
  expect(conn.flow.limit).toBeGreaterThan(16);
  const before = conn.flow.limit;
  for (let i = 0; i < 5; i++) round(200);
  expect(conn.flow.limit).toBeLessThan(before);
  expect(conn.flow.active).toBe(0);
});

it('取消等待网络窗口的任务不会因其他任务完成而重新启动', async () => {
  const task = manager._startTask({ connId: conn.connId, name: 'waiting', direction: 'upload' });
  const other = manager._startTask({ connId: conn.connId, name: 'running', direction: 'upload' });
  const pump = vi.fn();
  const requests = Array.from({ length: 4 }, () => manager.scheduler.takeTransferRequest(conn, other, () => {}));
  expect(manager.scheduler.takeTransferRequest(conn, task, pump)).toBeNull();
  await manager.markCanceled(task.taskId);
  for (const request of requests) request.finish(false);
  await new Promise((resolve) => setImmediate(resolve));
  expect(pump).not.toHaveBeenCalled();
});

it.each([33 * 1024, 64 * 1024, 1024 * 1024])('磁盘块大小 %s 保持生效，网络请求分片后上传内容完整', async (chunkBytes) => {
  conn.tune.chunkBytes = chunkBytes;
  const content = Buffer.alloc(160 * 1024 + 17, 71);
  fs.writeFileSync(localPath, content);
  const writes = [];
  conn.sftp.open.mockImplementation((name, flags, cb) => cb(null, name));
  conn.sftp.write.mockImplementation((_handle, buffer, offset, length, position, cb) => {
    writes.push({ position, data: Buffer.from(buffer.subarray(offset, offset + length)) });
    setImmediate(cb);
  });
  conn.sftp.rename = vi.fn((_from, _to, cb) => cb());
  const open = fs.promises.open;
  const reads = [];
  const stub = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
    const file = await open(...args);
    const read = file.read.bind(file);
    file.read = (...args) => { reads.push(args[2]); return read(...args); };
    return file;
  });
  try {
    const { taskId } = await manager.upload({ connId: conn.connId, localPath, remotePath: '/target' });
    await vi.waitFor(() => expect(manager.tasks.get(taskId).status).toBe('done'));
    expect(reads).toContain(Math.min(chunkBytes, content.length));
    expect(writes.every(({ data }) => data.length <= 32 * 1024)).toBe(true);
    expect(Buffer.concat(writes.sort((a, b) => a.position - b.position).map(({ data }) => data))).toEqual(content);
  } finally {
    stub.mockRestore();
    await manager.closeSession(conn.connId);
  }
});

it.each([3, 4, 'EACCES'])('新建文件查询失败时保留原文件并停止打开 (%s)', async (code) => {
  conn.sftp.stat = vi.fn((name, cb) => cb(Object.assign(new Error('stat failed'), { code })));
  conn.sftp.open.mockImplementation((name, flags, cb) => {
    fs.writeFileSync(localPath, '');
    cb(null, Buffer.from('handle'));
  });
  await expect(manager.createFile(conn.connId, '/source.txt')).rejects.toMatchObject({ code: 'SFTP_CREATE' });
  expect(conn.sftp.open).not.toHaveBeenCalled();
  expect(fs.readFileSync(localPath, 'utf8')).toBe('new content');
});

it('查询后目标文件出现时排他创建失败，原内容保持不变', async () => {
  conn.sftp.stat = (_, cb) => cb(Object.assign(new Error('missing'), { code: 2 }));
  conn.sftp.open.mockImplementation((name, flags, cb) => {
    try {
      const fd = fs.openSync(localPath, flags);
      fs.closeSync(fd);
      cb(null, Buffer.from('handle'));
    } catch (error) {
      cb(error);
    }
  });
  await expect(manager.createFile(conn.connId, '/source.txt')).rejects.toMatchObject({ code: 'SFTP_CREATE' });
  expect(conn.sftp.open).toHaveBeenCalledWith('/source.txt', 'wx', expect.any(Function));
  expect(fs.readFileSync(localPath, 'utf8')).toBe('new content');
});

it.each([false, true])('新建远端文件等关闭成功才返回成功，关闭失败=%s', async (closeFailed) => {
  conn.sftp.stat = (_, cb) => cb(Object.assign(new Error('missing'), { code: 2 }));
  conn.sftp.open.mockImplementation((name, flags, cb) => cb(null, Buffer.from('handle')));
  conn.sftp.close.mockImplementation((handle, cb) => cb(closeFailed ? new Error('close failed') : null));
  manager.log.info.mockClear();
  const creating = manager.createFile(conn.connId, '/new.txt');
  if (closeFailed) {
    await expect(creating).rejects.toMatchObject({ code: 'SFTP_CREATE' });
    expect(manager.log.info).not.toHaveBeenCalled();
  } else {
    await expect(creating).resolves.toEqual({ ok: true });
    expect(manager.log.info).toHaveBeenCalledOnce();
  }
});

it('本地目录已存在时告知调用方，并允许文件夹下载复用', () => {
  expect(manager.localMkdir(root, 'folder').created).toBe(true);
  expect(manager.localMkdir(root, 'folder').created).toBe(false);
});

it('本地递归删除等待异步文件操作完成后才返回', async () => {
  const target = path.join(root, 'folder');
  const removed = Promise.withResolvers();
  const rm = vi.spyOn(fs.promises, 'rm').mockReturnValueOnce(removed.promise);
  try {
    const deleting = manager.localUnlink(target, true);
    expect(rm).toHaveBeenCalledExactlyOnceWith(target, { recursive: true, force: true });
    expect(manager.log.info).not.toHaveBeenCalled();
    removed.resolve();
    await expect(deleting).resolves.toEqual({ ok: true });
    expect(manager.log.info).toHaveBeenCalledOnce();
  } finally {
    rm.mockRestore();
  }
});

it('本地新建文件检查期间出现同名文件时保留其内容', () => {
  const target = path.join(root, 'raced.txt');
  const write = fs.writeFileSync;
  const stub = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((...args) => {
    write(target, 'created by another process');
    return write(...args);
  });
  try {
    expect(() => manager.localCreateFile(root, 'raced.txt')).toThrow(expect.objectContaining({ code: 'LOCAL_EXISTS' }));
    expect(fs.readFileSync(target, 'utf8')).toBe('created by another process');
  } finally {
    stub.mockRestore();
  }
});

it.each([false, true])('文件头短读继续读取到长度上限或 EOF (%s)', async (eof) => {
  const content = Buffer.from([65, 66, 0, 67]);
  conn.sftp.open.mockImplementation((_p, _f, cb) => cb(null, Buffer.from('handle')));
  conn.sftp.read = vi.fn((_h, buffer, offset, length, position, cb) => {
    const count = position < (eof ? 3 : content.length) ? 1 : 0;
    if (count) buffer[offset] = content[position];
    setImmediate(() => cb(null, count));
  });
  await expect(manager.readHead(conn.connId, '/file', 4)).resolves.toEqual(content.subarray(0, eof ? 3 : 4));
  expect(conn.sftp.close).toHaveBeenCalledOnce();
});

it.each(['read', 'close'])('文件头 %s 失败返回错误并关闭远端句柄', async (stage) => {
  conn.sftp.open.mockImplementation((_p, _f, cb) => cb(null, Buffer.from('handle')));
  conn.sftp.read = vi.fn((_h, _b, _o, _l, _p, cb) => cb(stage === 'read' ? new Error('read failed') : null, 0));
  conn.sftp.close.mockImplementation((_h, cb) => cb(stage === 'close' ? new Error('close failed') : null));
  await expect(manager.readHead(conn.connId, '/file', 4)).rejects.toMatchObject({ code: 'SFTP_READ' });
  expect(conn.sftp.close).toHaveBeenCalledOnce();
});

it('下载关闭文件报错时不提交临时文件或覆盖原件', async () => {
  const destination = path.join(root, 'existing');
  fs.writeFileSync(destination, 'original');
  conn.sftp.stat = (_, cb) => cb(null, { size: 1 });
  conn.sftp.open.mockImplementation((name, mode, cb) => cb(null, name));
  conn.sftp.read = (handle, buffer, offset, length, pos, cb) => {
    buffer[0] = 65;
    setImmediate(() => cb(null, 1));
  };
  const open = fs.promises.open;
  const spy = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
    const file = await open(...args);
    const close = file.close;
    file.close = async () => {
      await close.call(file);
      throw Object.assign(new Error('close failed'), { code: 'EIO' });
    };
    return file;
  });
  try {
    const { taskId } = await manager.download({ connId: conn.connId, remotePath: '/a', localPath: destination });
    const task = manager.tasks.get(taskId);
    await vi.waitFor(() => expect(task).toMatchObject({ status: 'error', errorCode: 'LOCAL_WRITE' }));
    await task._partialCleanup;
    expect(fs.existsSync(task.partPath)).toBe(false);
    expect(fs.readFileSync(destination, 'utf8')).toBe('original');
  } finally {
    spy.mockRestore();
  }
});

it('恢复下载时等待空位，在途短读也不能越过队列', async () => {
  const reads = [];
  conn.sftp.stat = (_, cb) => cb(null, { size: 2 });
  conn.sftp.open.mockImplementation((name, mode, cb) => cb(null, name));
  conn.sftp.read = (handle, buffer, offset, length, pos, cb) => {
    buffer.fill(65);
    reads.push({ handle, cb });
  };
  const add = (name) => manager.download({ connId: conn.connId, remotePath: name, localPath: path.join(root, name) });
  const a = await add('a');
  const b = await add('b');
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  manager.pauseTask(a.taskId, true);
  manager.pauseTask(a.taskId, false);
  reads[0].cb(null, 1);
  await vi.waitFor(() => expect(reads).toHaveLength(2));
  expect(reads.map((r) => r.handle)).toEqual(['a', 'b']);
  expect(manager.tasks.get(a.taskId).status).toBe('queued');
  reads[1].cb(null, 2);
  await vi.waitFor(() => expect(reads).toHaveLength(3));
  expect(reads[2].handle).toBe('a');
  reads[2].cb(null, 1);
  await vi.waitFor(() => {
    for (const id of [a.taskId, b.taskId]) expect(manager.tasks.get(id).status).toBe('done');
  });
});

it.each([false, true])('本地复制遇到同名文件保留原内容，目录=%s', async (folder) => {
  const target = path.join(root, 'target');
  fs.mkdirSync(target);
  const source = folder ? path.join(root, 'folder') : localPath;
  const parent = folder ? path.join(target, 'folder') : target;
  if (folder) {
    fs.mkdirSync(source);
    fs.mkdirSync(parent);
    fs.writeFileSync(path.join(source, 'source.txt'), 'incoming');
  }
  const existing = path.join(parent, 'source.txt');
  fs.writeFileSync(existing, 'existing');
  const logger = { info: vi.fn(), warn: vi.fn() };
  const copy = sftpHandlers(undefined, { logger }).get('sftp:local-copy');
  await expect(copy({}, source, target)).rejects.toMatchObject({ code: 'LOCAL_EXISTS' });
  expect(fs.readFileSync(existing, 'utf8')).toBe('existing');
  expect(logger.info).not.toHaveBeenCalled();
  const freshTarget = path.join(root, 'fresh-target');
  fs.mkdirSync(freshTarget);
  const result = await copy({}, source, freshTarget);
  expect(result.ok).toBe(true);
  expect(fs.readFileSync(folder ? path.join(result.path, 'source.txt') : result.path, 'utf8'))
    .toBe(folder ? 'incoming' : 'new content');
});

function sftpHandlers(clipboard, context = {}) {
  const load = Module._load;
  let registerSftpIpc;
  try {
    Module._load = function (name, parent, ...args) {
      if (name === 'electron' && path.basename(parent?.filename || '') === 'sftp.js') {
        return { clipboard, BrowserWindow: context.BrowserWindow, screen: context.screen };
      }
      return load.call(this, name, parent, ...args);
    };
    registerSftpIpc = require('@/electron/ipc/sftp');
  } finally {
    Module._load = load;
    delete require.cache[require.resolve('@/electron/ipc/sftp')];
  }
  const handlers = new Map();
  registerSftpIpc({ handle: (channel, fn) => handlers.set(channel, fn), sftpManager: manager, ...context });
  return handlers;
}

it('SFTP 面板首次加载失败后允许重试，最终失败时仍回收窗口', async () => {
  const workArea = { x: -1280, y: 0, width: 1280, height: 672 };
  const windowBounds = vi.fn(() => ({}));
  class Panel extends EventEmitter {
    static fromWebContents() { return { isDestroyed: () => false, getBounds: () => workArea }; }
    webContents = new EventEmitter();
    isDestroyed() { return this.closed === true; }
    destroy() { this.closed = true; this.emit('closed'); }
  }
  const sftpWindow = { panel: null, ready: false };
  const deliver = vi.fn();
  const loading = vi.fn(async (panel) => {
    panel.webContents.emit('did-fail-load', {}, -6, 'file not found', 'file:///fixture', true);
  }).mockRejectedValueOnce(new Error('retries exhausted'));
  const handlers = sftpHandlers(undefined, {
    BrowserWindow: Panel, sftpWindow, sftpPendingSessions: [], sftpCloseGuard: {},
    logger: { info: vi.fn(), error: vi.fn() },
    store: { findAsset: (id) => ({ asset: { id } }) },
    sftpManager: { sessionMeta: (asset) => ({ assetId: asset.id }) },
    resolveSftpInitialPath: async () => null,
    windowBounds, screen: { getDisplayMatching: (bounds) => ({ workArea: bounds }) }, loadIndexWithRetry: loading,
    deliverSftpSession: deliver,
  });
  const open = handlers.get('sftp:open-window');
  await expect(open({}, { assetId: 'first' })).rejects.toThrow('retries exhausted');
  expect(windowBounds.mock.calls[0][0]).toEqual(workArea);
  expect(sftpWindow.panel).toBeNull();
  await expect(open({}, { assetId: 'second' })).resolves.toEqual({ ok: true, reused: false });
  expect(sftpWindow.panel.isDestroyed()).toBe(false);
  expect(deliver).toHaveBeenLastCalledWith({ assetId: 'second', initialPath: null });
});

it.each([false, true])('旧面板关闭后不把晚到的会话交给新面板 (%s)', async (reused) => {
  class Panel extends EventEmitter {
    static fromWebContents() { return null; }
    constructor() {
      super();
      this.webContents = new EventEmitter();
    }
    isDestroyed() { return this.closed === true; }
    show() {}
    focus() {}
    destroy() { this.closed = true; this.emit('closed'); }
  }
  const cwd = Promise.withResolvers();
  const sftpWindow = { panel: null, ready: false };
  const deliver = vi.fn();
  const handlers = sftpHandlers(undefined, {
    BrowserWindow: Panel, sftpWindow, sftpPendingSessions: [], sftpCloseGuard: {},
    liveState: {}, logger: { info() {} },
    store: { findAsset: (id) => ({ asset: { id } }) },
    sftpManager: { sessionMeta: (asset) => ({ assetId: asset.id }) },
    resolveSftpInitialPath: (_sender, req) => req.assetId === 'old' ? cwd.promise : Promise.resolve(null),
    windowBounds: () => ({}), loadIndexWithRetry: async () => {},
    deliverSftpSession: deliver,
  });
  const open = handlers.get('sftp:open-window');
  if (reused) await open({}, { assetId: 'first' });
  deliver.mockClear();
  const old = open({}, { assetId: 'old' });
  sftpWindow.panel.destroy();
  await open({}, { assetId: 'new' });
  cwd.resolve('/fixture');
  await expect(old).resolves.toEqual({ ok: false, canceled: true });
  expect(deliver).toHaveBeenCalledExactlyOnceWith({ assetId: 'new', initialPath: null });
});

it('建目录冲突时只接受实际存在的目录，失败路径不会进入缓存', async () => {
  conn.sftp.mkdir = vi.fn((_dir, cb) => cb(Object.assign(new Error('denied'), { code: 3 })));
  conn.sftp.stat = vi.fn((_dir, cb) => cb(null, { isDirectory: () => false }));
  await expect(manager.mkdirp(conn.connId, '/blocked')).rejects.toMatchObject({ code: 'SFTP_MKDIR' });
  expect(conn.dirs.has('/blocked')).toBe(false);
  conn.sftp.stat.mockImplementationOnce((_dir, cb) => cb(null, { isDirectory: () => true }));
  await expect(manager.mkdirp(conn.connId, '/blocked')).resolves.toEqual({ ok: true });
  expect(conn.sftp.mkdir).toHaveBeenCalledTimes(2);
  expect(conn.dirs.has('/blocked')).toBe(true);
});

it.each([
  ['relative/output', false, ['relative', 'relative/output']],
  ['/C:/output', false, ['/C:', '/C:/output']],
  ['/C:/output', true, ['C:', 'C:/output']],
])('创建远端目录时保留路径的起点 (%s, Windows=%s)', async (dir, windowsPaths, expected) => {
  conn.windowsPaths = windowsPaths;
  conn.sftp.mkdir = vi.fn((_dir, cb) => cb());
  await manager.mkdirp(conn.connId, dir);
  expect(conn.sftp.mkdir.mock.calls.map(([name]) => name)).toEqual(expected);
});

it.each(['panel', 'external'])('同一会话可以重建已缓存但被删除的空目录 (%s)', async (removedBy) => {
  const dirs = new Set();
  const missing = Object.assign(new Error('missing'), { code: 2 });
  conn.sftp.mkdir = vi.fn((dir, cb) => { dirs.add(dir); cb(); });
  const stat = (dir, cb) => dirs.has(dir) ? cb(null, { isDirectory: () => true }) : cb(missing);
  conn.sftp.stat = stat;
  conn.sftp.lstat = stat;
  conn.sftp.readdir = (dir, cb) => dirs.has(dir) ? cb(null, []) : cb(missing);
  conn.sftp.rmdir = (dir, cb) => { dirs.delete(dir); cb(); };
  await manager.mkdirp(conn.connId, '/empty');
  if (removedBy === 'panel') await manager.unlink(conn.connId, '/empty', true);
  else dirs.delete('/empty');
  await expect(manager.mkdirp(conn.connId, '/empty')).resolves.toEqual({ ok: true });
  await expect(manager.list(conn.connId, '/empty')).resolves.toEqual({ path: '/empty', items: [] });
  expect(conn.sftp.mkdir).toHaveBeenCalledTimes(2);
});

it('由远端解析包含 .. 的路径，使用实际路径列目录并返回给面板', async () => {
  conn.sftp.realpath = vi.fn((_, cb) => cb(null, '/physical'));
  conn.sftp.readdir = vi.fn((_, cb) => cb(null, []));
  await expect(manager.list(conn.connId, '/work/link/..')).resolves.toEqual({ path: '/physical', items: [] });
  expect(conn.sftp.realpath).toHaveBeenCalledExactlyOnceWith('/work/link/..', expect.any(Function));
  expect(conn.sftp.readdir).toHaveBeenCalledExactlyOnceWith('/physical', expect.any(Function));
});

it.each([[false, '/d:/reports'], [true, 'd:/reports']])('列出冒号目录时按会话路径风格处理 (Windows=%s)', async (windowsPaths, target) => {
  conn.windowsPaths = windowsPaths;
  conn.sftp.readdir = vi.fn((_, cb) => cb(null, []));
  await expect(manager.list(conn.connId, '/d:/reports')).resolves.toMatchObject({ path: target });
  expect(conn.sftp.readdir).toHaveBeenCalledExactlyOnceWith(target, expect.any(Function));
});

it('会话的公共关闭路径先停止外部编辑，再释放连接且只停止一次', async () => {
  manager.onClose = vi.fn();
  await Promise.all([manager.closeSession(conn.connId), manager.closeSession(conn.connId)]);
  expect(manager.onClose).toHaveBeenCalledExactlyOnceWith(conn.connId);
  expect(manager.onClose.mock.invocationCallOrder[0]).toBeLessThan(conn.connection.close.mock.invocationCallOrder[0]);
  expect(conn.connection.close).toHaveBeenCalledOnce();
});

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
  const onSettled = vi.fn(() => fs.unlinkSync(localPath));
  const { taskId } = await manager.upload({ connId: conn.connId, localPath, remotePath: '/target.txt', onSettled });
  await vi.waitFor(() => expect(conn.sftp.open).toHaveBeenCalledOnce());
  const [part, , reply] = conn.sftp.open.mock.calls[0];
  const canceled = mode === 'current' ? manager.markCanceled(taskId) : manager.cancelTasks([taskId]);
  const closing = manager.closeSession(conn.connId);
  const closingAgain = manager.closeSession(conn.connId);
  expect(conn.connection.close).not.toHaveBeenCalled();
  expect(conn.sftp.unlink).not.toHaveBeenCalled();

  const handle = Buffer.from('mock handle');
  reply(null, handle);
  await expect(canceled).resolves.toMatchObject({ ok: true });
  await Promise.all([closing, closingAgain]);
  expect(conn.sftp.close).toHaveBeenCalledExactlyOnceWith(handle, expect.any(Function));
  expect(conn.sftp.write).not.toHaveBeenCalled();
  expect(onSettled).toHaveBeenCalledOnce();
  expect(part).toMatch(/^\/\.novo-[\da-f-]+\.part$/);
  expect(conn.sftp.unlink).toHaveBeenCalledExactlyOnceWith(part, expect.any(Function));
  expect(conn.sftp.unlink.mock.invocationCallOrder[0]).toBeLessThan(conn.connection.close.mock.invocationCallOrder[0]);
  expect(conn.connection.close).toHaveBeenCalledOnce();
});

it('不同管理器同时上传同一目标时使用不同的独占临时文件', async () => {
  const other = new SftpManager({});
  const otherConn = { ...conn, xferQueue: new Set(), running: new Set() };
  other.conns.set(conn.connId, otherConn);
  const request = { connId: conn.connId, localPath, remotePath: '/target.txt' };
  const [first, second] = await Promise.all([manager.upload(request), other.upload(request)]);
  await vi.waitFor(() => expect(conn.sftp.open).toHaveBeenCalledTimes(2));
  const [[firstPath, firstMode, firstReply], [secondPath, secondMode, secondReply]] = conn.sftp.open.mock.calls;
  expect(firstPath).not.toBe(secondPath);
  expect([firstMode, secondMode]).toEqual(['wx', 'wx']);

  const canceled = Promise.all([manager.markCanceled(first.taskId), other.markCanceled(second.taskId)]);
  firstReply(null, Buffer.from('first handle'));
  secondReply(null, Buffer.from('second handle'));
  await expect(canceled).resolves.toEqual([
    { ok: true, cleaned: true, cleanupFailed: 0, finalizing: 0 },
    { ok: true, cleaned: true, cleanupFailed: 0, finalizing: 0 },
  ]);
});

it.each(['single', 'batch'])('远端拒绝删除临时文件时报告清理失败 (%s)', async (mode) => {
  const { taskId } = await manager.upload({ connId: conn.connId, localPath, remotePath: '/target.txt' });
  await vi.waitFor(() => expect(conn.sftp.open).toHaveBeenCalledOnce());
  const reply = conn.sftp.open.mock.calls[0][2];
  conn.sftp.unlink.mockImplementationOnce((_name, callback) => callback(Object.assign(new Error('denied'), { code: 3 })));
  const canceled = mode === 'single' ? manager.markCanceled(taskId) : manager.cancelTasks([taskId]);
  reply(null, Buffer.from('mock handle'));
  await expect(canceled).resolves.toMatchObject({ cleaned: mode === 'single' ? false : 0, cleanupFailed: 1 });
});

it('取消等待远端 OPEN 的上传后，打开失败时不重试也不删除现有文件', async () => {
  const { taskId } = await manager.upload({ connId: conn.connId, localPath, remotePath: '/target.txt' });
  await vi.waitFor(() => expect(conn.sftp.open).toHaveBeenCalledOnce());
  const reply = conn.sftp.open.mock.calls[0][2];
  const canceled = manager.markCanceled(taskId);
  reply(Object.assign(new Error('no such file'), { code: 2 }));
  await expect(canceled).resolves.toMatchObject({ ok: true });
  expect(conn.sftp.open).toHaveBeenCalledOnce();
  expect(conn.sftp.unlink).not.toHaveBeenCalled();
});

it.each([false, true])('按已确认字节计算乱序上传进度，覆盖前保留执行权限 (%s)', async (modeError) => {
  conn.tune.chunkBytes = 6;
  conn.sftp.lstat.mockImplementation((_path, cb) => cb(null, { isFile: () => true, mode: 0o100751 }));
  conn.sftp.fchmod = vi.fn((_handle, _mode, cb) => cb(modeError ? new Error('denied') : undefined));
  conn.sftp.ext_openssh_rename = vi.fn((_part, _target, cb) => cb());
  const handle = Buffer.from('handle');
  const { taskId } = await manager.upload({ connId: conn.connId, localPath, remotePath: '/target.txt', overwrite: true });
  await vi.waitFor(() => expect(conn.sftp.open).toHaveBeenCalledOnce());
  conn.sftp.open.mock.calls[0][2](null, handle);
  await vi.waitFor(() => expect(conn.sftp.write).toHaveBeenCalledTimes(2));
  const [first, last] = conn.sftp.write.mock.calls.slice().sort((a, b) => a[4] - b[4]);
  last[5]();
  const task = manager.tasks.get(taskId);
  expect(task.transferred).toBe(last[3]);
  expect(task.status).toBe('running');
  first[5]();
  expect(conn.sftp.fchmod).toHaveBeenCalledExactlyOnceWith(handle, 0o751, expect.any(Function));

  if (modeError) {
    expect(conn.sftp.ext_openssh_rename).not.toHaveBeenCalled();
    expect(task).toMatchObject({ status: 'error', errorCode: 'SFTP_CHMOD' });
  } else {
    expect(conn.sftp.fchmod.mock.invocationCallOrder[0]).toBeLessThan(conn.sftp.ext_openssh_rename.mock.invocationCallOrder[0]);
    expect(task).toMatchObject({ status: 'done', transferred: task.size });
  }
  await manager.closeSession(conn.connId);
});

it('未取消的上传在目录缓存失效后重试，再将完整副本改名到目标路径', async () => {
  const targetPath = '/folder/target.txt';
  conn.dirs.add('/folder');
  conn.sftp.mkdir = vi.fn((name, cb) => cb());
  conn.sftp.ext_openssh_rename = vi.fn((from, to, cb) => cb());
  const onSettled = vi.fn(() => fs.unlinkSync(localPath));
  const { taskId } = await manager.upload({ connId: conn.connId, localPath, remotePath: targetPath, onSettled });
  await vi.waitFor(() => expect(conn.sftp.open).toHaveBeenCalledOnce());
  const firstReply = conn.sftp.open.mock.calls[0][2];
  firstReply(Object.assign(new Error('no such file'), { code: 2 }));
  await vi.waitFor(() => expect(conn.sftp.open).toHaveBeenCalledTimes(2));
  expect(conn.sftp.mkdir).toHaveBeenCalledExactlyOnceWith('/folder', expect.any(Function));
  expect(onSettled).not.toHaveBeenCalled();

  const [part, , retryReply] = conn.sftp.open.mock.calls[1];
  retryReply(null, Buffer.from('mock handle'));
  await vi.waitFor(() => expect(conn.sftp.write).toHaveBeenCalledOnce());
  const [, bytes, , length, offset, writeReply] = conn.sftp.write.mock.calls[0];
  expect(bytes.subarray(0, length).toString()).toBe('new content');
  expect(offset).toBe(0);
  writeReply();
  expect(conn.sftp.ext_openssh_rename).toHaveBeenCalledExactlyOnceWith(part, targetPath, expect.any(Function));
  expect(manager.tasks.get(taskId).status).toBe('done');
  await manager.closeSession(conn.connId);
  await vi.waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
});

it.each(['single', 'batch'])('改名已发出时等待结果，且不把上传标成已取消 (%s)', async (mode) => {
  const send = vi.spyOn(manager, 'send');
  conn.sftp.ext_openssh_rename = vi.fn();
  const { taskId } = await manager.upload({ connId: conn.connId, localPath, remotePath: '/target.txt' });
  await vi.waitFor(() => expect(conn.sftp.open).toHaveBeenCalledOnce());
  conn.sftp.open.mock.calls[0][2](null, Buffer.from('mock handle'));
  await vi.waitFor(() => expect(conn.sftp.write).toHaveBeenCalledOnce());
  conn.sftp.write.mock.calls[0][5]();
  const [, , completeRename] = conn.sftp.ext_openssh_rename.mock.calls[0];
  const task = manager.tasks.get(taskId);

  const removing = mode === 'single' ? manager.markCanceled(taskId) : manager.cancelTasks([taskId]);
  const closing = manager.closeSession(conn.connId);
  await new Promise(setImmediate);
  expect(task.status).toBe('running');
  expect(conn.connection.close).not.toHaveBeenCalled();

  completeRename();
  await expect(removing).resolves.toMatchObject({ ok: true, finalizing: 1 });
  await closing;
  expect(task.status).toBe('done');
  expect(manager.tasks.has(taskId)).toBe(false);
  expect(send.mock.calls.some(([channel, events]) => channel === 'sftp:progress' && events.some((event) => event.status === 'canceled'))).toBe(false);
  expect(conn.sftp.unlink).not.toHaveBeenCalled();
  expect(conn.connection.close).toHaveBeenCalledOnce();
});

it.each([
  { declaredSize: 8, contents: 'abcdefgh', status: 'done', expected: 'abcdefgh' },
  { declaredSize: null, contents: 'abcdefgh', status: 'done', expected: 'abcdefgh' },
  { declaredSize: 8, contents: 'abcdef', status: 'error', expected: 'original contents' },
])('下载按实际读取字节提交文件 ($declaredSize, $status)', async ({ declaredSize, contents, status, expected }) => {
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
  const task = manager.tasks.get(taskId);
  await vi.waitFor(() => expect(task.status).toBe(status));
  if (status === 'error') {
    await task._partialCleanup;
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

it('批量取消先摘掉选中的待传文件，只为余下文件打开传输槽', async () => {
  const start = vi.fn();
  const create = (name) => {
    const task = manager._startTask({ connId: conn.connId, name, direction: 'download' });
    manager._queueTask(conn, task, () => start(name));
    return task;
  };
  const active = create('active');
  const queued = create('queued to cancel');
  create('keep');
  await manager.cancelTasks([active.taskId, queued.taskId]);
  expect(start.mock.calls).toEqual([['active'], ['keep']]);
  await manager.closeSession(conn.connId);
});

it('批量暂停先冻结全部选中任务，再为未选中的任务调度传输槽', async () => {
  const started = [];
  const add = (name) => {
    const task = manager._startTask({ connId: conn.connId, name, direction: 'download' });
    manager._queueTask(conn, task, () => started.push(name));
    return task;
  };
  const active = add('active');
  const waiting = add('waiting');
  const keep = add('keep');
  expect(manager.pauseTasks([active.taskId, waiting.taskId], true)).toMatchObject({ changed: 2 });
  expect(started).toEqual(['active', 'keep']);
  expect(active.status).toBe('paused');
  expect(waiting.status).toBe('paused');
  expect(keep.status).toBe('running');
  await manager.closeSession(conn.connId);
});

it.each([true, false])('上传遇到本地短读时继续填满同一块，真实 EOF 才报错 (%s)', async (progress) => {
  conn.tune.chunkBytes = 4;
  const open = fs.promises.open;
  const stub = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
    const file = await open(...args);
    const read = file.read.bind(file);
    file.read = (buffer, offset, length, position) => !progress && position >= 2
      ? Promise.resolve({ bytesRead: 0 })
      : read(buffer, offset, Math.min(length, 2), position);
    return file;
  });
  const received = [];
  conn.sftp.open.mockImplementation((_p, _f, cb) => cb(null, Buffer.from('handle')));
  conn.sftp.write.mockImplementation((_h, buffer, offset, length, position, cb) => {
    received.push({ position, data: buffer.subarray(offset, offset + length) });
    cb();
  });
  vi.spyOn(manager.transfer.placement, 'preserveRemotePermissions').mockImplementation((_c, _t, _h, cb) => cb());
  vi.spyOn(manager.transfer.placement, 'placeRemotePart').mockImplementation((_c, _t, cb) => cb());
  try {
    const { taskId } = await manager.upload({ connId: conn.connId, localPath, remotePath: '/source.txt' });
    await vi.waitFor(() => expect(manager.tasks.get(taskId).status).toBe(progress ? 'done' : 'error'));
    if (progress) {
      expect(Buffer.concat(received.sort((a, b) => a.position - b.position).map(({ data }) => data)).toString()).toBe('new content');
    } else expect(manager.tasks.get(taskId).errorCode).toBe('LOCAL_READ');
  } finally {
    stub.mockRestore();
    await manager.closeSession(conn.connId);
  }
});

it.each([true, false])('下载遇到本地短写时继续写入，零进展则失败 (%s)', async (progress) => {
  conn.tune.chunkBytes = 5;
  const open = fs.promises.open;
  const stub = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
    const file = await open(...args);
    const write = file.write.bind(file);
    file.write = (buffer, offset, length, position) => progress
      ? write(buffer, offset, Math.min(length, 2), position)
      : Promise.resolve({ bytesWritten: 0 });
    return file;
  });
  const content = Buffer.from('download content');
  const destination = path.join(root, 'download.txt');
  conn.sftp.stat = (_p, cb) => cb(null, { size: content.length });
  conn.sftp.open.mockImplementation((_p, _f, cb) => cb(null, Buffer.from('handle')));
  conn.sftp.read = (_h, buffer, offset, length, position, cb) => {
    const count = content.copy(buffer, offset, position, position + length);
    setImmediate(() => cb(null, count));
  };
  try {
    const { taskId } = await manager.download({ connId: conn.connId, remotePath: '/file', localPath: destination });
    await vi.waitFor(() => expect(manager.tasks.get(taskId).status).toBe(progress ? 'done' : 'error'));
    if (progress) expect(fs.readFileSync(destination)).toEqual(content);
    else expect(manager.tasks.get(taskId).errorCode).toBe('LOCAL_WRITE');
  } finally {
    stub.mockRestore();
    await manager.closeSession(conn.connId);
  }
});

it('下载异步落位时取消会等待改名结果，并保留已提交文件', async () => {
  const targetPath = path.join(root, 'target.txt');
  const partPath = path.join(root, 'target.part');
  fs.writeFileSync(partPath, 'complete');
  const task = manager._startTask({ connId: conn.connId, name: 'target', direction: 'download' });
  Object.assign(task, { status: 'running', targetPath, partPath, _touched: true });
  const gate = Promise.withResolvers();
  const rename = fs.promises.rename;
  const stub = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async (...args) => {
    await gate.promise;
    return rename(...args);
  });
  try {
    const placing = manager.transfer.placement.placeLocalPart(task, () => { task.status = 'done'; }, (error) => { throw error; });
    const canceled = manager.markCanceled(task.taskId);
    expect(task.status).toBe('running');
    gate.resolve();
    await placing;
    await expect(canceled).resolves.toMatchObject({ finalizing: 1 });
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('complete');
    expect(fs.existsSync(partPath)).toBe(false);
  } finally {
    stub.mockRestore();
  }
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
  const destination = path.join(root, 'download.txt');
  fs.writeFileSync(destination, 'original');
  conn.sftp.stat = (_p, reply) => reply(null, { size: 4 });
  const { taskId } = await manager.download({ connId: conn.connId, remotePath: '/file', localPath: destination });
  const task = manager.tasks.get(taskId);
  await vi.waitFor(() => expect(conn.sftp.open).toHaveBeenCalledOnce());
  conn.sftp.open.mock.calls[0][2](new Error('remote open failed'));
  expect(task.status).toBe('error');
  const removing = manager.markCanceled(taskId);
  const closing = manager.closeSession(conn.connId);
  await Promise.all([removing, closing]);
  expect(fs.existsSync(task.partPath)).toBe(false);
  expect(fs.readFileSync(destination, 'utf8')).toBe('original');
});

it('本地重命名遇到同名目标时保留两个文件', () => {
  const dest = path.join(root, 'existing.txt');
  fs.writeFileSync(dest, 'existing content');
  expect(() => manager.localRename(localPath, dest)).toThrow(expect.objectContaining({ code: 'LOCAL_EXISTS' }));
  expect(fs.readFileSync(dest, 'utf8')).toBe('existing content');
  expect(fs.readFileSync(localPath, 'utf8')).toBe('new content');
});

it('禁止覆盖的下载遇到后来创建的目标时不会替换它', async () => {
  const target = path.join(root, 'target.txt');
  const part = path.join(root, 'target.part');
  fs.writeFileSync(target, 'created during transfer');
  fs.writeFileSync(part, 'download');
  const ok = vi.fn();
  const error = vi.fn();
  await manager.transfer.placement.placeLocalPart({ targetPath: target, partPath: part, overwrite: false }, ok, error);
  expect(ok).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'LOCAL_EXISTS' }));
  expect(fs.readFileSync(target, 'utf8')).toBe('created during transfer');
  fs.unlinkSync(target);
  await manager.transfer.placement.placeLocalPart({ targetPath: target, partPath: part, overwrite: false }, ok, error);
  expect(ok).toHaveBeenCalledOnce();
  expect(fs.readFileSync(target, 'utf8')).toBe('download');
  expect(fs.existsSync(part)).toBe(false);
});

it('禁止覆盖的上传使用标准 SFTP 改名', () => {
  conn.sftp.rename = vi.fn((_from, _to, callback) => callback(new Error('target exists')));
  conn.sftp.ext_openssh_rename = vi.fn();
  const fail = vi.fn();
  manager.transfer.placement.placeRemotePart(conn, { partPath: '/file.part', targetPath: '/file', overwrite: false }, vi.fn(), fail);
  expect(conn.sftp.rename).toHaveBeenCalledOnce();
  expect(conn.sftp.ext_openssh_rename).not.toHaveBeenCalled();
  expect(fail).toHaveBeenCalledOnce();
});

it('chmod IPC 允许 4 位权限并拒绝更长的权限', async () => {
  conn.ownerId = 1;
  conn.sftp.chmod = vi.fn((_remote, _mode, reply) => reply());
  const chmod = sftpHandlers().get('sftp:chmod');
  await expect(chmod({ id: 1 }, conn.connId, '/fixture', '2775')).resolves.toEqual({ ok: true, mode: 0o2775 });
  expect(conn.sftp.chmod).toHaveBeenCalledWith('/fixture', 0o2775, expect.any(Function));
  expect(() => chmod({ id: 1 }, conn.connId, '/fixture', '12775')).toThrow(expect.objectContaining({ code: 'SFTP_MODE' }));
});
