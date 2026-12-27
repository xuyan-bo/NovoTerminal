import { reactive } from 'vue';

export const store = reactive({
  aiLibraryRevision: 0,
  snapshot: { groups: [], credentials: [], recent: [], settings: { theme: 'system', lang: 'zh', dataPath: '', zoom: 100, font: 'default' } },
  activeTab: 'home',
  workspaceMode: 'traditional',
  tabs: [
    { id: 'home', title: '首页', closable: false, icon: 'HomeFilled', titleKey: 'nav.home' },
  ],
  activeAssetId: null,
  activeGroupId: null,
  settingsDialog: false,
  /** 资产树侧栏是否收起；由侧栏按钮和快捷键共同控制 */
  treeHidden: false,
  credentialDialog: false,
  /** 更新检查结果包含展示标签 latest 和用于下载、安装的版本号 version。 */
  update: null,
  updateDialog: false,
  /** 当前发行版的下载与安装状态。 */
  updateJob: updateJob(),
  /** 备份弹窗模式：'' 关闭，'export' 导出，'import' 导入 */
  backupDialog: '',
  restoredSettingsRevision: 0,
  logDialog: false,
  assetDialog: { visible: false, editId: null, gid: null, cloneId: null, viewId: null },
  groupDialog: { visible: false, editId: null },
  methodAdvancedDialog: {
    visible: false,
    methodId: null,
    methodName: '',
    advanced: {},
    context: null,
  },
  methodAdvancedResult: null,
  /** 方式级凭证子表单：与高级设置同一套「草稿进、结果出」的嵌套弹窗约定 */
  methodAuthDialog: {
    visible: false,
    methodId: '',
    methodName: '',
    auth: null,
    main: { mode: 'none', kind: '' },
    authKinds: [],
    context: null,
  },
  methodAuthResult: null,
  localeTick: 0,
  /** 跟随系统主题被 OS 翻转时由 App.vue 递增；只改 DOM 类不会惊动任何渲染依赖 */
  themeTick: 0,
  tabRefreshKeys: {},
  /**
   * AI 助手的多机作用范围：对话宿主页签的 tab.id -> 目标资产 id 列表（不含宿主自己的资产）。
   * 键用 tab.id（与页签同寿命，重连换 SSH 会话 id 不受影响）；目标是资产维度——
   * 面板为每个资产静默建立后台 SSH 通道（不建页签），见 aiSessions。不持久化。
   */
  aiTargets: {},
  /**
   * AI 后台 SSH 通道登记：资产 id -> { sessionId, state: 'connecting'|'ready'|'error' }。
   * 会话与终端共用 SshSessionManager（execTarget 直接可用）但不挂页签；状态由 ssh:state
   * 广播驱动 chips 的状态点。宿主页签关闭或目标被移除时按引用计数断开释放。
   */
  aiSessions: {},
  /** 分屏布局树（主窗口与独立窗口共用同一模型）：split 节点带方向比例，叶子区域持有一组页签 */
  layout: null,
  /** 布局根与各区域格的实测视口矩形：标题栏把各区域页签条对齐到各自的列 */
  paneLayout: null,
});

/**
 * 页签拖拽的窗口内共享状态：起手（TabBar）、落点（TabBar 或 PaneLayout 的区域）与 dragend
 * 可能在不同组件实例上发生，必须共用同一份才不会丢。
 */
export const tabDrag = reactive({
  tabId: '',
  handled: false,
  detachable: false,
  prepared: false,
  title: '',
  show: false,
  left: 0,
  top: 0,
});

export function updateJob(version = '', state = 'idle') {
  return { state, percent: 0, transferred: 0, total: 0, version, file: '', message: '' };
}
