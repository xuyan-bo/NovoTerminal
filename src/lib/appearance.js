/**
 * 外观系统：把「背景预设 + 主题色 + 应用内不透明度 + 背景图片」折算成一组 CSS 变量。
 *
 * 变量仍然写回 :root，与 main.css 里的默认 token 同名，因此既有组件不用改样式；
 * 只是把「固定值」换成「设置驱动的内联变量」。深/浅两套文本色由 preset.mode 决定，
 * 背景色则由 preset 给出，这样新增配色只需要往表里加一行。
 */

import { ref } from 'vue';

/** 深/浅两套文本与强调色的兜底值，预设只负责背景系 */
const BASE_TEXT = {
  dark: { text: '#eceef1', text2: '#9aa3ae', text3: '#666f7b' },
  light: { text: '#171a1f', text2: '#5a6472', text3: '#8b94a1' },
};

/** 阴影刻度按明暗各一套：浅色靠「极浅投影」，深色靠深投影，卡片不再依赖外描边 */
const SHADOWS = {
  dark: {
    s1: '0 1px 2px rgba(0, 0, 0, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.05)',
    s2: '0 10px 28px rgba(0, 0, 0, 0.48)',
    s3: '0 32px 80px rgba(0, 0, 0, 0.62)',
    hl: 'rgba(255, 255, 255, 0.05)',
  },
  light: {
    s1: '0 1px 2px rgba(16, 24, 40, 0.06), inset 0 1px 0 rgba(255, 255, 255, 0.9)',
    s2: '0 10px 24px rgba(16, 24, 40, 0.1)',
    s3: '0 28px 64px rgba(16, 24, 40, 0.18)',
    hl: 'rgba(255, 255, 255, 0.9)',
  },
};

/**
 * 背景预设：id 持久化在设置里，名称按语言在这里给，不走 i18n 表（允许缺省回退中文）。
 * mode 决定文本色与「明亮/暗夜」归类。
 */
