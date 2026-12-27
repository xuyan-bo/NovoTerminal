import { computed, nextTick } from 'vue';
import { getProtocol } from '@/src/protocols';
import { store } from '@/src/store/state';

/**
 * A session tab can live either in the tab bar or in its own window. SSH keeps the main-process
 * connection across that move, so the view instance being torn down must not disconnect it: the
 * side losing the instance registers a handover and the instance consumes it in its destroy path.
 */
const handoverTabIds = new Set();
const layoutHandovers = new Map();
const tabsById = computed(() => new Map(store.tabs.map((tab) => [tab.id, tab])));
let layoutCleanupQueued = false;

export function findTab(id) {
  return tabsById.value.get(id);
}

export function markSessionHandover(tabId) {
  handoverTabIds.add(tabId);
}

export function markLayoutHandover(tabId) {
  layoutHandovers.set(tabId, {});
  if (layoutCleanupQueued) return;
  layoutCleanupQueued = true;
  // 布局修改和视图卸载在本轮完成，未卸载的视图不能把标记带到下次重连。
  globalThis.queueMicrotask(() => {
    layoutCleanupQueued = false;
    const batch = new Map(layoutHandovers);
    nextTick(() => {
      for (const [id, marker] of batch) {
        if (layoutHandovers.get(id) === marker) layoutHandovers.delete(id);
      }
    });
  });
}

export function takeSessionHandover(tabId) {
  const layout = layoutHandovers.delete(tabId);
  return handoverTabIds.delete(tabId) || layout;
}

export function isDetachable(tab) {
  const protocol = tab && getProtocol(tab.kind);
  return !!(protocol && protocol.component);
}
