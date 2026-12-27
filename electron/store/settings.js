const { normalize: normalizeAi } = require('@/electron/ai/aiSettings');
const { normalizeNetwork } = require('@/electron/proxy');

const LOG_TOTAL_DEFAULT_MB = 20;
const LOG_TOTAL_MIN_MB = 10;
const LOG_TOTAL_MAX_MB = 200;

/**
 * 快捷键绑定只收「动作 id → 组合键数组」这种形状：动作 id 与合法性由渲染端定义，
 * 主进程只做边界收敛（键名格式、条数上限），避免配置文件被写坏后渲染端拿到一团脏数据。
 * 设置保存与备份还原共用这一份，别在两处各写一遍。
 */
function sanitizeShortcuts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let count = 0;
  for (const [id, value] of Object.entries(raw)) {
    if (count >= 80) break;
    if (!/^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+){1,2}$/.test(id)) continue;
    if (!Array.isArray(value)) continue;
    const keys = value
      .slice(0, 12)
      .map((combo) => String(combo == null ? '' : combo).trim().slice(0, 40))
      .filter(Boolean);
    if (!keys.length) continue;
    out[id] = keys;
    count += 1;
  }
  return out;
}

/** 从十六进制色值里取规范化小写形式，非法值一律回空串（渲染端据此回落预设色） */
function cleanHexColor(v) {
  const s = String(v == null ? '' : v).trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(s)) {
    return ('#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3]).toLowerCase();
  }
  return '';
}

/** 自定义配色的颜色项逐个校验：非法色值回落到默认，ANSI 不满 16 项就留空（渲染端回落默认色板） */
function sanitizeCustomColors(c) {
  const ansi = Array.isArray(c.ansi) ? c.ansi.slice(0, 16).map(cleanHexColor) : [];
  return {
    background: cleanHexColor(c.background) || '#000000',
    foreground: cleanHexColor(c.foreground) || '#c0c0c0',
    cursor: cleanHexColor(c.cursor) || '#ffffff',
    ansi: ansi.length === 16 ? ansi : [],
  };
}

/** 终端配色：内置 id 或 custom + 一份颜色对象，颜色值逐项校验，坏值直接丢弃 */
function sanitizeTerminalTheme(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const id = String(src.id || '').trim().slice(0, 40) || 'xshell';
  const c = src.custom && typeof src.custom === 'object' ? src.custom : null;
  // 自定义配色要跟着设置一起留着：选中内置方案时也不能丢，
  // 否则保存一次再点「编辑自定义配色」就只剩当前内置方案的值了
  const custom = c ? sanitizeCustomColors(c) : null;
  // 选了自定义却没有可用配色：回落内置默认，避免终端应用一份空配色
  if (id === 'custom' && !custom) return { id: 'xshell', custom: null };
  return { id, custom };
}

/** 设置项取值集合；字体 id 不在这里收敛，可选项由渲染端 UI_FONTS 定义 */
const SETTING_THEMES = ['dark', 'light', 'system'];
const SETTING_CLOSE_ACTIONS = ['ask', 'minimize', 'quit'];
const SETTING_FONT_SIZES = ['normal', 'large', 'bold'];

function clampedLogTotalMb(v) {
  return Math.min(LOG_TOTAL_MAX_MB, Math.max(LOG_TOTAL_MIN_MB, Math.floor(Number(v)) || LOG_TOTAL_DEFAULT_MB));
}

function clampedZoom(v) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(200, Math.max(50, n)) : 100;
}

/** 透明度夹到 0~1；0 是合法值（完全透明），不能用 `|| 1` 兜底 */
function cleanOpacity(v) {
  const n = Number(v);
  return Math.min(1, Math.max(0, Number.isFinite(n) ? n : 1));
}

/**
 * 设置写入的统一边界：设置页保存与备份还原共用，外部文件不能绕过校验直接落库。
 * 只收敛传入的字段；dataPath 要走目录搬迁，fileEditor 要校验可执行文件，都由调用方另行处理。
 */
