/** 首页看板的组件目录：几何尺寸以网格为单位（12 列、行高见 dashGrid），组件实现由 HomeView 负责装配。
 *  放在 lib 里是为了让存储层（store)和视图层共用同一份默认尺寸与上下限，新增组件只改这一处。 */
export const DASH_WIDGETS = {
  monitor: {
    titleKey: 'home.w.monitor', descKey: 'home.w.monitorDesc', group: 'home.w.gMonitor', icon: 'Odometer',
    ssh: true, pausable: true, w: 12, h: 9, minW: 6, minH: 5, maxH: 16,
  },
  assets: {
    titleKey: 'home.w.assetsTitle', descKey: 'home.w.assetsDesc', group: 'home.w.gBase', icon: 'PieChart',
    w: 4, h: 7, minW: 3, minH: 5, maxH: 12,
  },
  recent: {
    titleKey: 'home.recent', descKey: 'home.w.recentDesc', group: 'home.w.gBase', icon: 'Clock',
    w: 4, h: 7, minW: 3, minH: 5, maxH: 12,
  },
  localinfo: {
    titleKey: 'home.w.local', descKey: 'home.w.localDesc', group: 'home.w.gMonitor', icon: 'Monitor', pausable: true,
    w: 4, h: 10, minW: 3, minH: 10, maxH: 16,
  },
  aiSummary: {
    titleKey: 'home.w.ai', descKey: 'home.w.aiDesc', group: 'home.w.gAi', icon: 'TrendCharts', pausable: true,
    w: 6, h: 7, minW: 4, minH: 5, maxH: 14,
  },
  audit: {
    titleKey: 'home.w.audit', descKey: 'home.w.auditDesc', group: 'home.w.gLog', icon: 'Memo', pausable: true,
    w: 6, h: 7, minW: 4, minH: 5, maxH: 14,
  },
};

/** 首次进入或清空后的默认排布：两排 5/7 分栏，监控整宽置于底部 */
export const DASH_DEFAULT_LAYOUT = [
  { id: 'assets', x: 0, y: 0, w: 5, h: 10 },
  { id: 'recent', x: 5, y: 0, w: 7, h: 10 },
  { id: 'localinfo', x: 0, y: 10, w: 5, h: 10 },
  { id: 'aiSummary', x: 5, y: 10, w: 7, h: 10 },
  { id: 'monitor', x: 0, y: 20, w: 12, h: 13 },
];

export const DASH_GROUP_ORDER = ['home.w.gBase', 'home.w.gMonitor', 'home.w.gAi', 'home.w.gLog'];
