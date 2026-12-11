const { app, BrowserWindow, ipcMain, dialog, clipboard, Tray, Menu, nativeImage, shell, screen, net, nativeTheme, protocol } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const fsp = require('fs/promises');
const { execFile } = require('child_process');
/** Bump when shipping renderer changes — source-only marker, not surfaced in the UI */
const APP_BUILD = 'rd2-telnet-1';
const {
  AssetStore,
  authKindsFor,
  CREDENTIAL_SECRET_MAX,
  LOG_TOTAL_DEFAULT_MB,
  LOG_TOTAL_MIN_MB,
  LOG_TOTAL_MAX_MB,
} = require('./store/assetStore');
const { migrateSideData } = require('./store/dataMigration');
const { packBackup, unpackBackup, restoreBackup, MIN_PASSWORD, MAX_PASSWORD } = require('./store/backup');
const { prepareBackgroundUpload } = require('./store/backgroundImage');
const { SessionManager } = require('./session/SessionManager');
const { SshSessionManager } = require('./ssh/SshSessionManager');
const { TelnetSessionManager } = require('./telnet/TelnetSessionManager');
const { TELNET_DEFAULTS } = require('./telnet/connection');
const { SshMonitorManager } = require('./ssh/SshMonitorManager');
const { HomeAssetMonitor } = require('./ssh/HomeAssetMonitor');
const { AiManager } = require('./ai/aiManager');
const { AiSessionStore } = require('./ai/sessionStore');
const {
  fileOf: aiAttachmentFile,
  pickFiles: pickAiFiles, stagePaths: stageAiPaths, stageImages: stageAiImages, stageTexts: stageAiTexts,
  readMany: readAiAttachments, removeMany: removeAiAttachments,
} = require('./ai/aiAttachments');
const { testConnection, listModels } = require('./ai/aiClient');
const { normalize: normalizeAi } = require('./ai/aiSettings');
const { searchWeb } = require('./ai/webSearch');
const { SSH_DEFAULTS, isPrivateKeyUsable } = require('./ssh/connection');
const { createHostKeyVerifier } = require('./ssh/hostKeys');
const { SshPrompts } = require('./ssh/SshPrompts');
const { AuthRequests } = require('./session/AuthRequests');
const { probeRemoteCwd, sanitizeRemotePath } = require('./ssh/cwdProbe');
const { fileURLToPath, pathToFileURL } = require('url');
const { VncSessionManager } = require('./vnc/VncSessionManager');
const { RdpSessionManager } = require('./rdp/RdpSessionManager');
const { SftpManager } = require('./sftp/SftpManager');
const { EditManager } = require('./sftp/EditManager');
const { LogStore } = require('./logs/logStore');
const updater = require('./updater');
const { verifySystemAuth, resetAuthCache } = require('./auth/systemAuth');
const pkg = require('../package.json');

// 更新检查只探测 GitHub 发行版；发行版对象没有稳定的 html_url 时发布页地址由仓库地址拼出
const repoUrl = new URL(pkg.homepage);
const repoPath = repoUrl.pathname.replace(/\/+$/, '');
const RELEASES_PAGE = repoUrl.origin + repoPath + '/releases';
const RELEASES_API = 'https://api.github.com/repos' + repoPath + '/releases?per_page=10';
// 弱网余量即可，避免一次检查长时间挂起
const RELEASES_TIMEOUT_MS = 6000;
// Gitee 镜像作为首选源：国内直连比 GitHub API 稳，未配置 gitee 字段时整条链路跳过
const giteeUrl = pkg.gitee ? new URL(pkg.gitee) : null;
const GITEE_BASE = giteeUrl ? giteeUrl.origin + giteeUrl.pathname.replace(/\/+$/, '') : '';
const GITEE_API = giteeUrl ? 'https://gitee.com/api/v5/repos' + giteeUrl.pathname.replace(/\/+$/, '') + '/releases?page=1&per_page=10' : '';
const GITEE_TIMEOUT_MS = 5000;

/**
 * 背景图协议：必须在 app ready 之前登记，渲染端 CSS 才能直接引用 novo-bg://local/<文件名>。
 * 不把图片转 base64 塞进设置，否则快照广播与备份文件都会被图片撑大。
 */
const BG_SCHEME = 'novo-bg';
protocol.registerSchemesAsPrivileged([
  { scheme: BG_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: true } },
]);

/** Advanced defaults mirrored from renderer constants — used when method.advanced is missing */
const ADVANCED_DEFAULTS = {
  rdp: {
    engine: 'ironrdp',
    client: '',
    clientPath: '',
    resolution: 'auto',
    screenMode: 'fullscreen',
    monitors: 'single',
    promptCredentials: false,
    adminSession: false,
    clipboard: true,
    nla: true,
  },
  ssh: SSH_DEFAULTS,
  telnet: TELNET_DEFAULTS,
};

function protocolKey(id) {
  return String(id || '').toLowerCase();
}

function resolveAdvanced(methodId, saved) {
  const key = protocolKey(methodId);
  const base = { ...(ADVANCED_DEFAULTS[key] || {}) };
  if (!saved || typeof saved !== 'object') return base;
  Object.keys(base).forEach((k) => {
    const v = saved[k];
    if (v === undefined || v === null) return;
    if (typeof base[k] === 'string' && String(v).trim() === '') return;
    if (typeof base[k] === 'number') {
      const n = Number(v);
      if (Number.isNaN(n) || String(v).trim() === '') return;
      base[k] = n;
      return;
    }
    if (typeof base[k] === 'boolean') {
      base[k] = !!v;
      return;
    }
    if (v !== '') base[k] = v;
  });
  return base;
}

function mapRdpDisplay(advanced) {
  const adv = advanced || ADVANCED_DEFAULTS.rdp;
  const mode = adv.screenMode === 'fullscreen' ? 'fullscreen' : 'window';
  const display = {
    mode,
    multimon: adv.monitors === 'multi',
    promptCredentials: !!adv.promptCredentials,
  };
  if (adv.resolution && adv.resolution !== 'auto') {
    const [w, h] = String(adv.resolution).split('x').map(Number);
    if (w > 0 && h > 0) {
      display.width = w;
      display.height = h;
    }
  }
  return display;
}

let win = null;
let store = null;
let sessions = null;
let sshSessions = null;
let telnetSessions = null;
let sshMonitor = null;
let homeMonitor = null;
let aiSessionsStore = null;
let aiAssistant = null;
let vncSessions = null;
let rdpSessions = null;
let sftpManager = null;
let editManager = null;
let tray = null;
let trayDestroying = false;
let logStore = null;

/** Logger facade handed to managers; no-op until logStore is created. */
const logger = {
  info: (source, message, meta) => logStore && logStore.info(source, message, meta),
  warn: (source, message, meta) => logStore && logStore.warn(source, message, meta),
  error: (source, message, meta) => logStore && logStore.error(source, message, meta),
};
const MB = 1024 * 1024;
/** 日志总量设置以 MB 表示，越界或非数字都回落到默认值 */
function clampedLogTotalMb(v) {
  return Math.min(LOG_TOTAL_MAX_MB, Math.max(LOG_TOTAL_MIN_MB, Math.floor(Number(v)) || LOG_TOTAL_DEFAULT_MB));
}
/** 页面缩放百分比，与渲染端设置页滑块的 50–200 一致；非数字回落 100 */
function clampedZoom(v) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(200, Math.max(50, n)) : 100;
}
/**
 * 快捷键绑定只收「动作 id → 组合键数组」这种形状：动作 id 与合法性由渲染端定义，
 * 主进程只做边界收敛（键名格式、条数上限），避免配置文件被写坏后渲染端拿到一团脏数据。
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
/**
 * 设置项的取值集合。字体不在这里收敛：可选项在渲染端 src/constants.js 的 UI_FONTS，
 * 主进程复制一份 id 列表会变成第二处真相，而 i18n 的 applyFont 认不出 id 时本来就回落系统字体。
 */
const SETTING_THEMES = ['dark', 'light', 'system'];
const SETTING_CLOSE_ACTIONS = ['ask', 'minimize', 'quit'];
/** 界面字体档位：标准 / 较大 / 加粗，具体缩放与字重在渲染端 */
const SETTING_FONT_SIZES = ['normal', 'large', 'bold'];

/** 从十六进制色值里取规范化小写形式，非法值一律回空串（渲染端据此回落预设色） */
function cleanHexColor(v) {
  const s = String(v == null ? '' : v).trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(s)) {
    return ('#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3]).toLowerCase();
  }
  return '';
}

/** 透明度夹到 0~1；0 是合法值（完全透明），不能用 `|| 1` 兜底 */
function cleanOpacity(v) {
  const n = Number(v);
  return Math.min(1, Math.max(0, Number.isFinite(n) ? n : 1));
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

/** 广播用的外观快照：三扇窗口都靠它同步主题色、背景与终端配色 */
function appearanceOf(settings) {
  const s = settings || {};
  return {
    theme: SETTING_THEMES.includes(s.theme) ? s.theme : 'system',
    bgPreset: String(s.bgPreset || '').slice(0, 40),
    bgCustom: cleanHexColor(s.bgCustom),
    accentColor: cleanHexColor(s.accentColor),
    bgImage: String(s.bgImage || '').slice(0, 120),
    fontSize: SETTING_FONT_SIZES.includes(s.fontSize) ? s.fontSize : 'normal',
    uiOpacity: cleanOpacity(s.uiOpacity),
    // 终端配色也随外观广播：其它窗口不重新拉设置，只能靠这条同步
    terminalTheme: sanitizeTerminalTheme(s.terminalTheme),
  };
}

/** 发行版标签只认数字版本前缀，V/v 前缀均可且缺位补 0（V1.0.0 与 1.0 等价），杂字符（v3.9.2last 之类）按可比部分处理 */
function parseVersion(tag) {
  const m = /^[vV]?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(tag == null ? '' : tag).trim());
  return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null;
}

function isNewerVersion(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

/** 资产列表统一成 { name, url, size }：Gitee 的资产没有 size，构造地址时用 tag 拼直链 */
function releaseAssets(list, tag, base) {
  return (Array.isArray(list) ? list : [])
    .filter((a) => a && a.name && (a.browser_download_url || base))
    .map((a) => ({
      name: String(a.name),
      url: String(a.browser_download_url || `${base}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(a.name)}`),
      size: Number(a.size) || 0,
    }));
}

/** 一页发行版里挑版本号最高的正式版；排除 draft 与 prerelease */
function newestRelease(items, isSkipped) {
  let hit = null;
  let version = null;
  for (const r of items) {
    if (!r || r.prerelease || (isSkipped && isSkipped(r))) continue;
    const v = parseVersion(r.tag_name);
    if (v && (!version || isNewerVersion(v, version))) {
      hit = r;
      version = v;
    }
  }
  return hit ? { hit, version } : null;
}

async function fetchGithubRelease() {
  const res = await net.fetch(RELEASES_API, {
    headers: { Accept: 'application/json', 'User-Agent': pkg.name },
    signal: AbortSignal.timeout(RELEASES_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error('GitHub releases HTTP ' + res.status);
  }
  const picked = newestRelease(await res.json(), (r) => r.draft);
  if (!picked) return null;
  const { hit, version } = picked;
  return {
    source: 'github',
    tag: String(hit.tag_name).trim(),
    version,
    notes: String(hit.body || ''),
    url: hit.html_url || RELEASES_PAGE,
    assets: releaseAssets(hit.assets),
  };
}

/** Gitee 镜像：国内直连更快，检查与下载都优先走它；未配置时返回 null */
async function fetchGiteeRelease() {
  if (!GITEE_API) return null;
  const res = await net.fetch(GITEE_API, {
    headers: { Accept: 'application/json', 'User-Agent': pkg.name },
    signal: AbortSignal.timeout(GITEE_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error('Gitee releases HTTP ' + res.status);
  }
  const picked = newestRelease(await res.json());
  if (!picked) return null;
  const { hit, version } = picked;
  const tag = String(hit.tag_name).trim();
  return {
    source: 'gitee',
    tag,
    version,
    notes: String(hit.body || ''),
    url: `${GITEE_BASE}/releases/tag/${encodeURIComponent(tag)}`,
    assets: releaseAssets(hit.assets, tag, GITEE_BASE),
  };
}

/**
 * 双源取最新版：Gitee 先行，它给出更高版本就直接用（国内用户省一次 GitHub 往返）；
 * Gitee 不可达或还没同步时再问 GitHub。两源都没有更高版本时返回其中一个作参照。
 */
async function resolveLatestRelease() {
  const cur = parseVersion(app.getVersion());
  let gitee = null;
  try {
    gitee = await fetchGiteeRelease();
  } catch (e) {
    logger.warn('update', 'gitee probe failed', { message: e && e.message ? e.message : String(e) });
  }
  if (gitee && cur && isNewerVersion(gitee.version, cur)) return gitee;
  try {
    const github = await fetchGithubRelease();
    if (github && (!cur || isNewerVersion(github.version, cur))) return github;
    return github || gitee;
  } catch (e) {
    // Gitee 能通就还能给出「已是最新」的结论，不因 GitHub 不可达而整次检查失败
    if (gitee) {
      logger.warn('update', 'github probe failed', { message: e && e.message ? e.message : String(e) });
      return gitee;
    }
    throw e;
  }
}

/** 探测收敛成 failure：两个源都拿不到才算检查失败，任一可用就能继续 */
async function probeReleases() {
  const startedAt = Date.now();
  try {
    const hit = await resolveLatestRelease();
    return { best: hit, failure: '', timing: (Date.now() - startedAt) + 'ms' };
  } catch (e) {
    return { best: null, failure: (e && e.message ? e.message : String(e)), timing: (Date.now() - startedAt) + 'ms' };
  }
}

/**
 * 切换「存储位置」：数据文件由 AssetStore 落位，附带数据（AI 会话记录、日志）随之搬走。
 * 目标目录原本就有数据文件时属于「切到另一个库」，此时不搬附带数据，免得把两套数据混在一起。
 */
async function switchDataPath(dir) {
  const fromDir = store.dataDir();
  const switchedLibrary = fs.existsSync(path.join(dir, 'novoterminal.json'));
  store.setCustomPath(dir);
  const toDir = store.dataDir();
  logStore.setDir(store.logsDir());
  const moved = { aiSessions: null, logs: null };
  const moving = !switchedLibrary && path.resolve(fromDir) !== path.resolve(toDir);
  if (moving) {
    try {
      Object.assign(moved, await migrateSideData({ fromDir, toDir, logFiles: 1 + logStore.keepBackups, log: logger }));
    } catch (e) {
      logger.error('settings', 'side data migration failed', { from: fromDir, to: toDir, message: e.message });
    }
  }
  // 新库确实能读回才清掉原目录的库文件；读不回就全部保留，宁可留残留也不能丢数据
  let discarded = [];
  if (moving) {
    if (store.verifyActiveFile()) discarded = store.discardMovedFiles(fromDir);
    else logger.warn('settings', 'kept old data files, new copy unreadable', { from: fromDir, to: toDir });
  }
  logger.info('settings', 'data path changed', {
    dataPath: store.getSettings().dataPath,
    logDir: logStore.dir,
    switchedLibrary,
    aiFiles: moved.aiSessions ? moved.aiSessions.files : 0,
    logFiles: moved.logs ? moved.logs.files : 0,
    discarded,
  });
  return moved;
}
/**
 * 会话页签的宿主模型：主窗口之外，每个独立窗口可以承载多个会话页签。
 * groupId 只在主进程内有意义；页签归属查 groupOfTab，描述符查 detachedTabs，
 * 二者合起来足够让任意窗口重建自己该显示哪些页签、按什么顺序。
 */
const detachedGroups = new Map(); // gid -> { id, window, tabIds, ready, confirming, dead, reason }
const tabGroup = new Map(); // tabId -> gid
const detachedTabs = new Map(); // tabId -> 页签描述符（跨窗口搬运与重建页签栏的唯一来源）
/** 各窗口自己上报的页签栏矩形（页面 CSS px）；"拖出栏外"的落点裁决按上报方查表。 */
const tabbarRects = new Map(); // webContents id -> { window, rect }
let detachedGroupSeq = 0;
/** 应用正在退出：独立窗口的关窗确认必须让路，否则带着活动会话的子窗口会把退出卡在确认上。 */
let appQuitting = false;
/** SFTP 面板是单实例窗口，多个远端会话作为面板内页签共存。 */
let sftpPanel = null;
/** 面板渲染层完成订阅后置位；此前到达的会话先排队，由 sftp:sessions-ready 一次交出。 */
let sftpPanelReady = false;
/** 关闭拦截已解除（用户确认过关窗、应用正在退出、渲染进程已死）与正在等待面板答复。 */
const sftpCloseGuard = { bypass: false, asking: false };
const sftpPendingSessions = [];

/** 面板就绪前只排队（同一资产可以有多个会话），否则会丢掉在渲染层订阅前到达的会话。 */
function deliverSftpSession(meta) {
  if (!sftpPanelReady) {
    sftpPendingSessions.push(meta);
    return;
  }
  if (sftpPanel && !sftpPanel.isDestroyed() && !sftpPanel.webContents.isDestroyed()) {
    sftpPanel.webContents.send('sftp:add-session', meta);
  }
}

/** 目录探测整体上限：远端 exec 全部卡住时也不能让面板干等。 */
const SFTP_CWD_DEADLINE_MS = 4000;

/**
 * 从 SSH 终端打开 SFTP 时，让远端面板落在终端当前所在的目录。
 * 渲染层的 OSC 7 结果优先（shell 自带集成时零开销），否则用同一条会话反查交互 shell 的 cwd。
 * 两者都拿不到就返回 null，由面板回退到家目录。路径本身不进日志。
 */
async function resolveSftpInitialPath(sender, req, assetId) {
  const fromRenderer = sanitizeRemotePath(req && req.remotePath);
  if (fromRenderer) return fromRenderer;
  const sessionId = req && req.sshSessionId;
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const target = sshSessions.execTarget(sessionId);
  // 只认本窗口自己、且属于同一资产的会话，避免跨窗口或跨资产读目录
  if (!target || target.ownerId !== sender.id || target.assetId !== assetId) return null;
  const started = Date.now();
  const meta = { sessionId, host: target.host, port: target.port };
  let timer;
  let deadline = false;
  try {
    const cwd = await Promise.race([
      probeRemoteCwd(target).finally(() => clearTimeout(timer)),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          deadline = true;
          resolve(null);
        }, SFTP_CWD_DEADLINE_MS);
      }),
    ]);
    logger.info('ssh', 'sftp initial cwd probe', { ...meta, found: !!cwd, deadline, ms: Date.now() - started });
    return cwd;
  } catch (error) {
    logger.warn('ssh', 'sftp initial cwd probe failed', {
      ...meta, code: error.code || 'SSH_CWD', message: error.message, ms: Date.now() - started,
    });
    return null;
  }
}

const sshPrompts = new SshPrompts();
const authRequests = new AuthRequests();
const sshOwners = new Set();
const sshTests = new Map();

function closeSshOwner(ownerId) {
  if (aiAssistant) aiAssistant.stopOwner(ownerId);
  if (sshSessions) sshSessions.closeOwner(ownerId);
  if (telnetSessions) telnetSessions.closeOwner(ownerId);
  if (sshMonitor) sshMonitor.stopOwner(ownerId);
  if (sftpManager) sftpManager.closeOwner(ownerId);
  if (editManager) editManager.closeOwner(ownerId);
  // 内嵌 VNC/RDP 的本地代理同样按渲染进程归属回收：WebSocket 还没建立的会话不会自行结束
  if (vncSessions) vncSessions.closeOwner(ownerId);
  if (rdpSessions) rdpSessions.closeOwner(ownerId);
  const tests = sshTests.get(ownerId);
  if (tests) for (const connection of tests) connection.close();
  sshTests.delete(ownerId);
  sshPrompts.closeOwner(ownerId);
  authRequests.closeOwner(ownerId);
}

function trackSshOwner(sender) {
  if (sshOwners.has(sender.id)) return;
  const ownerId = sender.id;
  sshOwners.add(ownerId);
  sender.once('destroyed', () => {
    closeSshOwner(ownerId);
    sshOwners.delete(ownerId);
  });
  sender.on('render-process-gone', () => closeSshOwner(ownerId));
  sender.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) closeSshOwner(ownerId);
  });
}

