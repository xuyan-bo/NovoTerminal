import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

/**
 * 回归护栏：Vue 3 的响应式是深代理，而结构化克隆（ipcRenderer.invoke 的序列化方式）
 * 明确拒绝 Proxy。桥接边界必须先把参数摊平成纯数据，否则整次调用会在渲染端失败，
 * 报 `An object could not be cloned.`，主进程完全收不到。
 */
const proxyOf = (value) => new Proxy(value, {});

describe('api 桥接边界', () => {
  afterEach(() => {
    delete globalThis.window;
    vi.resetModules();
  });

  /** 按桥接模式加载 api.js：先放好 window.novoTerminal，再重新 import。 */
  async function loadBridge(bridge) {
    globalThis.window = { novoTerminal: bridge };
    vi.resetModules();
    const { api } = await import('@/src/api.js');
    return api;
  }

  it('嵌套的响应式代理在进入桥接前被摊平，载荷仍可结构化克隆', async () => {
    const calls = [];
    const api = await loadBridge({
      updateSettings: (payload) => {
        calls.push(payload);
        return { ok: true };
      },
    });

    const plain = { theme: 'dark', ai: { services: [{ id: 's1', models: [{ id: 'm1' }] }] } };
    const payload = { theme: 'dark', ai: { services: proxyOf(plain.ai.services) } };

    // 前提：带代理的载荷确实过不了克隆（这正是线上报错的来源）
    expect(() => structuredClone(payload)).toThrow(/could not be cloned/i);

    await api.updateSettings(payload);

    // 到手时必须是纯数据：既能克隆，内容也没被改坏
    expect(() => structuredClone(calls[0])).not.toThrow();
    expect(calls[0]).toEqual(plain);
  });

  it('复制到独立窗口被取消时移除停放页签', async () => {
    await loadBridge({ sessionDetach: () => ({ ok: true, cancelled: true }) });
    const { openCopyForGroup, store } = await import('@/src/store');
    store.snapshot = { groups: [{ id: 'group', nodes: [{ id: 'fixture', host: 'fixture.invalid', methods: { ssh: { port: 22 } } }] }], settings: {} };
    const before = store.tabs.length;
    await openCopyForGroup({ kind: 'ssh', assetId: 'fixture' }, 'group-window');
    expect(store.tabs).toHaveLength(before);
  });

  it('看板保存将 IPC 错误交给页面处理', async () => {
    await loadBridge({ updateSettings: () => ({ __error: true, code: 'STORE_ENCRYPT_UNAVAILABLE' }) });
    const { saveDashboard } = await import('@/src/store.js');
    await expect(saveDashboard()).rejects.toMatchObject({ code: 'STORE_ENCRYPT_UNAVAILABLE' });
  });

  it('层层嵌套的数组与对象也会被逐层展开', async () => {
    const calls = [];
    const api = await loadBridge({
      createGroup: (payload) => {
        calls.push(payload);
        return { ok: true };
      },
    });

    await api.createGroup(proxyOf({ name: 'g', nodes: [proxyOf({ id: 'a', methods: proxyOf({ ssh: { port: 22 } }) })] }));

    expect(calls[0]).toEqual({ name: 'g', nodes: [{ id: 'a', methods: { ssh: { port: 22 } } }] });
  });

  it('回调函数原样透传，事件订阅语义不变', async () => {
    const api = await loadBridge({ onAiEvent: (cb) => cb });
    const handler = () => {};
    expect(api.onAiEvent(handler)).toBe(handler);
  });

  it('多条终端会话共用一个 IPC 状态监听，只唤醒订阅该会话的终端', async () => {
    const ipcRenderer = new EventEmitter();
    const exposeInMainWorld = vi.fn();
    const require = createRequire(import.meta.url);
    runInNewContext(readFileSync(require.resolve('@/electron/preload'), 'utf8'), {
      require: () => ({ ipcRenderer, contextBridge: { exposeInMainWorld } }), process,
    });
    const api = await loadBridge(exposeInMainWorld.mock.calls[0][1]);
    const callbacks = Array.from({ length: 60 }, () => vi.fn());
    const unsubscribes = callbacks.map((callback, index) => api.onSshState(callback, `ssh-${index}`));
    const global = vi.fn();
    const unsubscribeGlobal = api.onSshState(global);
    expect(ipcRenderer.listenerCount('ssh:state')).toBe(1);
    const event = { type: 'ready', sessionId: 'ssh-36' };
    ipcRenderer.emit('ssh:state', {}, event);
    expect(callbacks.filter((callback) => callback.mock.calls.length)).toEqual([callbacks[36]]);
    expect(global).toHaveBeenCalledExactlyOnceWith(event);
    for (const unsubscribe of unsubscribes) unsubscribe();
    unsubscribeGlobal();
    expect(ipcRenderer.listenerCount('ssh:state')).toBe(0);
  });

  it('File 这类原生对象不被摊平（拖拽取路径依赖它的实例）', async () => {
    const api = await loadBridge({ getPathForFile: (file) => file && file.path });
    class FakeFile {
      constructor() {
        this.path = 'C:/tmp/a.png';
      }
    }
    const file = new FakeFile();
    expect(api.getPathForFile(file)).toBe('C:/tmp/a.png');
  });

  it('Map/Set 里的响应式值也会被展开成纯数据', async () => {
    const calls = [];
    const api = await loadBridge({
      save: (payload) => {
        calls.push(payload);
        return { ok: true };
      },
    });
    await api.save(new Map([['k', proxyOf({ v: 1 })]]));
    expect(() => structuredClone(calls[0])).not.toThrow();
    expect(calls[0].get('k')).toEqual({ v: 1 });
  });

  it('非函数属性与无参调用不受影响', async () => {
    const api = await loadBridge({ platform: 'win32', ping: () => 'pong' });
    expect(api.platform).toBe('win32');
    expect(api.ping()).toBe('pong');
    expect(api.ping(undefined, null)).toBe('pong');
  });

  it('不可写且不可配置的成员也能用（contextBridge 暴露的就是这种属性）', async () => {
    const calls = [];
    const bridge = {};
    // contextBridge 暴露的成员一律是 { writable: false, configurable: false }，
    // 用 Proxy get 陷阱包一层会触犯不变量："property is read-only and non-configurable…"
    Object.defineProperty(bridge, 'sessionTabbarBounds', {
      value: (payload) => {
        calls.push(payload);
        return { ok: true };
      },
      writable: false,
      configurable: false,
      enumerable: true,
    });
    Object.defineProperty(bridge, 'platform', {
      value: 'win32',
      writable: false,
      configurable: false,
      enumerable: true,
    });

    const api = await loadBridge(bridge);
    expect(api.platform).toBe('win32');
    await api.sessionTabbarBounds({ ids: proxyOf(['a', 'b']) });
    expect(calls[0]).toEqual({ ids: ['a', 'b'] });
  });
});
