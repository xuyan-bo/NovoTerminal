import { store } from '@/src/store/state';

/** 当前渲染进程是不是独立会话窗口（主窗口返回 false）。 */
export function hostedInGroup() {
  return !!hostedGroupId;
}

export const pendingCopies = new Map();

export function clearPendingCopy(requestId) {
  clearTimeout(pendingCopies.get(requestId)?.timer);
  pendingCopies.delete(requestId);
}

/**
 * 独立窗口也是页签宿主：主进程按组保存成员与顺序，窗口用下面这组动作读写自己那一份。
 * hostedGroupId 为空表示当前渲染进程是主窗口（它持有全量页签，拆出去的那些只是停在那儿）。
 */
export let hostedGroupId = '';

export function setHostedGroup(gid) {
  hostedGroupId = String(gid || '');
  for (const requestId of pendingCopies.keys()) clearPendingCopy(requestId);
  store.layout = null;
  if (!hostedGroupId) return;
  // 组快照到达前，本地那份（含主窗口的首页）必须先清空，否则独立窗口会先闪出一条"首页"页签。
  store.tabs = [];
  store.activeTab = '';
}
