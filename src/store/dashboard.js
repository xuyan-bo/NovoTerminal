import { reactive } from 'vue';
import { api, unwrap } from '@/src/api';
import { normalizeDashboard } from '@/src/lib/dashGrid.js';

/* ---- 首页可编辑仪表盘 ----
 * 布局与 SSH 监控组件的资产选择存在 settings.homeDashboard，随设置一起备份还原。
 * 布局是 12 列网格的 { id, x, y, w, h }（旧版 span/height 由 normalizeLayout 迁移），
 * cfg 只放资产 id，凭证由主进程按资产库解析，渲染侧不接触。 */
export const dashboard = reactive({
  layout: [],
  cfg: { monitor: [] },
  /** 监控采样间隔（秒） */
  monitorIntervalSec: 4,
  /** 卡片轮播自动翻页间隔（秒） */
  carouselSec: 20,
});

export function loadDashboard(settings) {
  const n = normalizeDashboard(settings && settings.homeDashboard);
  dashboard.layout = n.layout;
  dashboard.cfg = n.cfg;
  dashboard.monitorIntervalSec = n.monitorIntervalSec;
  dashboard.carouselSec = n.carouselSec;
}

export async function saveDashboard(config = dashboard) {
  unwrap(await api.updateSettings({
    homeDashboard: {
      layout: config.layout.map(({ id, x, y, w, h }) => ({ id, x, y, w, h })),
      cfg: { monitor: config.cfg.monitor.slice() },
      monitorIntervalSec: config.monitorIntervalSec,
      carouselSec: config.carouselSec,
    },
  }));
}