function sshRequestContext(sender) {
  return {
    ownerId: sender.id,
    verifyHostKey: createHostKeyVerifier({
      log: logger,
      confirm: async ({ host, port, fingerprint, keyType, signal }) => {
        if (sender.isDestroyed() || signal?.aborted) return false;
        const parent = BrowserWindow.fromWebContents(sender);
        if (!parent || parent.isDestroyed()) return false;
        const en = store.getSettings().lang === 'en';
        const response = await dialog.showMessageBox(parent, {
          type: 'warning', title: en ? 'SSH host identity' : 'SSH 主机身份确认',
          message: en ? 'Trust this new SSH host key?' : '是否信任此 SSH 主机的新密钥？',
          detail: `${host}:${port}\n${keyType}\nSHA256:${fingerprint}\n\n` + (en ? 'Verify this fingerprint with the server administrator before accepting.' : '请先与服务器管理员核对指纹，再接受并保存。'),
          buttons: en ? ['Cancel', 'Accept and save'] : ['取消', '接受并保存'],
          defaultId: 0, cancelId: 0, noLink: true, signal,
        });
        return !sender.isDestroyed() && !signal?.aborted && response.response === 1;
      },
    }),
    promptKeyboard: (details) => sshPrompts.request(sender, details),
    onConnection: (connection) => {
      if (!sshTests.has(sender.id)) sshTests.set(sender.id, new Set());
      sshTests.get(sender.id).add(connection);
      connection.once('closed', () => {
        const tests = sshTests.get(sender.id);
        if (tests) {
          tests.delete(connection);
          if (!tests.size) sshTests.delete(sender.id);
        }
      });
    },
  };
}

/** 认证被拒后最多再问几次凭证（每次都是真实发往服务器的认证请求，防撞账号锁定策略） */
const SSH_AUTH_RETRY = 3;

function authHint(kind, en) {
  if (kind === 'rejected') {
    return en ? 'Authentication was rejected. Enter the credential again.' : '认证未通过，请重新输入凭证。';
  }
  return en ? 'No credential is configured for this access method.' : '该访问方式未配置凭证，请输入登录信息。';
}

/** 把弹窗的一次回答换成连接用的凭证；被引用凭证的秘密只在这里从库里取 */
function authFromAnswer(answer) {
  if (answer.mode === 'credential') {
    const credential = store.requireCredential(answer.credentialId);
    const key = credential.kind === 'key';
    return {
      username: credential.user || '',
      password: key ? '' : credential.pass || '',
      privateKey: key ? credential.privateKey || '' : '',
      passphrase: key ? credential.passphrase || '' : '',
      kind: key ? 'key' : 'password',
      source: 'credential',
      needsPrompt: key ? !credential.privateKey : !credential.pass,
    };
  }
  return {
    username: answer.user,
    password: answer.pass,
    privateKey: '',
    passphrase: '',
    kind: 'password',
    source: 'custom',
    needsPrompt: !answer.pass.trim(),
  };
}

/**
 * 连接前的最后一道凭证解析：主凭证与方式配置都拿不到口令时，向发起连接的那个窗口要一次
 * （选已有凭证或手填，与资产表单同一套口径）。只有勾了「记住」才写回该访问方式的凭证设置，
 * 其余情况答案只用于本次连接。取消、超时或窗口销毁都回 null，由调用方中止连接。
 */
async function resolveAuthForWindow(sender, asset, methodId, port, reask) {
  const en = store.getSettings().lang === 'en';
  const title = `${String(methodId || '').toUpperCase()} · ${asset.name || asset.host || ''}`;
  const askAgain = async (hintKind) => {
    const answer = await authRequests.request(sender, {
      title,
      hint: authHint(hintKind, en),
      kinds: authKindsFor(methodId),
    });
    if (!answer) return null;
    if (answer.remember) {
      store.rememberMethodAuth(asset.id, methodId, answer);
      send('store:changed', { reason: 'asset' });
    }
    const picked = authFromAnswer(answer);
    // 类型也要在主进程兜一层：渲染端的下拉过滤不是保证，选了私钥凭证去连只吃口令的方式
    // 等于拿空口令握手，宁可当场报「需要口令」
    if (!authKindsFor(methodId).includes(picked.kind)) picked.needsPrompt = true;
    return picked;
  };
  const auth = store.resolveAssetAuth(asset, methodId);
  if (!reask && !auth.needsPrompt) return { auth, askAgain };
  const asked = await askAgain(reask ? 'rejected' : 'missing');
  // 取消、超时与窗口销毁都是 null，不能跟「填了但口令为空」混成同一句报错
  if (!asked) {
    throw Object.assign(new Error(en ? 'Credential entry canceled' : '已取消输入凭证'), { code: 'AUTH_CANCELED' });
  }
  if (asked.needsPrompt) {
    throw Object.assign(new Error(en ? 'Password is required' : '需要口令'), { code: 'AUTH_REQUIRED' });
  }
  return { auth: asked, askAgain };
}

const isDev = !!process.env.VITE_DEV_SERVER_URL;

/** 页面只能留在自己的应用内：dev 走 Vite 源，prod 走 file://，其余导航一律拦下。 */
function isInternalUrl(url) {
  if (isDev) {
    try {
      return new URL(url).origin === new URL(process.env.VITE_DEV_SERVER_URL).origin;
    } catch (_) {
      return false;
    }
  }
  return typeof url === 'string' && url.startsWith('file:');
}

/**
 * 每个窗口的 webContents 都带同一份 preload，所以导航与开窗守卫必须按内容统一挂：
 * 页面里的 window.open 或链接跳转不能生出一个没人管理的窗口，也不能把宿主页面换成外部地址。
 */
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-navigate', (e, url) => {
    if (!isInternalUrl(url)) {
      logger && logger.warn('app', 'blocked navigation to external url', { url: String(url).slice(0, 200) });
      e.preventDefault();
    }
  });
  contents.setWindowOpenHandler(({ url }) => {
    logger && logger.warn('app', 'blocked window.open', { url: String(url).slice(0, 200) });
    return { action: 'deny' };
  });
});

/** 生产模式：Chromium 通过 file:// 读 asar FUSE 偶尔会遇到 "还没 ready" 的瞬态，
 *  等一下重试通常就能过。dev 模式走 HTTP server 不需要这套。 */
const INDEX_HTML_PATH = path.join(__dirname, '..', 'dist', 'index.html');
const LOAD_MAX_RETRY = 3;
const LOAD_RETRY_MS = 80;
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

async function loadIndexWithRetry(target, hash) {
  for (let attempt = 1; attempt <= LOAD_MAX_RETRY; attempt += 1) {
    try {
      await target.loadFile(INDEX_HTML_PATH, {
        query: { t: String(Date.now() + attempt) },
        hash: hash || undefined,
      });
      return;
    } catch (err) {
      if (attempt >= LOAD_MAX_RETRY) throw err;
      await sleep(LOAD_RETRY_MS);
    }
  }
}

// ---------- Single instance lock ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  return;
}
app.on('second-instance', () => {
  showMainWindow();
});

function send(channel, payload) {
  // Broadcast to all windows so SFTP child windows receive progress events. During teardown the
  // webContents can already be gone while the BrowserWindow still reports itself as alive.
  BrowserWindow.getAllWindows().forEach((w) => {
    if (w && !w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send(channel, payload);
  });
}

/** SFTP 面板是唯一消费传输事件的后端窗口；面板不在（已关）就丢弃，不留给别的窗口当噪声。 */
function sendToPanel(channel, payload) {
  if (!sftpPanel || sftpPanel.isDestroyed() || sftpPanel.webContents.isDestroyed()) return;
  try {
    sftpPanel.webContents.send(channel, payload);
  } catch (_) {}
}

/** Targeted send used by SSH events: only the window currently hosting the session needs them. */
function sendToOwner(channel, payload, ownerId) {
  const owner = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && !w.webContents.isDestroyed() && w.webContents.id === ownerId);
  if (!owner) return;
  try {
    owner.webContents.send(channel, payload);
  } catch (_) {}
}

/** The detached group hosting a session tab, or null while it lives in the main window. */
function groupOf(tabId) {
  const group = detachedGroups.get(tabGroup.get(tabId));
  return group && !group.window.isDestroyed() ? group : null;
}

/** Which window hosts a session tab's view: its detached group window, else the main window. */
function sessionHostWindow(tabId) {
  const group = groupOf(tabId);
  return group ? group.window : win;
}

/**
 * A drag-detach resolves the release point from the live OS cursor here: Chromium delivers no
 * usable coordinates once the pointer has left the window, but dragend still reaches the renderer.
 * A release over the bar of the window the drag started from is a reorder/cancel, never a detach,
 * and every host window has a bar now — so each window publishes its own rect and hit tests use it.
 */
function tabbarScreenRect(wcId) {
  const held = tabbarRects.get(wcId);
  if (!held) return null;
  const w = held.window;
  if (!w || w.isDestroyed() || w.isMinimized() || !w.isVisible()) return null;
  const content = w.getContentBounds();
  const zoom = w.webContents.isDestroyed() ? 1 : w.webContents.getZoomFactor();
  const rect = held.rect;
  return {
    x: content.x + Math.round(rect.x * zoom),
    y: content.y + Math.round(rect.y * zoom),
    width: Math.round(rect.width * zoom),
    height: Math.round(rect.height * zoom),
  };
}

/**
 * Chromium hands a drag to whichever window is on top under the cursor, so a bar can only accept a
 * tab from another window while that window sits forward. Bringing *every* other host window forward
 * at dragstart made in-window reordering drop onto whoever happened to cover the bar, so the drag
 * instead polls the OS cursor and moves forward only the window whose bar the cursor is over — the
 * bar it started from counts too, so pulling back re-localises the reorder. Only moveTop is used:
 * toggling always-on-top would leave the window below the rest of the OS after the drag.
 */
const DOCK_POLL_MS = 90;
let dockRaise = null;

const hostWindows = () =>
  [win, ...Array.from(detachedGroups.values()).map((group) => group.window)].filter((w) => w && !w.isDestroyed());

const overBar = (w, point) => {
  if (!w || w.isDestroyed() || w.webContents.isDestroyed()) return false;
  const rect = tabbarScreenRect(w.webContents.id);
  return !!rect && point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
};

function pollDockTarget() {
  if (!dockRaise) return;
  const source = dockRaise.source;
  if (source.isDestroyed() || source.webContents.isDestroyed()) {
    restoreDockTargets();
    clearDockGhosts();
    return;
  }
  const point = screen.getCursorScreenPoint();
  const hit = overBar(source, point)
    ? source
    : hostWindows().find((w) => w !== source && overBar(w, point));
  if (!hit || hit === dockRaise.forward) return;
  hit.moveTop();
  dockRaise.forward = hit;
}

function raiseDockTargets(source) {
  if (dockRaise || !source) return;
  if (hostWindows().length < 2) return;
  dockRaise = { source, forward: null, focusBack: BrowserWindow.getFocusedWindow(), timer: setInterval(pollDockTarget, DOCK_POLL_MS) };
}

/** 把窗口提到最前并交给它焦点——投放成功后用户要看的正是接收方。 */
function raiseWindow(w) {
  if (!w || w.isDestroyed()) return;
  if (w.isMinimized()) w.restore();
  w.moveTop();
  w.focus();
}

/** 拖放结束时所有宿主窗口都可能还留着落点提示，统一收回（源窗口没了就不会发 dragleave）。 */
function clearDockGhosts() {
  for (const w of hostWindows()) {
    if (!w.webContents.isDestroyed()) w.webContents.send('session:dock-clear', {});
  }
}

function restoreDockTargets(keepTop) {
  if (!dockRaise) return;
  const held = dockRaise;
  dockRaise = null;
  clearInterval(held.timer);
  if (keepTop && !keepTop.isDestroyed()) {
    raiseWindow(keepTop);
    return;
  }
  if (held.source && !held.source.isDestroyed()) held.source.moveTop();
  // 抬层不能把键盘从正在拖的窗口抢走。
  const back = held.focusBack;
  if (back && !back.isDestroyed() && !back.isFocused()) back.focus();
}

/** 主窗口可能正在关闭，回灌与广播都要先确认它还在。 */
function sendToHost(channel, payload) {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send(channel, payload);
}

/** Snapshot of one group's tabs, in bar order, for the window that hosts them. */
function groupSnapshot(group) {
  const tabs = group.tabIds.map((tabId) => detachedTabs.get(tabId)).filter(Boolean);
  return { groupId: group.id, tabs: tabs.map((tab) => ({ ...tab })) };
}

function sendGroup(group) {
  if (!group || group.window.isDestroyed()) return;
  group.window.webContents.send('session:group', groupSnapshot(group));
}

function sendHostTabState(tab) {
  sendToHost('session:tab-state', {
    tabId: tab.id,
    connState: tab.connState,
    liveSessionId: tab.liveSessionId,
  });
}

function showMainWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.setSkipTaskbar(false);
  win.focus();
}

function doMinimizeToTray() {
  if (win && !win.isDestroyed()) {
    win.setSkipTaskbar(true);
    win.hide();
  }
}

function doQuit() {
  trayDestroying = true;
  app.quit();
}

function handleCloseIntent() {
  const settings = store && store.getSettings ? store.getSettings() : {};
  const useTray = !!tray;
  const prefs = settings.closeAction || 'ask'; // 'ask' | 'minimize' | 'quit'

  // 明确偏好：直接走
  if (prefs === 'minimize' && useTray) {
    doMinimizeToTray();
    return;
  }
  if (prefs === 'quit' || !useTray) {
    doQuit();
    return;
  }

  // ask（默认）：通知渲染进程弹自定义对话框
  if (win && !win.isDestroyed()) {
    win.webContents.send('app:close-prompt');
  } else {
    doMinimizeToTray();
  }
}

function createTray() {
  const iconFile = process.platform === 'win32' ? 'icon.ico' : 'icon-32.png';
  const iconPath = path.join(__dirname, 'assets', iconFile);
  let trayIcon;
  try {
    trayIcon = nativeImage.createFromPath(iconPath);
    if (!trayIcon || trayIcon.isEmpty()) {
      trayIcon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.png'));
    }
  } catch (_) {
    trayIcon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.png'));
  }
  if (!trayIcon || trayIcon.isEmpty()) {
    trayIcon = nativeImage.createFromDataURL(
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAFklEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    );
  }

  try {
    tray = new Tray(trayIcon);
    tray.setToolTip('NovoTerminal');
    rebuildTrayMenu();
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
  } catch (e) {
    console.error('[tray] failed to create tray icon:', e.message);
    tray = null;
  }
}

