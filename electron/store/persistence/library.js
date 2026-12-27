const path = require('path');
const { AI_DEFAULTS } = require('@/electron/ai/aiSettings');
const { legacyTerminalTheme, LOG_TOTAL_DEFAULT_MB } = require('@/electron/store/settings');
const { normalizeCredential, normalizeAssets } = require('@/electron/store/records');

/** 系统自带编辑器的默认值：只有主进程知道真实平台与 SystemRoot，渲染端拿不到。 */
function defaultFileEditor() {
  if (process.platform === 'win32') {
    return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe');
  }
  if (process.platform === 'darwin') return '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit';
  return 'xdg-open';
}

function defaultData() {
  return {
    version: 3,
    groups: [],
    credentials: [],
    recent: [],
    settings: {
      theme: 'system',
      lang: 'zh',
      dataPath: '',
      zoom: 100,
      font: 'default',
      closeAction: 'ask', // 'ask' = 每次询问, 'minimize' = 直接最小化, 'quit' = 直接退出
      autoUpdateCheck: true,
      // SFTP「编辑文件」调用的程序；清空即视为无可用编辑器，不再回落到系统默认
      fileEditor: defaultFileEditor(),
      // 用户勾选「忽略此版本」后记住的发行版标签；同版本不再提示更新
      skippedUpdateVersion: '',
      autoLaunch: false,
      // 外观：背景预设、主题色、背景图片文件名、应用内不透明度
      bgPreset: '',
      bgCustom: '',
      accentColor: '',
      accentCustom: '',
      bgImage: '',
      fontSize: 'normal',
      uiOpacity: 1,
      // 终端配色全局统一：内置方案 id 或 custom + 自定义配色
      terminalTheme: { id: 'xshell', custom: null },
      logTotalMb: LOG_TOTAL_DEFAULT_MB,
      // 网络代理：默认跟随系统，与升级前的 Chromium 默认行为一致
      network: { proxyMode: 'system', proxyUrl: '', proxyBypass: '' },
      // AI 助手配置：结构与取值范围由 electron/ai/aiSettings.js 收敛，这里只给持久化默认值
      ai: { ...AI_DEFAULTS, services: [], defaultRef: null },
    },
  };
}

/** 解析出的记录按默认值补齐，settings 单独合并，避免缺字段时 snapshot 直接崩 */
function mergeParsed(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('asset store content is not an object'), { code: 'STORE_FORMAT' });
  }
  let migrated = false;
  const data = Object.assign(defaultData(), parsed);
  data.settings = Object.assign(defaultData().settings, parsed.settings || {});
  // 手改过的凭证段可能缺项/带脏值，一律按表单同一套边界收敛
  data.credentials = (Array.isArray(parsed.credentials) ? parsed.credentials : [])
    .filter((c) => c && typeof c === 'object' && c.id)
    .map((c) => normalizeCredential(c, c));
  (Array.isArray(data.groups) ? data.groups : []).forEach((g) => normalizeAssets(g && g.nodes));
  // 老库的终端配色还挂在资产上：只在设置里完全没有 terminalTheme 时迁移一次，
  // 之后用户在设置页选任何方案都会把它落盘，不会反复覆盖
  const rawSettings = parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {};
  if (!('terminalTheme' in rawSettings)) {
    const legacy = legacyTerminalTheme(data.groups);
    if (legacy) {
      data.settings.terminalTheme = legacy;
      migrated = true;
    }
  }
  return { data, migrated };
}

module.exports = { defaultData, mergeParsed };
