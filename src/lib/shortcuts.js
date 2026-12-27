/**
 * 可配置快捷键：定义、解析、冲突检测与全局分发。
 *
 * 分发用 window 上的捕获阶段监听，比任何视图自己的 keydown 都早：
 * xterm 的 attachCustomKeyEventHandler、RDP canvas 的 preventDefault、VNC 包装的
 * onkeyevent 都发生在目标/冒泡阶段，命中快捷键时这里 stopPropagation 掉，
 * 它们就收不到该按键，远端会话也不会被误输入。
 */
import { computed } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { t } from '@/src/i18n';
import { api } from '@/src/api';
import {
  store,
  closeTab,
  isLiveTab,
  hostedInGroup,
  copySessionToGroup,
  focusSessionTab,
  duplicateSessionTab,
  layoutSplitTab,
  layoutRegionOfTab,
  layoutRegionTabs,
  layoutUnsplit,
} from '@/src/store';

export const IS_MAC =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent || '');
const MOD = IS_MAC ? 'Cmd' : 'Ctrl';

/**
 * 动作定义：defaultKeys 是出厂绑定（Mod 在运行时换成 Ctrl/Cmd），
 * altKeys 是固定的备用键（只读），grid 表示一键位一串（切到第 N 个页签）。
 * 文案 key 由 i18n 承载：shortcuts.<动作 id> / shortcuts.group.<组 id> / shortcuts.scope.<组 id>。
 */
export const SHORTCUT_GROUPS = [
  {
    id: 'app',
    scope: 'global',
    items: [
      // 默认键位一律只用字母、数字、方向键：笔记本上不用找 + - , 这些符号键
      { id: 'app.settings', defaultKeys: ['Mod+Alt+S'] },
      { id: 'app.minimize', defaultKeys: ['Mod+Alt+M'] },
      { id: 'app.zoomIn', defaultKeys: ['Mod+Shift+Up'] },
      { id: 'app.zoomOut', defaultKeys: ['Mod+Shift+Down'] },
      { id: 'app.zoomReset', defaultKeys: ['Mod+Shift+O'] },
      // 不用 F11：它会被 Microsoft Teams 等应用的系统级热键抢走，页面根本收不到
      { id: 'app.maximize', defaultKeys: ['Mod+Shift+F'] },
      { id: 'app.toggleMode', defaultKeys: ['Mod+Shift+M'] },
      { id: 'sidebar.toggle', defaultKeys: ['Mod+B'] },
      { id: 'win.prev', defaultKeys: ['Mod+Alt+Left'] },
      { id: 'win.next', defaultKeys: ['Mod+Alt+Right'] },
    ],
  },
  {
    id: 'tab',
    scope: 'tab',
    items: [
      { id: 'tab.home', defaultKeys: ['Mod+T'] },
      { id: 'tab.close', defaultKeys: ['Mod+W'] },
      { id: 'tab.closeForce', defaultKeys: ['Mod+Shift+W'] },
      { id: 'tab.duplicate', defaultKeys: ['Mod+Shift+D'] },
      { id: 'tab.switchPrev', defaultKeys: ['Ctrl+Shift+Tab'] },
      { id: 'tab.switchNext', defaultKeys: ['Ctrl+Tab'] },
      {
        id: 'tab.switchTo',
        grid: true,
        // 前缀模式：只有修饰键可改，数字 1–9 固定，见 prefixMode 的处理
        prefixMode: true,
        defaultKeys: ['Mod+Shift+1', 'Mod+Shift+2', 'Mod+Shift+3', 'Mod+Shift+4', 'Mod+Shift+5', 'Mod+Shift+6', 'Mod+Shift+7', 'Mod+Shift+8', 'Mod+Shift+9'],
      },
    ],
  },
  {
    id: 'content',
    scope: 'content',
    items: [
      // 主键用终端用户最顺手的 Ctrl+C/V/A；复制在终端里无选区时会返回 false 放行，
      // shell 的 Ctrl+C 中断仍然有效
      { id: 'content.copy', defaultKeys: ['Mod+C'], altKeys: ['Ctrl+Insert'] },
      { id: 'content.paste', defaultKeys: ['Mod+V'], altKeys: ['Shift+Insert'] },
      { id: 'content.selectAll', defaultKeys: ['Mod+A'] },
      { id: 'content.clear', defaultKeys: ['Mod+Shift+K'] },
      { id: 'content.find', defaultKeys: ['Mod+F'] },
      { id: 'content.dismiss', defaultKeys: ['Esc'] },
    ],
  },
  {
    id: 'layout',
    scope: 'layout',
    items: [
      { id: 'layout.splitRight', defaultKeys: ['Alt+Shift+R'] },
      { id: 'layout.splitDown', defaultKeys: ['Alt+Shift+D'] },
      { id: 'layout.unsplit', defaultKeys: ['Mod+Alt+I'] },
    ],
  },
];