function rebuildTrayMenu() {
  if (!tray) return;
  const en = store.getSettings().lang === 'en';
  const menu = Menu.buildFromTemplate([
    { label: en ? 'Open Main Window' : '打开主窗口', click: () => showMainWindow() },
    { type: 'separator' },
    { label: en ? 'Quit NovoTerminal' : '退出 NovoTerminal', click: () => { trayDestroying = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
}

function destroyTray() {
  if (tray) {
    try { tray.destroy(); } catch (_) {}
    tray = null;
  }
}

/** Settings zoom (percent) is applied to every window's webContents, incl. detached/sftp ones */
function applyZoom() {
  const z = Number(store.getSettings().zoom) || 100;
  const factor = Math.min(2, Math.max(0.5, z / 100));
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.setZoomFactor(factor);
  }
}

/**
 * 窗口默认尺寸统一挂主窗口的基准尺寸上：主窗口取工作区比例，子窗口再取这个基准的比例。
 * 基准来自工作区而非主窗口当前 bounds，所以用户拉伸主窗口时子窗口不会跟着变，但三档比例同一基准换算，
 * 换机器或换分辨率后彼此的相对大小保持一致。floor 只在小屏兜底，不会超出基准区域。
 * workAreaSize 是 DIP，已含系统缩放。
 */
const MAIN_WIN = { rw: 0.875, rh: 0.897, floorW: 1375, floorH: 805 };
// 拆分会话多为放大看单条终端/桌面，需接近主窗口但露出主窗口边缘以便拖回；SFTP 本地+远端双栏加传输队列最吃宽度
const SESSION_WIN = { rw: 0.76, rh: 0.84, floorW: 900, floorH: 560 };
const SFTP_WIN = { rw: 0.82, rh: 0.88, floorW: 1000, floorH: 640 };

function sizedTo(base, { rw, rh, floorW, floorH }) {
  return {
    width: Math.min(base.width, Math.max(floorW, Math.round(base.width * rw))),
    height: Math.min(base.height, Math.max(floorH, Math.round(base.height * rh))),
  };
}

/** 主窗口在指定工作区上的尺寸；子窗口都以此为基准 */
function mainWinSize(area) {
  return sizedTo(area || screen.getPrimaryDisplay().workAreaSize, MAIN_WIN);
}

function createWindow() {
  const size = mainWinSize();
  // 窗口底色必须跟持久化主题一致：写死深色时浅色主题会先闪一块深底，再被启动画面覆盖
  const bootLight = resolveInitialTheme() === 'light';
  win = new BrowserWindow({
    width: size.width,
    height: size.height,
    minWidth: 960,
    minHeight: 600,
    title: 'NovoTerminal',
    // 首帧画好之前不显示窗口：否则窗口会先拿底色（甚至上一帧）露一下，观感上就是"主页闪一下再进启动画面"
    show: false,
    backgroundColor: bootLight ? '#f5f7fa' : '#0f1419',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[load-fail]', code, desc, url);
  });

  // 首帧（启动画面）画好后再显示；超时兜底，避免 ready-to-show 不触发时窗口永不出现
  let shown = false;
  const reveal = () => {
    if (shown || !win || win.isDestroyed()) return;
    shown = true;
    win.show();
  };
  win.once('ready-to-show', reveal);
  setTimeout(reveal, 3000);
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) {
      console.error('[renderer]', message);
      logStore && logStore.error('renderer', message);
    }
  });

  // Close → delegate to handleCloseIntent (prefs or renderer custom prompt)
  win.on('close', (e) => {
    // 退出流程里会话已经回收完，此时弹关闭询问会让应用卡在"窗口还在、会话全死"的状态。
    if (trayDestroying || appQuitting) return;
    e.preventDefault();
    handleCloseIntent();
  });
  win.on('closed', resetAuthCache);
  win.webContents.on('render-process-gone', resetAuthCache);
  win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) resetAuthCache();
  });

  if (isDev) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL);
    win.webContents.openDevTools({ mode: 'detach' });
  } else {
    // 主窗口无 hash，不需要 retry 包装；createWindow 会在 app ready 后由 whenReady 预热 asar
    win.loadFile(INDEX_HTML_PATH, { query: { t: String(Date.now()) } });
  }
}

/**
 * Explorer's CF_HDROP never reaches Electron — Chromium only surfaces formats it knows, so
 * readBuffer('CF_HDROP') is empty and FileNameW carries one item. Ask the shell for the list.
 */
function readWinClipboardFiles() {
  const cmd = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;(Get-Clipboard -Format FileDropList).FullName';
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-Command', cmd], { timeout: 4000, windowsHide: true }, (err, stdout) => {
      if (err) {
        logger.warn('sftp', 'clipboard file list failed', { code: err.code, message: err.message });
        return resolve([]);
      }
      resolve(String(stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
    });
  });
}

/** 文件编辑器必须是可执行程序：Windows 只认扩展名（X_OK 在那边等于写权限判定），类 Unix 认 X_OK 且必须是普通文件。 */
function isProgramPath(p) {
  if (process.platform === 'win32') return /\.(exe|com)$/i.test(p) && fs.existsSync(p);
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch (_) {
    return false;
  }
}

/** 私钥文件必须是文本私钥：PEM 各家族、SSH2 与 PuTTY PPK 都认，二进制一律不认。 */
function isPrivateKeyFileText(text) {
  if (typeof text !== 'string' || !text || text.indexOf('\0') >= 0) return false;
  return (
    /-{3,}\s*(BEGIN|START)[A-Z0-9 ]*PRIVATE KEY/.test(text.slice(0, 200)) ||
    /^(sshprivate-v1|PuTTY-User-Key-File-)/.test(text)
  );
}

function untrustedSenderError() {
  return Object.assign(new Error('Untrusted SSH IPC sender'), { code: 'SSH_OWNER' });
}

/** IPC 入口的信任门：只允许本应用自己的页面、由主框架发起，且必须挂在某个窗口上。 */
function assertTrustedSender(event) {
  const sender = event.sender;
  if (!sender || sender.isDestroyed()) throw untrustedSenderError();
  const url = new URL(sender.getURL());
  const trusted = isDev
    ? url.origin === new URL(process.env.VITE_DEV_SERVER_URL).origin
    : url.protocol === 'file:' && path.resolve(fileURLToPath(url)) === path.resolve(__dirname, '..', 'dist', 'index.html');
  if (!trusted || !BrowserWindow.fromWebContents(sender) || event.senderFrame !== sender.mainFrame) {
    throw untrustedSenderError();
  }
}

function handle(channel, fn, withSender = false) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      if (withSender) {
        assertTrustedSender(event);
        trackSshOwner(event.sender);
        return await fn(event.sender, ...args);
      }
      return await fn(...args);
    } catch (err) {
      logStore &&
        logStore.error('ipc', channel, {
          message: err.message,
          code: err.code || 'ERROR',
        });
      return { __error: true, message: err.message, code: err.code || 'ERROR' };
    }
  });
}

function unwrap(result) {
  if (result && result.__error) {
    const e = new Error(result.message);
    e.code = result.code;
    throw e;
  }
  return result;
}

/** 去掉 AI 服务里的 API Key，其余字段原样保留。 */
function withoutAiKeys(settings) {
  const ai = settings && settings.ai;
  if (!ai || !Array.isArray(ai.services)) return settings;
  return { ...settings, ai: { ...ai, services: ai.services.map((s) => ({ ...s, apiKey: '' })) } };
}

/**
 * 首页监控的独立 SSH 连接也要过主机密钥校验：新指纹在主窗口弹确认框（与终端连接同一套文案），
 * 已知指纹沿用本地记录。监控没有会话发起窗口，统一挂主窗口。
 */
