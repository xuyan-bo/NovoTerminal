import { api, unwrap } from '@/src/api';
import { t } from '@/src/i18n';
import { resolveAdvanced } from '@/src/constants';
import { getProtocol } from '@/src/protocols';
import { store } from '@/src/store/state';
import { findAsset } from '@/src/store/assets/catalog';
import { buildSessionTab } from '@/src/store/tabs/descriptor';
import { reconcileLayout } from '@/src/store/tabs/layout';
import { openTab } from '@/src/store/tabs/lifecycle';
import { refresh } from '@/src/store/sync';

export {
  store,
  tabDrag,
} from '@/src/store/state';
export {
  hostedInGroup,
  setHostedGroup,
} from '@/src/store/tabs/host';
export {
  dashboard,
  loadDashboard,
  saveDashboard,
} from '@/src/store/dashboard';
export {
  retainWorkspaceTargetTransport,
  setAiTargets,
  aiTargetRefCount,
  setAiSession,
  dropAiSession,
  releaseAiTarget,
  releaseAiTargets,
  releaseAllWorkspaceTargets,
  sshAssets,
} from '@/src/store/sessions/workspaceTargets';
export {
  onStoreChanged,
  refresh,
} from '@/src/store/sync';
export {
  checkForUpdates,
  ignoreUpdateVersion,
  bindUpdateEvents,
  downloadUpdate,
  installUpdate,
} from '@/src/store/updates';
export {
  openTab,
  isLiveTab,
  closeTab,
  refreshSessionTab,
  activateTab,
  focusSessionTab,
  duplicateSessionTab,
} from '@/src/store/tabs/lifecycle';
export {
  markSessionHandover,
  takeSessionHandover,
} from '@/src/store/tabs/handover';
export {
  setDockTarget,
  clearDockTarget,
  setPendingRegionDrop,
  clearPendingRegionDrop,
  applyDetached,
  tabPayload,
  applyGroupTabs,
  reportTabState,
  reportActiveTab,
  copySessionToGroup,
  openCopyForGroup,
  detachTab,
  moveTabToWindow,
  dropDetachedTab,
  applyTabState,
  moveTab,
} from '@/src/store/tabs/docking';
export {
  reconcileLayout,
  reportRegionOrder,
  layoutMainRegionId,
  layoutSetSplitRatio,
  layoutMoveTab,
  layoutSplitTab,
  layoutRegionOfTab,
  layoutRegionTabs,
  layoutUnsplit,
} from '@/src/store/tabs/layout';
export {
  createGroup,
  updateGroup,
  reorderGroups,
  reorderAsset,
  deleteGroup,
  createAsset,
  updateAsset,
  deleteAsset,
  findAsset,
  monitoredAssets,
  enabledMethods,
  assetDisplayUser,
  removeRecent,
} from '@/src/store/assets/catalog';
export {
  createCredential,
  updateCredential,
  deleteCredential,
  reorderCredential,
} from '@/src/store/assets/credentials';
export {
  connectionErrorMessage,
} from '@/src/store/sessions/errors';

export function openMethodAdvanced({ methodId, methodName, advanced, context }) {
  store.methodAdvancedResult = null;
  store.methodAdvancedDialog = {
    visible: true,
    methodId,
    methodName: methodName || methodId,
    advanced: advanced || {},
    context: context || null,
  };
}

/** main 带 mode 与 kind：私钥型主凭证对只吃口令的方式不可用，子弹窗据此置灰选项 */
export function openMethodAuth({ methodId, methodName, auth, main, authKinds, context }) {
  store.methodAuthResult = null;
  store.methodAuthDialog = {
    visible: true,
    methodId,
    methodName: methodName || methodId,
    auth: auth || null,
    main: main || { mode: 'none', kind: '' },
    authKinds: authKinds || ['password'],
    context: context || null,
  };
}

export function openAssetDetail(asset) {
  store.activeAssetId = asset.id;
  store.activeGroupId = (findAsset(asset.id) || {}).group?.id || null;
  store.assetDialog = { visible: true, editId: null, gid: null, cloneId: null, viewId: asset.id };
}

export async function connectAsset(asset, method) {
  const protocol = getProtocol(method.id);
  if (!protocol) {
    throw Object.assign(new Error(t('msg.notImpl', { name: method.nameKey ? t(method.nameKey) : method.id })), {
      code: 'NOT_IMPLEMENTED',
    });
  }
  // RDP 引擎分流：IronRDP-WASM 用内嵌会话；external 用外部客户端（mstsc）流程
  const _rdpEngine = resolveAdvanced('rdp', method.advanced || {}).engine;
  // 注意：协议对象并无 id 字段，须用 method.id 判断是否为 RDP
  const useEmbedded =
    !!protocol.component && (method.id !== 'rdp' || _rdpEngine === 'ironrdp');
  if (useEmbedded) {
    // SSH 每次连接都开一条新页签；其余内嵌协议每个资产只有一条，id 稳定所以能命中已有页签。
    const tab = buildSessionTab(asset, method, protocol);
    // 页签在独立窗口里时本窗口这份只是停放副本：抬到最前，重连由那个窗口的视图自己做。
    const parked = store.tabs.find((t) => t.id === tab.id && t.detached);
    if (parked && unwrap(await api.sessionFocusTab({ tabId: tab.id })).ok) return;
    openTab(tab);
    return;
  }
  // SFTP 不占页签栏：单实例控制面板窗口，重复打开只是在面板里追加或激活对应会话页签
  if (method.id === 'sftp') {
    unwrap(await api.sftpOpenWindow({ assetId: asset.id }));
    return;
  }
  unwrap(await api.sessionConnect({ assetId: asset.id, methodId: method.id }));
  refresh().catch(() => {});
}

/** Opens another SSH session tab for the asset; the sessions in other tabs are untouched.
 *  anchorTabId：页签右键"复制会话"时传源页签，新页签落进它所在区域紧跟其后；不传则落主栏。 */
export function openSshSession(asset, method, anchorTabId) {
  const protocol = getProtocol(method.id);
  if (!protocol || !protocol.component) return;
  openTab(buildSessionTab(asset, method, protocol), anchorTabId);
}

export { api, unwrap };

// 主窗口启动时先把首页放进主栏，独立窗口随后被 setHostedGroup 清掉重建。
reconcileLayout();
