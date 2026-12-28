import { afterEach, expect, it, vi } from 'vitest';
import Module from 'node:module';
import { EventEmitter } from 'node:events';

const require = Module.createRequire(import.meta.url);

function mockWindow(id, x) {
  return {
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    isFocused: () => false,
    moveTop: vi.fn(),
    focus: vi.fn(),
    getContentBounds: () => ({ x, y: 50 }),
    webContents: Object.assign(new EventEmitter(), { id, isDestroyed: () => false, getZoomFactor: () => 1.5, send: vi.fn() }),
  };
}

function setup() {
  vi.useFakeTimers();
  const source = mockWindow(1, 0);
  const target = mockWindow(2, 600);
  const cursor = { x: 720, y: 90 };
  const filename = require.resolve('@/electron/windows/docking');
  const cached = require.cache[filename];
  const load = Module._load;
  let createDocking;
  try {
    delete require.cache[filename];
    Module._load = function (name, parent, ...args) {
      if (name === 'electron' && parent?.filename === filename) {
        return {
          BrowserWindow: { getFocusedWindow: () => source },
          screen: { getCursorScreenPoint: () => cursor },
          app: { commandLine: { getSwitchValue: () => 'x11' } },
        };
      }
      return load.call(this, name, parent, ...args);
    };
    createDocking = require(filename);
  } finally {
    Module._load = load;
    if (cached) require.cache[filename] = cached;
    else delete require.cache[filename];
  }
  const rect = { x: 20, y: 10, width: 100, height: 30 };
  const docking = createDocking({
    getMainWindow: () => source,
    detachedGroups: new Map([['group', { window: target }]]),
    tabGroup: new Map([['tab', 'group']]),
    detachedTabs: new Map(),
    tabbarRects: new Map([[1, { window: source, rect }], [2, { window: target, rect }]]),
  });
  return { source, target, docking, cursor };
}

afterEach(() => vi.useRealTimers());

it('uses zoomed tab bounds and changes stacking only when the cursor changes bars', () => {
  const { source, target, docking, cursor } = setup();
  expect(docking.tabbarScreenRect(2)).toEqual({ x: 630, y: 65, width: 150, height: 45 });
  docking.raiseDockTargets(source);
  vi.advanceTimersByTime(250);
  expect(target.moveTop).toHaveBeenCalledOnce();
  expect(source.moveTop).not.toHaveBeenCalled();
  cursor.x = 120;
  vi.advanceTimersByTime(100);
  expect(source.moveTop).toHaveBeenCalledOnce();
  docking.scheduleDockAbort(source);
  vi.advanceTimersByTime(250);
  expect(source.focus).toHaveBeenCalledOnce();
  expect(target.webContents.send).toHaveBeenCalledWith('session:dock-clear', {});
  expect(vi.getTimerCount()).toBe(0);
});

it('按接收窗口缩放转换光标坐标，只把悬停交给接收窗口', () => {
  const { source, target, docking, cursor } = setup();
  docking.raiseDockTargets(source);
  expect(target.webContents.send).toHaveBeenCalledWith('session:dock-hover', { clientX: 80, clientY: 40 / 1.5 });
  vi.advanceTimersByTime(180);
  expect(target.webContents.send.mock.calls.filter(([channel]) => channel === 'session:dock-hover')).toHaveLength(1);

  cursor.x = 750;
  vi.advanceTimersByTime(90);
  expect(target.webContents.send).toHaveBeenLastCalledWith('session:dock-hover', { clientX: 100, clientY: 40 / 1.5 });
  expect(target.moveTop).toHaveBeenCalledOnce();

  cursor.y = 130;
  vi.advanceTimersByTime(90);
  expect(target.webContents.send).toHaveBeenLastCalledWith('session:dock-hover', null);
  expect(source.webContents.send).not.toHaveBeenCalledWith('session:dock-hover', expect.anything());
  docking.restoreDockTargets();
});

it('keeps focus on the receiver when drop wins the dragend race', () => {
  const { source, target, docking } = setup();
  docking.raiseDockTargets(source);
  docking.scheduleDockAbort(source);
  docking.restoreDockTargets(target);
  vi.advanceTimersByTime(300);
  expect(target.focus).toHaveBeenCalledOnce();
  expect(source.focus).not.toHaveBeenCalled();
  expect(docking.activeDrag).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it('stops polling and discards a destroyed host', () => {
  const { source, target, docking } = setup();
  expect(docking.sessionHostWindow('tab')).toBe(target);
  docking.raiseDockTargets(target);
  target.isDestroyed = () => true;
  vi.advanceTimersByTime(100);
  expect(docking.sessionHostWindow('tab')).toBe(source);
  expect(docking.activeDrag).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['reload', 'renderer gone'])('拖拽源窗口 %s 时立即停止轮询并清除落点提示', (reason) => {
  const { source, target, docking } = setup();
  docking.raiseDockTargets(source);
  if (reason === 'reload') {
    source.webContents.emit('did-start-navigation', {}, 'file:///fixture#anchor', true, true);
    expect(docking.activeDrag).not.toBeNull();
    source.webContents.emit('did-start-navigation', {}, 'file:///fixture', false, true);
  } else {
    source.webContents.emit('render-process-gone');
  }
  expect(docking.activeDrag).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
  expect(target.webContents.send).toHaveBeenCalledWith('session:dock-clear', {});
  expect(source.focus).not.toHaveBeenCalled();
  expect(source.webContents.listenerCount('did-start-navigation')).toBe(0);
});
