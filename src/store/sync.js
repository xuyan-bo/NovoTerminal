import { toRaw } from 'vue';
import { api, unwrap } from '@/src/api';
import { applySettings } from '@/src/i18n';
import { store } from '@/src/store/state';
import { loadDashboard } from '@/src/store/dashboard';

let recentRevision = 0;
let refreshRevision = 0;
let appliedRefreshRevision = 0;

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
  if (snap && recentAtRequest !== recentRevision) snap.recent = store.snapshot.recent;
  // groups 未变时沿用旧引用，避免侧边栏资产树整棵重建。
  if (snap && JSON.stringify(snap.groups) === JSON.stringify(toRaw(store.snapshot.groups))) {
    snap.groups = store.snapshot.groups;
  }
  store.snapshot = snap;
  if (snap && snap.settings) applySettings(snap.settings);
  loadDashboard(snap && snap.settings);
  store.localeTick++;
}
