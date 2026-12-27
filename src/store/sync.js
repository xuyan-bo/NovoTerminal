import { toRaw } from 'vue';
import { api, unwrap } from '@/src/api';
import { applySettings, i18n } from '@/src/i18n';
import { store } from '@/src/store/state';
import { dashboard, loadDashboard } from '@/src/store/dashboard';

let recentRevision = 0;
let refreshRevision = 0;
let appliedRefreshRevision = 0;
let refreshRevisionAtDashboardSave = 0;

export async function saveDashboard(config = dashboard) {
  const homeDashboard = {
    layout: config.layout.map(({ id, x, y, w, h }) => ({ id, x, y, w, h })),
    cfg: { monitor: config.cfg.monitor.slice() },
    monitorIntervalSec: config.monitorIntervalSec,
    carouselSec: config.carouselSec,
  };
  const settings = unwrap(await api.updateSettings({ homeDashboard }));
  const currentPath = store.snapshot.settings?.dataPath;
  if (currentPath && settings?.dataPath && currentPath !== settings.dataPath) return;
  refreshRevisionAtDashboardSave = refreshRevision;
  store.snapshot.settings = { ...store.snapshot.settings, homeDashboard: settings?.homeDashboard ?? homeDashboard };
  loadDashboard(store.snapshot.settings);
}

export function onStoreChanged(payload) {
  if (payload?.reason === 'recent' && Array.isArray(payload.recent)) {
    recentRevision++;
    store.snapshot.recent = payload.recent;
    return;
  }
  refresh().catch(() => {});
}

export async function refresh() {
  const request = ++refreshRevision;
  const recentAtRequest = recentRevision;
  // 主进程出错时返回的是 {__error}，不 unwrap 会把错误对象当成快照写进去，资产树静默变空
  const snap = unwrap(await api.getSnapshot());
  if (request < appliedRefreshRevision) return;
  appliedRefreshRevision = request;
  const groups = snap?.groups || [];
  if (snap && recentAtRequest !== recentRevision) {
    const assetIds = new Set(groups.flatMap((group) => group.nodes.map((asset) => asset.id)));
    snap.recent = store.snapshot.recent.filter((recent) => assetIds.has(recent.id));
  }
  if (request <= refreshRevisionAtDashboardSave && snap?.settings && snap.settings.dataPath === store.snapshot.settings?.dataPath) {
    snap.settings.homeDashboard = store.snapshot.settings.homeDashboard;
  }
  // groups 未变时沿用旧引用，避免侧边栏资产树整棵重建。
  if (snap && JSON.stringify(snap.groups) === JSON.stringify(toRaw(store.snapshot.groups))) {
    snap.groups = store.snapshot.groups;
  }
  store.snapshot = snap;
  const selectedGroup = store.activeAssetId && groups.find((group) => group.nodes.some((asset) => asset.id === store.activeAssetId));
  if (selectedGroup) {
    store.activeGroupId = selectedGroup.id;
  } else {
    store.activeAssetId = null;
    if (!groups.some((group) => group.id === store.activeGroupId)) store.activeGroupId = null;
  }
  const locale = i18n.locale;
  if (snap && snap.settings) applySettings(snap.settings);
  loadDashboard(snap && snap.settings);
  if (i18n.locale !== locale) store.localeTick++;
}
