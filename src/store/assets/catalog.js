import { api, unwrap } from '@/src/api';
import { getProtocol } from '@/src/protocols';
import { refresh } from '@/src/store/sync';
import { store } from '@/src/store/state';
import { dashboard } from '@/src/store/dashboard';

export async function createGroup(payload) {
  unwrap(await api.createGroup(payload));
  await refresh();
}

export async function updateGroup(gid, payload) {
  unwrap(await api.updateGroup(gid, payload));
  await refresh();
}

/** Move a folder in the tree: new parent `toGid` plus optional sibling anchor `beforeId`. */
export async function reorderGroups({ fromId, toGid, beforeId }) {
  unwrap(await api.reorderGroups({ fromId, toGid, beforeId }));
  await refresh();
}

/** Move an asset within the tree; beforeAssetId null means append to the end of toGid. */
export async function reorderAsset({ assetId, toGid, beforeAssetId }) {
  unwrap(await api.reorderAsset({ assetId, toGid, beforeAssetId }));
  await refresh();
}

export async function deleteGroup(gid) {
  unwrap(await api.deleteGroup(gid));
  await refresh();
}

export async function createAsset(gid, payload) {
  const res = unwrap(await api.createAsset(gid, payload));
  await refresh();
  return res.asset;
}

export async function updateAsset(aid, payload) {
  unwrap(await api.updateAsset(aid, payload));
  await refresh();
}

export async function deleteAsset(aid) {
  unwrap(await api.deleteAsset(aid));
  await refresh();
}

export function findAsset(aid) {
  for (const g of store.snapshot.groups || []) {
    const n = g.nodes.find((x) => x.id === aid);
    if (n) return { group: g, asset: n };
  }
  return null;
}

export function monitoredAssets() {
  return dashboard.cfg.monitor.map((id) => findAsset(id)?.asset).filter((asset) => asset?.methods?.ssh && asset.host?.trim());
}

/**
 * 资产已配置的访问方式，按用户添加的先后排列（方式不再由资产图标决定）。
 * 未登记的协议 id 直接忽略，不会被当成任何一种已知协议。
 */
export function enabledMethods(asset) {
  if (!asset || !asset.methods) return [];
  const out = [];
  for (const id of Object.keys(asset.methods)) {
    const protocol = getProtocol(id);
    const conf = asset.methods[id];
    if (!protocol || !conf) continue;
    out.push({
      id,
      nameKey: protocol.nameKey,
      descKey: protocol.descKey,
      defaultPort: protocol.defaultPort,
      port: conf.port || protocol.defaultPort,
      advanced: conf.advanced || null,
      auth: conf.auth || null,
    });
  }
  return out;
}

/**
 * 树上显示的登录名：用户名属于凭证，所以按主凭证的取法回查——手填取 auth.user，
 * 引用凭证取库里那条的 user；没配凭证时没有可显示的登录名。
 */
export function assetDisplayUser(asset, credentials) {
  const auth = asset && asset.auth;
  if (!auth) return '';
  if (auth.mode === 'inline') return auth.user || '';
  if (auth.mode !== 'credential') return '';
  const hit = credentials instanceof Map ? credentials.get(auth.credentialId) : (credentials || []).find((c) => c.id === auth.credentialId);
  return hit ? hit.user || '' : '';
}

export async function removeRecent(id, method) {
  unwrap(await api.removeRecent({ id, method }));
}
