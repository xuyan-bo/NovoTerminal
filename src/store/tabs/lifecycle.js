import { api } from '@/src/api';
import { getProtocol } from '@/src/protocols';
import { regionOfTab } from '@/src/lib/tabLayout';
import { store } from '@/src/store/state';
import { reconcileLayout, placeTabAfterAnchor, removeTabFromLayout } from '@/src/store/tabs/layout';
import { releaseAiTargets } from '@/src/store/sessions/workspaceTargets';
import { hostedGroupId, hostedInGroup } from '@/src/store/tabs/host';
import { findTab } from '@/src/store/tabs/handover';
import { findAsset, enabledMethods } from '@/src/store/assets/catalog';
import { buildSessionTab } from '@/src/store/tabs/descriptor';

export function openTab(tab, anchorTabId) {
  store.workspaceMode = 'traditional';
  const found = store.tabs.find((t) => t.id === tab.id);
  if (found) {
    focusSessionTab(found.id);
    return;
  }
  store.tabs.push(tab);
  store.activeTab = tab.id;
  // 新页签默认进主栏，与「右键资产新建连接落主栏」的约定一致；
  // 带锚点（页签右键"复制会话"）时改落锚点所在区域、紧跟锚点之后。
  reconcileLayout();
  if (anchorTabId) placeTabAfterAnchor(tab.id, anchorTabId);
}

export function isLiveTab(tab) {
  return tab.connState === 'connecting' || tab.connState === 'ready';
}

export function closeTab(id, expectedTab) {
  const i = store.tabs.findIndex((t) => t.id === id);
  if (i < 0 || !store.tabs[i].closable) return;
  const tab = store.tabs[i];
  if (expectedTab && (tab !== expectedTab || tab.detached)) return;
  // 宿主页签关闭：它的 AI 多机目标范围一并撤销，引用归零的后台通道断开。
  if (store.aiTargets[id]) releaseAiTargets(id);
  // Close ends the session now, in the same click; waiting for the view to be destroyed would keep
  // a connection that no longer has any tab running.
  if ((tab.kind === 'ssh' || tab.kind === 'telnet') && tab.liveSessionId && api.sshDisconnect) {
    api.sshDisconnect(tab.liveSessionId).catch(() => {});
    tab.liveSessionId = null;
  }
  store.tabs.splice(i, 1);
  delete store.tabRefreshKeys[id];
  // 分屏布局同步摘除：区域空了就地收拢，视图立刻卸载而不是等下一帧快照。
  removeTabFromLayout(id);
  // 独立窗口里的页签归主进程记账：主窗口那份副本要靠这条广播一起消失。
  if (hostedGroupId && api.sessionTabClose) api.sessionTabClose({ tabId: id }).catch(() => {});
  // 主窗口自己关页签时要清掉主进程按 tabId 记账的搬运描述符与监控偏好，独立窗口那份由上面的广播顺带清理。
  if (!hostedGroupId && api.sessionTabForget) api.sessionTabForget({ tabId: id }).catch(() => {});
}

export function refreshSessionTab(id) {
  const tab = findTab(id);
  if (!tab || tab.detached || !getProtocol(tab.kind)?.component) return;
  tab.liveSessionId = null;
  store.tabRefreshKeys[id] = (store.tabRefreshKeys[id] || 0) + 1;
}

/**
 * 激活页签并切到它所在的分屏区域：顶栏点击与快捷键共用，只切视图不重建连接。
 */
export function activateTab(tabId) {
  const tab = findTab(tabId);
  if (!tab) return;
  store.activeTab = tabId;
  tab.activity = false;
  if (store.layout) {
    const g = regionOfTab(store.layout, tabId);
    if (g) g.active = tabId;
  }
}

/**
 * 再次连接命中已有页签时复用而不是新开：激活它，断开或失败的连接靠重建视图重新握手，
 * 与页签右键「刷新」走同一条路径。连接中或已连上只激活，不打断正在跑的会话。
 */
export function focusSessionTab(tabId) {
  const tab = findTab(tabId);
  if (!tab) return;
  store.workspaceMode = 'traditional';
  activateTab(tabId);
  if (tab.connState === 'connecting' || tab.connState === 'ready') return;
  refreshSessionTab(tabId);
}

export function duplicateSessionTab(tabId) {
  const tab = findTab(tabId);
  if (hostedInGroup() || !tab?.assetId || tab.kind !== 'ssh' || tab.detached) return '';
  const hit = findAsset(tab.assetId);
  if (!hit) return '';
  const method = enabledMethods(hit.asset).find((m) => m.id === (tab.methodId || tab.kind));
  if (!method) return '';
  const protocol = getProtocol(method.id);
  if (!protocol || !protocol.component || method.id === 'sftp') return '';
  const next = buildSessionTab(hit.asset, method, protocol);
  openTab(next, tabId);
  return next.id;
}