export const BG_PRESETS = [
  // 深色 9 套（配合「自定义」正好排满两行，每行 5 个）
  { id: 'night', zh: '深空', en: 'Deep Space', mode: 'dark', accent: '#5b8cff', bgApp: '#0a0b0d', bgPanel: '#131619', bgElevated: '#1a1e23', bgHover: '#22272e', border: '#23282f' },
  { id: 'ink', zh: '曜石', en: 'Obsidian', mode: 'dark', accent: '#6ea8fe', bgApp: '#0b0c0e', bgPanel: '#121316', bgElevated: '#191b1f', bgHover: '#202329', border: '#282c33' },
  { id: 'graphite', zh: '碳灰', en: 'Carbon', mode: 'dark', accent: '#9aa7b8', bgApp: '#14161a', bgPanel: '#1a1d22', bgElevated: '#21252b', bgHover: '#282d34', border: '#333941' },
  { id: 'navy', zh: '深海', en: 'Abyss', mode: 'dark', accent: '#4c9aff', bgApp: '#0c1622', bgPanel: '#111d2b', bgElevated: '#182636', bgHover: '#1f3044', border: '#2a4058' },
  { id: 'indigo', zh: '星河', en: 'Nebula', mode: 'dark', accent: '#7b8cf0', bgApp: '#121327', bgPanel: '#191b33', bgElevated: '#21243f', bgHover: '#292d4c', border: '#373c60' },
  { id: 'plum', zh: '桑葚', en: 'Mulberry', mode: 'dark', accent: '#b57bd6', bgApp: '#18111e', bgPanel: '#211826', bgElevated: '#2b1f31', bgHover: '#35273c', border: '#452f4d' },
  { id: 'teal', zh: '松林', en: 'Pine', mode: 'dark', accent: '#2fbfa0', bgApp: '#0d1a18', bgPanel: '#12221f', bgElevated: '#182d29', bgHover: '#1f3833', border: '#2a4a43' },
  { id: 'forest', zh: '苔原', en: 'Tundra', mode: 'dark', accent: '#5aa86a', bgApp: '#0f1811', bgPanel: '#141f16', bgElevated: '#1b2a1d', bgHover: '#223426', border: '#2f4533' },
  { id: 'scarlet', zh: '铁锈', en: 'Rust', mode: 'dark', accent: '#e06a6a', bgApp: '#1c1011', bgPanel: '#251416', bgElevated: '#30191c', bgHover: '#3b2024', border: '#4b2a2e' },

  // 浅色 9 套
  { id: 'bright', zh: '象牙', en: 'Ivory', mode: 'light', accent: '#3b6fe0', bgApp: '#f4f5f7', bgPanel: '#ffffff', bgElevated: '#f7f8fa', bgHover: '#eceff3', border: '#e3e7ed' },
  { id: 'snow', zh: '宣纸', en: 'Paper', mode: 'light', accent: '#3b6fe0', bgApp: '#f7f8fa', bgPanel: '#ffffff', bgElevated: '#f1f4f8', bgHover: '#e7ecf4', border: '#dde3ec' },
  { id: 'silver', zh: '雾霾', en: 'Haze', mode: 'light', accent: '#55637a', bgApp: '#f2f3f5', bgPanel: '#fbfbfc', bgElevated: '#eaecef', bgHover: '#e1e4e9', border: '#d6dae1' },
  { id: 'sky', zh: '冰川', en: 'Glacier', mode: 'light', accent: '#2f7fd1', bgApp: '#eaf2fc', bgPanel: '#f7fbff', bgElevated: '#dfeefa', bgHover: '#d2e5f8', border: '#c0d8f2' },
  { id: 'mint', zh: '薄荷', en: 'Mint', mode: 'light', accent: '#1f9b8e', bgApp: '#eaf8f4', bgPanel: '#f6fdfb', bgElevated: '#ddf2ec', bgHover: '#cfe9e2', border: '#bae0d6' },
  { id: 'emerald', zh: '嫩芽', en: 'Sprout', mode: 'light', accent: '#2f9e63', bgApp: '#edf8f1', bgPanel: '#f9fefa', bgElevated: '#e3f2e9', bgHover: '#d5e9dc', border: '#c2ddcb' },
  { id: 'gold', zh: '奶油', en: 'Cream', mode: 'light', accent: '#b4830f', bgApp: '#faf4e6', bgPanel: '#fffdf7', bgElevated: '#f8eed6', bgHover: '#f3e4c0', border: '#ecd9a6' },
  { id: 'rose', zh: '珊瑚', en: 'Coral', mode: 'light', accent: '#d94f6a', bgApp: '#fbeaee', bgPanel: '#fff7f9', bgElevated: '#f9dfe5', bgHover: '#f4ced8', border: '#eebdc8' },
  { id: 'violet', zh: '薰衣草', en: 'Lavender', mode: 'light', accent: '#7a5bd6', bgApp: '#f3eefc', bgPanel: '#faf7ff', bgElevated: '#ebe3fa', bgHover: '#dfd3f6', border: '#d0c0f0' },
];

/** 用户自定义背景色：由底色亮度推出面板/悬浮层/描边，深浅文本色跟着亮度走 */
export function buildCustomPreset(hex) {
  const base = normalizeHex(hex) || '#131619';
  const { r, g, b } = hexToRgb(base);
  const light = (0.299 * r + 0.587 * g + 0.114 * b) > 140;
  return {
    id: 'custom',
    zh: '自定义',
    en: 'Custom',
    mode: light ? 'light' : 'dark',
    accent: '#409eff',
    bgApp: base,
    bgPanel: light ? mixHex(base, '#ffffff', 0.55) : mixHex(base, '#ffffff', 0.06),
    bgElevated: light ? mixHex(base, '#ffffff', 0.32) : mixHex(base, '#ffffff', 0.12),
    bgHover: light ? mixHex(base, '#000000', 0.06) : mixHex(base, '#ffffff', 0.2),
    border: light ? mixHex(base, '#000000', 0.14) : mixHex(base, '#ffffff', 0.26),
  };
}

