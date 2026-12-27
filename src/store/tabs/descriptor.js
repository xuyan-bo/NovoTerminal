import { store } from '@/src/store/state';

/**
 * SSH keeps one tab id per instance so the same asset can have several sessions; the other
 * embedded protocols keep their historical stable id, which is what makes a repeat connect
 * activate the existing tab instead of opening a second one. The instance number comes from the
 * id so two tabs of the same asset can never render the same title.
 */
function sessionTabInstance(methodId, assetId) {
  const base = `${methodId}-${assetId}-${methodId}`;
  if (methodId !== 'ssh') return { id: base, seq: 1 };
  let seq = 1;
  let id = base;
  while (store.tabs.some((tab) => tab.id === id)) {
    seq += 1;
    id = `${base}-${seq}`;
  }
  return { id, seq };
}

export function buildSessionTab(asset, method, protocol) {
  const assetName = asset.name || asset.host || asset.id;
  const { id, seq } = sessionTabInstance(method.id, asset.id);
  const label = `${protocol.label} · ${assetName}`;
  return {
    id,
    title: seq > 1 ? `${label} (${seq})` : label,
    closable: true,
    icon: protocol.icon,
    kind: method.id,
    assetId: asset.id,
    temporary: !!asset.temporary,
    methodId: method.id,
    host: asset.host || '',
    port: method.port || protocol.defaultPort,
    assetName,
    connState: 'idle',
    /** 不在看这个页签时收到了输出：状态点转蓝提示有变动，切回来即清除 */
    activity: false,
    detached: false,
    liveSessionId: null,
  };
}
