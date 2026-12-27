import { toRaw } from 'vue';
import { api } from '@/src/api';
import { layoutLeaves, findRegion, regionOfTab, collectRegionTabs, pruneLayout } from '@/src/lib/tabLayout';
import { findTab, markLayoutHandover } from '@/src/store/tabs/handover';
import { store } from '@/src/store/state';
import { hostedGroupId } from '@/src/store/tabs/host';

/* ---- 分屏布局 ----
 * 树在每个宿主窗口的渲染进程里维护（主窗口与独立窗口同一套模型，不做持久化）：
 * split 节点带方向与比例，叶子区域持有一组页签和它的活动页签。
 * 独立窗口的页签成员与顺序仍由主进程组快照决定；主窗口以 store.tabs 里未拆出的页签为准。
 * reconcileLayout 负责双向对齐：消失（关闭/拆出）的摘除收拢，新来的按 store.tabs 顺序
 * 插进主栏——没有已落位的邻居时排在主栏末尾，首页恒在主栏首位。 */

let regionSeq = 0;

function newRegion(tabs, active) {
  regionSeq += 1;
  return { type: 'group', id: 'r' + regionSeq, tabs: tabs.slice(), active: active || tabs[0] || null };
}

/** 固定页签不能被拖走或拆出。 */
function isFixedTab(tabId) {
  const tab = findTab(tabId);
  return !!tab && !tab.closable;
}

export function layoutMainRegion() {
  return regionOfTab(store.layout, 'home') || layoutLeaves(store.layout)[0];
}

/** 区域间搬动会重建 ssh/telnet 视图：先登记交接，卸载侧不断开主进程连接，重挂载时按 tail 回放画面。 */
function handoverIfLive(tabId) {
  const tab = findTab(tabId);
  if (tab && (tab.kind === 'ssh' || tab.kind === 'telnet') && tab.liveSessionId) markLayoutHandover(tabId);
}

/**
 * 结构性布局变化（分屏翻转叶子为 split、prune 收拢 subtree、快照对齐）会重建受影响子树里的
 * 全部视图，不只是被拖的那一枚：把所有活会话的字符终端统一登记交接，否则同区域的其它页签
 * 卸载时会 disconnectNow 把连接断掉（实测表现为"第一个页签断开"）。重复登记无害——
 * 交接标志只让卸载侧改走 releaseHost，真正的关闭仍由 closeTab 显式断开。
 */
function handoverAllLive() {
  if (!store.layout) return;
  for (const g of layoutLeaves(store.layout)) {
    for (const id of g.tabs) handoverIfLive(id);
  }
}

/** 从区域摘除页签并回退活动项：取被摘位置上的下一枚（否则上一枚），而不是总回首页——
 * 否则把第二条会话拆出去时，左边剩下的第一条会话会被首页顶掉；空区域由 pruneLayout 收拢。 */
function removeRegionTab(g, tabId) {
  const index = g.tabs.indexOf(tabId);
  g.tabs.splice(index, 1);
  if (g.active === tabId) g.active = g.tabs[index] || g.tabs[index - 1] || null;
  if (!g.tabs.length) store.layout = pruneLayout(store.layout);
}

export function removeTabFromLayout(tabId) {
  const g = regionOfTab(store.layout, tabId);
  if (g?.tabs.length === 1) handoverAllLive();
  if (g) removeRegionTab(g, tabId);
  if (store.activeTab === tabId) {
    store.activeTab = g?.active || layoutMainRegion()?.active || store.tabs.find((tab) => !tab.detached)?.id || '';
  }
}

export function reconcileLayout() {
  const ids = store.tabs.filter((tab) => !tab.detached).map((tab) => tab.id);
  if (!ids.length) {
    store.layout = null;
    return;
  }
  if (!store.layout) {
    store.layout = newRegion(ids, ids.includes(store.activeTab) ? store.activeTab : ids[0]);
    return;
  }
  const alive = new Set(ids);
  const leaves = layoutLeaves(store.layout);
  const prune = leaves.some((g) => !g.tabs.some((id) => alive.has(id)));
  if (prune) handoverAllLive();
  for (const g of leaves) {
    const kept = g.tabs.filter((id) => alive.has(id));
    if (kept.length !== g.tabs.length) g.tabs = kept;
    if (!g.tabs.includes(g.active)) g.active = g.tabs[0] || null;
  }
  if (prune) store.layout = pruneLayout(store.layout);
  if (!store.layout) {
    store.layout = newRegion(ids, alive.has(store.activeTab) ? store.activeTab : ids[0]);
    return;
  }
  const placed = collectRegionTabs(store.layout);
  if (placed.size === ids.length) return;
  const main = layoutMainRegion();
  const mainIds = new Set(main.tabs);
  const first = [];
  const last = [];
  const after = new Map();
  let insert = last;
  ids.forEach((id, i) => {
    if (mainIds.has(id)) {
      insert = [];
      after.set(id, insert);
    } else if (!placed.has(id)) {
      // 一批新页签共用最近的主栏锚点，保留既有页签在栏内的顺序。
      if (i === 0) insert = first;
      insert.push(id);
      if (store.activeTab === id) main.active = id;
    }
  });
  main.tabs = first.concat(main.tabs.flatMap((id) => [id, ...(after.get(id) || [])]), last);
}