/**
 * 主题色候选：按明暗各给一套推荐色，与背景预设同构（名称同 BG_PRESETS 不走 i18n 表）。
 * 深色背景上要够亮才看得清，浅色背景上要够深才压得住，所以两套不是同一批色值。
 */
export const ACCENT_PRESETS = [
  { hex: '#3fb950', zh: '青绿', en: 'Green', mode: 'dark' },
  { hex: '#7f8fd6', zh: '雾蓝紫', en: 'Haze', mode: 'dark' },
  { hex: '#3b82f6', zh: '蔚蓝', en: 'Blue', mode: 'dark' },
  { hex: '#0ea5c4', zh: '湖青', en: 'Cyan', mode: 'dark' },
  { hex: '#f59e0b', zh: '琥珀', en: 'Amber', mode: 'dark' },
  { hex: '#ec4899', zh: '玫红', en: 'Rose', mode: 'dark' },
  { hex: '#ef4444', zh: '朱红', en: 'Red', mode: 'dark' },
  { hex: '#a8834f', zh: '沙棕', en: 'Sand', mode: 'dark' },

  { hex: '#2f9e44', zh: '青绿', en: 'Green', mode: 'light' },
  { hex: '#5b5bd6', zh: '靛蓝', en: 'Indigo', mode: 'light' },
  { hex: '#2563eb', zh: '蔚蓝', en: 'Blue', mode: 'light' },
  { hex: '#0e8fa8', zh: '湖青', en: 'Cyan', mode: 'light' },
  { hex: '#b45309', zh: '琥珀', en: 'Amber', mode: 'light' },
  { hex: '#db2777', zh: '玫红', en: 'Rose', mode: 'light' },
  { hex: '#dc2626', zh: '朱红', en: 'Red', mode: 'light' },
  { hex: '#8a6a3f', zh: '沙棕', en: 'Sand', mode: 'light' },
];

/** 自定义主题色的初值：不在推荐表里，选中后能与内置色明确区分 */
export const CUSTOM_ACCENT_DEFAULT = '#8b5cf6';

/**
 * 深浅切换时把已选的内置推荐色换成新明暗里的同槽位色值（两套推荐各 8 个、按顺序对应），
 * 否则旧色值不在新列表里会被误判成「自定义」，选中的色块跟着跳走。默认色与真正的自定义色原样保留。
 */
export function adaptAccentToMode(accentColor, light) {
  const raw = String(accentColor || '');
  const color = raw.trim().toLowerCase();
  if (!color) return '';
  const target = ACCENT_PRESETS.filter((p) => p.mode === (light ? 'light' : 'dark'));
  if (target.some((p) => p.hex === color)) return raw;
  const other = ACCENT_PRESETS.filter((p) => p.mode === (light ? 'dark' : 'light'));
  const i = other.findIndex((p) => p.hex === color);
  return i >= 0 && target[i] ? target[i].hex : raw;
}

export const UI_OPACITY_MIN = 0;

/** 界面字体档位：scale 只放大文字（布局与图标不变），weight 是正文字重 */
export const FONT_SCALES = {
  normal: { scale: 1, weight: 400 },
  large: { scale: 1.08, weight: 400 },
  // 加粗：字号与「较大」一致，只把字重提上去，避免文字过大撑破布局
  bold: { scale: 1.08, weight: 600 },
};

export function findBgPreset(id) {
  return BG_PRESETS.find((p) => p.id === id) || null;
}

