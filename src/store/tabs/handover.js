import { getProtocol } from '@/src/protocols';
import { store } from '@/src/store/state';

/**
 * A session tab can live either in the tab bar or in its own window. SSH keeps the main-process
 * connection across that move, so the view instance being torn down must not disconnect it: the
 * side losing the instance registers a handover and the instance consumes it in its destroy path.
 */
const handoverTabIds = new Set();

export function findTab(id) {
  return store.tabs.find((tab) => tab.id === id);
}

export function markSessionHandover(tabId) {
  handoverTabIds.add(tabId);
}

export function takeSessionHandover(tabId) {
  if (!handoverTabIds.has(tabId)) return false;
  handoverTabIds.delete(tabId);
  return true;
}

export function isDetachable(tab) {
  const protocol = tab && getProtocol(tab.kind);
  return !!(protocol && protocol.component);
}