/** 扁平化的动作表：id → { item, scope }，altKeys 已按当前平台解析成 Ctrl/Cmd */
export const SHORTCUT_ITEMS = SHORTCUT_GROUPS.reduce((acc, group) => {
  group.items.forEach((item) => {
    acc.push({
      ...item,
      altKeys: (item.altKeys || []).map(resolveMod),
      scope: group.scope,
      group: group.id,
    });
  });
  return acc;
}, []);

function resolveMod(combo) {
  return String(combo || '').replace(/\bMod\b/g, MOD);
}

export function defaultBindings() {
  const out = {};
  SHORTCUT_ITEMS.forEach((item) => {
    out[item.id] = item.defaultKeys.map(resolveMod);
  });
  return out;
}

export const TAB_SLOT_COUNT = 9;

/** 「第 N 个页签」的绑定取公共修饰键前缀，例如 Ctrl+Shift */
export function prefixOfBindings(values) {
  const first = splitCombo(Array.isArray(values) ? values[0] : '');
  return first.slice(0, -1).join('+');
}

/** 前缀 + 固定数字 1–9 重建九个绑定；前缀为空返回空数组表示不合法 */
export function expandPrefix(prefix) {
  const base = String(prefix || '').trim();
  if (!base) return [];
  return Array.from({ length: TAB_SLOT_COUNT }, (_, i) => base + '+' + (i + 1));
}

/** 录制前缀时只关心修饰键，主键部分忽略 */
export function modifiersFromEvent(e) {
  const parts = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.metaKey) parts.push(IS_MAC ? 'Cmd' : 'Meta');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  return parts.join('+');
}

/**
 * 已保存的绑定合并到出厂默认上：数组长度不符、出现空项的记录整体沿用默认，
 * 避免手改配置文件留下「一半生效一半丢失」的状态。
 */
export function resolveBindings(saved) {
  const out = defaultBindings();
  if (!saved || typeof saved !== 'object') return out;
  SHORTCUT_ITEMS.forEach((item) => {
    const value = saved[item.id];
    if (!Array.isArray(value) || value.length !== item.defaultKeys.length) return;
    const cleaned = value.map((combo) => normalizeCombo(String(combo == null ? '' : combo).trim()));
    if (cleaned.some((combo) => !combo)) return;
    if (item.prefixMode) {
      // 前缀模式的数字是固定的，历史数据里若数字被改过，这里按顺序重新展开
      const expanded = expandPrefix(prefixOfBindings(cleaned));
      if (expanded.length) out[item.id] = expanded;
      return;
    }
    out[item.id] = cleaned;
  });
  return out;
}

const resolvedBindings = computed(() => {
  const settings = (store.snapshot && store.snapshot.settings) || {};
  return resolveBindings(settings.shortcuts);
});

export function currentBindings() {
  return resolvedBindings.value;
}

/* ---------------- 按键 → 组合键字符串 ---------------- */

const CODE_MAP = {
  Equal: '=', Minus: '-', Comma: ',', Period: '.', Slash: '/', Backslash: '\\',
  Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backquote: '`',
  Space: 'Space',
  // 方向键统一用 ASCII 名字：箭头字符和 'Up' 不是同一个字符串，混用会让默认绑定整条对不上
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  PageUp: 'PgUp', PageDown: 'PgDn', Home: 'Home', End: 'End',
  Escape: 'Esc', Enter: 'Enter', Tab: 'Tab', Backspace: 'Backspace',
  Delete: 'Delete', Insert: 'Insert', NumpadEnter: 'Enter', NumpadAdd: '+', NumpadSubtract: '-',
};

/** 老配置里可能存着箭头字符，读配置时统一改写成 ASCII 名字 */
const LEGACY_KEY_ALIASES = { '↑': 'Up', '↓': 'Down', '←': 'Left', '→': 'Right' };

function normalizeCombo(combo) {
  return String(combo || '')
    .split('+')
    .map((part) => LEGACY_KEY_ALIASES[part] || part)
    .join('+');
}

/** 单按修饰键不能成为快捷键，录制时要继续等真键。 */
const MODIFIER_KEYS = ['Control', 'Shift', 'Alt', 'Meta', 'CapsLock', 'Dead'];

