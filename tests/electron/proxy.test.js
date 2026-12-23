import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Module, { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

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
