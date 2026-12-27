import { api, unwrap } from '@/src/api';
import { getProtocol } from '@/src/protocols';
import { findTab, markSessionHandover, isDetachable } from '@/src/store/tabs/handover';
import { store } from '@/src/store/state';
import { reconcileLayout, placeDroppedTab, removeTabFromLayout, layoutMainRegion, layoutRegionOfTab, layoutSplitTab, placeTabAfterAnchor } from '@/src/store/tabs/layout';
import { pendingCopies, clearPendingCopy, hostedGroupId } from '@/src/store/tabs/host';
import { findAsset, enabledMethods } from '@/src/store/assets/catalog';
import { buildSessionTab } from '@/src/store/tabs/descriptor';

/**
 * Insertion slot recorded when a detached tab is dropped on a region bar in the main window. The
 * merge broadcast that re-hosts the session consumes it once, so a cancelled drag leaves nothing
 * behind. regionId 让收回的页签落进拖放时瞄准的那个区域，而不是总回主栏。
 */
let dockTarget = null;

export function setDockTarget(tabId, beforeId, regionId, zone = 'center') {
  dockTarget = { tabId, beforeId, regionId: regionId || '', zone };
}

/**
 * 独立窗口接收外来页签的落点：快照回推把新页签先放进主栏，这里记下拖放瞄准的区域与位置，
 * 下一帧快照消费一次把它挪过去；拖放取消（主进程拒绝）时由调用方清除。
 */
let pendingRegionDrop = null;

export function setPendingRegionDrop(tabId, regionId, beforeId, zone = 'center') {
  pendingRegionDrop = { tabId, regionId: regionId || '', beforeId: beforeId || null, zone };
}

/**
 * Apply the authoritative detached state broadcast by the main process. A detached session leaves
 * the tab bar entirely, so the active tab has to move to a visible neighbour, and merging back is
 * what brings it into focus again.
 */
export function applyDetached(tabId, detached) {
  const tab = findTab(tabId);
  if (!tab || tab.detached === detached) return;
  if (detached && (tab.kind === 'ssh' || tab.kind === 'telnet') && tab.liveSessionId) markSessionHandover(tabId);
  tab.detached = detached;
  if (!detached) {
    store.workspaceMode = 'traditional';
    store.activeTab = tabId;
    if (dockTarget && dockTarget.tabId === tabId) {
      const drop = dockTarget;
      dockTarget = null;
      if (drop.zone === 'center') moveTab(tabId, drop.beforeId);
      reconcileLayout();
      placeDroppedTab(drop);
    } else {
      reconcileLayout();
    }
    return;
  }
  // 拆出后立即从布局树摘除：区域空了就地收拢，停放副本不再占任何区域。
  removeTabFromLayout(tabId);
}

/** 跨窗口搬运只带这几个字段，视图重建够用即可，不把整个页签对象灌进 IPC。 */
export function tabPayload(tab) {
  if (!tab) return null;
  return {
    id: tab.id,
    kind: tab.kind,
    title: tab.title || '',
    icon: tab.icon || '',
    assetId: tab.assetId || '',
    temporary: !!tab.temporary,
    methodId: tab.methodId || tab.kind,
    host: tab.host || '',
    port: tab.port === undefined || tab.port === null ? '' : String(tab.port),
    connState: tab.connState || 'idle',
    liveSessionId: tab.liveSessionId || null,
  };
}

/**
 * 主进程发来的组快照就是本窗口的页签真相。已经在本窗口承载的页签保留本地实时状态：
 * 快照里那份要等一次回灌才会更新，直接覆盖会让小圆点倒退，也会把刚拿到的 liveSessionId 冲掉。
 * 新来的那一条（复制或拖进来）成为当前页签，和浏览器一致；原来的活动页签被搬走才退回第一枚。
 */