export function keyNameOf(e) {
  const code = e.code || '';
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return 'Num' + code.slice(6);
  if (/^F\d{1,2}$/.test(code)) return code;
  if (CODE_MAP[code]) return CODE_MAP[code];
  if (e.key && e.key.length === 1) return e.key.toUpperCase();
  return '';
}

export function comboFromEvent(e) {
  if (!e || MODIFIER_KEYS.indexOf(e.key) >= 0) return '';
  const key = keyNameOf(e);
  if (!key) return '';
  const parts = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.metaKey) parts.push(IS_MAC ? 'Cmd' : 'Meta');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}

export function splitCombo(combo) {
  return String(combo || '').split('+').filter(Boolean);
}

/* ---------------- 冲突检测 ---------------- */

/**
 * 同一组合键只能落在一个动作上。全局组与任何组都会同时生效，算硬冲突；
 * 页签/内容/布局三组互斥（看焦点落哪），跨组重复只算提示。
 */
export function detectConflicts(bindings) {
  const entries = [];
  SHORTCUT_ITEMS.forEach((item) => {
    (bindings[item.id] || []).forEach((combo, slot) => {
      if (combo) entries.push({ itemId: item.id, combo, scope: item.scope, slot });
    });
    (item.altKeys || []).forEach((combo) => {
      if (combo) entries.push({ itemId: item.id, combo: resolveMod(combo), scope: item.scope, slot: -1, alt: true });
    });
  });

  const byCombo = new Map();
  entries.forEach((entry) => {
    const key = entry.combo.toLowerCase();
    if (!byCombo.has(key)) byCombo.set(key, []);
    byCombo.get(key).push(entry);
  });

  const byItem = new Map();
  let errors = 0;
  byCombo.forEach((list) => {
    if (list.length < 2) return;
    const hard = list.some((a, i) =>
      list.some((b, j) => i < j && (a.scope === 'global' || b.scope === 'global' || a.scope === b.scope))
    );
    list.forEach((entry) => {
      const others = list.filter((other) => other !== entry).map((other) => other.itemId);
      const bucket = byItem.get(entry.itemId) || { error: [], warn: [] };
      (hard ? bucket.error : bucket.warn).push({ combo: entry.combo, others });
      byItem.set(entry.itemId, bucket);
    });
    if (hard) errors += list.length;
  });
  return { byItem, errors };
}

function lookupAction(bindings, combo) {
  const key = combo.toLowerCase();
  for (const item of SHORTCUT_ITEMS) {
    const values = bindings[item.id] || [];
    for (let i = 0; i < values.length; i += 1) {
      if (String(values[i]).toLowerCase() === key) return { actionId: item.id, slot: i };
    }
    const alts = item.altKeys || [];
    for (let i = 0; i < alts.length; i += 1) {
      if (resolveMod(alts[i]).toLowerCase() === key) return { actionId: item.id, slot: -1 };
    }
  }
  return null;
}

/* ---------------- 内容操作目标 ---------------- */

/**
 * 内容类动作（复制/粘贴/全选/清屏/查找/上一条命令/关闭浮层）由当前聚焦的视图实现：
 * 终端负责终端语义，SFTP 不注册时这些动作原样放行，交给它自己的 handler。
 */
let contentTarget = null;

export function setContentTarget(target) {
  contentTarget = target || null;
}

export function clearContentTarget(target) {
  if (contentTarget === target) contentTarget = null;
}

function runContent(name) {
  const target = contentTarget;
  if (!target || typeof target[name] !== 'function') return false;
  return target[name]() !== false;
}

/* ---------------- 动作实现 ---------------- */

/** 浏览器预览没有 Electron 桥：窗口类与缩放能力都不可用 */
function hasBridge() {
  return typeof window !== 'undefined' && !!window.novoTerminal;
}

/** 动作在当前环境做不到时给出明确提示，避免「按了没反应」 */
function notifyUnavailable() {
  ElMessage.info(t('shortcuts.unavailable'));
}