/** 默认预设：深色走「深空」、浅色走「象牙」 */
export function defaultPresetId(light) {
  return light ? 'bright' : 'night';
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function normalizeHex(hex) {
  const s = String(hex || '').trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(s)) {
    return ('#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3]).toLowerCase();
  }
  return '';
}

export function hexToRgb(hex) {
  const s = normalizeHex(hex) || '#000000';
  return {
    r: parseInt(s.slice(1, 3), 16),
    g: parseInt(s.slice(3, 5), 16),
    b: parseInt(s.slice(5, 7), 16),
  };
}

export function hexToRgba(hex, alpha) {
  const { r, g, b } = hexToRgb(hex);
  const a = Math.round(clamp(alpha, 0, 1) * 1000) / 1000;
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

/** 两色线性混合，ratio 是 b 的占比（0 = a，1 = b） */
export function mixHex(a, b, ratio) {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  const r = Math.round(x.r + (y.r - x.r) * clamp(ratio, 0, 1));
  const g = Math.round(x.g + (y.g - x.g) * clamp(ratio, 0, 1));
  const bl = Math.round(x.b + (y.b - x.b) * clamp(ratio, 0, 1));
  return '#' + [r, g, bl].map((n) => n.toString(16).padStart(2, '0')).join('');
}

/** 系统是否偏好浅色；system 主题靠它决定实际明暗 */
export function systemPrefersLight() {
  return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
}

/**
 * 系统明暗的版本号：Electron 的 prefers-color-scheme 由主进程的 nativeTheme.themeSource 决定，
 * 从「深色」切到「跟随系统」要等主进程改完 themeSource 才翻转。只在切换那一刻读一次拿到的是旧值
 * （设置页的推荐列表会停在另一套明暗上），所以系统明暗必须是可监听的引用。
 */
export const systemThemeTick = ref(0);

/** 订阅系统明暗变化，返回取消函数；命中 system 主题时靠它把外观按新明暗重贴一遍 */
export function watchSystemTheme(onChange) {
  const mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)');
  if (!mq || (!mq.addEventListener && !mq.addListener)) return () => {};
  const handler = () => {
    systemThemeTick.value += 1;
    if (onChange) onChange(!!mq.matches);
  };
  if (mq.addEventListener) mq.addEventListener('change', handler);
  else mq.addListener(handler);
  return () => {
    if (mq.removeEventListener) mq.removeEventListener('change', handler);
    else if (mq.removeListener) mq.removeListener(handler);
  };
}

/** 纯地址形式：<el-image> 的 src 直接用它，CSS 里再包一层 url() */
export function backgroundImageSrc(name) {
  const file = String(name || '').trim();
  if (!file) return '';
  // 浏览器预览没有自定义协议，mock 桥直接回 data URL，这里原样使用
  if (file.startsWith('data:image/')) return file;
  return `novo-bg://local/${encodeURIComponent(file)}`;
}

/** 背景图片走自定义协议，避免把 base64 塞进设置文件与快照 */
export function backgroundImageUrl(name) {
  const src = backgroundImageSrc(name);
  return src ? `url("${src}")` : '';
}

/** 最近一次应用的外观设置：系统明暗翻转时按新明暗原地重贴，不用调用方再传一份 */
let lastApplied = null;

/** 系统明暗变化后重贴最近一次的外观：跟随系统与设置页未保存的预览都靠它回到正确的一套 */
export function reapplyAppearance() {
  if (lastApplied) applyAppearance(lastApplied);
}

/**
 * 应用外观。返回实际生效的 { light, preset, accent }，设置页预览与启动恢复共用这一条路径。
 * 不落盘、不广播，调用方负责决定是临时预览还是保存后生效。
 */
export function applyAppearance(settings) {
  const s = settings || {};
  lastApplied = s;
  const root = document.documentElement;
  const theme = s.theme === 'light' || s.theme === 'dark' ? s.theme : 'system';
  const light = theme === 'light' || (theme === 'system' && systemPrefersLight());

  root.classList.toggle('theme-light', light);
  const app = document.getElementById('app');
  if (app) app.classList.toggle('theme-light', light);

  let preset;
  if (s.bgPreset === 'custom') {
    // 自定义色自己决定明暗（文本色跟着底色亮度走），不参与下面的明暗一致性校验
    preset = buildCustomPreset(s.bgCustom);
  } else {
    preset = findBgPreset(s.bgPreset);
    // 预设的明暗必须与当前主题一致，否则浅色主题会套上一块深色面板
    if (!preset || preset.mode !== (light ? 'light' : 'dark')) {
      preset = findBgPreset(defaultPresetId(light)) || BG_PRESETS[0];
    }
  }

  const image = backgroundImageUrl(s.bgImage);
  // alpha 直接跟随滑块；上传背景图时设置页会把默认值收到 0.9，这里不要再压上限
  // 0 是合法值（完全透明），不能用 `|| 1` 兜底，否则滑块拖到 0 会被当成不透明
  const rawOpacity = Number(s.uiOpacity);
  const opacity = clamp(Number.isFinite(rawOpacity) ? rawOpacity : 1, UI_OPACITY_MIN, 1);
  const alpha = opacity;
  const accent = normalizeHex(s.accentColor) || preset.accent;
  const text = BASE_TEXT[preset.mode];

  root.style.setProperty('--bg-app', hexToRgba(preset.bgApp, alpha));
  root.style.setProperty('--bg-panel', hexToRgba(preset.bgPanel, alpha));
  root.style.setProperty('--bg-elevated', hexToRgba(preset.bgElevated, alpha));
  root.style.setProperty('--bg-hover', hexToRgba(preset.bgHover, alpha));
  // 凹陷区（输入框、终端外框）：比画布再退一档，深色向白、浅色向黑各混 3%
  root.style.setProperty('--bg-sunken', mixHex(preset.bgApp, preset.mode === 'light' ? '#000000' : '#ffffff', 0.03));
  // 浮层（弹窗、下拉、气泡）不跟随不透明度，始终用不透明底色，否则内容会透过弹窗看到主界面
  root.style.setProperty('--bg-app-solid', preset.bgApp);
  root.style.setProperty('--bg-panel-solid', preset.bgPanel);
  root.style.setProperty('--bg-elevated-solid', preset.bgElevated);
  root.style.setProperty('--border', preset.border);
  // 强描边：基础描边再往前景色方向走一档，只用在表格头、浮层外框这类需要硬边界的位置
  root.style.setProperty('--border-strong', mixHex(preset.border, preset.mode === 'light' ? '#000000' : '#ffffff', 0.1));
  root.style.setProperty('--text', text.text);
  root.style.setProperty('--text-2', text.text2);
  root.style.setProperty('--text-3', text.text3);
  root.style.setProperty('--accent', accent);
  root.style.setProperty('--accent-soft', hexToRgba(accent, preset.mode === 'light' ? 0.12 : 0.15));

  // 阴影与顶部高光按明暗整套切换：浅色靠极浅投影，深色靠深投影 + 1px 顶高光
  const shadow = SHADOWS[preset.mode] || SHADOWS.dark;
  root.style.setProperty('--shadow-1', shadow.s1);
  root.style.setProperty('--shadow-2', shadow.s2);
  root.style.setProperty('--shadow-3', shadow.s3);
  root.style.setProperty('--panel-highlight', shadow.hl);

  // Element Plus 的主色系是它自己的变量，不跟着 --accent 走，必须逐个映射
  root.style.setProperty('--el-color-primary', accent);
  root.style.setProperty('--el-color-primary-light-3', mixHex(preset.bgPanel, accent, 0.7));
  root.style.setProperty('--el-color-primary-light-5', mixHex(preset.bgPanel, accent, 0.5));
  root.style.setProperty('--el-color-primary-light-7', mixHex(preset.bgPanel, accent, 0.3));
  root.style.setProperty('--el-color-primary-light-8', mixHex(preset.bgPanel, accent, 0.2));
  root.style.setProperty('--el-color-primary-light-9', mixHex(preset.bgPanel, accent, 0.12));
  root.style.setProperty('--el-color-primary-dark-2', mixHex(accent, '#000000', 0.2));

  root.classList.toggle('has-bg-image', !!image);
  root.style.setProperty('--app-bg-image', image || 'none');

  // 字体档位：CSS 里所有 font-size 都写成 calc(Npx * var(--fs-scale))，字重走 --fs-weight
  const fs = FONT_SCALES[s.fontSize] || FONT_SCALES.normal;
  root.style.setProperty('--fs-scale', String(fs.scale));
  root.style.setProperty('--fs-weight', String(fs.weight));

  return { light, preset, accent };
}
