import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Module, { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

const require = createRequire(import.meta.url);
const filename = require.resolve('@/electron/proxy');
const load = Module._load;
let session;
let net;
let proxy;

beforeEach(() => {
  session = {};
  net = {};
  delete require.cache[filename];
  Module._load = function (name, parent, ...args) {
    if (name === 'electron' && parent?.filename === filename) return { session, net };
    return load.call(this, name, parent, ...args);
  };
  proxy = require('@/electron/proxy');
});

afterEach(() => {
  Module._load = load;
  delete require.cache[filename];
});

it('Request 自带 manual 重定向策略时也走 Chromium 手动适配器', async () => {
  const electronVersion = Object.getOwnPropertyDescriptor(process.versions, 'electron');
  const processType = Object.getOwnPropertyDescriptor(process, 'type');
  const request = Object.assign(new EventEmitter(), {
    setHeader: vi.fn(), abort: vi.fn(),
    end() { queueMicrotask(() => this.emit('redirect', 302, 'GET', 'https://fixture.invalid/next')); },
  });
  net.request = vi.fn(() => request);
  session.defaultSession = { fetch: vi.fn().mockResolvedValue(new Response(null, { status: 200 })) };
  try {
    Object.defineProperty(process.versions, 'electron', { configurable: true, value: 'fixture' });
    Object.defineProperty(process, 'type', { configurable: true, value: 'browser' });
    const response = await proxy.appFetch(new Request('https://fixture.invalid/start', { redirect: 'manual' }));
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://fixture.invalid/next');
    expect(net.request).toHaveBeenCalledOnce();
    expect(session.defaultSession.fetch).not.toHaveBeenCalled();
  } finally {
    if (electronVersion) Object.defineProperty(process.versions, 'electron', electronVersion);
    else delete process.versions.electron;
    if (processType) Object.defineProperty(process, 'type', processType);
    else delete process.type;
  }
});

it('并发保存手动代理和直连时，按顺序应用并以最后一次保存为准', async () => {
  const pending = Promise.withResolvers();
  const setProxy = vi.fn().mockResolvedValue(undefined);
  const closeAllConnections = vi.fn().mockResolvedValue(undefined);
  session.defaultSession = { setProxy, closeAllConnections };
  const direct = { proxyMode: 'none' };
  await proxy.applyProxy(direct);

  setProxy.mockReturnValueOnce(pending.promise);
  const manual = proxy.applyProxy({ proxyMode: 'manual', proxyUrl: 'http://127.0.0.1:8080' });
  const next = proxy.applyProxy(direct);
  await Promise.resolve();
  expect(setProxy.mock.calls.map(([config]) => config.mode)).toEqual(['direct', 'fixed_servers']);
  pending.resolve();
  await Promise.all([manual, next]);
  await proxy.applyProxy(direct);
  expect(setProxy.mock.calls.map(([config]) => config.mode)).toEqual(['direct', 'fixed_servers', 'direct']);
  expect(closeAllConnections).toHaveBeenCalledTimes(3);
});

it('关闭旧连接失败后，保存相同代理会重试清理且无需重复设置代理规则', async () => {
  const setProxy = vi.fn().mockResolvedValue(undefined);
  const closeAllConnections = vi.fn().mockRejectedValueOnce(new Error('network service busy')).mockResolvedValue(undefined);
  session.defaultSession = { setProxy, closeAllConnections };
  const config = { proxyMode: 'none' };
  const log = { warn: vi.fn() };
  await proxy.applyProxy(config, log);
  await proxy.applyProxy(config);
  await proxy.applyProxy(config);
  expect(setProxy).toHaveBeenCalledOnce();
  expect(closeAllConnections).toHaveBeenCalledTimes(2);
  expect(log.warn).toHaveBeenCalledExactlyOnceWith('settings', 'old proxy connections could not be closed', expect.objectContaining({ mode: 'direct' }));
});

it.each([false, true])('手动重定向请求在收到响应前关闭时结束等待并保留取消原因 (%s)', async (aborted) => {
  const electronVersion = Object.getOwnPropertyDescriptor(process.versions, 'electron');
  const processType = Object.getOwnPropertyDescriptor(process, 'type');
  const controller = new AbortController();
  const reason = new Error('cancel fixture');
  const request = Object.assign(new EventEmitter(), {
    setHeader: vi.fn(),
    abort() { this.emit('close'); },
    end() {
      queueMicrotask(() => {
        if (aborted) controller.abort(reason);
        else this.emit('close');
      });
    },
  });
  net.request = vi.fn(() => request);
  session.defaultSession = {};
  try {
    Object.defineProperty(process.versions, 'electron', { configurable: true, value: 'fixture' });
    Object.defineProperty(process, 'type', { configurable: true, value: 'browser' });
    const pending = proxy.appFetch('https://fixture.invalid/start', { redirect: 'manual', signal: controller.signal }).catch((error) => error);
    const result = await Promise.race([pending, new Promise((resolve) => setImmediate(resolve))]);
    if (aborted) expect(result).toBe(reason);
    else expect(result).toMatchObject({ code: 'PROXY_REQUEST_CLOSED' });
  } finally {
    if (electronVersion) Object.defineProperty(process.versions, 'electron', electronVersion);
    else delete process.versions.electron;
    if (processType) Object.defineProperty(process, 'type', processType);
    else delete process.type;
  }
});

it('Electron 可写请求先结束时仍等待响应，收到响应后继续支持取消', async () => {
  const electronVersion = Object.getOwnPropertyDescriptor(process.versions, 'electron');
  const processType = Object.getOwnPropertyDescriptor(process, 'type');
  const controller = new AbortController();
  const reason = new Error('cancel fixture stream');
  const response = Object.assign(new Readable({ read() {} }), { statusCode: 200, statusMessage: 'OK', headers: {} });
  const request = Object.assign(new EventEmitter(), {
    setHeader: vi.fn(), abort: vi.fn(),
    end() {
      this.emit('finish');
      this.emit('close');
      setImmediate(() => this.emit('response', response));
    },
  });
  net.request = vi.fn(() => request);
  session.defaultSession = {};
  try {
    Object.defineProperty(process.versions, 'electron', { configurable: true, value: 'fixture' });
    Object.defineProperty(process, 'type', { configurable: true, value: 'browser' });
    const result = await proxy.appFetch('https://fixture.invalid/start', { redirect: 'manual', signal: controller.signal });
    expect(result.status).toBe(200);
    const body = result.text();
    controller.abort(reason);
    await expect(body).rejects.toBe(reason);
    expect(request.abort).toHaveBeenCalledOnce();
    expect(response.destroyed).toBe(true);
  } finally {
    if (electronVersion) Object.defineProperty(process.versions, 'electron', electronVersion);
    else delete process.versions.electron;
    if (processType) Object.defineProperty(process, 'type', processType);
    else delete process.type;
  }
});

it('手动代理请求初始化失败时中止已创建的请求并保留原始错误', async () => {
  const electronVersion = Object.getOwnPropertyDescriptor(process.versions, 'electron');
  const processType = Object.getOwnPropertyDescriptor(process, 'type');
  const error = new Error('network unavailable');
  const request = Object.assign(new EventEmitter(), {
    setHeader: vi.fn(),
    end: vi.fn(() => { throw error; }),
    abort: vi.fn(() => { request.emit('close'); }),
  });
  net.request = vi.fn(() => request);
  session.defaultSession = {};
  try {
    Object.defineProperty(process.versions, 'electron', { configurable: true, value: 'fixture' });
    Object.defineProperty(process, 'type', { configurable: true, value: 'browser' });
    await expect(proxy.appFetch('https://fixture.invalid/start', { redirect: 'manual' })).rejects.toBe(error);
    expect(request.abort).toHaveBeenCalledOnce();
  } finally {
    if (electronVersion) Object.defineProperty(process.versions, 'electron', electronVersion);
    else delete process.versions.electron;
    if (processType) Object.defineProperty(process, 'type', processType);
    else delete process.type;
  }
});

it('共享探针分区等待上一轮关闭连接后才切换代理', async () => {
  const closing = Promise.withResolvers();
  const setProxy = vi.fn().mockResolvedValue(undefined);
  const fetch = vi.fn().mockResolvedValue({ status: 204 });
  const closeAllConnections = vi.fn().mockReturnValueOnce(closing.promise);
  session.fromPartition = vi.fn(() => ({ setProxy, fetch, closeAllConnections }));

  const first = proxy.testProxy({ proxyMode: 'manual', proxyUrl: 'http://127.0.0.1:8080' });
  const second = proxy.testProxy({ proxyMode: 'none' });
  await vi.waitFor(() => expect(closeAllConnections).toHaveBeenCalledOnce());
  expect(fetch).toHaveBeenCalledOnce();
  expect(setProxy.mock.calls.map(([config]) => config.mode)).toEqual(['fixed_servers']);
  closing.resolve();
  await expect(Promise.all([first, second])).resolves.toEqual([{ ok: true, status: 204 }, { ok: true, status: 204 }]);
  expect(setProxy.mock.calls.map(([config]) => config.mode)).toEqual(['fixed_servers', 'direct']);
  expect(closeAllConnections).toHaveBeenCalledTimes(2);
});

it('Node 测试或脚本走原生 fetch，加载模块时不触发 Electron 下载', async () => {
  const electronFetch = vi.fn();
  session.defaultSession = { fetch: electronFetch };
  const nativeFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ status: 200 });
  try {
    const url = 'http://127.0.0.1/local-fixture';
    await expect(proxy.appFetch(url)).resolves.toEqual({ status: 200 });
    expect(nativeFetch).toHaveBeenCalledWith(url, undefined);
    expect(electronFetch).not.toHaveBeenCalled();
  } finally {
    nativeFetch.mockRestore();
  }
});