function isEditableTarget(el) {
  if (!el || el.nodeType !== 1) return false;
  // xterm 的按键承接元素本身就是个 textarea（.xterm-helper-textarea），
  // 若按「正在打字」处理，终端聚焦时所有快捷键都会被跳过——这正是它们看起来完全不生效的原因。
  if (el.classList && el.classList.contains('xterm-helper-textarea')) return false;
  const tag = String(el.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  return !!el.isContentEditable;
}

function activeTab() {
  if (store.workspaceMode === 'ai') return null;
  return store.tabs.find((tab) => tab.id === store.activeTab) || null;
}

function duplicateActive(zone) {
  const tab = activeTab();
  if (!tab || tab.kind !== 'ssh' || tab.detached) return false;
  if (hostedInGroup()) {
    copySessionToGroup(tab.id, zone).catch(() => ElMessage.error(t('tab.copyFail')));
    return true;
  }
  const id = duplicateSessionTab(tab.id);
  if (!id) return false;
  if (zone) layoutSplitTab(id, layoutRegionOfTab(tab.id), zone);
  return true;
}

async function closeActiveTab(force) {
  const tab = activeTab();
  if (!tab || !tab.closable) return false;
  if (!force && isLiveTab(tab)) {
    try {
      await ElMessageBox.confirm(t('tab.closeConfirmMsg', { name: tab.title || tab.assetName || '' }), t('tab.closeConfirmTitle'), {
        confirmButtonText: t('msg.confirm'),
        cancelButtonText: t('msg.cancel'),
        type: 'warning',
      });
    } catch (_) {
      return true;
    }
  }
  closeTab(tab.id, tab);
  return true;
}

function switchTabSibling(dir) {
  const ids = layoutRegionTabs(store.activeTab);
  if (ids.length < 2) return false;
  const at = ids.indexOf(store.activeTab);
  if (at < 0) return false;
  const next = ids[(at + dir + ids.length) % ids.length];
  if (!next || next === store.activeTab) return false;
  focusSessionTab(next);
  return true;
}

function switchTabAt(slot) {
  const ids = layoutRegionTabs(store.activeTab);
  if (!ids.length) return false;
  const last = slot >= 8;
  const target = last ? ids[ids.length - 1] : ids[slot];
  if (!target) return false;
  focusSessionTab(target);
  return true;
}

/**
 * 分屏：当前区域还有别的页签时把当前页签拆出去；只有一枚时先复制一条会话再拆，
 * 否则拆完原区域就空了，等于没分屏。
 */
function splitActive(zone) {
  if (store.workspaceMode === 'ai') return false;
  const id = store.activeTab;
  const region = layoutRegionOfTab(id);
  if (!region) return false;
  if (layoutRegionTabs(id).length > 1) {
    layoutSplitTab(id, region, zone);
    return true;
  }
  return duplicateActive(zone);
}

function zoomStep(payload) {
  if (!api.zoomStep) {
    notifyUnavailable();
    return true;
  }
  api
    .zoomStep(payload)
    .then((res) => {
      const zoom = res && Number(res.zoom);
      if (!zoom) {
        notifyUnavailable();
        return;
      }
      if (store.snapshot && store.snapshot.settings) store.snapshot.settings.zoom = zoom;
      // 浏览器预览没有主进程 setZoomFactor，用 CSS 缩放兜底，至少让「放大/缩小」看得见
      if (!hasBridge()) document.documentElement.style.zoom = String(zoom / 100);
    })
    .catch(() => notifyUnavailable());
  return true;
}

function cycleWindow(dir) {
  if (!api.cycleWindow) {
    notifyUnavailable();
    return true;
  }
  api
    .cycleWindow(dir)
    .then((res) => {
      if (!res || !res.ok) notifyUnavailable();
    })
    .catch(() => notifyUnavailable());
  return true;
}

function toggleMaximize() {
  if (!api.toggleMaximize) {
    notifyUnavailable();
    return true;
  }
  api
    .toggleMaximize()
    .then((res) => {
      if (!res || !res.ok) notifyUnavailable();
    })
    .catch(() => notifyUnavailable());
  return true;
}

const ACTIONS = {
  'app.settings': () => {
    store.settingsDialog = true;
    return true;
  },
  'app.minimize': () => {
    if (!api.appMinimize) {
      notifyUnavailable();
      return true;
    }
    api
      .appMinimize()
      .then((res) => {
        if (!res || !res.ok) notifyUnavailable();
      })
      .catch(() => notifyUnavailable());
    return true;
  },
  'app.zoomIn': () => zoomStep({ delta: 10 }),
  'app.zoomOut': () => zoomStep({ delta: -10 }),
  'app.zoomReset': () => zoomStep({ reset: true }),
  'app.maximize': toggleMaximize,
  'sidebar.toggle': () => {
    store.treeHidden = !store.treeHidden;
    return true;
  },
  'win.prev': () => cycleWindow(-1),
  'win.next': () => cycleWindow(1),
  'tab.home': () => {
    const home = store.tabs.find((tab) => tab.id === 'home');
    if (!home) return false;
    focusSessionTab('home');
    return true;
  },
  'tab.close': () => {
    const tab = activeTab();
    if (!tab || !tab.closable) return false;
    closeActiveTab(false);
    return true;
  },
  'tab.closeForce': () => {
    const tab = activeTab();
    if (!tab || !tab.closable) return false;
    closeActiveTab(true);
    return true;
  },
  'tab.duplicate': () => duplicateActive(),
  'tab.switchPrev': () => switchTabSibling(-1),
  'tab.switchNext': () => switchTabSibling(1),
  'tab.switchTo': (slot) => switchTabAt(slot),
  'content.copy': () => runContent('copy'),
  'content.paste': () => runContent('paste'),
  'content.selectAll': () => runContent('selectAll'),
  'content.clear': () => runContent('clear'),
  'content.find': () => runContent('find'),
  'content.dismiss': () => runContent('dismiss'),
  'layout.splitRight': () => splitActive('right'),
  'layout.splitDown': () => splitActive('bottom'),
  'layout.unsplit': () => {
    if (store.workspaceMode === 'ai') return false;
    layoutUnsplit();
    return true;
  },
};

/** 允许直接在输入框内执行的单键动作。 */
const EDITABLE_ALLOWED = new Set(['content.dismiss']);
const MAIN_WINDOW_ACTIONS = new Set(['app.settings', 'sidebar.toggle']);
const SINGLE_PRESS_ACTIONS = new Set([
  'app.settings', 'app.minimize', 'app.maximize', 'sidebar.toggle', 'win.prev', 'win.next',
  'tab.close', 'tab.closeForce', 'tab.duplicate', 'layout.splitRight', 'layout.splitDown', 'layout.unsplit',
]);

/**
 * 这些动作在任何上下文中都应该有结果，做不到时必须给提示，不能静默吞键。
 * 内容类动作不在此列：没有内容目标时按键要原样放行给 SFTP 等视图自己的处理。
 */
const FEEDBACK_ACTIONS = new Set([
  'app.minimize', 'app.maximize',
  'win.prev', 'win.next',
  'tab.home', 'tab.close', 'tab.closeForce', 'tab.duplicate',
  'tab.switchPrev', 'tab.switchNext', 'tab.switchTo',
  'layout.splitRight', 'layout.splitDown', 'layout.unsplit',
]);

/* ---------------- 安装 ---------------- */

let installed = false;

/**
 * 挂在 window 捕获阶段。设置弹窗打开时整体让行：那里有自己的录制器，
 * 快捷键在配置界面里生效只会让用户改不动键位。
 */
export function installShortcuts(toggleWorkspaceMode, { isMainWindow = () => true } = {}) {
  if (installed) return () => {};
  installed = true;
  const onKeydown = (e) => {
    if (e.isComposing || e.keyCode === 229 || e.getModifierState?.('AltGraph')) return;
    if (store.settingsDialog) return;
    const combo = comboFromEvent(e);
    if (!combo) return;
    const bindings = currentBindings();
    const hit = lookupAction(bindings, combo);
    if (!hit) return;
    const togglesMode = hit.actionId === 'app.toggleMode';
    const run = ACTIONS[hit.actionId];
    if (!run && !togglesMode) return;
    const modeChord = togglesMode && (e.ctrlKey || e.metaKey || e.altKey);
    if (isEditableTarget(e.target) && !EDITABLE_ALLOWED.has(hit.actionId) && !modeChord) return;
    let consumed = false;
    try {
      if (e.repeat && SINGLE_PRESS_ACTIONS.has(hit.actionId)) consumed = true;
      else if (MAIN_WINDOW_ACTIONS.has(hit.actionId) && !isMainWindow()) {
        notifyUnavailable();
        consumed = true;
      } else consumed = togglesMode ? toggleWorkspaceMode(e.repeat) : run(hit.slot) !== false;
    } catch (_) {
      consumed = false;
    }
    if (!consumed) {
      if (FEEDBACK_ACTIONS.has(hit.actionId)) notifyUnavailable();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
  };
  window.addEventListener('keydown', onKeydown, true);
  return () => {
    window.removeEventListener('keydown', onKeydown, true);
    installed = false;
  };
}

/** 设置页「检测冲突」与保存前校验共用：返回硬冲突项数。 */
export function countConflicts(bindings) {
  return detectConflicts(bindings).errors;
}

/** 供设置页展示动作名称；定义与文案分离，文案由 i18n 提供。 */
export function shortcutItems() {
  return SHORTCUT_ITEMS;
}
