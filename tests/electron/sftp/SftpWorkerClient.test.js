import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Server, utils: { sftp: { STATUS_CODE, OPEN_MODE } } } = require('ssh2');
const { SftpWorkerClient } = require('@/electron/sftp/SftpWorkerClient');
const hostKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
let root;
let server;
let service;
let channels;
let peers;
let files;
let holdReads;
let pendingReads;
let holdWrites;
let pendingWrites;
let keyboard;
let singleChannel;

beforeEach(async () => {
  fs.mkdirSync(path.resolve('tmp'), { recursive: true });
  root = fs.mkdtempSync(path.resolve('tmp/sftp-worker-'));
  channels = [];
  peers = new Set();
  files = new Map([['/large', Buffer.alloc(512 * 1024, 65)]]);
  holdReads = false;
  pendingReads = [];
  holdWrites = false;
  pendingWrites = [];
  keyboard = false;
  singleChannel = false;
  server = new Server({ hostKeys: [hostKey] }, (peer) => {
    let peerChannels = 0;
    peers.add(peer);
    peer.on('close', () => peers.delete(peer));
    peer.on('error', () => {});
    peer.on('authentication', (ctx) => {
      if (keyboard) {
        if (ctx.method !== 'keyboard-interactive') return ctx.reject(['keyboard-interactive']);
        return ctx.prompt([{ prompt: 'One-time code', echo: false }], (answers) => {
          if (answers[0] === '123456') ctx.accept();
          else ctx.reject();
        });
      }
      if (ctx.method === 'password' && ctx.password === 'fixture-password') ctx.accept();
      else ctx.reject(['password']);
    });
    peer.on('ready', () => peer.on('session', (accept) => {
      accept().on('sftp', (acceptSftp, rejectSftp) => {
        if (singleChannel && peerChannels) return rejectSftp();
        peerChannels++;
        const sftp = acceptSftp();
        const channel = { peer, reads: 0, directories: 0, writes: 0, permissions: 0 };
        channels.push(channel);
        const listed = new Set();
        sftp.on('REALPATH', (id) => sftp.name(id, [{ filename: '/', longname: '/', attrs: {} }]));
        sftp.on('OPENDIR', (id) => {
          channel.directories++;
          sftp.handle(id, Buffer.from(`directory-${channel.directories}`));
        });
        sftp.on('READDIR', (id, handle) => {
          const key = handle.toString();
          if (listed.has(key)) return sftp.status(id, STATUS_CODE.EOF);
          listed.add(key);
          sftp.name(id, [{ filename: 'large', longname: 'large', attrs: { mode: 0o100644, size: files.get('/large').length } }]);
        });
        const stat = (id, name) => {
          if (name === '/') return sftp.attrs(id, { mode: 0o40755, size: 0 });
          const content = files.get(name);
          if (!content) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE);
          sftp.attrs(id, { mode: 0o100755, size: content.length });
        };
        sftp.on('STAT', stat).on('LSTAT', stat);
        sftp.on('OPEN', (id, name, flags) => {
          if (flags & OPEN_MODE.WRITE) files.set(name, Buffer.alloc(0));
          if (!files.has(name)) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE);
          sftp.handle(id, Buffer.from(name));
        });
        sftp.on('READ', (id, handle, offset, length) => {
          channel.reads++;
          const reply = () => {
            const content = files.get(handle.toString());
            if (offset >= content.length) sftp.status(id, STATUS_CODE.EOF);
            else sftp.data(id, content.subarray(offset, offset + length));
          };
          if (holdReads) pendingReads.push(reply);
          else reply();
        });
        sftp.on('WRITE', (id, handle, offset, data) => {
          channel.writes++;
          const name = handle.toString();
          const previous = files.get(name);
          const content = Buffer.alloc(Math.max(previous.length, offset + data.length));
          previous.copy(content);
          data.copy(content, offset);
          files.set(name, content);
          const reply = () => sftp.status(id, STATUS_CODE.OK);
          if (holdWrites) pendingWrites.push(reply);
          else reply();
        });
        sftp.on('CLOSE', (id) => sftp.status(id, STATUS_CODE.OK));
        sftp.on('FSETSTAT', (id) => {
          channel.permissions++;
          sftp.status(id, STATUS_CODE.OK);
        });
        sftp.on('SETSTAT', (id) => sftp.status(id, STATUS_CODE.PERMISSION_DENIED));
        sftp.on('RENAME', (id, from, to) => {
          files.set(to, files.get(from));
          files.delete(from);
          sftp.status(id, STATUS_CODE.OK);
        });
        sftp.on('REMOVE', (id, name) => {
          files.delete(name);
          sftp.status(id, STATUS_CODE.OK);
        });
      });
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const asset = { id: 'fixture', host: '127.0.0.1', methods: { sftp: { port: server.address().port, advanced: { chunkSize: 1024 } } } };
  service = new SftpWorkerClient({
    store: { findAsset: () => ({ asset }) },
    send: vi.fn(),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    onClose: vi.fn(),
  });
});

afterEach(async () => {
  await service.destroyAll();
  for (const peer of peers) peer.destroy();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

function open(overrides = {}) {
  return service.openSession({
    assetId: 'fixture', ownerId: 7,
    auth: { username: 'fixture', password: 'fixture-password' },
    verifyHostKey: async ({ key }) => Buffer.isBuffer(key),
    ...overrides,
  });
}

it('真实 Worker 通过认证建立两个通道，保留文件头 Buffer 和错误码', async () => {
  const { connId } = await open();
  expect(service.worker.threadId).toBeGreaterThan(0);
  expect(channels).toHaveLength(2);
  expect(channels[0].peer).not.toBe(channels[1].peer);
  expect(service.conns.get(connId)).toMatchObject({ ownerId: 7, assetId: 'fixture' });
  expect(service.authContexts.size).toBe(1);
  const head = await service.readHead(connId, '/large', 4);
  expect(Buffer.isBuffer(head)).toBe(true);
  expect(head).toEqual(Buffer.from('AAAA'));
  await expect(service.chmod(connId, '/large', 0o644)).rejects.toMatchObject({ code: 'SFTP_CHMOD', detail: '3' });
  const local = path.join(root, 'local');
  await service.localCreateFile(root, 'local');
  await expect(service.localExists(local)).resolves.toMatchObject({ exists: true, size: 0 });
});

it('文件面板通过 Worker 接收紧凑目录，本地和远端普通调用仍返回完整条目', async () => {
  const { connId } = await open();
  await service.localCreateFile(root, '文档.txt');
  for (const [list, args] of [[service.localList, [root]], [service.list, [connId, '/']]]) {
    const regular = await list.call(service, ...args);
    const compact = await list.call(service, ...args, true);
    expect(compact).toMatchObject({ path: regular.path, sortLocale: Intl.Collator().resolvedOptions().locale });
    expect(compact.items).toBeUndefined();
    expect(ArrayBuffer.isView(compact.rows)).toBe(true);
    expect(JSON.parse(new TextDecoder().decode(compact.rows))).toEqual(regular.items.map((item) => [
      item.name, item.isDir, item.size, item.sizeText, item.mtime, item.mtimeMs, item.mode ?? null,
    ]));
    const scanned = await list.call(service, ...args, 'scan');
    expect(scanned.items).toEqual(regular.items.map(({ name, isDir, size }) => ({ name, isDir, size: isDir ? 0 : size })));
  }
});

it('连接成功后的重协商仍通过主线程验证主机密钥', async () => {
  const verifyHostKey = vi.fn(async () => true);
  const { connId } = await open({ verifyHostKey });
  expect(verifyHostKey).toHaveBeenCalledTimes(2);
  await new Promise((resolve, reject) => channels[1].peer.rekey((error) => error ? reject(error) : resolve()));
  expect(verifyHostKey).toHaveBeenCalledTimes(3);
  await expect(service.readHead(connId, '/large', 4)).resolves.toEqual(Buffer.from('AAAA'));
  await service.closeSession(connId);
  expect(service.authContexts.size).toBe(0);
});

it('传输请求未完成时目录通道仍可返回，下载继续并保持内容完整', async () => {
  const { connId } = await open();
  holdReads = true;
  const localPath = path.join(root, 'large');
  const { taskId } = await service.download({ connId, remotePath: '/large', localPath });
  await vi.waitFor(() => expect(pendingReads.length).toBeGreaterThan(0));
  const listing = await service.list(connId, '/');
  expect(listing.items.map(({ name }) => name)).toEqual(['large']);
  expect(channels[0].directories).toBe(1);
  expect(channels[0].reads).toBe(0);
  expect(channels[1].reads).toBeGreaterThan(0);
  expect(channels[1].directories).toBe(0);
  expect((await service.listTasks(connId)).find((task) => task.taskId === taskId).status).toBe('running');
  expect(await service.listTasks(connId, true)).toEqual([]);
  holdReads = false;
  for (const reply of pendingReads.splice(0)) reply();
  await vi.waitFor(async () => expect((await service.listTasks(connId)).find((task) => task.taskId === taskId).status).toBe('done'));
  expect(await service.listTasks(connId, true)).toMatchObject([{ taskId, status: 'done' }]);
  expect(fs.readFileSync(localPath)).toEqual(files.get('/large'));
});

it('多个大块下载争用窗口时，等待中的分片必须读完才能提交文件', async () => {
  const { connId } = await open();
  const names = Array.from({ length: 16 }, (_, i) => path.join(root, `download-${i}`));
  await Promise.all(names.map((localPath) => service.download({ connId, remotePath: '/large', localPath })));
  await vi.waitFor(async () => expect((await service.listTasks(connId)).filter((task) => task.status === 'done')).toHaveLength(16), { timeout: 5000 });
  for (const name of names) expect(fs.readFileSync(name)).toEqual(files.get('/large'));
});

it('256 个小文件在回环 SFTP 上分批上传，目录连接保持可用且临时文件全部清理', async () => {
  const { connId } = await open();
  const names = Array.from({ length: 256 }, (_, i) => `small-${i}`);
  for (const name of names) fs.writeFileSync(path.join(root, name), name);
  const listing = await service.localList(root, 'scan');
  expect(listing.items).toHaveLength(names.length);
  for (let offset = 0; offset < names.length; offset += 32) {
    const batch = names.slice(offset, offset + 32).map(async (name) => {
      const done = Promise.withResolvers();
      await service.upload({ connId, localPath: path.join(root, name), remotePath: `/${name}`, onSettled: done.resolve });
      expect(await done.promise).toBe('done');
    });
    if (offset === 0) expect((await service.list(connId, '/', 'scan')).items).toEqual([{ name: 'large', size: 512 * 1024, isDir: false }]);
    await Promise.all(batch);
  }
  for (const name of names) expect(files.get(`/${name}`).toString()).toBe(name);
  expect([...files.keys()].some((name) => name.endsWith('.part'))).toBe(false);
}, 15000);

it('上传完成回调跨线程仅执行一次，任务权限在 Worker 内校验', async () => {
  const { connId } = await open();
  const localPath = path.join(root, 'upload');
  fs.writeFileSync(localPath, Buffer.alloc(128 * 1024, 66));
  const onSettled = vi.fn();
  files.set('/target', Buffer.from('original'));
  const { taskId } = await service.upload({ connId, localPath, remotePath: '/target', onSettled });
  await expect(service.ownedTasks(99, [taskId])).rejects.toMatchObject({ code: 'SFTP_OWNER' });
  await expect(service.ownedTasks(7, [taskId])).resolves.toEqual([taskId]);
  await vi.waitFor(() => expect(onSettled).toHaveBeenCalledExactlyOnceWith('done'));
  expect(files.get('/target')).toEqual(fs.readFileSync(localPath));
  expect(channels[0].writes).toBe(0);
  expect(channels[1].writes).toBeGreaterThan(0);
  expect(channels[0].permissions).toBe(0);
  expect(channels[1].permissions).toBe(1);
});

it('并发文件共享窗口，批量暂停、取消等待任务后其余文件正常恢复', async () => {
  const { connId } = await open();
  holdWrites = true;
  const localPath = path.join(root, 'batch');
  const content = Buffer.alloc(96 * 1024, 69);
  fs.writeFileSync(localPath, content);
  const tasks = await Promise.all(Array.from({ length: 16 }, (_, i) => service.upload({ connId, localPath, remotePath: `/target-${i}` })));
  await vi.waitFor(() => expect(pendingWrites.length).toBeGreaterThan(0));
  const ids = tasks.map(({ taskId }) => taskId);
  await service.pauseTasks(ids, true);
  expect((await service.listTasks(connId)).every((task) => task.status === 'paused')).toBe(true);
  holdWrites = false;
  for (const reply of pendingWrites.splice(0)) reply();
  await service.markCanceled(ids[15]);
  await service.pauseTasks(ids.slice(0, 15), false);
  await vi.waitFor(async () => expect((await service.listTasks(connId)).filter((task) => task.status === 'done')).toHaveLength(15));
  for (let i = 0; i < 15; i++) expect(files.get(`/target-${i}`)).toEqual(content);
  expect(files.has('/target-15')).toBe(false);
  expect([...files.keys()].some((name) => name.endsWith('.part'))).toBe(false);
});

it('交互式认证通过主线程答复，凭据不进入日志', async () => {
  keyboard = true;
  const promptKeyboard = vi.fn(async ({ prompts, signal }) => {
    expect(prompts).toEqual([{ prompt: 'One-time code', echo: false }]);
    expect(signal).toBeInstanceOf(AbortSignal);
    return ['123456'];
  });
  await open({ promptKeyboard });
  expect(promptKeyboard).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(service.log.info.mock.calls)).not.toContain('fixture-password');
  expect(JSON.stringify(service.log.info.mock.calls)).not.toContain('123456');
});

it('关闭宿主窗口会中止仍在等待的主机密钥确认', async () => {
  let signal;
  const opening = open({ verifyHostKey: (details) => {
    signal = details.signal;
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve(false), { once: true }));
  } });
  const rejected = expect(opening).rejects.toMatchObject({ code: expect.stringMatching(/CANCELED|ENDED/) });
  await vi.waitFor(() => expect(signal).toBeDefined());
  await service.closeOwner(7);
  await rejected;
  expect(signal.aborted).toBe(true);
  expect(service.conns.size).toBe(0);
});

it('传输连接仍在认证时关闭会话，不残留目录或传输连接', async () => {
  let signal;
  let verified = 0;
  const opening = open({ verifyHostKey: async (details) => {
    if (++verified === 1) return true;
    signal = details.signal;
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve(false), { once: true }));
  } });
  const rejected = expect(opening).rejects.toMatchObject({ code: expect.stringMatching(/CANCELED|ENDED/) });
  await vi.waitFor(() => expect(signal).toBeDefined());
  await service.closeOwner(7);
  await rejected;
  await vi.waitFor(() => expect(peers.size).toBe(0));
  expect(service.authContexts.size).toBe(0);
});

