import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import { Writable } from 'node:stream';
import { once } from 'node:events';
import http from 'node:http';

const require = createRequire(import.meta.url);
let root;
let backend;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-site-'));
  fs.mkdirSync(path.join(root, 'backend'));
  fs.mkdirSync(path.join(root, 'frontend', 'dist'), { recursive: true });
  const filename = require.resolve('@/website/backend/server.js');
  const server = { listen() {}, close() {} };
  const statement = { run() {}, all: () => [], get: () => ({ total: 0 }) };
  class Database {
    exec() {}
    prepare() { return statement; }
  }
  backend = compileFunction(fs.readFileSync(filename, 'utf8') + '\nreturn { handleRequest, createLimiter };',
    ['require', '__dirname', 'process'], { filename })(
    (id) => id === 'node:sqlite' ? { DatabaseSync: Database }
      : id === 'node:http' ? { createServer: () => server } : require(id),
    path.join(root, 'backend'), { env: {}, on() {} },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function response() {
  const chunks = [];
  const res = new Writable({ write(chunk, _encoding, cb) { chunks.push(Buffer.from(chunk)); cb(); } });
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers; res.headersSent = true; };
  res.body = () => Buffer.concat(chunks).toString();
  return res;
}

it.each(['/logs', '/logs/visits', '/logs/downloads'])('%s 非 GET 请求返回 405 并结束响应', async (url) => {
  const res = response();
  await backend.handleRequest({ method: 'POST', url, headers: {}, socket: {} }, res);
  expect(res.status).toBe(405);
  expect(res.writableEnded).toBe(true);
});

it.each(['GET', 'HEAD'])('静态资源 %s 避免同步读取正文，HEAD 返回文件长度', async (method) => {
  const content = 'fixture-'.repeat(64000);
  fs.writeFileSync(path.join(root, 'frontend', 'dist', 'app.js'), content);
  const read = vi.spyOn(fs, 'readFileSync');
  const res = response();
  const finished = once(res, 'finish');
  await backend.handleRequest({ method, url: '/app.js', headers: {} }, res);
  await finished;
  expect(res.status).toBe(200);
  expect(res.headers['Content-Length']).toBe(method === 'HEAD' ? Buffer.byteLength(content) : undefined);
  expect(res.body()).toBe(method === 'HEAD' ? '' : content);
  expect(read).not.toHaveBeenCalled();
});

it('静态资源打开前消失时返回错误并结束响应', async () => {
  const filename = path.join(root, 'frontend', 'dist', 'app.js');
  fs.writeFileSync(filename, 'fixture');
  const create = fs.createReadStream;
  vi.spyOn(fs, 'createReadStream').mockImplementationOnce((...args) => {
    fs.unlinkSync(filename);
    return create(...args);
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const res = response();
  const finished = once(res, 'finish');
  await backend.handleRequest({ method: 'GET', url: '/app.js', headers: {} }, res);
  await finished;
  expect(res.status).toBe(400);
  expect(res.writableEnded).toBe(true);
});

it('静态资源客户端断开时关闭文件流', async () => {
  fs.writeFileSync(path.join(root, 'frontend', 'dist', 'app.js'), Buffer.alloc(512 * 1024));
  const started = Promise.withResolvers();
  const res = new Writable({ write() { started.resolve(); } });
  res.writeHead = () => {};
  const create = vi.spyOn(fs, 'createReadStream');
  await backend.handleRequest({ method: 'GET', url: '/app.js', headers: {} }, res);
  await started.promise;
  const stream = create.mock.results[0].value;
  const closed = once(stream, 'close');
  res.destroy();
  await closed;
  expect(stream.destroyed).toBe(true);
});

it.each([false, true])('未知静态路径保留首页回退，缺少首页返回 404 (%s)', async (hasIndex) => {
  if (hasIndex) fs.writeFileSync(path.join(root, 'frontend', 'dist', 'index.html'), 'home');
  const res = response();
  const finished = once(res, 'finish');
  await backend.handleRequest({ method: 'GET', url: '/missing', headers: {} }, res);
  await finished;
  expect(res.status).toBe(hasIndex ? 200 : 404);
  if (hasIndex) expect(res.body()).toBe('home');
});

it('限流在各 IP 的窗口到期后重置，不依赖全表清理时刻', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(100000);
  const limiter = backend.createLimiter(1);
  expect(limiter.allow('first')).toBe(true);
  expect(limiter.allow('first')).toBe(false);
  now.mockReturnValue(110000);
  expect(limiter.allow('second')).toBe(true);
  now.mockReturnValue(160001);
  expect(limiter.allow('first')).toBe(true);
  expect(limiter.allow('second')).toBe(false);
  now.mockReturnValue(170001);
  expect(limiter.allow('second')).toBe(true);
  limiter.clear('second');
  expect(limiter.allow('second')).toBe(true);
});

it('本地 HTTP 往返验证静态 GET、HEAD 和日志页方法拒绝', async () => {
  const content = 'local-http-fixture'.repeat(10000);
  fs.writeFileSync(path.join(root, 'frontend', 'dist', 'app.js'), content);
  const server = http.createServer((req, res) => {
    backend.handleRequest(req, res).catch((error) => res.destroy(error));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const get = await fetch(base + '/app.js');
    expect(get.status).toBe(200);
    expect(await get.text()).toBe(content);
    const head = await fetch(base + '/app.js', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(String(Buffer.byteLength(content)));
    expect(await head.text()).toBe('');
    const post = await fetch(base + '/logs', { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET');
    expect(await post.text()).toBe('Method Not Allowed');
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
