import { api } from '@/src/api';
import { store } from '@/src/store/state';

const workspaceTargetTransports = new Set();

export function retainWorkspaceTargetTransport(assetId) {
  workspaceTargetTransports.add(assetId);
}

/** 记录某条 AI 会话的多机目标范围：ids 为目标资产 id（不含宿主资产），面板保证已剔除。 */
export function setAiTargets(tabId, ids) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id))];
  if (!store.aiTargets[tabId] && !list.length) return;
  store.aiTargets[tabId] = list;
}

/** 某资产当前被多少条 AI 会话引用：引用归零才真正断开后台通道。 */
export function aiTargetRefCount(assetId) {
  let n = workspaceTargetTransports.has(assetId) ? 1 : 0;
  for (const ids of Object.values(store.aiTargets)) {
    if (Array.isArray(ids) && ids.includes(assetId)) n += 1;
  }
  return n;
}

/** 登记/更新 AI 后台通道的状态；sessionId 为空表示尚在连接或已失败。 */
export function setAiSession(assetId, sessionId, state) {
  if (!assetId) return;
  store.aiSessions[assetId] = { sessionId: sessionId || '', state: state || 'connecting' };
}

/** 断开并注销某资产的后台通道；窗口关闭时主进程会按 owner 兜底回收，这里主动断是为了及时。 */
export function dropAiSession(assetId) {
  const s = store.aiSessions[assetId];
  delete store.aiSessions[assetId];
  if (s && s.sessionId && api.sshDisconnect) api.sshDisconnect(s.sessionId).catch(() => {});
}

/** 移除一条 AI 会话的某个目标；没有别的会话再引用它才断开底层通道。 */
export function releaseAiTarget(hostTabId, assetId) {
  const list = store.aiTargets[hostTabId];
  if (!Array.isArray(list)) return;
  store.aiTargets[hostTabId] = list.filter((x) => x !== assetId);
  if (!store.aiTargets[hostTabId].length) delete store.aiTargets[hostTabId];
  if (aiTargetRefCount(assetId) === 0) dropAiSession(assetId);
}

/** 宿主页签关闭：整条目标范围撤销，引用归零的后台通道一并断开。 */
export function releaseAiTargets(hostTabId) {
  const list = store.aiTargets[hostTabId] || [];
  delete store.aiTargets[hostTabId];
  for (const assetId of list) {
    if (aiTargetRefCount(assetId) === 0) dropAiSession(assetId);
  }
}

/** AI 模式卸载时撤销全部会话隔离的目标范围。 */
export function releaseAllWorkspaceTargets() {
  const transports = [...workspaceTargetTransports];
  workspaceTargetTransports.clear();
  for (const key of Object.keys(store.aiTargets)) {
    if (key.startsWith('ws:')) releaseAiTargets(key);
  }
  for (const assetId of transports) {
    if (aiTargetRefCount(assetId) === 0) dropAiSession(assetId);
  }
}

/** AI 工作台的执行范围只含开启 AI 控制的 SSH 资产。 */
export function sshAssets() {
  const out = [];
  for (const g of store.snapshot.groups || []) {
    for (const n of g.nodes || []) {
      if (n.methods && n.methods.ssh && n.aiAccess === 'allow') {
        out.push({
          id: n.id,
          name: n.name || n.host || n.id,
          host: n.host || '',
          icon: n.icon || 'generic',
          gid: g.id,
          groupName: g.name || '',
        });
      }
    }
  }
  return out;
}
