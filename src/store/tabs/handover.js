import { nextTick } from 'vue';
import { getProtocol } from '@/src/protocols';
import { store } from '@/src/store/state';

/**
 * A session tab can live either in the tab bar or in its own window. SSH keeps the main-process
 * connection across that move, so the view instance being torn down must not disconnect it: the
 * side losing the instance registers a handover and the instance consumes it in its destroy path.
 */
const handoverTabIds = new Set();
const layoutHandovers = new Map();

export function findTab(id) {
  return store.tabs.find((tab) => tab.id === id);
}

export function markSessionHandover(tabId) {
  handoverTabIds.add(tabId);
}

export function markLayoutHandover(tabId) {
  const marker = {};
  layoutHandovers.set(tabId, marker);
  // 布局修改和视图卸载在本轮完成，未卸载的视图不能把标记带到下次重连。
  globalThis.queueMicrotask(() => nextTick(() => {
    if (layoutHandovers.get(tabId) === marker) layoutHandovers.delete(tabId);
  }));
}

export function takeSessionHandover(tabId) {
  const layout = layoutHandovers.delete(tabId);
  return handoverTabIds.delete(tabId) || layout;
}

export function isDetachable(tab) {
  const protocol = tab && getProtocol(tab.kind);
  return !!(protocol && protocol.component);
}