export function applyGroupTabs(tabs) {
  const previous = new Map(store.tabs.map((tab) => [tab.id, tab]));
  const list = (Array.isArray(tabs) ? tabs : []).map((tab) => {
    const held = previous.get(tab.id);
    return Object.assign(held || {}, {
      ...tab,
      closable: true,
      detached: false,
      port: tab.port === '' ? undefined : tab.port,
      connState: held ? held.connState : tab.connState || 'idle',
      activity: held ? !!held.activity : false,
      liveSessionId: held ? held.liveSessionId || null : tab.liveSessionId || null,
    });
  });
  const incomingIds = new Set(list.map((tab) => tab.id));
  for (const id of Object.keys(store.tabRefreshKeys)) {
    if (!incomingIds.has(id)) delete store.tabRefreshKeys[id];
  }
  store.tabs = list;
  const added = list.filter((tab) => !previous.has(tab.id));
  if (added.length === 1 && previous.has(store.activeTab)) store.activeTab = added[0].id;
  else if (!list.some((tab) => tab.id === store.activeTab)) store.activeTab = '';
  const drop = pendingRegionDrop;
  reconcileLayout();
  if (!store.activeTab) store.activeTab = layoutMainRegion()?.active || '';
  if (drop && added.some((tab) => tab.id === drop.tabId) && store.layout) {
    pendingRegionDrop = null;
    placeDroppedTab(drop);
  }
  for (const { id, copyRequestId } of added) {
    const anchor = pendingCopies.get(copyRequestId);
    if (!anchor) continue;
    clearPendingCopy(copyRequestId);
    const region = layoutRegionOfTab(anchor.tabId);
    if (!region) continue;
    if (anchor.zone) layoutSplitTab(id, region, anchor.zone);
    else placeTabAfterAnchor(id, anchor.tabId);
  }
}

export function reportTabState(tabId) {
  if (!hostedGroupId || !api.sessionTabState) return;
  const tab = findTab(tabId);
  if (!tab) return;
  api.sessionTabState({ tabId, connState: tab.connState, liveSessionId: tab.liveSessionId || null }).catch(() => {});
}

/** 组内顺序只有主进程记着才在下一次搬入时不跑偏；只由本模块的 moveTab 触发。 */
function reportGroupOrder() {
  if (!hostedGroupId || !api.sessionGroupOrder) return;
  api.sessionGroupOrder({ tabIds: store.tabs.map((tab) => tab.id) }).catch(() => {});
}

export function reportActiveTab(tabId) {
  if (!hostedGroupId || !api.sessionTabActive || !tabId) return;
  api.sessionTabActive({ tabId }).catch(() => {});
}

/** 独立窗口里的"复制会话"：本窗口只提请求，页签由主窗口代建后再交回来；源页签记为落位锚点。 */
export async function copySessionToGroup(tabId, zone) {
  const requestId = crypto.randomUUID();
  const timer = setTimeout(() => clearPendingCopy(requestId), 30000);
  pendingCopies.set(requestId, { tabId, zone, timer });
  try {
    unwrap(await api.sessionTabCopy({ tabId, requestId }));
  } catch (e) {
    clearPendingCopy(requestId);
    throw e;
  }
}

/**
 * 主窗口替某个独立窗口建一条会话页签。页签 id 只能在这里分配（本窗口看得见全部页签，含停放的那些），
 * 但连接必须交给最终宿主发起：建好就立刻标成停放，本窗口既不显示它也不挂载视图，
 * 那个窗口拿到的是一条「连接中」的新页签，与在主窗口里点复制的动作完全一致。
 */
