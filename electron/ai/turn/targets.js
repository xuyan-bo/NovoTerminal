const { normalizeTargetAssets } = require('@/electron/ai/sessions/sessionStore');
const { aiError } = require('@/electron/ai/turn/messages');

function resolveTargets({ sessionId, req, savedWorkspace, workspace, ssh, store, log, limit }) {
  const target = workspace ? null : ssh.execTarget(sessionId);
  if (!target && !workspace) throw aiError('AI_SESSION_GONE', 'SSH 会话未连接');
  const hostLabel = target ? target.host : 'workspace';
  // 多机目标：渲染端把当前会话的作用范围（其余 SSH 会话 id）随提问一起递进来。
  // 主机不可用（未就绪/已断开）就跳过并记日志，不带病执行；上限 limit 防上下文被逐台输出撑爆。
  const extraIds = Array.isArray(req.targets)
    ? [...new Set(req.targets.filter((id) => typeof id === 'string'
        && /^ssh-[a-zA-Z0-9-]{1,100}$/.test(id) && id !== sessionId))].slice(0, limit)
    : [];
  // 主机名旁边要给用户看资产名（命令卡标签、审批卡）：构造 hosts 时就带上
  const assetNameOf = (t) => {
    if (!t.assetId || !store.findAsset) return '';
    const hit = store.findAsset(t.assetId);
    return hit && hit.asset ? String(hit.asset.name || '') : '';
  };
  const hosts = target ? [{ sessionId, host: hostLabel, assetName: assetNameOf(target), target }] : [];
  const listedAssets = normalizeTargetAssets(req.targetAssets)?.filter((asset) => asset.assetId !== target?.assetId) || [];
  const workspaceScope = savedWorkspace?.targetAssets || (workspace && listedAssets.length ? listedAssets : null);
  const canControl = (assetId) => {
    const asset = store.findAsset?.(assetId)?.asset;
    return asset?.aiAccess === 'allow' && Boolean(asset.methods?.ssh);
  };
  // 已限定的资产全部被撤销权限时，空范围仍是限定范围。
  const allowedWorkspaceScope = workspaceScope?.filter((asset) => canControl(asset.assetId)) ?? null;
  for (const sid of extraIds) {
    const t = ssh.execTarget(sid);
    if (!t) {
      log && log.warn('ai', 'ai target skipped: not ready', { sessionId, target: sid });
      continue;
    }
    if (workspace && !canControl(t.assetId)) continue;
    if (allowedWorkspaceScope && !allowedWorkspaceScope.some((asset) => asset.assetId === t.assetId)) continue;
    hosts.push({ sessionId: sid, host: t.host, assetName: assetNameOf(t), target: t });
  }
  if (hosts.length > 1) {
    log && log.info('ai', 'ai multi-target turn', { sessionId, host: hostLabel, targets: hosts.map((h) => h.host) });
  }
  return { target, hostLabel, hosts, listedAssets, workspaceScope, allowedWorkspaceScope };
}

module.exports = { resolveTargets };