/** 把页签插到锚点所在区域、紧跟锚点之后；锚点不在布局里（如停放副本）时不动。 */
export function placeTabAfterAnchor(tabId, anchorId) {
  const g = store.layout && regionOfTab(store.layout, anchorId);
  if (!g) return;
  layoutMoveTab(tabId, g.id, g.tabs[g.tabs.indexOf(anchorId) + 1] || null);
}

/** 每个区域持有的页签数组按区域栏内顺序；独立窗口同步给主进程，下一次搬入的 beforeTabId 落位才不跑偏。 */
export function reportRegionOrder() {
  if (!hostedGroupId || !api.sessionGroupOrder) return;
  const ids = [];
  (function walk(node) {
    if (!node) return;
    if (node.type === 'group') ids.push(...node.tabs);
    else {
      walk(node.a);
      walk(node.b);
    }
  })(store.layout);
  api.sessionGroupOrder({ tabIds: ids }).catch(() => {});
}

/** 首页所在区域为主栏；无首页的独立窗口取第一个区域。 */
export function layoutMainRegionId() {
  return layoutMainRegion()?.id || '';
}

export function layoutSetSplitRatio(node, ratio) {
  if (!Number.isFinite(ratio)) return false;
  const target = toRaw(node);
  const pending = [store.layout];
  while (pending.length) {
    const split = pending.pop();
    if (split?.type !== 'split') continue;
    if (toRaw(split) === target) {
      split.ratio = Math.max(0.15, Math.min(0.85, ratio));
      return true;
    }
    pending.push(split.a, split.b);
  }
  return false;
}

export function placeDroppedTab({ tabId, regionId, beforeId, zone }) {
  if (!store.layout) return;
  const target = findRegion(store.layout, regionId) || layoutMainRegion();
  if (!target) return;
  if (zone !== 'center' && target.tabs.some((id) => id !== tabId)) layoutSplitTab(tabId, target.id, zone);
  else layoutMoveTab(tabId, target.id, beforeId);
}

/** 栏内落位或跨区移入；beforeTabId 为空表示放到末尾。 */
export function layoutMoveTab(tabId, toRegionId, beforeTabId) {
  if (!store.layout) return;
  if (isFixedTab(tabId)) return;
  const from = regionOfTab(store.layout, tabId);
  const target = findRegion(store.layout, toRegionId);
  if (!target) return;
  if (from === target && beforeTabId === tabId) return;
  if (from && from.id !== toRegionId) {
    if (from.tabs.length === 1) handoverAllLive();
    else handoverIfLive(tabId);
    removeRegionTab(from, tabId);
  }
  const to = findRegion(store.layout, toRegionId);
  if (!to) return;
  const i = to.tabs.indexOf(tabId);
  if (i >= 0) to.tabs.splice(i, 1);
  let at = beforeTabId ? to.tabs.indexOf(beforeTabId) : to.tabs.length;
  if (at < 0) at = to.tabs.length;
  to.tabs.splice(at, 0, tabId);
  to.active = tabId;
  store.activeTab = tabId;
}

/** 四边落点：目标区域按方向对半分，被拖页签住进新区域。 */
export function layoutSplitTab(tabId, regionId, zone) {
  if (!store.layout) return;
  if (isFixedTab(tabId)) return;
  const target = findRegion(store.layout, regionId);
  if (!target) return;
  const from = regionOfTab(store.layout, tabId);
  if (from && from.id === regionId && from.tabs.length === 1) return;
  handoverAllLive();
  if (from) {
    removeRegionTab(from, tabId);
  }
  const ng = newRegion([tabId], tabId);
  const dir = zone === 'left' || zone === 'right' ? 'row' : 'col';
  const first = zone === 'left' || zone === 'top';
  const piece = { type: 'split', dir, ratio: 0.5, a: first ? ng : target, b: first ? target : ng };
  const repl = (node) => {
    if (node.type === 'group' && node.id === regionId) return piece;
    if (node.type === 'split') {
      node.a = repl(node.a);
      node.b = repl(node.b);
    }
    return node;
  };
  store.layout = repl(store.layout);
  store.activeTab = tabId;
}

/** 页签所在的分屏区域 id；不在布局里（未落位/已停放）返回空串。 */
export function layoutRegionOfTab(tabId) {
  const g = store.layout && regionOfTab(store.layout, tabId);
  return g ? g.id : '';
}

/** 同区域内页签顺序：快捷键的「上/下一个页签」在栏内循环，不在布局里时退回全局页签顺序。 */
export function layoutRegionTabs(tabId) {
  const g = store.layout && regionOfTab(store.layout, tabId);
  return g ? g.tabs.slice() : store.tabs.filter((tab) => !tab.detached).map((tab) => tab.id);
}

/**
 * 取消分屏：其它区域的页签按栏内顺序并回主栏，空区域由 pruneLayout 收拢。
 * 只改布局不动连接，所以先登记交接，重建视图时按 tail 回放。
 */
export function layoutUnsplit() {
  if (!store.layout) return;
  const leaves = layoutLeaves(store.layout);
  const main = layoutMainRegion();
  if (!main || leaves.length < 2) return;
  handoverAllLive();
  const moving = [];
  leaves.filter((g) => g.id !== main.id).forEach((g) => {
    g.tabs.forEach((id) => moving.push(id));
    g.tabs = [];
  });
  main.tabs.push(...moving);
  store.layout = pruneLayout(store.layout);
  if (main.tabs.includes(store.activeTab)) main.active = store.activeTab;
  else store.activeTab = main.active || main.tabs[0] || '';
}