export async function openCopyForGroup(source, groupId, copyRequestId) {
  const gid = String(groupId || '');
  if (!gid) return;
  const hit = findAsset(source && source.assetId);
  if (!hit) return;
  const method = enabledMethods(hit.asset).find((m) => m.id === (source.methodId || source.kind));
  if (!method) return;
  const protocol = getProtocol(method.id);
  if (!protocol || !protocol.component) return;
  const tab = buildSessionTab(hit.asset, method, protocol);
  tab.detached = true;
  store.tabs.push(tab);
  try {
    const result = unwrap(await api.sessionDetach({ tab: tabPayload(tab), fromDrag: false, groupId: gid, copyRequestId }));
    if (!result?.ok || result.cancelled) throw new Error('Session copy was not handed off');
  } catch (e) {
    // 交不出去就当场撤销这条代建页签：它没连过任何东西，留着只会是一条谁都看不见的记录。
    const i = store.tabs.findIndex((t) => t.id === tab.id);
    if (i >= 0) store.tabs.splice(i, 1);
    if (api.logWrite) {
      api
        .logWrite({
          level: 'warn',
          source: 'session',
          message: 'copy session handoff failed',
          meta: { tabId: tab.id, groupId: gid, message: e.message },
        })
        .catch(() => {});
    }
  }
}

/** 页签归哪个窗口由主进程定；这里只发请求，本窗口的落位靠回推的组快照。 */
export async function detachTab(tabId, fromDrag, fromSurface = false) {
  const tab = findTab(tabId);
  if (!tab || !isDetachable(tab) || tab.detached) return;
  unwrap(
    await api.sessionDetach({
      tab: tabPayload(tab),
      fromDrag: !!fromDrag,
      fromSurface,
    })
  );
}

/** 丢到主窗口页签栏＝收回；丢到另一个独立窗口页签栏＝换宿主，beforeTabId 只对新宿主有意义。 */
export async function moveTabToWindow(tabId, beforeTabId, toHost) {
  const drop = toHost ? dockTarget : pendingRegionDrop;
  let moved = false;
  try {
    const result = unwrap(await api.sessionTabMove({
      tabId,
      beforeTabId: beforeTabId === null || beforeTabId === undefined ? null : String(beforeTabId),
      to: toHost ? 'host' : 'self',
    }));
    moved = !!result?.ok && !result.same;
  } finally {
    if (!moved && drop?.tabId === tabId) {
      if (toHost && dockTarget === drop) dockTarget = null;
      if (!toHost && pendingRegionDrop === drop) pendingRegionDrop = null;
    }
  }
}

/**
 * The detached window is closed, so the session it hosted ended with it and the tab that was only
 * parked there has nothing left to show.
 */
export function dropDetachedTab(tabId) {
  const i = store.tabs.findIndex((tab) => tab.id === tabId);
  if (i < 0) return;
  const [tab] = store.tabs.splice(i, 1);
  delete store.tabRefreshKeys[tabId];
  // A window closed before it took the connection over leaves that session owned here with no view.
  if (tab.detached && (tab.kind === 'ssh' || tab.kind === 'telnet') && tab.liveSessionId && api.sshDisconnect) {
    api.sshDisconnect(tab.liveSessionId).catch(() => {});
  }
  if (store.activeTab === tabId) removeTabFromLayout(tabId);
}

/** 连接状态只存在于当前宿主窗口，回灌给主窗口的副本，否则收回后小圆点与关闭确认都是旧的。 */
export function applyTabState(payload) {
  if (!payload || !payload.tabId) return;
  const tab = findTab(payload.tabId);
  if (!tab || !tab.detached) return;
  tab.connState = payload.connState || 'idle';
  if (payload.liveSessionId !== undefined) tab.liveSessionId = payload.liveSessionId || null;
}

export function moveTab(id, beforeId) {
  const from = store.tabs.findIndex((tab) => tab.id === id);
  const before = beforeId === null ? store.tabs.length : store.tabs.findIndex((tab) => tab.id === beforeId);
  if (from < 0 || !store.tabs[from].closable || before < 0 || id === beforeId) return;
  // 主窗口首页恒在最前；独立窗口的第一条会话可以移到最前。
  const floor = store.tabs[0] && store.tabs[0].id === 'home' ? 1 : 0;
  const to = Math.max(floor, before > from ? before - 1 : before);
  if (from === to) return;
  const tabs = store.tabs.slice();
  const [tab] = tabs.splice(from, 1);
  tabs.splice(to, 0, tab);
  store.tabs = tabs;
  reportGroupOrder();
}
