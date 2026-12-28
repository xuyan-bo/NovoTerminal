/** Renderer API wrapper with local mock fallback when preload missing. */
import { t } from '@/src/i18n';
import { AI_DEFAULTS } from '@/src/constants';

const hasBridge = typeof window !== 'undefined' && !!window.novoTerminal;

const mockState = {
  groups: [
    { id: 'g-prod', pid: '', name: '生产环境', color: '#409EFF', open: true, nodes: [] },
    { id: 'g-east', pid: 'g-prod', name: '华东区', color: '#67C23A', open: true, nodes: [] },
    { id: 'g-office', pid: '', name: '办公室', color: '#E6A23C', open: true, nodes: [] },
  ],
  credentials: [],
  recent: [],
};

/** 预览模式下的缩放值：没有主进程，只能记在内存里给渲染端做 CSS 缩放兜底 */
let previewZoom = 100;

function mockSettings() {
  return {
    theme: 'system',
    lang: 'zh',
    dataPath: t('settings.previewDataPath'),
    zoom: 100,
    font: 'default',
    closeAction: 'ask',
    autoUpdateCheck: true,
    skippedUpdateVersion: '',
    autoLaunch: false,
    bgPreset: '',
    bgCustom: '',
    accentColor: '',
    accentCustom: '',
    bgImage: '',
    fontSize: 'normal',
    uiOpacity: 1,
    terminalTheme: { id: 'xshell', custom: null },
    logTotalMb: 20,
    // 空对象＝全部沿用出厂绑定，见 src/lib/shortcuts.js 的 resolveBindings
    shortcuts: {},
    ai: { ...AI_DEFAULTS, services: [], defaultRef: null },
  };
}

/**
 * 桥接参数必须是纯数据。
 *
 * Vue 3 的响应式是深代理：从 store、组件状态、队列项里读出的对象和数组一律是 Proxy。
 * `ipcRenderer.invoke` 用结构化克隆序列化参数，而结构化克隆**明确拒绝 Proxy**
 * （抛 `An object could not be cloned.`），于是整次调用在渲染端就失败，主进程一个字节都收不到——
 * 日志里没有 ipc 错误、错误对象没有 code，只能靠这句英文认出来。
 *
 * Vue 2 时代对象只是被 defineProperty 改造成存取器，本质仍是普通对象，所以这类问题
 * 是升级到 Vue 3 之后才出现的。与其在每个调用点手动拷贝，不如在桥接边界统一深拷贝一次：
 * 调用方写 `api.xxx(this.reactiveThing)` 也不会再坏。
 *
 * 只展开数组与「普通对象」（字面量 / null 原型）：File、Blob、Date、ArrayBuffer 等
 * 结构化克隆本身支持的类型原样放行——拖拽取路径依赖 File 实例，不能被抹成空对象。
 */
function toPlain(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 12) return value;
  if (Array.isArray(value)) return value.map((item) => toPlain(item, depth + 1));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    // Vue 也会代理 Map/Set，这里顺手展开；裸 Proxy 拿不到内部槽，展开失败就原样放行
    try {
      if (value instanceof Map) return new Map(Array.from(value, ([k, v]) => [toPlain(k, depth + 1), toPlain(v, depth + 1)]));
      if (value instanceof Set) return new Set(Array.from(value, (item) => toPlain(item, depth + 1)));
    } catch (_) { /* 不是真正的集合实例，交给调用方 */ }
    return value;
  }
  const out = {};
  for (const key of Object.keys(value)) out[key] = toPlain(value[key], depth + 1);
  return out;
}

/**
 * 给桥接函数的每个参数过一遍纯数据化，返回值的形状保持不变。
 *
 * 不能包一层 Proxy：`contextBridge` 暴露的成员是不可写、不可配置的属性，而 Proxy 的 `get`
 * 陷阱被规范要求对这类属性**原样返回**，返回包装函数会直接抛
 * `'get' on proxy: property … is a read-only and non-configurable data property`。
 * 所以这里显式拷贝成一张普通函数表。
 */
function guardBridge(bridge) {
  const out = {};
  let keys;
  try {
    keys = Reflect.ownKeys(bridge).filter((key) => typeof key === 'string');
  } catch (_) {
    keys = Object.keys(bridge);
  }
  for (const key of keys) {
    let value;
    try {
      value = bridge[key];
    } catch (_) {
      continue;
    }
    out[key] = typeof value === 'function'
      ? (...args) => value.apply(bridge, args.map((arg) => toPlain(arg)))
      : value;
  }
  return out;
}