it('Worker 意外退出会清理会话状态，后续操作可重新启动 Worker', async () => {
  const { connId } = await open();
  const worker = service.worker;
  const local = path.join(root, 'missing');
  holdReads = true;
  const reading = service.readHead(connId, '/large', 4);
  const rejected = expect(reading).rejects.toMatchObject({ code: 'SFTP_WORKER' });
  await vi.waitFor(() => expect(pendingReads.length).toBeGreaterThan(0));
  await worker.terminate();
  await rejected;
  await vi.waitFor(() => expect(service.conns.size).toBe(0));
  expect(service.onClose).toHaveBeenCalledWith(connId);
  expect(service.send).toHaveBeenCalledWith('sftp:state', expect.objectContaining({ connId, type: 'disconnected' }));
  await expect(service.localExists(local)).resolves.toEqual({ exists: false });
  expect(service.worker).not.toBe(worker);
});

it('取消传输和关闭宿主会等待临时文件清理，既有目标保持原内容', async () => {
  const { connId } = await open();
  holdReads = true;
  const localPath = path.join(root, 'original');
  fs.writeFileSync(localPath, 'original');
  const { taskId } = await service.download({ connId, remotePath: '/large', localPath });
  await vi.waitFor(() => expect(pendingReads.length).toBeGreaterThan(0));
  expect(fs.readdirSync(root).some((name) => name.endsWith('.part'))).toBe(true);
  await service.markCanceled(taskId);
  expect(fs.readdirSync(root)).toEqual(['original']);
  expect(fs.readFileSync(localPath, 'utf8')).toBe('original');
  await service.closeOwner(7);
  expect(service.conns.size).toBe(0);
  expect(service.tasks.size).toBe(0);
  expect(service.authContexts.size).toBe(0);
  await vi.waitFor(() => expect(peers.size).toBe(0));
});

it('服务器每条 SSH 只允许一个 SFTP 通道时仍使用独立连接', async () => {
  singleChannel = true;
  const { connId } = await open();
  expect(channels).toHaveLength(2);
  expect(channels[0].peer).not.toBe(channels[1].peer);
  await expect(service.readHead(connId, '/large', 4)).resolves.toEqual(Buffer.from('AAAA'));
});