function homeHostKeyVerifier() {
  return createHostKeyVerifier({
    log: logger,
    confirm: async ({ host, port, fingerprint, keyType, signal }) => {
      if ((signal && signal.aborted) || !win || win.isDestroyed()) return false;
      const en = store.getSettings().lang === 'en';
      const response = await dialog.showMessageBox(win, {
        type: 'warning',
        title: en ? 'SSH host identity' : 'SSH 主机身份确认',
        message: en ? 'Trust this new SSH host key?' : '是否信任此 SSH 主机的新密钥？',
        detail:
          `${host}:${port}\n${keyType}\nSHA256:${fingerprint}\n\n` +
          (en ? 'Verify this fingerprint with the server administrator before accepting.' : '请先与服务器管理员核对指纹，再接受并保存。'),
        buttons: en ? ['Cancel', 'Accept and save'] : ['取消', '接受并保存'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal,
      });
      return !win.isDestroyed() && !(signal && signal.aborted) && response.response === 1;
    },
  });
}

/** Key 只有设置页用得上，所以只交给宿主窗口；拆分窗与 SFTP 窗拿到的副本一律去掉 Key。 */
function isMainWindow(sender) {
  return !!win && !win.isDestroyed() && BrowserWindow.fromWebContents(sender) === win;
}

/** 首帧主题：窗口底色与启动画面都要用同一个值，避免「先深后浅」闪一下。 */
function resolveInitialTheme() {
  const theme = (store && store.getSettings && store.getSettings().theme) || 'system';
  const light = theme === 'light' || (theme === 'system' && !nativeTheme.shouldUseDarkColors);
  return light ? 'light' : 'dark';
}

/**
 * 系统标题栏跟随应用主题：Windows 的标题栏/窗口边框、macOS 的工具条与红绿灯底衬、Linux 的 GTK
 * 标题栏都由 Chromium 按 themeSource 决定明暗，不写这个值就只有「跟随系统」一种行为，应用切深色
 * 时顶上会压着一条浅色栏。必须写设置值（system/light/dark）而不是解析后的 light/dark，写成解析值
 * 会让 system 主题失去跟随系统的能力（shouldUseDarkColors 被自己写死）。
 * theme 传空时取已落盘的设置；返回真正写进去的值。
 */
function applyNativeTheme(theme) {
  const wanted = theme || (store && store.getSettings && store.getSettings().theme) || 'system';
  const source = SETTING_THEMES.includes(wanted) ? wanted : 'system';
  if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source;
  return source;
}

/**
 * 主题变更要落到每个已开窗口：子窗口的 store 不会自己重新读设置，只靠发起方 refresh() 只能刷新
 * 自己那一份。这里只广播主题，不落盘——设置页的预览和保存都走这条，取消时把已保存的值再发一次
 * 就退回去了。
 * preview 是设置页的临时预览：接收方只重贴样式，不能把它当已保存值写进本地快照。
 */
function publishTheme(theme, appearance, preview) {
  const source = applyNativeTheme(theme);
  const settings = store && store.getSettings ? store.getSettings() : {};
  send('theme:changed', {
    theme: source,
    preview: !!preview,
    // 预览时外观字段来自设置页表单，保存时直接读已落盘的设置
    appearance: appearance || { ...appearanceOf(settings), theme: source },
  });
  return source;
}

/**
 * 开机自启写进系统登录项。Linux 下 Electron 不支持该能力，直接跳过；
 * 启动与设置保存各同步一次，保证登录项与设置值不会长期分叉。
 */
function applyAutoLaunch(enabled) {
  // 开发态注册登录项会指向 electron.exe，只有在打包产物里才有意义
  if (!app.isPackaged || process.platform === 'linux') return;
  try {
    const openAtLogin = !!enabled;
    if (app.getLoginItemSettings().openAtLogin !== openAtLogin) {
      app.setLoginItemSettings({ openAtLogin });
    }
  } catch (e) {
    logger.warn('settings', 'auto launch update failed', { message: e.message });
  }
}

function registerIpc() {
  // preload 首帧前同步读取，只回主题，不带任何输入
  ipcMain.on('app:initial-theme', (event) => {
    event.returnValue = resolveInitialTheme();
  });
  // 快照会进每个窗口的 store，AI 配置里的凭证不能跟着扩散
  handle('store:snapshot', () => {
    const snap = store.snapshot();
    return snap && snap.settings ? { ...snap, settings: withoutAiKeys(snap.settings) } : snap;
  });
  // 设置页的主题是「先预览、保存才落盘」：预览只把系统标题栏和已开窗口切过去，不写库，
  // 关掉弹窗时页面再发一次已保存的值就退回去了。只认主窗口，别处不能改全局外观。
  // payload 可以是主题字符串（旧调用），也可以是 { theme, appearance }（带主题色/背景的完整预览）。
  handle('theme:preview', (sender, payload) => {
    if (!isMainWindow(sender)) throw untrustedSenderError();
    const p = payload && typeof payload === 'object' ? payload : { theme: payload };
    return publishTheme(p.theme, p.appearance ? { ...p.appearance, theme: p.theme } : null, true);
  }, true);
  /**
   * 背景图上传：渲染端把文件字节传过来，这里只落盘到数据目录的 backgrounds/。
   * 文件名由主进程生成，渲染端给的原始文件名只用来取扩展名，杜绝路径穿越。
   */
  handle('appearance:upload-bg-image', async (sender, payload) => {
    if (!isMainWindow(sender)) throw untrustedSenderError();
    const prepared = prepareBackgroundUpload(payload);
    const dir = store.backgroundsDir();
    const target = path.join(dir, prepared.name);
    await fs.promises.writeFile(target, prepared.bytes);
    // 旧图不再被引用就清掉，避免 backgrounds 目录越攒越大。
    // 当前设置还在引用的那张要留着：设置页换图后没保存就取消，回滚还得靠它。
    const prev = String(store.getSettings().bgImage || '');
    for (const f of await fs.promises.readdir(dir).catch(() => [])) {
      if (f !== prepared.name && f !== prev) await fs.promises.rm(path.join(dir, f), { force: true }).catch(() => {});
    }
    logger.info('settings', 'background image uploaded', {
      name: prepared.name,
      bytes: prepared.bytes.length,
      replaced: !!prev,
    });
    return { name: prepared.name };
  }, true);
  /** 清除背景图：删文件并清设置（设置本身由渲染端随后保存） */
  handle('appearance:clear-bg-image', async (sender) => {
    if (!isMainWindow(sender)) throw untrustedSenderError();
    const dir = store.backgroundsDir();
    for (const f of await fs.promises.readdir(dir).catch(() => [])) {
      await fs.promises.rm(path.join(dir, f), { force: true }).catch(() => {});
    }
    return true;
  }, true);
  handle('clipboard:read-text', () => {
    try {
      return clipboard.readText() || '';
    } catch (_) {
      return null;
    }
  }, true);
  handle('clipboard:write-text', (text) => {
    try {
      clipboard.writeText(text == null ? '' : String(text));
      return true;
    } catch (_) {
      return false;
    }
  });
  handle('app:open-external', async (sender, url) => {
    // 交给系统打开的只允许网页与邮件协议：file:/ UNC 会把本机目录和网络共享摊给外部程序
    const target = typeof url === 'string' ? url.trim() : '';
    if (!/^https?:\/\//i.test(target) && !/^mailto:/i.test(target)) {
      logger.warn('shell', 'external open rejected', { scheme: target.slice(0, 40) });
      return false;
    }
    try {
      await shell.openExternal(target);
      return true;
    } catch (e) {
      logger.warn('shell', 'external open failed', { message: e.message });
      return false;
    }
  }, true);
  handle('update:check', async () => {
    const current = app.getVersion();
    const cur = parseVersion(current);
    const probed = await probeReleases();
    if (probed.failure) {
      logger.warn('update', 'update check failed', {
        current,
        timing: probed.timing,
        failure: probed.failure,
      });
      throw Object.assign(new Error(probed.failure || 'no releases found'), { code: 'UPDATE_UNAVAILABLE' });
    }
    const best = probed.best;
    // 被忽略的版本按数值比较，避免标签大小写/前缀差异（V1.0.0 与 1.0.0 视为同一版本）
    const skipped = String((store.getSettings() || {}).skippedUpdateVersion || '').trim();
    const skippedVer = parseVersion(skipped);
    const ignored = !!(best && skippedVer && skippedVer.every((n, i) => n === best.version[i]));
    // hasUpdate 只看版本是否更新；是否因忽略而不打扰用户交给渲染端按启动/手动区分
    const hasUpdate = !!(cur && best && isNewerVersion(best.version, cur));
    logger.info('update', 'update checked', {
      current,
      latest: best ? best.tag : '',
      skipped,
      ignored,
      timing: probed.timing,
      failure: probed.failure,
      hasUpdate,
    });
    return {
      current,
      hasUpdate,
      ignored,
      latest: hasUpdate ? best.tag : '',
      notes: hasUpdate ? best.notes : '',
      url: best ? best.url : RELEASES_PAGE,
      // 「还没有发行版」和「已是最新」两种情况给不同反馈；ignored 由渲染端决定是否打扰
      reason: hasUpdate ? '' : best ? 'up_to_date' : 'no_release',
      // 更新形态决定渲染端给什么按钮：auto 可直接下载并重启安装，dmg 只下载安装器，manual 只能去发布页
      mode: updater.mode(),
      // 命中的下载源：gitee / github，仅用于日志与排障，两个源走同一条下载路径
      source: best ? best.source : '',
    };
  });
  /**
   * 下载更新：两个源同一条路径。先由 resolveLatestRelease 选定源（Gitee 优先），
   * 再从该源的发行版资产里挑出当前平台的安装包直接下载。
   * 进度经 update:event 广播，渲染端的弹窗据此画进度条。
   */
  handle('update:download', async () => {
    if (updater.mode() === 'manual') {
      throw Object.assign(new Error('this build has no in-app update'), { code: 'UPDATE_UNAVAILABLE' });
    }
    const best = await resolveLatestRelease();
    if (!best) {
      throw Object.assign(new Error('no release found'), { code: 'UPDATE_UNAVAILABLE' });
    }
    let asset = updater.pickInstallerAsset(best.assets);
    // 命中的源缺当前平台资产（例如镜像还没同步全）时，换另一个源再试一次
    if (!asset) {
      const other = best.source === 'gitee'
        ? await fetchGithubRelease().catch(() => null)
        : await fetchGiteeRelease().catch(() => null);
      asset = other ? updater.pickInstallerAsset(other.assets) : null;
      if (asset) logger.info('update', 'installer taken from the other source', { source: other.source });
    }
    if (!asset) {
      throw Object.assign(new Error('no installer for this platform'), { code: 'UPDATE_UNAVAILABLE' });
    }
    return updater.downloadInstaller(asset);
  }, true);
  handle('update:install', async () => updater.install(), true);
  handle('store:create-group', (sender, p) => unwrap(store.createGroup(p)), true);
  handle('store:update-group', (sender, gid, p) => unwrap(store.updateGroup(gid, p)), true);
  handle('store:reorder-groups', (sender, p) => unwrap(store.reorderGroups(p)), true);
  handle('store:reorder-asset', (sender, p) => unwrap(store.reorderAsset(p)), true);
  handle('store:delete-group', (sender, gid) => unwrap(store.deleteGroup(gid)), true);
  handle('store:create-asset', (sender, gid, p) => unwrap(store.createAsset(gid, p)), true);
  handle('store:update-asset', (sender, aid, p) => unwrap(store.updateAsset(aid, p)), true);
  handle('store:delete-asset', (sender, aid) => unwrap(store.deleteAsset(aid)), true);
  handle('store:remove-recent', (sender, p) => unwrap(store.removeRecent(p && p.id, p && p.method)), true);
  /**
   * 凭证入库前的两道边界：长度由 store 报错（不静默截断），私钥必须当场就能按给定口令解析。
   * 后者是为了别让「加密私钥没填口令」混到连接时才报「无法解析私钥」——那时用户已看不出
   * 是没存口令还是内容被剪过；解析用的就是连接同一条 parseKey 判定。
   */
  function prepareCredentialPayload(payload) {
    const src = store.assertCredentialSecrets(payload);
    if (src.kind !== 'key' || !src.privateKey) return src;
    if (!isPrivateKeyUsable(src.privateKey, src.passphrase)) {
      throw Object.assign(
        new Error(store.L(
          '私钥无法解析：请确认内容完整，加密私钥必须填写口令',
          'Private key cannot be parsed — check the content, and set the passphrase for an encrypted key'
        )),
        { code: 'CREDENTIAL_KEY_UNREADABLE' }
      );
    }
    return src;
  }

  handle('credential:create', (sender, p) => unwrap(store.createCredential(prepareCredentialPayload(p))), true);
  handle('credential:update', (sender, cid, p) => unwrap(store.updateCredential(cid, prepareCredentialPayload(p))), true);
  handle('credential:delete', (sender, cid) => unwrap(store.deleteCredential(cid)), true);
  handle('credential:reorder', (sender, p) => unwrap(store.reorderCredential(p)), true);
  /** 凭证的秘密字段只从这条通道离开主进程：限宿主窗口，且必须先过系统身份验证。 */
  handle('credential:reveal', async (sender, cid) => {
    if (!isMainWindow(sender)) {
      throw Object.assign(new Error('credential reveal is limited to the main window'), {
        code: 'CREDENTIAL_SCOPE',
      });
    }
    const lang = store.getSettings().lang;
    const auth = await verifySystemAuth(store.L('查看凭证内容', 'Reveal credential'), mainWindowHwnd(), {
      lang,
      log: logger,
    });
    if (!auth.ok) {
      throw Object.assign(
        new Error(auth.message || (lang === 'en' ? 'System identity verification failed' : '系统身份验证失败')),
        { code: auth.code || 'AUTH_FAILED' }
      );
    }
    logger.info('credentials', 'credential revealed', { credentialId: cid });
    return store.requireCredential(cid);
  }, true);
  /** 私钥文件浏览：只挑文件、读内容回渲染端填表，落库仍走 credential:create/update；取消回 null。 */
  handle('credential:browse-key', async (sender) => {
    if (!isMainWindow(sender)) {
      throw Object.assign(new Error('credential key pick is limited to the main window'), {
        code: 'CREDENTIAL_SCOPE',
      });
    }
    const en = store.getSettings().lang === 'en';
    const r = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      title: en ? 'Select private key file' : '选择私钥文件',
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const p = r.filePaths[0];
    // 私钥文件按约定都是文本封装（含 OpenSSH 与 PPK 的 base64 段），超限或带 NUL 一律不收
    const st = await fs.promises.stat(p);
    if (!st.isFile()) throw Object.assign(new Error('picked path is not a file'), { code: 'NOT_PRIVATE_KEY' });
    if (st.size > CREDENTIAL_SECRET_MAX) {
      logger.warn('credentials', 'private key pick rejected', { path: p, size: st.size });
      throw Object.assign(new Error('private key file is too large'), { code: 'KEY_TOO_LARGE' });
    }
    const content = await fs.promises.readFile(p, 'utf8');
    if (!isPrivateKeyFileText(content)) {
      logger.warn('credentials', 'private key pick rejected', { path: p, reason: 'not-a-private-key' });
      throw Object.assign(new Error('picked file is not a private key'), { code: 'NOT_PRIVATE_KEY' });
    }
    logger.info('credentials', 'private key loaded', { path: p, bytes: st.size });
    return { content };
  }, true);
  handle('store:settings', (sender) => {
    const s = store.getSettings();
    return isMainWindow(sender) ? s : withoutAiKeys(s);
  }, true);
  handle('store:update-settings', (sender, patch) => {
    const clean = patch && typeof patch === 'object' ? { ...patch } : {};
    // 存储位置只经 app:browse-data-path 走 switchDataPath 生效，那里会一起搬日志与 AI 会话；
    // 从这条通道写 dataPath 会让指针文件、日志目录和数据文件三者分家，一律拒收。
    delete clean.dataPath;
    // AI 配置由主进程收敛类型与取值范围，渲染端递来的对象不直接落盘
    if ('ai' in clean) clean.ai = normalizeAi(clean.ai);
    if ('logTotalMb' in clean) clean.logTotalMb = clampedLogTotalMb(clean.logTotalMb);
    if ('fileEditor' in clean) {
      const editor = String(clean.fileEditor == null ? '' : clean.fileEditor).trim().slice(0, 1000);
      // 文件编辑器最终交给 spawn，变更过的那条路径要走与选择器同一道可执行文件闸门；
      // 原样回存的旧值不重判，否则程序被卸载或移到别处后连其它设置都保存不了。
      if (editor && editor !== String(store.getSettings().fileEditor || '') && !isProgramPath(editor)) {
        logger.warn('settings', 'file editor update rejected', { path: editor });
        throw Object.assign(new Error('file editor is not an executable program'), { code: 'INVALID_EDITOR' });
      }
      clean.fileEditor = editor;
    }
    if ('zoom' in clean) clean.zoom = clampedZoom(clean.zoom);
    if ('theme' in clean && !SETTING_THEMES.includes(clean.theme)) clean.theme = 'system';
    if ('lang' in clean) clean.lang = clean.lang === 'en' ? 'en' : 'zh';
    if ('closeAction' in clean && !SETTING_CLOSE_ACTIONS.includes(clean.closeAction)) clean.closeAction = 'ask';
    if ('autoUpdateCheck' in clean) clean.autoUpdateCheck = !!clean.autoUpdateCheck;
    if ('autoLaunch' in clean) clean.autoLaunch = !!clean.autoLaunch;
    // 外观：预设 id 只做长度收敛，具体配色表在渲染端；主题色只认十六进制
    if ('bgPreset' in clean) clean.bgPreset = String(clean.bgPreset || '').trim().slice(0, 40);
    if ('bgCustom' in clean) clean.bgCustom = cleanHexColor(clean.bgCustom);
    if ('fontSize' in clean) {
      clean.fontSize = SETTING_FONT_SIZES.includes(clean.fontSize) ? clean.fontSize : 'normal';
    }
    if ('accentColor' in clean) clean.accentColor = cleanHexColor(clean.accentColor);
    if ('bgImage' in clean) clean.bgImage = String(clean.bgImage || '').trim().slice(0, 120);
    if ('uiOpacity' in clean) clean.uiOpacity = cleanOpacity(clean.uiOpacity);
    if ('terminalTheme' in clean) clean.terminalTheme = sanitizeTerminalTheme(clean.terminalTheme);
    if ('skippedUpdateVersion' in clean) clean.skippedUpdateVersion = String(clean.skippedUpdateVersion || '').trim().slice(0, 60);
    if ('shortcuts' in clean) clean.shortcuts = sanitizeShortcuts(clean.shortcuts);
    const s = unwrap(store.updateSettings(clean));    if ('logTotalMb' in clean) logStore.setTotalBytes(clean.logTotalMb * MB);
    applyZoom();
    if ('autoLaunch' in clean) applyAutoLaunch(clean.autoLaunch);
    rebuildTrayMenu();
    // 落盘后按设置值广播一次，已打开的子窗口才会跟着换（预览是临时的，这条才是永久生效）
    if ('theme' in clean || 'bgPreset' in clean || 'bgCustom' in clean || 'accentColor' in clean
      || 'fontSize' in clean || 'uiOpacity' in clean || 'bgImage' in clean || 'terminalTheme' in clean) {
      publishTheme(clean.theme || undefined);
    }
    // AI 只记汇总，服务清单里有 baseUrl 与凭证，不进日志
    const ai = clean.ai;
    logger.info('settings', 'settings updated', {
      keys: Object.keys(clean).sort().join(','),
      theme: clean.theme,
      lang: clean.lang,
      zoom: clean.zoom,
      font: clean.font,
      closeAction: clean.closeAction,
      autoLaunch: clean.autoLaunch,
      logTotalMb: clean.logTotalMb,
      shortcuts: clean.shortcuts ? Object.keys(clean.shortcuts).length : undefined,
      logDir: logStore.dir,
      aiEnabled: ai ? ai.enabled : undefined,
      aiPermission: ai ? ai.permission : undefined,
      aiServices: ai ? ai.services.length : undefined,
      aiModels: ai ? ai.services.reduce((n, sv) => n + sv.models.length, 0) : undefined,
    });
    // 回包里带着 AI Key，所以与 store:settings 共用同一道闸门：只有宿主窗口拿得到完整设置。
    return isMainWindow(sender) ? { ...s } : withoutAiKeys(s);
  }, true);
  /** Get the current main window HWND so the native auth dialog can be parented to it */
  function mainWindowHwnd() {
    if (process.platform !== 'win32') return 0;
    try {
      const bw = BrowserWindow.getFocusedWindow() || win;
      if (!bw || bw.isDestroyed()) return 0;
      const buf = bw.getNativeWindowHandle();
      return buf ? buf.readUInt32LE(0) : 0;
    } catch (_) {
      return 0;
    }
  }

  handle('app:verify-system-auth', async (reason) => verifySystemAuth(reason, mainWindowHwnd(), {
    lang: store.getSettings().lang, log: logger,
  }));

  // Renderer resolved the "close window" custom prompt
  handle('app:resolve-close', async (sender, payload) => {
    // 这条通道能直接退出整个应用，只认主窗口：关闭确认对话框只可能来自主窗口
    if (!isMainWindow(sender)) throw untrustedSenderError();
    const action = payload && payload.action === 'quit' ? 'quit' : 'minimize';
    if (payload && payload.remember) {
      try { store.updateSettings({ closeAction: action }); } catch (_) {}
    }
    if (action === 'quit') {
      doQuit();
    } else {
      doMinimizeToTray();
    }
    return true;
  }, true);
  /** 快捷键：最小化当前窗口 */
  handle('app:minimize-window', async (sender) => {
    const w = BrowserWindow.fromWebContents(sender);
    if (!w || w.isDestroyed()) return { ok: false };
    w.minimize();
    return { ok: true };
  }, true);
  /** 快捷键：窗口最大化 / 还原（不是网页全屏） */
  handle('app:toggle-maximize', async (sender) => {
    const w = BrowserWindow.fromWebContents(sender) || BrowserWindow.getFocusedWindow();
    if (!w || w.isDestroyed()) return { ok: false };
    if (w.isMaximized()) w.unmaximize();
    else w.maximize();
    return { ok: true, maximized: w.isMaximized() };
  }, true);
  /** 快捷键：在主窗口与各独立窗口之间循环，按创建顺序取下一个可见窗口 */
  handle('app:cycle-window', async (sender, dir) => {
    const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.isVisible());
    if (wins.length < 2) return { ok: false };
    const current = BrowserWindow.fromWebContents(sender) || BrowserWindow.getFocusedWindow();
    const at = Math.max(0, wins.indexOf(current));
    const step = Number(dir) < 0 ? -1 : 1;
    const next = wins[(at + step + wins.length) % wins.length];
    if (!next || next.isDestroyed()) return { ok: false };
    if (next.isMinimized()) next.restore();
    next.focus();
    return { ok: true };
  }, true);
  /** 快捷键：页面放大/缩小/重置。落盘走 settings.zoom，与设置页滑块同一条链路 */
  handle('app:zoom-step', async (_sender, payload) => {
    const current = clampedZoom(store.getSettings().zoom);
    const request = payload && typeof payload === 'object' ? payload : {};
    const next = request.reset ? 100 : clampedZoom(current + (Number(request.delta) || 0));
    store.updateSettings({ zoom: next });
    applyZoom();
    return { zoom: next };
  }, true);
  /** 密码长度是主进程边界：渲染端表单校验不构成安全保证。 */
  function checkBackupPassword(password) {
    const pw = typeof password === 'string' ? password : '';
    if (pw.length < MIN_PASSWORD || pw.length > MAX_PASSWORD) {
      const en = store.getSettings().lang === 'en';
      throw Object.assign(
        new Error(en ? `Backup password must be ${MIN_PASSWORD}-${MAX_PASSWORD} characters` : `备份密码长度需为 ${MIN_PASSWORD}-${MAX_PASSWORD} 位`),
        { code: 'BACKUP_PASSWORD_LEN' }
      );
    }
    return pw;
  }

  handle('backup:export', async (payload) => {
    const en = store.getSettings().lang === 'en';
    const include = payload && Array.isArray(payload.include) ? payload.include : [];
    const password = checkBackupPassword(payload && payload.password);
    let buffer;
    try {
      buffer = packBackup({ store, include, password, appVersion: app.getVersion() });
    } catch (e) {
      logger.error('backup', 'backup pack failed', { include, code: e.code, message: e.message });
      throw e;
    }
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const parent = win && !win.isDestroyed() ? win : BrowserWindow.getFocusedWindow();
    const r = await dialog.showSaveDialog(parent, {
      title: en ? 'Save backup file' : '保存备份文件',
      defaultPath: path.join(app.getPath('documents'), 'novoterminal-backup-' + stamp + '.ntbak'),
      filters: [{ name: 'NovoTerminal Backup', extensions: ['ntbak'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    try {
      fs.writeFileSync(r.filePath, buffer);
    } catch (e) {
      logger.error('backup', 'backup write failed', { file: path.basename(r.filePath), code: e.code, message: e.message });
      throw e;
    }
    logger.info('backup', 'backup exported', { include, bytes: buffer.length, file: path.basename(r.filePath) });
    return { ok: true, path: r.filePath, bytes: buffer.length };
  });

  // 身份验证在「导入备份」按钮那一步做完（见 SettingsDialog.openBackup），这里不再重复认证。
  handle('backup:import', async (sender, payload) => {
    // 导入会整库覆盖本机数据，只认主窗口：备份对话框只可能出现在那里
    if (!isMainWindow(sender)) throw untrustedSenderError();
    const password = checkBackupPassword(payload && payload.password);
    let parsed;
    try {
      parsed = unpackBackup({ data: payload && payload.data, password });
    } catch (e) {
      logger.warn('backup', 'backup open failed', { code: e.code, message: e.message });
      throw e;
    }
    const summary = restoreBackup({ store, entries: parsed.entries });
    logStore.setTotalBytes(clampedLogTotalMb(store.getSettings().logTotalMb) * MB);
    applyZoom();
    rebuildTrayMenu();
    // 备份里带着主题，导入后已打开的窗口也要跟着换
    publishTheme();
    send('store:changed', { reason: 'backup-import' });
    logger.info('backup', 'backup imported', {
      categories: (parsed.manifest && parsed.manifest.categories) || [],
      settings: summary.settings,
      assets: summary.assets,
      credentials: summary.credentials,
      aiSessions: summary.aiSessions,
    });
    return { ok: true, summary, manifest: parsed.manifest };
  }, true);
  /** 设置里的「文件编辑器」浏览：只允许挑可执行程序，选到别的当场拒绝，不回路径。 */
  handle('app:browse-file-editor', async () => {
    const en = store.getSettings().lang === 'en';
    const r = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      title: en ? 'Select file editor executable' : '选择文件编辑器可执行文件',
      filters: [
        {
          name: en ? 'Programs' : '应用程序',
          extensions: process.platform === 'win32' ? ['exe', 'com'] : ['*'],
        },
      ],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const p = r.filePaths[0];
    if (!isProgramPath(p)) {
      logger.warn('sftp', 'file editor pick rejected', { path: p });
      throw Object.assign(new Error('picked file is not an executable program'), { code: 'NOT_EXECUTABLE' });
    }
    return { path: p };
  });
  handle('app:browse-data-path', async () => {
    const en = store.getSettings().lang === 'en';
    const r = await dialog.showOpenDialog(win, {
      properties: ['openDirectory', 'createDirectory'],
      title: en ? 'Select application data path' : '选择应用数据存储路径',
    });
    if (r.canceled || !r.filePaths[0]) return null;
    await switchDataPath(r.filePaths[0]);
    // 这个返回值给的是"切换后的当前设置"，和快照一样不能带 API Key
    return withoutAiKeys(store.snapshot().settings);
  });

  // ---- Logs ----
  handle('log:list', (filter) => logStore.list(filter || {}));
  handle('log:clear', (sender) => logStore.clear(), true);
  handle('log:write', (sender, p) => {
    const level =
      p && p.level && ['error', 'warn', 'info'].includes(p.level) ? p.level : 'info';
    return logStore.log(level, (p && p.source) || 'renderer', (p && p.message) || '', p && p.meta);
  }, true);

  handle('session:test', (sender, req) => {
    const methodId = String((req && req.method && req.method.protocol) || '');
    // 表单里的资产还没落库，凭证按草稿形状解析：主凭证优先，方式自定义覆盖
    if (req && req.draft && methodId) req = { ...req, auth: store.resolveAssetAuth(req.draft, methodId) };
    return sessions.testConnection(req, sshRequestContext(sender));
  }, true);
  handle('ssh:auth-reply', (sender, requestId, answers) => sshPrompts.reply(sender.id, requestId, answers), true);
  handle('session:auth-reply', (sender, requestId, answer) => authRequests.reply(sender.id, requestId, answer), true);
  handle('session:connect', async (sender, req) => {
    const hit = store.findAsset(req.assetId);
    if (!hit) throw new Error('asset not found');
    const method = hit.asset.methods && hit.asset.methods[req.methodId];
    if (!method) throw new Error('method not found');
    const advanced = resolveAdvanced(req.methodId, method.advanced);
    const meta = {
      id: req.methodId,
      protocol: protocolKey(req.methodId),
      port: method.port,
      advanced,
    };
    const { auth } = await resolveAuthForWindow(sender, hit.asset, req.methodId, method.port);
    return sessions.connect({
      assetId: hit.asset.id,
      asset: hit.asset,
      auth,
      method: meta,
      display: mapRdpDisplay(advanced),
    });
  }, true);
  /**
   * 内置引擎（IronRDP、noVNC）在渲染进程完成握手，凭证必须交给发起连接的那个窗口。
   * 只回本次连接要用的那一条方式，秘密不因为它进快照，也不给别的宿主窗口回灌。
   */
  handle('session:auth', async (sender, req) => {
    const hit = store.findAsset(req && req.assetId);
    if (!hit) throw new Error('asset not found');
    const methodId = String((req && req.methodId) || '');
    const method = hit.asset.methods && hit.asset.methods[methodId];
    if (!method) throw new Error('method not found');
    const { auth } = await resolveAuthForWindow(sender, hit.asset, methodId, method.port, !!req.reask);
    return { username: auth.username, password: auth.password };
  }, true);
  handle('rdp:probe-client', (sender, clientId) => sessions.probeClient(clientId), true);
  handle('rdp:pick-client-binary', async (sender, clientId) => {
    const en = store.getSettings().lang === 'en';
    const parent = win && !win.isDestroyed() ? win : BrowserWindow.getFocusedWindow();
    const r = await dialog.showOpenDialog(parent, {
      properties: ['openFile'],
      title: en ? 'Select RDP client executable' : '选择 RDP 客户端可执行文件',
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false, code: 'CANCELED' };
    const check = sessions.verifyClientPath(clientId, r.filePaths[0]);
    if (!check.ok) return check;
    logger.info('rdp', 'client binary selected', { clientId: String(clientId || ''), path: check.path });
    return check;
  }, true);

  // ---- SSH terminal ----
  handle('ssh:connect', async (sender, req) => {
    if (!req || (req.methodId !== 'ssh' && req.methodId !== 'telnet')) {
      throw Object.assign(new Error('Invalid terminal method'), { code: 'SSH_METHOD' });
    }
    const hit = store.findAsset(req.assetId);
    if (!hit) throw new Error('asset not found');
    // Telnet 与 SSH 同为字符终端，共用本通道；按 methodId 分流到各自的会话管理器。
    if (req.methodId === 'telnet') {
      const telnetMethod = hit.asset.methods && hit.asset.methods.telnet;
      if (!telnetMethod) throw new Error('method not found');
      const telnetPort = telnetMethod.port || 23;
      const { auth } = await resolveAuthForWindow(sender, hit.asset, 'telnet', telnetPort);
      const telnetResult = await telnetSessions.connect({
        requestId: req.requestId,
        ownerId: sender.id,
        assetId: hit.asset.id,
        asset: { host: hit.asset.host },
        auth,
        method: { id: 'telnet', port: telnetPort, advanced: telnetMethod.advanced },
        cols: req.cols, rows: req.rows,
      });
      if (sender.isDestroyed()) {
        telnetSessions.disconnect(telnetResult.sessionId);
        throw Object.assign(new Error('Telnet connection canceled'), { code: 'TELNET_CANCELED' });
      }
      store.pushRecent(hit.asset, { id: 'telnet', port: telnetPort });
      send('store:changed', { reason: 'recent' });
      return telnetResult;
    }
    const method = hit.asset.methods && hit.asset.methods.ssh;
    if (!method) throw new Error('method not found');
    const port = method.port || 22;
    const { auth, askAgain } = await resolveAuthForWindow(sender, hit.asset, 'ssh', port);
    let used = auth;
    let result;
    for (let attempt = 1; ; attempt += 1) {
      try {
        result = await sshSessions.connect({
          ...sshRequestContext(sender), requestId: req.requestId,
          assetId: hit.asset.id,
          asset: { host: hit.asset.host },
          auth: used,
          method: { id: 'ssh', port, advanced: method.advanced },
          cols: req.cols, rows: req.rows,
          // 认证失败还要在同一条页签上重问重连，中间失败不能惊动视图（见 SshSessionManager 的 quiet）
          quiet: true,
        });
        break;
      } catch (error) {
        /**
         * 认证被服务器拒绝，以及私钥解析/解密失败（库里没存口令的加密私钥）都可以当场重问一次
         * 凭证；网络、主机密钥与超时错误重发没有意义，而且连续撞 sshd MaxAuthTries 会封客户端。
         * 失败记录已由 SshSessionManager 清掉，同一个 requestId 可以直接复用再连一次。
         */
        const reaskable = error.code === 'SSH_AUTH_FAILED' || error.code === 'SSH_KEY_PARSE';
        if (!reaskable || attempt >= SSH_AUTH_RETRY || sender.isDestroyed()) throw error;
        const again = await askAgain('rejected');
        if (!again || again.needsPrompt) throw error;
        logger.warn('ssh', 'ssh authentication rejected, asking again', { host: hit.asset.host, port, attempt });
        used = again;
      }
    }
    /**
     * 只有发起方窗口已经没了才收回这条连接：那时没人接手。所有权在握手中被 `ssh:attach` 转走
     * 是正常交接（页签被搬到另一个窗口），不能当成取消——否则刚接手的窗口只会拿到一条已断开的会话。
     * 渲染端自己丢弃结果时（重连、关页签）都按 liveSessionId 显式断开，不需要这里兜底。
     */
    if (sender.isDestroyed()) {
      sshSessions.disconnect(result.sessionId);
      throw Object.assign(new Error('SSH connection canceled'), { code: 'SSH_CANCELED' });
    }
    store.pushRecent(hit.asset, { id: 'ssh', port });
    send('store:changed', { reason: 'recent' });
    return result;
  }, true);
  const ownSsh = (sender, sessionId) => {
    if (!sshSessions.owns(sessionId, sender.id)) throw Object.assign(new Error('SSH session is not owned by this window'), { code: 'SSH_OWNER' });
  };
  /**
   * 字符终端会话可能由 SSH 或 Telnet 管理器持有（sessionId 均以 'ssh-' 开头）。
   * 按「谁持有谁服务」路由，避免为 Telnet 复制整套 write/resize/disconnect 通道。
   */
  const terminalOf = (sessionId) => {
    if (telnetSessions && telnetSessions.sessions.has(sessionId)) return telnetSessions;
    if (sshSessions && sshSessions.sessions.has(sessionId)) return sshSessions;
    return null;
  };
  const ownTerminal = (sender, sessionId) => {
    const mgr = terminalOf(sessionId);
    if (!mgr || !mgr.owns(sessionId, sender.id)) {
      throw Object.assign(new Error('Terminal session is not owned by this window'), { code: 'SSH_OWNER' });
    }
    return mgr;
  };
  handle('ssh:write', (sender, sessionId, data) => {
    const mgr = ownTerminal(sender, sessionId);
    return mgr.write(sessionId, data);
  }, true);
  handle('ssh:write-binary', (sender, sessionId, data) => {
    const mgr = ownTerminal(sender, sessionId);
    return mgr.write(sessionId, data, true);
  }, true);
  handle('ssh:resize', (sender, sessionId, cols, rows) => {
    const mgr = ownTerminal(sender, sessionId);
    return mgr.resize(sessionId, cols, rows);
  }, true);
  handle('ssh:disconnect', (sender, sid) => {
    const mgr = terminalOf(sid);
    if (!mgr) return { ok: true, existed: false };
    ownTerminal(sender, sid);
    return mgr.disconnect(sid);
  }, true);
  handle('monitor:start', (sender, sessionId, intervalSec) => {
    ownSsh(sender, sessionId);
    return sshMonitor.start(sessionId, intervalSec);
  }, true);
  handle('monitor:stop', (sender, sessionId) => {
    ownSsh(sender, sessionId);
    return sshMonitor.stop(sessionId);
  }, true);
  /**
   * 监控面板的开合、刷新间隔与宽度是界面偏好，但页签在宿主窗口之间移动时视图实例会被重建；
   * 存在主进程、按 tabId 取，拆分与合并就都不要求用户重开一次面板。
   * 两个入口都走 handle 的来源校验（自有窗口的主框架）；状态本身只按形状校验，不含凭证也不触发远端动作。
   */
  const monitorUi = new Map();
  handle('monitor:ui-get', (sender, tabId) => (typeof tabId === 'string' ? monitorUi.get(tabId) || null : null), true);
  handle('monitor:ui-set', (sender, tabId, ui) => {
    if (typeof tabId !== 'string' || !tabId || tabId.length > 128 || !ui || typeof ui !== 'object') {
      return { ok: false, code: 'BAD_REQUEST' };
    }
    const next = monitorUi.get(tabId) || { open: false, intervalSec: null, width: null };
    if (typeof ui.open === 'boolean') next.open = ui.open;
    if (ui.intervalSec === null || (Number.isInteger(ui.intervalSec) && ui.intervalSec >= 1 && ui.intervalSec <= 60)) {
      next.intervalSec = ui.intervalSec;
    }
    if (ui.width === null || (typeof ui.width === 'number' && ui.width >= 18 && ui.width <= 60)) next.width = ui.width;
    monitorUi.set(tabId, next);
    return { ok: true };
  }, true);
  /** 主窗口关掉自己承载的页签：搬运描述符与监控偏好都按 tabId 记账，一起清掉才不会长期累积。 */
  handle('session:tab-forget', (sender, req) => {
    if (!isMainWindow(sender)) return { ok: false };
    const id = String((req && req.tabId) || '');
    // 仍挂在某个独立窗口上的页签由那条窗口记账，主窗口这份副本还要用于收回落位
    if (!id || groupOf(id)) return { ok: true };
    detachedTabs.delete(id);
    monitorUi.delete(id);
    return { ok: true };
  }, true);

  // ---- AI 助手：一切动作都以「是否拥有这条 SSH 会话」为权限边界 ----
  /** 附件落地在数据目录的 ai-uploads/，跨进程只传 id 与缩略图；只认可信渲染进程。 */
  handle('ai:pick-files', async (sender) => {
    const parent = BrowserWindow.fromWebContents(sender) || win;
    const r = await pickAiFiles(parent, store.getSettings().lang, store.dataDir(), logger);
    if (r.files.length) logger.info('ai', 'ai attachments picked', { count: r.files.length, kinds: r.files.map((f) => f.kind) });
    return { ok: true, ...r };
  }, true);
  handle('ai:add-attachments', (sender, req) => {
    const dataDir = store.dataDir();
    const fromPaths = stageAiPaths(req && req.paths, dataDir, logger);
    const fromImages = stageAiImages(req && req.images, dataDir, logger);
    const fromTexts = stageAiTexts(req && req.texts, dataDir, logger);
    const files = fromPaths.files.concat(fromImages.files, fromTexts.files);
    if (files.length) logger.info('ai', 'ai attachments picked', { count: files.length, kinds: files.map((f) => f.kind) });
    return { ok: true, files, failed: fromPaths.failed.concat(fromImages.failed, fromTexts.failed) };
  }, true);
  handle('ai:remove-attachments', (sender, req) => {
    const ids = req && req.ids;
    removeAiAttachments(ids, store.dataDir());
    return { ok: true, removed: (Array.isArray(ids) ? ids : []).length };
  }, true);
  handle('ai:get-attachment', (sender, req) => {
    const file = readAiAttachments([req && req.id], store.dataDir())[0];
    return { ok: true, data: file.data };
  }, true);
  handle('ai:open-attachment', (sender, req) => {
    const id = req && req.id;
    if (!/^[a-f0-9]{32}$/.test(id)) throw Object.assign(new Error('invalid attachment id'), { code: 'AI_ATTACH_ID' });
    const file = aiAttachmentFile(store.dataDir(), id);
    if (!fs.existsSync(file)) throw Object.assign(new Error('attachment missing'), { code: 'AI_ATTACH_GONE' });
    shell.openPath(file).then((error) => {
      if (error) logger.error('ai', 'ai attachment open failed', { code: 'AI_OPEN', message: error });
    });
    return { ok: true };
  }, true);
  handle('ai:send', (sender, req) => {
    ownSsh(sender, req && req.sessionId);
    return req && req.mode === 'steer' ? aiAssistant.steer(req) : aiAssistant.turn(req);
  }, true);
  /** 编辑提问：从这条消息回退会话与产物，渲染端随后用新文字重新提问。 */
  handle('ai:rewrite', (sender, req) => {
    ownSsh(sender, req && req.sessionId);
    return aiAssistant.rewrite(req);
  }, true);
  handle('ai:approve', (sender, req) => {
    ownSsh(sender, req && req.sessionId);
    return aiAssistant.approve(req);
  }, true);
  handle('ai:cancel', (sender, req) => {
    ownSsh(sender, req && req.sessionId);
    return aiAssistant.cancel(req.sessionId);
  }, true);
  /** 选区翻译/释义：一次性调用，不挂 SSH 会话；事件按发起窗口的 webContents.id 定向回传。 */
  handle('ai:one-shot', (sender, req) => aiAssistant.oneShot({ ...(req || {}), ownerId: sender.id }), true);
  handle('ai:one-shot-cancel', (sender, req) => aiAssistant.cancelOneShot(req && req.requestId, sender.id), true);
  /** 新建会话：把当前对话归档成一条会话记录，再开一条空的。 */
  handle('ai:session-archive', (sender, req) => {
    ownSsh(sender, req && req.sessionId);
    return aiAssistant.archiveSession(req);
  }, true);
  /** 历史列表、载入、重命名、删除都以「这条 SSH 会话属于哪个资产」为边界，渲染端拿不到别人的目录。 */
  handle('ai:sessions', async (sender, req) => {
    ownSsh(sender, req && req.sessionId);
    return aiAssistant.listSessions(req);
  }, true);
  handle('ai:session-open', (sender, req) => {
    ownSsh(sender, req && req.sessionId);
    return aiAssistant.openSession(req);
  }, true);
  handle('ai:session-rename', (sender, req) => {
    ownSsh(sender, req && req.sessionId);
    return aiAssistant.renameSession(req);
  }, true);
  handle('ai:session-delete', (sender, req) => {
    ownSsh(sender, req && req.sessionId);
    return aiAssistant.removeSession(req);
  }, true);
  /** 审批级别只改这条会话，不回写设置里的默认值。 */
  handle('ai:permission', (sender, req) => {
    ownSsh(sender, req && req.sessionId);
    return aiAssistant.setPermission(req);
  }, true);
  handle('ai:history', (sender, req) => {
    ownSsh(sender, req && req.sessionId);
    return aiAssistant.history(req);
  }, true);
  /** 模型中途要读屏幕时主进程会发 screen-request，渲染端取到 buffer 文本后回到这里。 */
  handle('ai:screen-reply', (sender, req) => {
    ownSsh(sender, req && req.sessionId);
    return aiAssistant.screenReply(req);
  }, true);
  /** 测试连接与拉取模型清单共用同一份入参校验，凭证只在进程内使用。 */
  function aiProbe(req) {
    const baseUrl = typeof (req && req.baseUrl) === 'string' ? req.baseUrl.trim().replace(/\/+$/, '') : '';
    if (!/^https?:\/\//i.test(baseUrl)) throw Object.assign(new Error('Invalid base URL'), { code: 'AI_URL' });
    const apiKey = typeof (req && req.apiKey) === 'string' ? req.apiKey.slice(0, 400) : '';
    if (!apiKey) throw Object.assign(new Error('Missing API key'), { code: 'AI_NO_KEY' });
    const model = typeof (req && req.model) === 'string' ? req.model.slice(0, 120) : '';
    // 模型行的测试连接要求真实打到该模型，不走 /models 捷径
    const requireModel = !!(req && req.requireModel) && !!model;
    return { baseUrl, apiKey, model, requireModel };
  }
  /** 日志只留协议+主机+端口+路径：有人把凭证写进 URL（userinfo 或 query）时不能跟着进日志文件。 */
  function safeBaseUrl(baseUrl) {
    try {
      const u = new URL(baseUrl);
      u.username = '';
      u.password = '';
      u.search = '';
      u.hash = '';
      return u.toString();
    } catch (_) {
      return '';
    }
  }
  // 这两条通道带着用户填的 baseUrl 与 Key 出网，和其他 AI 通道一样只接受可信渲染来源
  handle('ai:test', async (sender, req) => {
    const probe = aiProbe(req);
    try {
      const r = await testConnection(probe);
      logger.info('ai', 'ai service test ok', { baseUrl: safeBaseUrl(probe.baseUrl), model: probe.requireModel ? probe.model : '', via: r.via, ms: r.ms });
      return r;
    } catch (e) {
      logger.warn('ai', 'ai service test failed', { baseUrl: safeBaseUrl(probe.baseUrl), model: probe.requireModel ? probe.model : '', code: e.code || 'AI_REQUEST', message: e.message });
      throw e;
    }
  }, true);
  // 搜索测试按服务商发一条真实查询：探活不通不等于能搜到内容，能返回结果才算通过
  handle('ai:search-test', async (sender, req) => {
    const src = req && typeof req === 'object' ? req : {};
    const cfg = normalizeAi({ search: src }).search;
    const query = typeof src.query === 'string' && src.query.trim() ? src.query.trim().slice(0, 100) : 'test';
    if (!cfg.apiKey) throw Object.assign(new Error('Missing API key'), { code: 'AI_NO_KEY' });
    const started = Date.now();
    try {
      await searchWeb(query, cfg);
      logger.info('ai', 'ai search test ok', { provider: cfg.provider, baseUrl: cfg.baseUrl || '', ms: Date.now() - started });
      return { ms: Date.now() - started };
    } catch (e) {
      logger.warn('ai', 'ai search test failed', { provider: cfg.provider, baseUrl: cfg.baseUrl || '', code: e.code || 'AI_SEARCH_HTTP', message: e.message });
      throw e;
    }
  }, true);
  handle('ai:models', async (sender, req) => {
    const probe = aiProbe(req);
    try {
      const r = await listModels(probe);
      logger.info('ai', 'ai model list fetched', { baseUrl: safeBaseUrl(probe.baseUrl), ms: r.ms, models: r.models.length });      return r;
    } catch (e) {
      logger.warn('ai', 'ai model list failed', { baseUrl: safeBaseUrl(probe.baseUrl), code: e.code || 'AI_REQUEST', message: e.message });
      throw e;
    }
  }, true);

  /**
   * Re-host an existing SSH session in the window that currently owns the tab, without
   * touching the connection. Only the registered host window may claim it.
   */
  handle('ssh:attach', (sender, req) => {
    const tabId = req && req.tabId;
    const sid = req && req.sessionId;
    if (typeof tabId !== 'string' || !tabId) throw new Error('tabId required');
    if (typeof sid !== 'string' || !/^ssh-[a-zA-Z0-9-]{1,100}$/.test(sid)) {
      throw Object.assign(new Error('Invalid SSH session ID'), { code: 'SSH_REQUEST' });
    }
    const host = sessionHostWindow(tabId);
    if (!host || host.isDestroyed() || BrowserWindow.fromWebContents(sender) !== host) {
      throw Object.assign(new Error('SSH session is not hosted by this window'), { code: 'SSH_OWNER' });
    }
    const mgr = terminalOf(sid);
    if (!mgr) {
      throw Object.assign(new Error('Terminal session no longer exists'), { code: 'SSH_GONE' });
    }
    mgr.transferOwner(sid, sender.id);
    const cols = Number(req.cols), rows = Number(req.rows);
    mgr.resize(sid, cols, rows);
    const tail = mgr.tail(sid);
    logger.info('ssh', 'terminal session re-hosted', { sessionId: sid, tabId, detached: groupOf(tabId) !== null, tailChunks: tail.chunks.length });
    return { ok: true, sessionId: sid, ready: tail.ready, tail: tail.chunks };
  }, true);

  // ---- VNC terminal (noVNC via WebSocket proxy) ----
  handle('vnc:connect', async (sender, req) => {
    if (!req || req.methodId !== 'vnc') throw Object.assign(new Error('Invalid VNC method'), { code: 'VNC_METHOD' });
    const hit = store.findAsset(req.assetId);
    if (!hit) throw new Error('asset not found');
    const methods = hit.asset.methods || {};
    const method = Object.prototype.hasOwnProperty.call(methods, 'vnc') ? methods.vnc : null;
    if (!method) throw new Error('method not found');
    const host = String(hit.asset.host || '').trim();
    if (!host) throw Object.assign(new Error('asset host is required'), { code: 'HOST_MISSING' });
    const result = await vncSessions.connect({
      assetId: hit.asset.id,
      asset: { host },
      method: { id: req.methodId, port: method.port || 5900, advanced: method.advanced },
      advanced: method.advanced,
      ownerId: sender.id,
    });
    // 与 ssh:connect 一致：失败的握手不留「最近连接」
    store.pushRecent(hit.asset, {
      id: 'vnc',
      port: method.port || 5900,
    });
    send('store:changed', { reason: 'recent' });
    return result;
  }, true);
  handle('vnc:disconnect', (sender, sid) => vncSessions.disconnect(sid, sender.id), true);
  // noVNC 的 RFB connect 事件才算认证通过，主进程据此写「已连接」；代理的 ready 只代表通道建立
  handle('vnc:handshake', (sender, sid) => vncSessions.noteHandshake(sid, sender.id), true);

  // ---- RDP embedded sessions (IronRDP-WASM via RDCleanPath proxy) ----
  handle('rdp:connect', async (sender, req) => {
    if (!req || req.methodId !== 'rdp') throw Object.assign(new Error('Invalid RDP method'), { code: 'RDP_METHOD' });
    const hit = store.findAsset(req.assetId);
    if (!hit) throw new Error('asset not found');
    const methods = hit.asset.methods || {};
    const method = Object.prototype.hasOwnProperty.call(methods, 'rdp') ? methods.rdp : null;
    if (!method) throw new Error('method not found');
    const host = String(hit.asset.host || '').trim();
    if (!host) throw Object.assign(new Error('asset host is required'), { code: 'HOST_MISSING' });
    const result = await rdpSessions.connect({
      assetId: hit.asset.id,
      asset: { host },
      method: { id: req.methodId, port: method.port || 3389, advanced: method.advanced },
      advanced: method.advanced,
      ownerId: sender.id,
    });
    store.pushRecent(hit.asset, {
      id: 'rdp',
      port: method.port || 3389,
    });
    send('store:changed', { reason: 'recent' });
    return result;
  }, true);
  handle('rdp:disconnect', (sender, sid) => rdpSessions.disconnect(sid, sender.id), true);

  // ---- Detached session windows ----
  const DETACHABLE_KINDS = ['ssh', 'telnet', 'vnc', 'rdp'];

  const loadSessionRoute = async (target, hash) => {
    if (isDev && process.env.VITE_DEV_SERVER_URL) {
      const cacheQs = `t=${Date.now()}`;
      await target.loadURL(`${process.env.VITE_DEV_SERVER_URL}?${cacheQs}#/${hash}`);
    } else {
      await loadIndexWithRetry(target, hash);
    }
  };

  /**
   * 页签描述符是跨窗口搬运的唯一载体：只认白名单字段，其余一概不收。
   * liveSessionId / connState 由宿主窗口通过 session:tab-state 现报现存。
   */
  const readTab = (req) => {
    const id = String((req && req.id) || '');
    const kind = String((req && req.kind) || '');
    if (!id || !DETACHABLE_KINDS.includes(kind)) {
      throw Object.assign(new Error('Not a detachable session tab'), { code: 'DETACH_KIND' });
    }
    return {
      id,
      kind,
      title: String(req.title || ''),
      icon: String(req.icon || ''),
      assetId: String(req.assetId || ''),
      methodId: String(req.methodId || kind),
      host: String(req.host || ''),
      port: req.port === undefined || req.port === null ? '' : String(req.port),
      connState: String(req.connState || 'idle'),
      liveSessionId: req.liveSessionId ? String(req.liveSessionId) : null,
    };
  };

  const senderGroup = (sender) => {
    for (const group of detachedGroups.values()) {
      if (!group.window.isDestroyed() && group.window.webContents === sender) return group;
    }
    return null;
  };

  /** 独立窗口为空即关闭；页签全部搬走后不留空壳，和浏览器一致。
   *  用 destroy() 而非 close()：空窗口不需要走关闭确认流程，destroy() 直接销毁 webContents，
   *  只触发 closed 事件做数据清理。close() 在部分平台条件下（renderer 正在拆除视图等）
   *  可能只请求关闭但不真正销毁，导致空白窗口残留（Windows/Linux 都有此现象）。 */
  function closeGroupIfEmpty(group) {
    if (!group || group.tabIds.length || group.window.isDestroyed()) return;
    group.reason = 'emptied';
    group.window.destroy();
  }

  /** SSH 连接跟着页签走：换宿主只转移该页签那条会话的所有权，其余会话不受影响。 */
  function handoverTab(tab, fromWindow, toWindow) {
    const sid = (tab.kind === 'ssh' || tab.kind === 'telnet') ? tab.liveSessionId : null;
    // liveSessionId 来自页签描述符（渲染端上报），只有当前宿主真的拥有它才转交，
    // 否则等于让任一窗口凭一个会话 id 把别人的连接搬走。
    const fromId = fromWindow && !fromWindow.isDestroyed() ? fromWindow.webContents.id : null;
    const holder = sid ? terminalOf(sid) : null;
    const owned = sid && fromId !== null && holder && holder.owns(sid, fromId);
    if (owned) holder.transferOwner(sid, toWindow.webContents.id);
    if (fromWindow && !fromWindow.isDestroyed() && fromWindow !== toWindow) {
      // 交出的那一侧销毁视图时必须不断开连接，VNC/RDP 由新宿主重新握手。
      fromWindow.webContents.send('session:handover', { tabId: tab.id });
    }
    return owned ? sid : null;
  }

  /**
   * 页签回到主窗口页签栏。落点位置由主窗口自己在 drop 时记下（store.setDockTarget），
   * 收回广播到达时消费一次；主窗口不需要主进程再告诉它顺序。
   */
  function dockToHost(tabId) {
    const tab = detachedTabs.get(tabId);
    if (!tab) throw Object.assign(new Error('Unknown session tab'), { code: 'DOCK_TAB' });
    const group = groupOf(tabId);
    if (!group) return { ok: true, same: true };
    const sid = handoverTab(tab, group.window, win);
    group.tabIds = group.tabIds.filter((id) => id !== tabId);
    tabGroup.delete(tabId);
    detachedTabs.delete(tabId);
    sendGroup(group);
    closeGroupIfEmpty(group);
    sendToHost('session:detached', { tabId, detached: false });
    logger.info('session', 'session tab rehosted to host window', { tabId, kind: tab.kind, sessionId: sid || '' });
    return { ok: true };
  }

  async function createGroup(tab, dropAt, dropArea) {
    const { width, height } = sizedTo(mainWinSize(dropArea), SESSION_WIN);
    const options = {
      width,
      height,
      minWidth: 520,
      minHeight: 320,
      title: tab.title || tab.host || tab.id,
      autoHideMenuBar: true,
      backgroundColor: '#0f1419',
      icon: path.join(__dirname, 'assets', 'icon.png'),
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    };
    if (dropAt && dropArea) {
      options.x = Math.max(dropArea.x, Math.min(dropAt.x - width / 2, dropArea.x + dropArea.width - width));
      options.y = Math.max(dropArea.y, Math.min(dropAt.y - height / 2, dropArea.y + dropArea.height - height));
    }
    const gid = 'w' + (++detachedGroupSeq);
    const group = { id: gid, window: new BrowserWindow(options), tabIds: [tab.id], ready: false, confirming: false, dead: false, reason: '' };
    detachedGroups.set(gid, group);
    tabGroup.set(tab.id, gid);
    detachedTabs.set(tab.id, tab);

    const detached = group.window;
    const wcId = detached.webContents.id;
    detached.on('page-title-updated', (e) => {
      e.preventDefault();
    });
    detached.on('closed', () => {
      if (detachedGroups.get(gid) !== group) return;
      detachedGroups.delete(gid);
      // closed 之后 webContents 已经没了，只能用创建时记下的 id 摘掉它上报的页签栏矩形。
      tabbarRects.delete(wcId);
      restoreDockTargets();
      clearDockGhosts();
      // 还留在这里的页签是跟着窗口一起没的；搬走的页签早已从 tabIds 里摘掉。
      for (const tabId of group.tabIds) {
        tabGroup.delete(tabId);
        detachedTabs.delete(tabId);
        monitorUi.delete(tabId);
        sendToHost('session:closed', { tabId });
      }
      logger.info('session', 'detached window closed', { groupId: gid, reason: group.reason || 'window', tabs: group.tabIds.length });
    });
    /**
     * 关窗先问该窗口：只有它知道每个页签的连接状态，所以拦截 close 并把页签清单交给页面答复；
     * 页面确认后由这里真关，留下的会话随该窗口 webContents 一起释放。
     * 渲染进程已死、尚未就绪或应用正在退出时不能弹这个确认，否则窗口永远关不掉。
     */
    detached.on('close', (e) => {
      if (!group.ready || group.reason || group.dead || appQuitting) return;
      // 确认框还挂着时第二次点 X 也必须拦住，否则窗口带着全部会话被静默关掉；
      // 重复询问是为了上一次答复没送达时，用户还能靠再点一次 X 走通（close-answer 对重复答复是幂等的）。
      e.preventDefault();
      group.confirming = true;
      detached.webContents.send('session:confirm-close', { tabIds: group.tabIds.slice() });
    });
    detached.webContents.on('render-process-gone', () => {
      // 渲染进程死了就没人能答复关闭确认，也没人能报告拖放结束，三件事都在这里收尾。
      group.dead = true;
      restoreDockTargets();
      clearDockGhosts();
    });
    detached.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (!isMainFrame) return;
      logger.error('session', 'detached window did-fail-load', { groupId: gid, code, desc, url });
      // 初始加载失败由 loadSessionRoute 的 await 捕获并清理；这里只兜底尚未就绪的那一档。
      // 就绪后的偶发失败只记日志，不再销毁窗口，避免一次瞬态失败把已经正常的窗口杀掉。
      if (!group.ready && !detached.isDestroyed()) detached.destroy();
    });
    try {
      await loadSessionRoute(detached, 'window?gid=' + gid);
    } catch (e) {
      detachedGroups.delete(gid);
      tabGroup.delete(tab.id);
      detachedTabs.delete(tab.id);
      if (!detached.isDestroyed()) detached.destroy();
      logger.error('session', 'detach window load failed', { groupId: gid, tabId: tab.id, message: e.message, code: e.code });
      throw e;
    }
    group.ready = true;
    return group;
  }

  /**
   * 拖出栏外＝把页签交给新建的独立窗口。请求方可以是主窗口，也可以是某个独立窗口
   * （从它的页签栏再拆出去），所以只校验"请求方当前确实持有这个页签"。
   */
  handle('session:detach', async (sender, req) => {
    try {
      const fromWindow = BrowserWindow.fromWebContents(sender);
      if (!fromWindow) return { ok: true, cancelled: true };
      const tab = readTab(req && req.tab);
      const ownGroup = senderGroup(sender);
      if (ownGroup && !ownGroup.tabIds.includes(tab.id)) {
        // 这个窗口已经不再持有它了（刚被别的窗口接走）：想要的结果已经成立，不再报错。
        return { ok: true, cancelled: true };
      }
      if (ownGroup && ownGroup.reason) {
        // 窗口正在关闭流程中（已被 dockToHost 清空标记），不再接受新的拆分请求。
        return { ok: true, cancelled: true };
      }
      if (!ownGroup) {
        const existing = groupOf(tab.id);
        if (existing) {
          existing.window.focus();
          return { ok: true, reused: true };
        }
      }

      let dropAt = null;
      let dropArea = null;
      if (req && req.fromDrag) {
        const point = screen.getCursorScreenPoint();
        // 松手压在任一宿主窗口的页签栏上，就说明这是"拖到那条栏上"而非拆出新窗口，交给那条栏的
        // drop（session:tab-move）处理。Linux 上源窗口 dragend 常早于目标窗口 drop 到达：若不在这里
        // 先挡下，会按拆出建窗、中途改写 tabGroup 映射，一旦建窗失败就会让源组的页签摘不掉而共存。
        if (hostWindows().some((w) => overBar(w, point))) return { ok: true, cancelled: true };
        dropAt = point;
        // getDisplayMatching requires a full rect (x/y/width/height) in Electron 33.
        dropArea = screen.getDisplayMatching({ x: point.x, y: point.y, width: 1, height: 1 }).workArea;
      }

      const dropInto = req && req.groupId ? String(req.groupId) : '';
      const group = dropInto
        ? detachedGroups.get(dropInto)
        : await createGroup(tab, dropAt, dropArea);
      if (dropInto && (!group || group.window.isDestroyed())) {
        throw Object.assign(new Error('Unknown target group'), { code: 'SSH_OWNER' });
      }
      if (ownGroup) {
        ownGroup.tabIds = ownGroup.tabIds.filter((id) => id !== tab.id);
        // createGroup 已经把这条页签记到新组名下了，只有归属还指向旧组时才需要摘掉。
        if (tabGroup.get(tab.id) === ownGroup.id) tabGroup.delete(tab.id);
        sendGroup(ownGroup);
        closeGroupIfEmpty(ownGroup);
      }
      if (dropInto) {
        const at = req.beforeTabId ? group.tabIds.indexOf(String(req.beforeTabId)) : -1;
        if (at >= 0) group.tabIds.splice(at, 0, tab.id);
        else group.tabIds.push(tab.id);
        tabGroup.set(tab.id, group.id);
        detachedTabs.set(tab.id, tab);
        sendGroup(group);
      }
      if (!ownGroup) sendToHost('session:detached', { tabId: tab.id, detached: true });
      logger.info('session', 'session tab handed to a detached window', {
        groupId: group.id, tabId: tab.id, kind: tab.kind, host: tab.host, port: tab.port, from: ownGroup ? ownGroup.id : 'host',
      });
      return { ok: true, reused: false, groupId: group.id };
    } catch (err) {
      // "Object has been destroyed" 表示 sender 或刚创建的窗口的 webContents 已不在了——
      // 窗口间快速交互（close→drag→create）时 Chromium 可能还没完全清理，静默取消即可。
      if (err && /Object has been destroyed/i.test(err.message || '')) {
        logger.warn('session', 'session:detach cancelled — object destroyed', { message: err.message });
        return { ok: true, cancelled: true };
      }
      throw err;
    }
  }, true);

  /** 独立窗口启动时领取自己该显示哪些页签；主窗口不需要（它持有全量 store.tabs）。 */
  handle('session:group-tabs', (sender, req) => {
    const group = senderGroup(sender);
    if (!group || String((req && req.groupId) || '') !== group.id) {
      throw Object.assign(new Error('No group for this window'), { code: 'SSH_OWNER' });
    }
    return groupSnapshot(group);
  }, true);

  /** 独立窗口内部重排：顺序只有主进程记着才在下一次搬入时不跑偏。 */
  handle('session:group-order', (sender, req) => {
    const group = senderGroup(sender);
    if (!group) throw Object.assign(new Error('Not a detached window'), { code: 'SSH_OWNER' });
    const ids = Array.isArray(req && req.tabIds) ? req.tabIds.map(String) : [];
    if (ids.length !== group.tabIds.length || ids.some((id) => !group.tabIds.includes(id))) return { ok: false };
    group.tabIds = ids;
    return { ok: true };
  }, true);

  /**
   * 连接状态与实际会话 id 只存在于当前宿主窗口。回灌给主进程缓存，再转给主窗口那份副本，
   * 否则页签收回后小圆点是旧的、关闭确认也会判错。
   */
  handle('session:tab-state', (sender, req) => {
    const tabId = String((req && req.tabId) || '');
    const group = senderGroup(sender);
    const cached = detachedTabs.get(tabId);
    // 状态回灌是 fire-and-forget：页签刚被别的窗口接走时这条会晚到，静默丢弃即可。
    if (!group || !cached || !group.tabIds.includes(tabId)) return { ok: false };
    const connState = String(req.connState || 'idle');
    cached.connState = ['connecting', 'ready', 'error', 'idle'].includes(connState) ? connState : 'idle';
    if (req.liveSessionId !== undefined) cached.liveSessionId = req.liveSessionId ? String(req.liveSessionId) : null;
    sendHostTabState(cached);
    return { ok: true };
  }, true);

  /**
   * 独立窗口里的"复制会话"：页签 id 只能由主窗口分配（它看得见全部页签，含停放的那些），
   * 主进程只把请求转给它。主窗口建好这条页签后立刻按 groupId 交回本窗口，连接由本窗口的视图发起，
   * 所以点下去就能看到一条「连接中」的新页签，和在主窗口里复制一模一样。
   */
  handle('session:tab-copy', (sender, req) => {
    const group = senderGroup(sender);
    const tabId = String((req && req.tabId) || '');
    const source = detachedTabs.get(tabId);
    if (!group || !group.tabIds.includes(tabId) || !source) {
      throw Object.assign(new Error('This window does not host that tab'), { code: 'SSH_OWNER' });
    }
    sendToHost('session:tab-copy-request', { tab: { ...source }, groupId: group.id });
    logger.info('session', 'session copy requested', { groupId: group.id, tabId, kind: source.kind });
    return { ok: true };
  }, true);

  /** 独立窗口里关掉一个页签：会话随该窗口的 webContents 结束，主窗口那份副本也要删除。 */
  handle('session:tab-close', (sender, req) => {
    const group = senderGroup(sender);
    const tabId = String((req && req.tabId) || '');
    // 页签刚被别的窗口接走时这条会晚到，重复关闭按已完成处理；否则会误删归属别组的状态。
    if (!group || !group.tabIds.includes(tabId)) return { ok: true, same: true };
    group.tabIds = group.tabIds.filter((id) => id !== tabId);
    tabGroup.delete(tabId);
    detachedTabs.delete(tabId);
    monitorUi.delete(tabId);
    sendGroup(group);
    sendToHost('session:closed', { tabId });
    closeGroupIfEmpty(group);
    logger.info('session', 'session tab closed inside a detached window', { groupId: group.id, tabId });
    return { ok: true };
  }, true);

  /** 活动页签决定独立窗口的标题，和浏览器一样跟着切。 */
  handle('session:tab-active', (sender, req) => {
    const group = senderGroup(sender);
    const tab = detachedTabs.get(String((req && req.tabId) || ''));
    if (!group || !tab || !group.tabIds.includes(tab.id)) return { ok: false };
    if (!group.window.isDestroyed()) group.window.setTitle(tab.title || tab.host || tab.id);
    return { ok: true };
  }, true);

  /**
   * 再次连接命中了独立窗口里的那条页签：本窗口那份只是停放副本，渲染不出任何东西，
   * 所以把宿主窗口抬到最前，再让它自己按页签的实际连接状态决定是否重连。
   * 状态只有宿主窗口的视图写得准，这里不替它判断。
   */
  handle('session:focus-tab', (sender, req) => {
    const tabId = String((req && req.tabId) || '');
    const group = groupOf(tabId);
    if (!group) return { ok: false };
    const w = group.window;
    if (w.isMinimized()) w.restore();
    w.moveTop();
    w.focus();
    w.webContents.send('session:tab-focus', { tabId });
    logger.info('session', 'detached session tab focused', { groupId: group.id, tabId });
    return { ok: true };
  }, true);

  /** 该窗口的答复：confirmed 为真才真关；页面取消确认时只解除这次拦截。 */
  handle('session:close-answer', (sender, req) => {
    const group = senderGroup(sender);
    if (!group) throw Object.assign(new Error('Not a detached window'), { code: 'SSH_OWNER' });
    if (!group.confirming) return { ok: true, closed: false };
    group.confirming = false;
    if (req && req.confirmed === true) {
      group.reason = 'window';
      group.window.close();
      logger.info('session', 'detached window closed after confirm', { groupId: group.id, tabs: group.tabIds.length });
      return { ok: true, closed: true };
    }
    logger.info('session', 'detached window close refused', { groupId: group.id, live: (req && req.liveCount) || 0 });
    return { ok: true, closed: false };
  }, true);

  /** 每个宿主窗口都上报自己的页签栏矩形，"拖出栏外"只跟自己那条栏比。 */
  handle('session:tabbar-bounds', (sender, req) => {
    const w = BrowserWindow.fromWebContents(sender);
    if (!w || (w !== win && !senderGroup(sender))) {
      throw Object.assign(new Error('Untrusted tab bar bounds'), { code: 'SSH_OWNER' });
    }
    const width = Number(req && req.width);
    const height = Number(req && req.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      tabbarRects.delete(sender.id);
      return { ok: true };
    }
    // 页面 CSS px 在缩放 1 时与屏幕 px 一比一；窗口偏移每次命中判定现取，搬动主窗口不会让落点过期。
    tabbarRects.set(sender.id, {
      window: w,
      rect: {
        x: Math.round(Number(req.x || 0)),
        y: Math.round(Number(req.y || 0)),
        width: Math.round(width),
        height: Math.round(height),
      },
    });
    return { ok: true };
  }, true);

  /**
   * 页签拖放是唯一搬运入口：源窗口 dragstart 时交来描述符并抬起其他宿主窗口，
   * 目标窗口 drop 时发 tab-move，Chromium 才会把拖放判给它。
   */
  handle('session:dock-prepare', (sender, req) => {
    const fromWindow = BrowserWindow.fromWebContents(sender);
    if (!fromWindow) throw Object.assign(new Error('Untrusted dock request'), { code: 'SSH_OWNER' });
    const tab = readTab(req && req.tab);
    const group = senderGroup(sender);
    if (group && !group.tabIds.includes(tab.id)) {
      throw Object.assign(new Error('This window does not host that tab'), { code: 'SSH_OWNER' });
    }
    // 目标窗口只有描述符就能重建页签；宿主关系不变，取消拖放也不会留下任何痕迹。
    detachedTabs.set(tab.id, { ...(detachedTabs.get(tab.id) || {}), ...tab });
    raiseDockTargets(fromWindow);
    return { ok: true };
  }, true);

  handle('session:dock-abort', (sender) => {
    // 只有起手那个窗口的 dragend 才有权收回这次抬层。
    if (dockRaise && dockRaise.source === BrowserWindow.fromWebContents(sender)) {
      restoreDockTargets();
      clearDockGhosts();
    }
    // 描述符不在这里清：源窗口的 dragend 可能早于目标窗口的 drop 到达，清了会把一次正常投放
    // 误判成"未知页签"。它只会被下一次同 id 的 prepare 覆盖，留着不影响任何判定。
    return { ok: true };
  }, true);

  /** 落点在哪个窗口，哪个窗口来报；主窗口收到就是收回，独立窗口收到就是换宿主。 */
  handle('session:tab-move', (sender, req) => {
    const toWindow = req && req.to === 'host' ? win : BrowserWindow.fromWebContents(sender);
    // 投放成功就到此为止：停止轮询、把接收方抬到最前并交给它焦点，而不是把起手窗口放回去。
    restoreDockTargets(toWindow);
    const tabId = String((req && req.tabId) || '');
    const tab = detachedTabs.get(tabId);
    if (!toWindow || toWindow.isDestroyed()) throw Object.assign(new Error('Unknown target window'), { code: 'SSH_OWNER' });
    if (!tab) throw Object.assign(new Error('Unknown session tab'), { code: 'DOCK_TAB' });
    if (toWindow === win) return dockToHost(tabId);
    const toGroup = senderGroup(sender);
    if (!toGroup) throw Object.assign(new Error('Unknown target window'), { code: 'SSH_OWNER' });
    const fromGroup = groupOf(tabId);
    if (fromGroup === toGroup) return { ok: true, same: true };
    if (fromGroup) {
      handoverTab(tab, fromGroup.window, toWindow);
      fromGroup.tabIds = fromGroup.tabIds.filter((id) => id !== tabId);
      sendGroup(fromGroup);
      closeGroupIfEmpty(fromGroup);
    } else {
      // 从主窗口页签栏拖进来：主窗口那份副本要标成已拆出，否则同一条页签会出现在两处。
      handoverTab(tab, win, toWindow);
      sendToHost('session:detached', { tabId, detached: true });
    }
    const at = req && req.beforeTabId ? toGroup.tabIds.indexOf(String(req.beforeTabId)) : -1;
    if (at >= 0) toGroup.tabIds.splice(at, 0, tabId);
    else toGroup.tabIds.push(tabId);
    tabGroup.set(tabId, toGroup.id);
    sendGroup(toGroup);
    logger.info('session', 'session tab moved between windows', {
      tabId, kind: tab.kind, from: fromGroup ? fromGroup.id : 'host', to: toGroup.id,
    });
    return { ok: true };
  }, true);

  // ---- SFTP panel window & transfers ----
  const loadSftpPanel = async (panel) => {
    if (isDev && process.env.VITE_DEV_SERVER_URL) {
      const cacheQs = `t=${Date.now()}`;
      await panel.loadURL(`${process.env.VITE_DEV_SERVER_URL}?${cacheQs}#/sftp`);
    } else {
      await loadIndexWithRetry(panel, 'sftp');
    }
  };

  handle('sftp:open-window', async (sender, req) => {
    const assetId = req && req.assetId;
    if (!assetId) throw new Error('assetId required');
    const hit = store.findAsset(assetId);
    if (!hit) throw Object.assign(new Error('asset not found'), { code: 'SFTP_NO_ASSET' });
    const started = Date.now();
    const reuse = !!sftpPanel && !sftpPanel.isDestroyed();
    logger.info('sftp', 'sftp open requested', { assetId, host: hit.asset.host, reused: reuse, fromTerminal: !!req.sshSessionId });
    const meta = sftpManager.sessionMeta(hit.asset);
    store.pushRecent(hit.asset, { id: 'sftp', port: meta.port });
    send('store:changed', { reason: 'recent' });
    // 目录探测与建窗/加载并行；探测本身出任何问题都不能挡住面板打开
    const initialPath = resolveSftpInitialPath(sender, req, assetId).catch(() => null);

    if (reuse) {
      // 复用面板时绝不重载页面：现有会话可能正在传输，重载会全部断开
      sftpPanel.show();
      sftpPanel.focus();
      meta.initialPath = await initialPath;
      deliverSftpSession(meta);
      logger.info('sftp', 'sftp session delivered', { assetId, reused: true, ms: Date.now() - started });
      return { ok: true, reused: true };
    }

    sftpPanelReady = false;
    sftpPendingSessions.length = 0;
    const panelSize = sizedTo(mainWinSize(), SFTP_WIN);
    const panel = new BrowserWindow({
      width: panelSize.width,
      height: panelSize.height,
      minWidth: 800,
      minHeight: 520,
      title: 'SFTP',
      icon: path.join(__dirname, 'assets', 'icon.png'),
      backgroundColor: '#0f1419',
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    sftpPanel = panel;
    panel.on('page-title-updated', (e) => {
      e.preventDefault();
    });
    panel.on('closed', () => {
      if (sftpPanel === panel) {
        sftpPanel = null;
        sftpPanelReady = false;
        sftpPendingSessions.length = 0;
        sftpCloseGuard.bypass = false;
        sftpCloseGuard.asking = false;
      }
    });
    /**
     * 关窗会断开面板里的全部 SFTP 会话，而连接状态只有面板自己知道，所以把决定发过去问。
     * 页面还没加载完、渲染进程已死或应用正在退出时必须放行，否则窗口会关不掉。
     */
    panel.on('close', (e) => {
      if (trayDestroying || appQuitting || sftpCloseGuard.bypass || !sftpPanelReady) return;
      // 询问进行中第二次点 X 同样拦下：面板里的会话与在途传输不能被一次误点带走。
      // 重发询问让「答复没送达」还能靠再点一次 X 恢复，sftp:close-answer 对重复答复是幂等的。
      e.preventDefault();
      sftpCloseGuard.asking = true;
      panel.webContents.send('sftp:confirm-close');
    });
    panel.webContents.on('render-process-gone', () => {
      // 渲染进程已死：既不会再答复关闭询问，也不能被 open-window 当作可复用面板
      sftpCloseGuard.bypass = true;
      if (!panel.isDestroyed()) panel.destroy();
    });
    panel.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (!isMainFrame) return;
      logger.error('sftp', 'panel did-fail-load', { code, desc, url });
      if (!sftpPanelReady && !panel.isDestroyed()) panel.destroy();
    });
    let loadError = null;
    const loading = loadSftpPanel(panel).catch((error) => {
      loadError = error;
    });
    meta.initialPath = await initialPath;
    deliverSftpSession(meta);
    logger.info('sftp', 'sftp session delivered', { assetId, reused: false, ms: Date.now() - started });
    await loading;
    if (loadError) {
      // 留着一个空白面板会让后续打开一直复用它，会话就此丢失
      logger.error('sftp', 'panel load failed', { code: loadError.code || 'LOAD', message: loadError.message });
      if (!panel.isDestroyed()) panel.destroy();
      throw loadError;
    }
    return { ok: true, reused: false };
  }, true);

  /** 面板订阅完 sftp:add-session 后报到，交出排队期间的会话，避免订阅前丢事件。 */
  handle('sftp:sessions-ready', (sender) => {
    if (!sftpPanel || sftpPanel.isDestroyed() || sftpPanel.webContents !== sender) {
      throw Object.assign(new Error('Untrusted SFTP panel sender'), { code: 'SSH_OWNER' });
    }
    sftpPanelReady = true;
    const sessions = sftpPendingSessions.splice(0, sftpPendingSessions.length);
    return { ok: true, sessions };
  }, true);

  /** 面板对关窗询问的答复：确认后解除拦截并真正关窗，面板内会话随 webContents 一起结束。 */
  handle('sftp:close-answer', (sender, req) => {
    if (!sftpPanel || sftpPanel.isDestroyed() || sftpPanel.webContents !== sender) {
      throw Object.assign(new Error('Untrusted SFTP panel sender'), { code: 'SSH_OWNER' });
    }
    if (!sftpCloseGuard.asking) return { ok: true, closed: false };
    sftpCloseGuard.asking = false;
    if (!(req && req.confirmed === true)) {
      logger.info('sftp', 'panel close cancelled');
      return { ok: true, closed: false };
    }
    sftpCloseGuard.bypass = true;
    sftpPanel.close();
    logger.info('sftp', 'panel closed after confirm');
    return { ok: true, closed: true };
  }, true);

  /**
   * SFTP 的通道全部按「调用来源 + 会话归属」放行：connId/taskId 只能操作发起窗口自己持有的会话，
   * 本机的删除/改名/复制只接受绝对路径，目录项名不得带分隔符。
   */
  const sftpNotOwner = () =>
    Object.assign(new Error('SFTP session is not owned by this window'), { code: 'SFTP_OWNER' });
  const sftpBadPath = () => Object.assign(new Error('invalid local path'), { code: 'LOCAL_PATH' });
  const sftpConnOwner = (sender, connId) => {
    const rec = sftpManager.conns.get(connId);
    // 会话不存在要说「已断开」，别报成「不属于本窗口」
    if (!rec) throw Object.assign(new Error('SFTP session not found'), { code: 'SFTP_NO_CONN' });
    if (rec.ownerId !== sender.id) throw sftpNotOwner();
    return connId;
  };
  const sftpTaskOwner = (sender, ids) => {
    const list = (Array.isArray(ids) ? ids : [ids]).filter((x) => typeof x === 'string' && x.length > 0);
    list.forEach((id) => {
      const task = sftpManager.tasks.get(id);
      if (task) sftpConnOwner(sender, task.connId);
    });
    return list;
  };
  const sftpRemotePath = (p) => {
    if (p != null && typeof p !== 'string') throw sftpBadPath();
    return typeof p === 'string' ? p : '';
  };
  /** 权限只收 1~3 位八进制数字串，交给 parseInt 之前先挡住任意字符串 */
  const sftpMode = (v) => {
    const s = String(v == null ? '' : v).trim();
    if (!/^[0-7]{1,3}$/.test(s)) {
      throw Object.assign(new Error('invalid file mode'), { code: 'SFTP_MODE' });
    }
    return parseInt(s, 8);
  };
  const sftpLocalPath = (p) => {
    if (typeof p !== 'string' || !p || !path.isAbsolute(p)) throw sftpBadPath();
    // Windows 下 '/x' 只是当前盘的根相对路径，不能当作绝对目录用
    if (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(p) && p.indexOf('\\\\') !== 0) throw sftpBadPath();
    return p;
  };
  const sftpLocalPathOrHome = (p) => (p == null || p === '' ? p : sftpLocalPath(p));
  const sftpLocalName = (name) => {
    const s = String(name == null ? '' : name).trim();
    if (!s || s === '.' || s === '..') throw sftpBadPath();
    /**
     * '/' 在任何平台都是分隔符，一律拒绝——下载扫描会把服务器可控的名字传进来，
     * 放行就等于让对端越过目标目录写文件。反斜杠只有 Windows 是分隔符，POSIX 下是合法字符。
     */
    if (s.indexOf('/') >= 0) throw sftpBadPath();
    if (process.platform === 'win32' && s.indexOf('\\') >= 0) throw sftpBadPath();
    return s;
  };

  handle('sftp:open', async (sender, req) => {
    const hit = store.findAsset(req && req.assetId);
    if (!hit) throw Object.assign(new Error('asset not found'), { code: 'SFTP_NO_ASSET' });
    const methods = hit.asset.methods || {};
    const port = methods.sftp?.port || methods.ssh?.port || 22;
    // reask：上一次握手被服务器按认证拒绝（或私钥解析不了），面板的「重试」要能当场重问凭证
    const { auth, askAgain } = await resolveAuthForWindow(sender, hit.asset, 'sftp', port, !!(req && req.reask));
    let used = auth;
    // 与 ssh:connect 同一套当场重问：握手被拒不让面板先吃一句报错再去点「重新连接」
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await sftpManager.openSession({ assetId: hit.asset.id, auth: used, ...sshRequestContext(sender) });
      } catch (error) {
        const reaskable = error.code === 'SSH_AUTH_FAILED' || error.code === 'SSH_KEY_PARSE';
        if (!reaskable || attempt >= SSH_AUTH_RETRY || sender.isDestroyed()) throw error;
        const again = await askAgain('rejected');
        if (!again || again.needsPrompt) throw error;
        logger.warn('sftp', 'sftp authentication rejected, asking again', {
          assetId: hit.asset.id, host: hit.asset.host, port, attempt,
        });
        used = again;
      }
    }
  }, true);
  handle('sftp:list', (sender, connId, remotePath) => sftpManager.list(sftpConnOwner(sender, connId), sftpRemotePath(remotePath)), true);
  handle('sftp:stat', (sender, connId, remotePath) => sftpManager.stat(sftpConnOwner(sender, connId), sftpRemotePath(remotePath)), true);
  handle('sftp:edit-local', (sender, p) => editManager.openLocal(sftpLocalPath(p)), true);
  handle('sftp:edit-open', (sender, connId, remotePath) =>
    editManager.openRemote({ ownerId: sender.id, connId: sftpConnOwner(sender, connId), remotePath: sftpRemotePath(remotePath) }), true);
  handle('sftp:local-exists', (sender, p) => sftpManager.localExists(sftpLocalPath(p)), true);
  handle('sftp:local-list', (sender, p) => sftpManager.localList(sftpLocalPathOrHome(p)), true);
  handle('sftp:drives', () => sftpManager.drives(), true);
  handle('sftp:mkdir', (sender, connId, remotePath) => sftpManager.mkdir(sftpConnOwner(sender, connId), sftpRemotePath(remotePath)), true);
  handle('sftp:mkdirp', (sender, connId, remotePath) => sftpManager.mkdirp(sftpConnOwner(sender, connId), sftpRemotePath(remotePath)), true);
  handle('sftp:rename', (sender, connId, oldPath, newPath) => sftpManager.rename(sftpConnOwner(sender, connId), sftpRemotePath(oldPath), sftpRemotePath(newPath)), true);
  handle('sftp:unlink', (sender, connId, remotePath, isDir) =>
    sftpManager.unlink(sftpConnOwner(sender, connId), sftpRemotePath(remotePath), !!isDir), true);
  handle('sftp:chmod', (sender, connId, remotePath, mode) =>
    sftpManager.chmod(sftpConnOwner(sender, connId), sftpRemotePath(remotePath), sftpMode(mode)), true);
  handle('sftp:local-mkdir', (sender, dirPath, name) => sftpManager.localMkdir(sftpLocalPath(dirPath), sftpLocalName(name)), true);
  handle('sftp:create-file', (sender, connId, remotePath) =>
    sftpManager.createFile(sftpConnOwner(sender, connId), sftpRemotePath(remotePath)), true);
  handle('sftp:local-create-file', (sender, dirPath, name) =>
    sftpManager.localCreateFile(sftpLocalPath(dirPath), sftpLocalName(name)), true);
  handle('sftp:local-rename', (sender, oldPath, newPath) => sftpManager.localRename(sftpLocalPath(oldPath), sftpLocalPath(newPath)), true);
  handle('sftp:local-unlink', (sender, p, isDir) => sftpManager.localUnlink(sftpLocalPath(p), !!isDir), true);
  handle('sftp:local-copy', async (sender, src, destDir) => {
    const from = sftpLocalPath(src);
    const to = sftpLocalPath(destDir);
    const dest = path.join(to, path.basename(from));
    // 整树同步复制会冻住主进程：所有窗口的 IPC、终端输入都要等它跑完
    const st = await fsp.stat(from);
    if (st.isDirectory()) await fsp.cp(from, dest, { recursive: true, force: true });
    else await fsp.copyFile(from, dest);
    logger.info('sftp', 'local copy finished', { source: from, target: dest });
    return { ok: true, path: dest };
  }, true);
  handle('sftp:upload', (sender, req) => {
    const connId = sftpConnOwner(sender, req && req.connId);
    return sftpManager.upload({ connId, localPath: sftpLocalPath(req.localPath), remotePath: sftpRemotePath(req.remotePath) });
  }, true);
  handle('sftp:download', (sender, req) => {
    const connId = sftpConnOwner(sender, req && req.connId);
    return sftpManager.download({ connId, remotePath: sftpRemotePath(req.remotePath), localPath: sftpLocalPath(req.localPath) });
  }, true);
  handle('sftp:pause', (sender, taskId, pause) => sftpManager.pauseTask(sftpTaskOwner(sender, taskId)[0], !!pause), true);
  handle('sftp:cancel', (sender, taskId) => sftpManager.markCanceled(sftpTaskOwner(sender, taskId)[0]), true);
  handle('sftp:pause-batch', (sender, ids, pause) => sftpManager.pauseTasks(sftpTaskOwner(sender, ids), !!pause), true);
  handle('sftp:cancel-batch', (sender, ids) => sftpManager.cancelTasks(sftpTaskOwner(sender, ids)), true);
  handle('sftp:tasks', (sender, connId) => sftpManager.listTasks(sftpConnOwner(sender, connId)), true);
  handle('sftp:close', (sender, connId) => {
    const rec = sftpManager.conns.get(connId);
    if (rec && rec.ownerId !== sender.id) throw sftpNotOwner();
    if (editManager) editManager.closeConn(connId);
    return sftpManager.closeSession(connId);
  }, true);
  handle('sftp:clipboard-files', async (sender, fullList) => {
    const out = [];
    const pushFile = (p) => {
      if (!p) return;
      const s = String(p).trim();
      if (!s || out.includes(s)) return;
      try {
        if (fs.existsSync(s)) out.push(s);
      } catch (_) {}
    };
    // macOS Finder and Linux file managers publish file URLs rather than the Windows HDROP formats
    if (process.platform === 'darwin') {
      try {
        const bm = clipboard.readBookmark();
        if (bm && bm.data) pushFile(fileURLToPath(bm.data));
      } catch (_) {}
      if (!out.length) {
        try {
          const txt = clipboard.readText();
          if (txt && txt.trim().indexOf('file://') === 0) pushFile(fileURLToPath(txt.trim()));
        } catch (_) {}
      }
    } else if (process.platform === 'linux') {
      try {
        const uri = clipboard.readText('text/uri-list') || clipboard.readText();
        String(uri || '').split(/\r?\n/).forEach((line) => {
          const s = line.trim();
          if (s.indexOf('file://') === 0) {
            try {
              pushFile(fileURLToPath(s));
            } catch (_) {}
          } else if (s.charAt(0) === '/') pushFile(s);
        });
      } catch (_) {}
    }
    if (process.platform === 'win32') {
      // Only the real paste pays for the shell round trip; the menu just needs a yes/no.
      if (fullList) (await readWinClipboardFiles()).forEach(pushFile);
      if (!out.length) {
        try {
          const w = clipboard.readBuffer('FileNameW');
          if (w && w.length >= 2) pushFile(w.toString('ucs2').replace(/\0.*$/, '').trim());
        } catch (_) {}
      }
      if (!out.length) {
        try {
          const a = clipboard.readBuffer('FileName');
          if (a && a.length >= 1) pushFile(a.toString('utf8').replace(/\0.*$/, '').trim());
        } catch (_) {}
      }
    }
    return out;
  }, true);
  handle('sftp:pick-local-dir', (sender) => {
    const en = store.getSettings().lang === 'en';
    const parent = BrowserWindow.fromWebContents(sender) || win;
    return dialog
      .showOpenDialog(parent, {
        properties: ['openDirectory', 'createDirectory'],
        title: en ? 'Select save folder' : '选择保存目录',
      })
      .then((r) => (r.canceled ? null : r.filePaths[0]));
  }, true);

  // ---- 首页仪表盘 ----
  /** 监控资产清单与采样间隔。凭证在主进程按资产库解析，无需交互的才建连接。 */
  handle('home:monitor-set', (sender, cfg) => {
    if (!isMainWindow(sender)) return { ok: false, code: 'SSH_OWNER' };
    const assets = [];
    const skipped = [];
    for (const id of Array.isArray(cfg && cfg.assetIds) ? cfg.assetIds : []) {
      if (typeof id !== 'string') continue;
      const hit = store.findAsset(id);
      if (!hit || !hit.asset.methods || !hit.asset.methods.ssh) continue;
      const method = hit.asset.methods.ssh;
      const auth = store.resolveAssetAuth(hit.asset, 'ssh');
      if (auth.needsPrompt) {
        skipped.push({ assetId: id, name: hit.asset.name || hit.asset.host });
        continue;
      }
      assets.push({
        assetId: id,
        name: hit.asset.name || hit.asset.host,
        host: hit.asset.host,
        port: method.port || 22,
        username: auth.username,
        password: auth.password,
        privateKey: auth.privateKey,
        passphrase: auth.passphrase,
        advanced: resolveAdvanced('ssh', method.advanced),
      });
    }
    const states = homeMonitor.setConfig({ assets, intervalSec: cfg && cfg.intervalSec });
    logger.info('ssh', 'home monitor config applied', {
      assets: assets.length,
      skipped: skipped.length,
      intervalSec: cfg && cfg.intervalSec,
    });
    return { ok: true, states, skipped };
  }, true);
  handle('home:monitor-retry', (sender, assetId) => {
    if (!isMainWindow(sender)) return { ok: false, code: 'SSH_OWNER' };
    return { ok: true, states: homeMonitor.retry(String(assetId || '')) };
  }, true);
  let lastLocalCpu = null;
  handle('home:local-info', () => {
    const cpus = os.cpus();
    const aggregate = cpus.reduce(
      (acc, c) => {
        acc.user += c.times.user;
        acc.nice += c.times.nice;
        acc.sys += c.times.sys;
        acc.idle += c.times.idle;
        acc.irq += c.times.irq;
        return acc;
      },
      { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 }
    );
    let cpuPercent = null;
    if (lastLocalCpu) {
      const total = Object.keys(aggregate).reduce((s, k) => s + (aggregate[k] - lastLocalCpu[k]), 0);
      const idle = aggregate.idle - lastLocalCpu.idle;
      if (total > 0) cpuPercent = Math.round(((total - idle) / total) * 1000) / 10;
    }
    lastLocalCpu = aggregate;
    return {
      hostname: os.hostname(),
      platform: process.platform,
      release: os.release(),
      arch: os.arch(),
      cpuModel: cpus[0] ? cpus[0].model : '',
      cores: cpus.length,
      totalMemGB: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
      freeMemGB: Math.round((os.freemem() / 1024 ** 3) * 10) / 10,
      uptimeSec: Math.round(os.uptime()),
      appVersion: app.getVersion(),
      cpuPercent,
      ts: Date.now(),
    };
  });
  /** 首页 AI 用量统计：按模型聚合整轮 usage，时间窗口由渲染端传入（sinceMs=0 表示全部）。 */
  handle('home:ai-usage', async (sender, payload) => {
    if (!isMainWindow(sender)) return { ok: false, code: 'SSH_OWNER' };
    const sinceMs = payload && Number.isFinite(payload.sinceMs) ? payload.sinceMs : 0;
    try {
      return { ok: true, ...(await aiSessionsStore.usageStats({ sinceMs })) };
    } catch (error) {
      return { ok: false, code: error.code || 'AI_USAGE', message: error.message };
    }
  }, true);
}

app.whenReady().then(() => {
  // Windows/Linux 不挂应用菜单：Electron 的默认菜单（File/Edit/View/Window/Help）平时靠
  // autoHideMenuBar 藏着，但 Alt 会把它唤出来，顺带的 Ctrl+R 重载与 Ctrl+W 关窗也会绕过页签确认。
  // macOS 保留系统菜单，编辑类 role 与 Cmd+Q 依赖它。
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
  // 日志目录跟随「存储位置」，因此数据仓库必须先于 LogStore 建立
  store = new AssetStore(logger);
  // 背景图协议：只暴露 backgrounds 目录下的文件名，任何路径穿越都被 basename 掐掉
  protocol.handle(BG_SCHEME, (request) => {
    try {
      const u = new URL(request.url);
      const name = path.basename(decodeURIComponent(u.pathname));
      if (!name || name === '.' || name === '..') return new Response('', { status: 404 });
      return net.fetch(pathToFileURL(path.join(store.backgroundsDir(), name)).toString());
    } catch (_) {
      return new Response('', { status: 404 });
    }
  });
  logStore = new LogStore({
    dir: store.logsDir(),
    totalBytes: clampedLogTotalMb(store.getSettings().logTotalMb) * MB,
    onNew: (entry) => send('log:new', entry),
  });
  sessions = new SessionManager({ store, send, log: logger });
  sshSessions = new SshSessionManager({
    log: logger,
    // Owner-targeted events fire while that window is already being torn down: closeSshOwner runs
    // from its own destroyed event, so the session's end state has no renderer left to receive it.
    send: sendToOwner,
    onEnded: (sessionId) => {
      if (aiAssistant) aiAssistant.stopSession(sessionId, 'session-ended');
    },
  });
  telnetSessions = new TelnetSessionManager({
    log: logger,
    send: sendToOwner,
  });
  sshMonitor = new SshMonitorManager({ ssh: sshSessions, send: sendToOwner, log: logger });
  homeMonitor = new HomeAssetMonitor({ send, log: logger, verifyHostKey: homeHostKeyVerifier() });
  aiSessionsStore = new AiSessionStore({ store, log: logger });
  aiAssistant = new AiManager({
    ssh: sshSessions,
    store,
    sessions: aiSessionsStore,
    send: sendToOwner,
    log: logger,
  });
  vncSessions = new VncSessionManager({ send, log: logger });
  rdpSessions = new RdpSessionManager({ send, log: logger });
  // 传输与连接状态事件只有 SFTP 面板消费，按面板窗口定向发送，不再广播给每个宿主窗口
  sftpManager = new SftpManager({ send: sendToPanel, store, log: logger });
  editManager = new EditManager({ store, log: logger, sftp: sftpManager });
  registerIpc();
  // 更新模块需要广播通道与日志门面；下载进度统一从 update:event 发出
  updater.configure({ send, logger });
  updater.cleanStaleInstaller().catch(() => {});
  app.on('browser-window-created', () => applyZoom());
  // 生产模式预热 asar FUSE：Node.js 对 asar 有特殊补丁，readFileSync 会先触发并稳定 FUSE 挂载，
  // 确保后续 Chromium 通过 loadFile 访问同一个路径时不会遇到 "还没 ready" 的瞬态。
  // 不关心读取内容，只关心它成功完成——失败也不会抛（主窗口 loadFile 本身也有 retry）。
  if (!isDev) {
    try { fs.readFileSync(INDEX_HTML_PATH, 'utf8'); } catch (_) {}
  }
  // 先进主题再建窗口：首帧的窗口底色与系统标题栏都要按同一份设置渲染，否则会先闪一次深/浅
  applyNativeTheme();
  applyAutoLaunch(store.getSettings().autoLaunch);
  createWindow();
  createTray();

  // Reset auth cache on screen lock / suspend (Chrome-style: re-verify after lock)
  if (process.platform === 'win32' || process.platform === 'darwin') {
    try {
      const { powerMonitor } = require('electron');
      powerMonitor.on('lock-screen', resetAuthCache);
      powerMonitor.on('suspend', resetAuthCache);
    } catch (_) {}
  }

  app.on('activate', () => {
    if (!win || win.isDestroyed()) {
      createWindow();
      createTray();
    } else {
      showMainWindow();
    }
  });
});

/**
 * SFTP 的会话关闭要删掉已写入的远端半截文件，是异步的；直接 quit 会让进程在清理前结束，
 * 留下无人管理的目标文件。这里把退出拦一次、等它收尾（带超时兜底）后再发一次退出。
 * 其余清理同步且只跑一次。
 */
let quitState = 'idle';
function quitCleanup() {
  // Clean up sessions always. Tray cleanup must happen so macOS doesn't leak it.
  resetAuthCache();
  // 退出阶段没有调用方接异常，加密不可用导致落盘失败也不能拦死退出
  try {
    if (store) store.flushPersist();
  } catch (e) {
    logger.warn('store', 'flush persist on quit failed', { message: e && e.message, code: e && e.code });
  }
  if (vncSessions) vncSessions.destroyAll();
  if (rdpSessions) rdpSessions.destroyAll();
  if (sshSessions) sshSessions.destroyAll();
  if (sshMonitor) sshMonitor.destroyAll();
  if (homeMonitor) homeMonitor.destroyAll();
  if (aiAssistant) aiAssistant.destroyAll();
  if (editManager) {
    editManager.destroyAll();
    editManager.purge();
  }
  for (const tests of sshTests.values()) for (const connection of tests) connection.close();
  sshTests.clear();
  sshPrompts.destroyAll();
  authRequests.destroyAll();
  destroyTray();
}

app.on('before-quit', (e) => {
  // before-quit fires for both tray-initiated quit AND programmatic quit.
  // 独立窗口的关窗拦截在这里让路，否则带着活动会话的子窗口会把退出卡在确认上。
  appQuitting = true;
  if (quitState === 'done') return;
  e.preventDefault();
  if (quitState === 'cleaning') return;
  quitState = 'cleaning';
  const draining = Promise.all([
    sftpManager
      ? Promise.resolve(sftpManager.destroyAll()).catch((err) => {
          logger.warn('sftp', 'destroy all on quit failed', { message: err && err.message });
        })
      : Promise.resolve(),
    // 外部 RDP 客户端是独立进程，不等它收尾就退出会留下没人管的 mstsc/xfreerdp 窗口
    sessions
      ? sessions.destroyAll().catch((err) => {
          logger.warn('rdp', 'destroy external sessions on quit failed', { message: err && err.message });
        })
      : Promise.resolve(),
  ]);
  Promise.race([draining, new Promise((r) => setTimeout(r, 2500))]).then(() => {
    quitCleanup();
    quitState = 'done';
    app.quit();
  });
});

app.on('window-all-closed', () => {
  if (trayDestroying) {
    // tray-initiated quit → definitely quit
    if (process.platform !== 'darwin') app.quit();
    return;
  }
  const useTray = !!tray;
  if (!useTray || process.platform === 'darwin') {
    if (process.platform !== 'darwin') app.quit();
  }
  // else: minimized to tray, keep running
});