function cleanSettings(raw) {
  const clean = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  if ('ai' in clean) clean.ai = normalizeAi(clean.ai);
  if ('logTotalMb' in clean) clean.logTotalMb = clampedLogTotalMb(clean.logTotalMb);
  if ('zoom' in clean) clean.zoom = clampedZoom(clean.zoom);
  if ('theme' in clean && !SETTING_THEMES.includes(clean.theme)) clean.theme = 'system';
  if ('lang' in clean) clean.lang = clean.lang === 'en' ? 'en' : 'zh';
  if ('closeAction' in clean && !SETTING_CLOSE_ACTIONS.includes(clean.closeAction)) clean.closeAction = 'ask';
  // 网络代理：模式与地址由 electron/proxy.js 收敛，主进程只调它的 applyProxy 生效
  if ('network' in clean) clean.network = normalizeNetwork(clean.network);
  if ('autoUpdateCheck' in clean) clean.autoUpdateCheck = !!clean.autoUpdateCheck;
  if ('autoLaunch' in clean) clean.autoLaunch = !!clean.autoLaunch;
  if ('bgPreset' in clean) clean.bgPreset = String(clean.bgPreset || '').trim().slice(0, 40);
  if ('bgCustom' in clean) clean.bgCustom = cleanHexColor(clean.bgCustom);
  if ('fontSize' in clean) clean.fontSize = SETTING_FONT_SIZES.includes(clean.fontSize) ? clean.fontSize : 'normal';
  if ('accentColor' in clean) clean.accentColor = cleanHexColor(clean.accentColor);
  if ('accentCustom' in clean) clean.accentCustom = cleanHexColor(clean.accentCustom);
  if ('bgImage' in clean) clean.bgImage = String(clean.bgImage || '').trim().slice(0, 120);
  if ('uiOpacity' in clean) clean.uiOpacity = cleanOpacity(clean.uiOpacity);
  if ('terminalTheme' in clean) clean.terminalTheme = sanitizeTerminalTheme(clean.terminalTheme);
  if ('skippedUpdateVersion' in clean) clean.skippedUpdateVersion = String(clean.skippedUpdateVersion || '').trim().slice(0, 60);
  if ('shortcuts' in clean) clean.shortcuts = sanitizeShortcuts(clean.shortcuts);
  return clean;
}

/** 老库的终端配色默认值：与这里一致就说明用户没改过，不必迁移 */
const LEGACY_TERMINAL_COLORS = { background: '#000000', foreground: '#c0c0c0', cursor: '#ffffff' };

/**
 * v1.0.0 的终端配色是资产级（asset.methods.ssh.advanced.colors），现在统一成全局 settings.terminalTheme，
 * 主进程已经不再读取资产级配色。老库第一次被新版本读到（settings 里还没有 terminalTheme）时，
 * 把第一条真正改过的配色提升成全局自定义方案，避免升级后所有终端回到出厂黑底。
 * 返回 null 表示没有可迁移的配色。
 */
function legacyTerminalTheme(groups) {
  for (const g of Array.isArray(groups) ? groups : []) {
    for (const node of (g && Array.isArray(g.nodes) ? g.nodes : [])) {
      const advanced = node && node.methods && node.methods.ssh && node.methods.ssh.advanced;
      const colors = advanced && advanced.colors;
      if (!colors || typeof colors !== 'object' || Array.isArray(colors)) continue;
      const custom = sanitizeCustomColors(colors);
      // 只比背景/前景/光标三项：ANSI 色板默认值在渲染端，主进程不再存第二份
      const changed = ['background', 'foreground', 'cursor'].some((k) => {
        const raw = cleanHexColor(colors[k]);
        return raw && raw !== LEGACY_TERMINAL_COLORS[k];
      });
      if (changed) return { id: 'custom', custom };
    }
  }
  return null;
}

module.exports = {
  cleanHexColor,
  sanitizeTerminalTheme,
  cleanSettings,
  clampedLogTotalMb,
  clampedZoom,
  cleanOpacity,
  SETTING_THEMES,
  SETTING_FONT_SIZES,
  legacyTerminalTheme, LOG_TOTAL_DEFAULT_MB,
};