const mockBridge = new Proxy({
      getPathForFile(file) {
        return (file && file.path) || '';
      },
      /** 浏览器预览没有主进程：data URL 直接当文件名回传，背景图链路照样能走通 */
      async uploadBackgroundImage(payload) {
        const dataUrl = String((payload && payload.dataUrl) || '');
        if (!dataUrl.startsWith('data:image/')) {
          throw Object.assign(new Error('unsupported background image'), { code: 'BG_TYPE' });
        }
        return { name: dataUrl };
      },
      async clipboardReadText() {
        return '';
      },
      async clipboardWriteText() {
        return false;
      },
      async getSnapshot() {
        return JSON.parse(JSON.stringify({ ...mockState, settings: mockSettings() }));
      },
      async getSettings() {
        return mockSettings();
      },
      async backupExport() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async checkUpdate() {
        return { __error: true, message: t('msg.needElectron'), code: 'NO_BRIDGE' };
      },
      async verifySystemAuth() {
        return { ok: false, code: 'NO_BRIDGE', message: t('auth.needElectron') };
      },
      async backupImport() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async reorderGroups() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async reorderAsset() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async removeRecent() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async createCredential() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async updateCredential() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async deleteCredential() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async reorderCredential() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async revealCredential() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async browseCredentialKey() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async sessionDetach() {
        return { __error: true, message: t('msg.previewDetach'), code: 'NO_BRIDGE' };
      },
      async externalSshTake() {
        return { assets: [], errors: [] };
      },
      async sshDefaultStatus() {
        return { available: false, enabled: false };
      },
      async setSshDefault() {
        return { __error: true, message: t('msg.needElectron'), code: 'NO_BRIDGE' };
      },
      onExternalSshPending() {
        return () => {};
      },
      async sessionCloseAnswer() {
        return { ok: false, code: 'NO_BRIDGE' };
      },
      onSessionConfirmClose() {
        return () => {};
      },
      async sessionTabbarBounds() {
        return { ok: false, code: 'NO_BRIDGE' };
      },
      async sessionDockPrepare() {
        return { ok: false, code: 'NO_BRIDGE' };
      },
      async sessionDockAbort() {
        return { ok: false, code: 'NO_BRIDGE' };
      },
      async sessionTabMove() {
        return { __error: true, message: t('msg.previewDetach'), code: 'NO_BRIDGE' };
      },
      async sessionGroupTabs() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async sessionGroupOrder() {
        return { ok: false, code: 'NO_BRIDGE' };
      },
      async sessionTabState() {
        return { ok: false, code: 'NO_BRIDGE' };
      },
      async sessionTabCopy() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async sessionTabClose() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async sessionTabActive() {
        return { ok: false, code: 'NO_BRIDGE' };
      },
      async sessionFocusTab() {
        return { ok: false, code: 'NO_BRIDGE' };
      },
      onSessionGroup() {
        return () => {};
      },
      onSessionTabCopyRequest() {
        return () => {};
      },
      onSessionTabState() {
        return () => {};
      },
      onSessionDockStart() {
        return () => {};
      },
      onSessionDockHover() {
        return () => {};
      },
      onSessionDockClear() {
        return () => {};
      },
      onSessionDetached() {
        return () => {};
      },
      onSessionClosed() {
        return () => {};
      },
      onSessionHandover() {
        return () => {};
      },
      async sessionConnect() {
        throw Object.assign(new Error(t('msg.previewConnect')), { code: 'NO_BRIDGE' });
      },
      async sessionTest() {
        return { ok: false, error: t('msg.previewMode') };
      },
      async sessionAuth() {
        throw Object.assign(new Error(t('msg.previewConnect')), { code: 'NO_BRIDGE' });
      },
      async sessionAuthReply() {
        return false;
      },
      onAuthRequest() {
        return () => {};
      },
      onAuthCancel() {
        return () => {};
      },
      async rdpProbeClient() {
        return { ok: false, code: 'NO_BRIDGE', message: t('msg.needElectron') };
      },
      async rdpPickClientBinary() {
        return { ok: false, code: 'NO_BRIDGE', message: t('msg.needElectron') };
      },
      async sshConnect() {
        throw Object.assign(new Error(t('msg.previewSsh')), { code: 'NO_BRIDGE' });
      },
      async aiTargetConnect() {
        throw Object.assign(new Error(t('msg.previewSsh')), { code: 'NO_BRIDGE' });
      },
      async sshWrite() {
        return false;
      },
      async sshWriteBinary() {
        return false;
      },
      async sshAuthReply() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      onSshAuthPrompt() {
        return () => {};
      },
      onSshAuthCancel() {
        return () => {};
      },
      async sshResize() {
        return false;
      },
      async sshAttach() {
        throw Object.assign(new Error(t('msg.previewAttach')), { code: 'NO_BRIDGE' });
      },
      async sshDisconnect() {
        return { ok: true };
      },
      onSshData() {
        return () => {};
      },
      onSshState() {
        return () => {};
      },
      async monitorStart() {
        return { ok: true, supported: false, reason: 'no-bridge' };
      },
      async monitorStop() {
        return { ok: true, existed: false };
      },
      async monitorUiGet() {
        return null;
      },
      async monitorUiSet() {
        return { ok: false, code: 'NO_BRIDGE' };
      },
      async sessionTabForget() {
        return { ok: false, code: 'NO_BRIDGE' };
      },
      onMonitorSnapshot() {
        return () => {};
      },
      onMonitorEnd() {
        return () => {};
      },
      async aiPickFiles() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async aiAddAttachments() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async aiRemoveAttachments() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async aiGetAttachment() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async aiOpenAttachment() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async aiSend() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async aiApprove() {
        return { ok: false, reason: 'stale' };
      },
      async aiCancel() {
        return { ok: true, running: false };
      },
      async aiCompact() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async aiOneShot() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async aiOneShotCancel() {
        return { ok: true, running: false };
      },
      async aiSetPermission() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async aiSetModel() {
        return { ok: true };
      },
      async aiHistory() {
        return { ok: true, running: false, permissionOverride: '', modelOverride: null, title: '', recordId: '', record: [] };
      },
      async aiScreenReply() {
        return { ok: false };
      },
      async aiTest() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async aiSearchTest() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async aiModels() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      onAiEvent() {
        return () => {};
      },
      async rdpConnect() {
        throw Object.assign(new Error(t('msg.previewRdp')), { code: 'NO_BRIDGE' });
      },
      async rdpDisconnect() {
        return { ok: true };
      },
      onRdpState() {
        return () => {};
      },
      async sftpOpenWindow() {
        throw Object.assign(new Error(t('msg.previewSftp')), { code: 'NO_BRIDGE' });
      },
      async sftpOpen() {
        throw Object.assign(new Error(t('msg.previewMode')), { code: 'NO_BRIDGE' });
      },
      async sftpList() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      async sftpLocalExists() {
        return { exists: false };
      },
      async sftpLocalCopy() {
        return { __error: true, message: t('msg.previewMode'), code: 'NO_BRIDGE' };
      },
      onSftpState() {
        return () => {};
      },
      onSftpConfirmClose() {
        return () => {};
      },
      async sftpCloseAnswer() {
        return { ok: false, code: 'NO_BRIDGE' };
      },
      async sftpLocalList() {
        return { path: '', items: [], home: '' };
      },
      async sftpDrives() {
        return [];
      },
      onSftpProgress() {
        return () => {};
      },
      onSessionState() {
        return () => {};
      },
      onStoreChanged() {
        return () => {};
      },
      // 预览模式没有主进程窗口与缩放：缩放返回内存值（渲染端用 CSS zoom 兜底），
      // 窗口类操作明确回不可用，避免快捷键按下去毫无反馈
      async zoomStep(payload) {
        const request = payload && typeof payload === 'object' ? payload : {};
        previewZoom = request.reset
          ? 100
          : Math.min(200, Math.max(50, previewZoom + (Number(request.delta) || 0)));
        return { zoom: previewZoom };
      },
      async toggleMaximize() {
        return { ok: false, code: 'NO_BRIDGE' };
      },
      /** 浏览器预览没有真实窗口：状态恒为普通态，自绘标题栏照常渲染但按钮点了不会有效果 */
      async windowState() {
        return { ok: true, maximized: false, fullscreen: false, focused: true };
      },
      async closeWindow() {
        return { ok: false, code: 'NO_BRIDGE' };
      },
      onWindowState() {
        return () => {};
      },
      async appMinimize() {
        return { ok: false, code: 'NO_BRIDGE' };
      },
      async cycleWindow() {
        return { ok: false, code: 'NO_BRIDGE' };
      },
      platform: 'browser',
    }, {
      /** 浏览器预览没有 Electron 桥：缺失的入口一律明确回不可用，而不是 undefined 让调用方抛 TypeError。 */
      get(target, key) {
        if (key in target) return target[key];
        if (typeof key !== 'string') return undefined;
        if (key.startsWith('on')) return () => () => {};
        return () => Promise.resolve({ __error: true, code: 'NO_BRIDGE', message: t('msg.needElectron') });
      },
    });

/** 渲染端所有 IPC 调用的唯一出口：参数在这里已去掉响应式代理，不会再撞结构化克隆。 */
export const api = hasBridge ? guardBridge(window.novoTerminal) : mockBridge;

export function unwrap(res) {
  if (res && res.__error) {
    const e = new Error(res.message || 'error');
    e.code = res.code;
    throw e;
  }
  return res;
}
