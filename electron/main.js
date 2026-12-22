const { app, BrowserWindow, ipcMain, dialog, Tray, Menu, nativeImage, screen, net, nativeTheme, protocol } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const Module = require('module');
const projectRoot = path.resolve(__dirname, '..');
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request.startsWith('@/')) return resolveFilename.call(this, path.join(projectRoot, request.slice(2)), ...args);
  return resolveFilename.call(this, request, ...args);
};
const {
  AssetStore,
  authKindsFor,
  cleanHexColor,
  sanitizeTerminalTheme,
  clampedLogTotalMb,
  clampedZoom,
  cleanOpacity,
  SETTING_THEMES,
  SETTING_FONT_SIZES,
} = require('@/electron/store/assetStore');
const { migrateSideData } = require('@/electron/store/dataMigration');
const { SessionManager } = require('@/electron/session/SessionManager');
const { SshSessionManager } = require('@/electron/ssh/SshSessionManager');
const { TelnetSessionManager } = require('@/electron/telnet/TelnetSessionManager');
const { TELNET_DEFAULTS } = require('@/electron/telnet/connection');
const { SshMonitorManager } = require('@/electron/ssh/SshMonitorManager');
const { HomeAssetMonitor } = require('@/electron/ssh/HomeAssetMonitor');
const { AiManager } = require('@/electron/ai/aiManager');
const { AiSessionStore } = require('@/electron/ai/sessionStore');
const { SSH_DEFAULTS } = require('@/electron/ssh/connection');
const { createHostKeyVerifier } = require('@/electron/ssh/hostKeys');
const { SshPrompts } = require('@/electron/ssh/SshPrompts');
const { AuthRequests } = require('@/electron/session/AuthRequests');
const { ExternalSsh } = require('@/electron/session/ExternalSsh');
const { probeRemoteCwd, sanitizeRemotePath } = require('@/electron/ssh/cwdProbe');
const { fileURLToPath, pathToFileURL } = require('url');
const { VncSessionManager } = require('@/electron/vnc/VncSessionManager');
const { RdpSessionManager } = require('@/electron/rdp/RdpSessionManager');
const { SftpWorkerClient } = require('@/electron/sftp/SftpWorkerClient');
const { EditManager } = require('@/electron/sftp/EditManager');
const { LogStore } = require('@/electron/logs/logStore');
const updater = require('@/electron/updater');
const { resetAuthCache } = require('@/electron/auth/systemAuth');
const registerAppIpc = require('@/electron/ipc/app');
const registerStoreIpc = require('@/electron/ipc/store');
const registerSessionIpc = require('@/electron/ipc/session');
const registerSftpIpc = require('@/electron/ipc/sftp');
const registerAiIpc = require('@/electron/ipc/ai');
const registerHomeIpc = require('@/electron/ipc/home');
const { applyProxy } = require('@/electron/proxy');
const pkg = require('@/package.json');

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

/**
 * 主进程的宽松版本：脏值静默回落默认。
 * 与 electron/ssh|telnet/connection.js 的严格版本不同——那两处在真正建连时会把类型不符
 * 直接抛 SSH_CONFIG，这里只是拿不到坏参数就沿用默认，保证界面不会因为一条旧数据打不开。
 */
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
const externalSsh = new ExternalSsh();
const externalSshErrors = [];
const externalSshLog = Object.fromEntries(['info', 'warn', 'error'].map((level) => [level,
  (source, message, meta) => logger[level](source, message, { ...meta, origin: 'external-ssh' }),
]));

function receiveExternalSsh(args, workingDirectory = process.cwd()) {
  try {
    const asset = externalSsh.enqueue(args, workingDirectory);
    if (asset) externalSshLog.info('ssh', 'external ssh request received', { host: asset.host, port: asset.methods.ssh.port });
  } catch (error) {
    if (externalSshErrors.length >= 100) externalSshErrors.shift();
    externalSshErrors.push(error.code || 'SSH_EXTERNAL_ARGS');
    externalSshLog.warn('ssh', 'external ssh request rejected', { code: error.code });
  }
  if (win && !win.isDestroyed()) sendToHost('session:external-pending');
}

function takeExternalSsh(sender) {
  if (!isMainWindow(sender)) throw untrustedSenderError();
  const assets = externalSsh.takePending();
  const errors = externalSshErrors.splice(0);
  for (const asset of assets) externalSshLog.info('ssh', 'external ssh request delivered', { host: asset.host, port: asset.methods.ssh.port });
  for (const code of errors) externalSshLog.warn('ssh', 'external ssh request rejected', { code });
  return { assets, errors };
}
const MB = 1024 * 1024;
/** 广播用的外观快照：三扇窗口都靠它同步主题色、背景与终端配色 */
function appearanceOf(settings) {
  const s = settings || {};
  return {
    theme: SETTING_THEMES.includes(s.theme) ? s.theme : 'system',
    bgPreset: String(s.bgPreset || '').slice(0, 40),
    bgCustom: cleanHexColor(s.bgCustom),
    accentColor: cleanHexColor(s.accentColor),
    accentCustom: cleanHexColor(s.accentCustom),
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
  const target = path.join(dir, 'novoterminal.json');
  const existingLibrary = fs.existsSync(target) || fs.existsSync(target + '.bak');
  await store.setCustomPath(dir);
  const toDir = store.dataDir();
  const moved = { aiSessions: null, logs: null };
  const changed = path.resolve(fromDir) !== path.resolve(toDir);
  const switchedLibrary = changed && existingLibrary;
  if (switchedLibrary) aiAssistant?.switchLibrary();
  const moving = changed && !existingLibrary;
  let migrationIncomplete = false;
  if (moving) {
    try {
      Object.assign(moved, await migrateSideData({ fromDir, toDir, logStore }));
      migrationIncomplete = moved.errors.length > 0 || moved.logs.remaining > 0
        || [moved.aiSessions, moved.attachments, moved.backgrounds].some((entry) => entry.skipped > 0);
    } catch (e) {
      migrationIncomplete = true;
      logger.error('settings', 'side data migration failed', { from: fromDir, to: toDir, message: e.message });
    }
  }
  await logStore.setDir(store.logsDir());
  // 新库确实能读回才清掉原目录的库文件；读不回就全部保留，宁可留残留也不能丢数据
  let discarded = [];
  if (moving && !migrationIncomplete) {
    if (await store.verifyActiveFile()) discarded = store.discardMovedFiles(fromDir);
    else {
      migrationIncomplete = true;
      logger.warn('settings', 'kept old data files, new copy unreadable', { from: fromDir, to: toDir });
    }
  }
  logger.info('settings', 'data path changed', {
    dataPath: store.getSettings().dataPath,
    logDir: logStore.dir,
    switchedLibrary,
    migrationIncomplete,
    aiFiles: moved.aiSessions ? moved.aiSessions.files : 0,
    logFiles: moved.logs ? moved.logs.files : 0,
    discarded,
  });
  return { dataPath: toDir, switchedLibrary, remainingDataPath: migrationIncomplete ? fromDir : '' };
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
/** 应用正在退出：独立窗口的关窗确认必须让路，否则带着活动会话的子窗口会把退出卡在确认上。 */
let appQuitting = false;
/**
 * SFTP 面板是单实例窗口，多个远端会话作为面板内页签共存；面板渲染层完成订阅后把 ready 置位，
 * 此前到达的会话先排队，由 sftp:sessions-ready 一次交出。
 * 这两个字段会被 ipc/sftp.js 改写、也要被主进程的 sendToPanel 读取，因此放在同一个可变对象里
 * 传递引用，不能各自持有一份值。
 */
const sftpWindow = { panel: null, ready: false };
/** 关闭拦截已解除（用户确认过关窗、应用正在退出、渲染进程已死）与正在等待面板答复。 */
const sftpCloseGuard = { bypass: false, asking: false };
const sftpPendingSessions = [];

/** 面板就绪前只排队（同一资产可以有多个会话），否则会丢掉在渲染层订阅前到达的会话。 */
function deliverSftpSession(meta) {
  if (!sftpWindow.ready) {
    sftpPendingSessions.push(meta);
    return;
  }
  if (sftpWindow.panel && !sftpWindow.panel.isDestroyed() && !sftpWindow.panel.webContents.isDestroyed()) {
    sftpWindow.panel.webContents.send('sftp:add-session', meta);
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

const sshPrompts = new SshPrompts(logger);
const authRequests = new AuthRequests(logger);
const sshOwners = new Set();
const sshTests = new Map();

/** SSH 会话只属于创建它的窗口；会话通道与 AI 通道共用这条判定 */
function ownSsh(sender, sessionId) {
  if (!sshSessions.owns(sessionId, sender.id)) {
    throw Object.assign(new Error('SSH session is not owned by this window'), { code: 'SSH_OWNER' });
  }
}

/**
 * 会被运行期改写的状态，交给 IPC 模块时必须是活引用：registerIpc 早于主窗口创建，
 * 而 appQuitting / trayDestroying / dockRaise 都只在退出、托盘销毁、拖拽期间才变成真值。
 * 直接把当前值塞进 ctx 会让模块永远读到注册那一刻的 false/null。
 */
const liveState = {
  get win() {
    return win;
  },
  get appQuitting() {
    return appQuitting;
  },
  get trayDestroying() {
    return trayDestroying;
  },
  get dockRaise() {
    return dockRaise;
  },
};

function closeSshOwner(ownerId) {
  if (aiAssistant) aiAssistant.stopOwner(ownerId);
  if (sshSessions) sshSessions.closeOwner(ownerId);
  if (telnetSessions) telnetSessions.closeOwner(ownerId);
  if (sshMonitor) sshMonitor.stopOwner(ownerId);
  if (sftpManager) sftpManager.closeOwner(ownerId).catch((error) => {
    logger.warn('sftp', 'sftp owner cleanup failed', { ownerId, code: error.code, message: error.message });
  });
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

function sshRequestContext(sender, log = logger) {
  return {
    ownerId: sender.id,
    verifyHostKey: createHostKeyVerifier({
      log,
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
    promptKeyboard: (details) => sshPrompts.request(sender, {
      ...details, origin: log === externalSshLog ? 'external-ssh' : undefined,
    }),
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
async function resolveAuthForWindow(sender, asset, methodId, port, reask, signal) {
  if (asset.temporary) {
    const en = store.getSettings().lang === 'en';
    return externalSsh.resolveAuth(asset.id, { sender, authRequests, sshPrompts, en, signal, reask, hint: authHint('missing', en) });
  }
  const library = store.library;
  const en = store.getSettings().lang === 'en';
  const title = `${String(methodId || '').toUpperCase()} · ${asset.name || asset.host || ''}`;
  const askAgain = async (hintKind) => {
    const answer = await authRequests.request(sender, {
      title,
      hint: authHint(hintKind, en),
      kinds: authKindsFor(methodId),
      signal,
    });
    if (!answer || signal?.aborted) return null;
    if (answer.remember) {
      await store.rememberMethodAuth(asset.id, methodId, answer, { asset, library, signal });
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
app.on('second-instance', (_event, argv, workingDirectory) => {
  receiveExternalSsh(argv.slice(process.defaultApp ? 2 : 1), workingDirectory);
  if (app.isReady()) showMainWindow();
});
app.on('open-url', (event, url) => {
  event.preventDefault();
  receiveExternalSsh([url]);
  if (app.isReady()) showMainWindow();
});
receiveExternalSsh(process.argv.slice(process.defaultApp ? 2 : 1));

function send(channel, payload) {
  // Broadcast to all windows so SFTP child windows receive progress events. During teardown the
  // webContents can already be gone while the BrowserWindow still reports itself as alive.
  BrowserWindow.getAllWindows().forEach((w) => {
    if (w && !w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send(channel, payload);
  });
}

/** SFTP 面板是唯一消费传输事件的后端窗口；面板不在（已关）就丢弃，不留给别的窗口当噪声。 */
function sendToPanel(channel, payload) {
  const panel = sftpWindow.panel;
  if (!panel || panel.isDestroyed() || panel.webContents.isDestroyed()) return;
  try {
    panel.webContents.send(channel, payload);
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
const DOCK_ABORT_GRACE_MS = 180;
let dockRaise = null;

const hostWindows = () =>
  [win, ...Array.from(detachedGroups.values()).map((group) => group.window)].filter((w) => w && !w.isDestroyed());

const overBar = (w, point) => {
  if (!w || w.isDestroyed() || w.webContents.isDestroyed()) return false;
  const rect = tabbarScreenRect(w.webContents.id);
  return !!rect && point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
};

function canQueryGlobalCursor() {
  if (process.platform !== 'linux') return true;
  const platform = app.commandLine.getSwitchValue('ozone-platform');
  if (platform === 'x11') return true;
  return platform !== 'wayland' && process.env.XDG_SESSION_TYPE !== 'wayland'
    && (process.env.XDG_SESSION_TYPE === 'x11' || !process.env.WAYLAND_DISPLAY);
}

function pollDockTarget() {
  if (!dockRaise) return;
  const source = dockRaise.source;
  if (source.isDestroyed() || source.webContents.isDestroyed()) {
    restoreDockTargets();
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
  if (!source) return;
  if (dockRaise) {
    clearInterval(dockRaise.timer);
    clearTimeout(dockRaise.abortTimer);
  }
  const useCursor = canQueryGlobalCursor();
  dockRaise = {
    source, forward: null, focusBack: BrowserWindow.getFocusedWindow(),
    timer: useCursor ? setInterval(pollDockTarget, DOCK_POLL_MS) : null, abortTimer: null,
  };
  for (const w of hostWindows()) {
    if (!w.webContents.isDestroyed()) w.webContents.send('session:dock-start');
  }
  if (useCursor) pollDockTarget();
}

function scheduleDockAbort(source) {
  const held = dockRaise;
  if (!held || held.source !== source || held.abortTimer) return;
  // 源窗口的 dragend 可能先到，应当给目标窗口的 drop 留出提交时间。
  held.abortTimer = setTimeout(() => {
    if (dockRaise === held) restoreDockTargets();
  }, DOCK_ABORT_GRACE_MS);
}

/** 把窗口提到最前并交给它焦点——投放成功后用户要看的正是接收方。 */
function raiseWindow(w) {
  if (!w || w.isDestroyed()) return;
  if (w.isMinimized()) w.restore();
  if (!w.isVisible()) w.show();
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
  const held = dockRaise;
  dockRaise = null;
  if (held) {
    clearInterval(held.timer);
    clearTimeout(held.abortTimer);
    clearDockGhosts();
  }
  if (keepTop && !keepTop.isDestroyed()) {
    raiseWindow(keepTop);
    return;
  }
  if (!held) return;
  if (held.timer && !held.source.isDestroyed()) held.source.moveTop();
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
  if (group.tabIds.length) group.temporary = group.tabIds.every((id) => detachedTabs.get(id)?.temporary === true);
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

const windowChrome = process.platform === 'darwin'
  ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 12 } }
  : { titleBarStyle: 'hidden' };
// Windows 任务栏与 Alt+Tab 的小图标按多尺寸帧取用；传单张 512 PNG 时系统只能自行缩放，小尺寸会出锯齿
const windowIcon = path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');

function bindWindowChrome(window) {
  const pushWindowState = () => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return;
    window.webContents.send('app:window-state', {
      maximized: window.isMaximized(),
      fullscreen: window.isFullScreen(),
      focused: window.isFocused(),
    });
  };
  for (const event of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'focus', 'blur']) {
    window.on(event, pushWindowState);
  }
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
    backgroundColor: bootLight ? '#f4f5f7' : '#0a0b0d',
    icon: windowIcon,
    autoHideMenuBar: true,
    ...windowChrome,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  bindWindowChrome(win);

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
  // Electron 35 起 level/message 改为事件对象上的字段，且 level 从 0-3 整数变成字符串
  win.webContents.on('console-message', (event) => {
    if (event.level !== 'warning' && event.level !== 'error') return;
    console.error('[renderer]', event.message);
    logStore && logStore.error('renderer', event.message);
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
    if (isMainFrame && !isInPlace) {
      resetAuthCache();
      externalSsh.requeueHost((id) => !!groupOf(id));
    }
  });

  if (isDev) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL);
    win.webContents.openDevTools({ mode: 'detach' });
  } else {
    // 主窗口无 hash，不需要 retry 包装；createWindow 会在 app ready 后由 whenReady 预热 asar
    win.loadFile(INDEX_HTML_PATH, { query: { t: String(Date.now()) } });
  }
}

/** 文件编辑器必须是可执行程序：Windows 只认扩展名（X_OK 在那边等于写权限判定），类 Unix 认 X_OK 且必须是普通文件。 */
function isProgramPath(p) {
  if (process.platform === 'win32') return /\.(exe|com)$/i.test(p) && fs.existsSync(p);
  try {
    let executable = p;
    if (process.platform === 'darwin' && path.isAbsolute(p) && /\.app$/i.test(p)) {
      const plist = path.join(p, 'Contents', 'Info.plist');
      const name = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', plist], {
        encoding: 'utf8', timeout: 2000,
      }).trimEnd();
      if (!name || name === '.' || name === '..' || path.basename(name) !== name) return false;
      executable = path.join(p, 'Contents', 'MacOS', name);
    }
    fs.accessSync(executable, fs.constants.X_OK);
    return fs.statSync(executable).isFile();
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
 * Exec 值里的空格、引号、反斜杠与 $ 都要按 Desktop Entry 规则转义，
 * 否则安装到带空格目录时登录项只会启动到路径的一半。
 */
function desktopExecValue(value) {
  const s = String(value);
  if (/^[\w@%+=:,.\/-]+$/.test(s)) return s;
  return '"' + s.replace(/([\\"$`])/g, '\\$1') + '"';
}

function linuxAutostartFile() {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(app.getPath('home'), '.config');
  const name = app.getName().replace(/[^\w.-]/g, '') || 'NovoTerminal';
  return path.join(configHome, 'autostart', `${name}.desktop`);
}

function applyLinuxAutoLaunch(enabled) {
  const file = linuxAutostartFile();
  if (!enabled) {
    try {
      fs.unlinkSync(file);
      logger.info('settings', 'auto launch disabled', { platform: 'linux' });
    } catch (e) {
      if (e.code !== 'ENOENT') logger.warn('settings', 'auto launch update failed', { platform: 'linux', message: e.message });
    }
    return;
  }
  const content = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${app.getName()}`,
    `Exec=${desktopExecValue(process.env.APPIMAGE || process.execPath)}`,
    'X-GNOME-Autostart-enabled=true',
    'NoDisplay=false',
    '',
  ].join('\n');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o644 });
  logger.info('settings', 'auto launch enabled', { platform: 'linux' });
}

/**
 * 开机自启写进系统登录项：macOS/Windows 用 Electron 登录项，Linux 写 XDG autostart。
 * 启动与设置保存各同步一次，保证登录项与设置值不会长期分叉。
 */
function applyAutoLaunch(enabled) {
  // 开发态注册登录项会指向 electron.exe，只有在打包产物里才有意义
  if (!app.isPackaged) return;
  try {
    const openAtLogin = !!enabled;
    if (process.platform === 'linux') {
      applyLinuxAutoLaunch(openAtLogin);
      return;
    }
    if (app.getLoginItemSettings().openAtLogin !== openAtLogin) {
      app.setLoginItemSettings({ openAtLogin });
    }
  } catch (e) {
    logger.warn('settings', 'auto launch update failed', { platform: process.platform, message: e.message });
  }
}

/** 系统身份验证的原生对话框要挂在主窗口上；非 Windows 直接给 0，由调用方忽略 */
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

/** 主窗口在 registerIpc 之后才创建，因此各 IPC 模块按需取当前实例，不能拿注册时的快照 */
function getMainWindow() {
  return win;
}

/**
 * 注册全部 IPC 通道。通道实现按职责拆到 electron/ipc/ 下，这里只负责把「主进程状态与
 * 编排能力」作为 ctx 交给它们：state 是会被替换的实例（窗口、管理器），helper 是主进程
 * 内已有的窗口/外观/会话编排函数。模块自身需要的第三方与工具模块直接 require，不经 ctx。
 */
async function recordRecent(asset, id, port) {
  if (asset.temporary) return;
  try {
    const recent = await store.pushRecent(asset, { id, port });
    if (recent) sendToHost('store:changed', { reason: 'recent', recent });
  } catch (error) {
    logger.warn(id, 'recent connection could not be saved', {
      assetId: asset.id, port, code: error.code,
    });
  }
}

function registerIpc() {
  const ctx = {
    handle,
    unwrap,
    logger,
    externalSsh,
    externalSshLog,
    takeExternalSsh,
    getMainWindow,
    liveState,
    ownSsh,
    mainWindowHwnd,
    // 状态：registerIpc 时这些实例都已创建（见 whenReady 的顺序）
    store,
    logStore,
    sessions,
    sshSessions,
    telnetSessions,
    sshMonitor,
    homeMonitor,
    aiSessionsStore,
    aiAssistant,
    vncSessions,
    rdpSessions,
    sftpManager,
    editManager,
    updater,
    // 广播与外观
    send,
    sendToPanel,
    sendToOwner,
    sendToHost,
    sendGroup,
    sendHostTabState,
    groupSnapshot,
    groupOf,
    sessionHostWindow,
    tabbarScreenRect,
    pollDockTarget,
    canQueryGlobalCursor,
    raiseDockTargets,
    scheduleDockAbort,
    raiseWindow,
    restoreDockTargets,
    overBar,
    hostWindows,
    publishTheme,
    appearanceOf,
    applyNativeTheme,
    resolveInitialTheme,
    applyAutoLaunch,
    applyZoom,
    // 窗口与生命周期
    createWindow,
    loadIndexWithRetry,
    showMainWindow,
    doMinimizeToTray,
    doQuit,
    handleCloseIntent,
    rebuildTrayMenu,
    // 设置与校验
    withoutAiKeys,
    isMainWindow,
    recordRecent,
    isProgramPath,
    isPrivateKeyFileText,
    isInternalUrl,
    clampedLogTotalMb,
    clampedZoom,
    resolveAdvanced,
    mapRdpDisplay,
    MB,
    // 页签/拆分窗与 SFTP 的共享状态
    detachedGroups,
    tabGroup,
    detachedTabs,
    tabbarRects,
    sftpWindow,
    sftpCloseGuard,
    sftpPendingSessions,
    deliverSftpSession,
    resolveSftpInitialPath,
    switchDataPath,
    // 窗口尺寸与页面缩放
    windowChrome,
    bindWindowChrome,
    mainWinSize,
    sizedTo,
    SESSION_WIN,
    SFTP_WIN,
    isDev,
    // SSH 身份与交互
    sshPrompts,
    authRequests,
    sshOwners,
    sshTests,
    closeSshOwner,
    trackSshOwner,
    sshRequestContext,
    authHint,
    authFromAnswer,
    resolveAuthForWindow,
    SSH_AUTH_RETRY,
    homeHostKeyVerifier,
    sleep,
    untrustedSenderError,
    protocolKey,
    // 更新检查（启动自检与 update:* 通道共用）
    probeReleases,
    resolveLatestRelease,
    fetchGithubRelease,
    fetchGiteeRelease,
    parseVersion,
    isNewerVersion,
    RELEASES_PAGE,
  };
  registerAppIpc(ctx);
  registerStoreIpc(ctx);
  registerSessionIpc(ctx);
  registerSftpIpc(ctx);
  registerAiIpc(ctx);
  registerHomeIpc(ctx);
}

app.whenReady().then(async () => {
  // Windows/Linux 不挂应用菜单：Electron 的默认菜单（File/Edit/View/Window/Help）平时靠
  // autoHideMenuBar 藏着，但 Alt 会把它唤出来，顺带的 Ctrl+R 重载与 Ctrl+W 关窗也会绕过页签确认。
  // macOS 保留系统菜单，编辑类 role 与 Cmd+Q 依赖它。
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
  // 日志目录跟随「存储位置」，因此数据仓库必须先于 LogStore 建立
  store = new AssetStore(logger);
  try {
    await store.init();
  } catch (e) {
    // 加密能力探测失败时不能拦死启动：沿用内存默认值，后续写入仍会报具体错误
    logger.error('store', 'initial load failed', { message: e && e.message, code: e && e.code });
  }
  // 代理先于任何出网请求生效（更新检查、搜索、AI 下载共用 defaultSession）
  applyProxy(store.getSettings().network).then((r) => {
    logger.info('settings', 'proxy applied at startup', { mode: r.mode });
  }).catch((e) => {
    logger.warn('settings', 'proxy apply failed at startup', { code: e.code, message: e.message });
  });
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
    onNew: (entries) => sendToHost('log:new', entries),
  });
  sessions = new SessionManager({ store, send, log: logger, recordRecent });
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
  homeMonitor = new HomeAssetMonitor({ send: sendToHost, log: logger, verifyHostKey: homeHostKeyVerifier() });
  aiSessionsStore = new AiSessionStore({ store, log: logger });
  aiAssistant = new AiManager({
    ssh: sshSessions,
    store,
    sessions: aiSessionsStore,
    homeMonitor,
    // AI 工作台的伪会话没有 SSH owner：事件不带 ownerId，回落广播给全部窗口（主窗口消费）
    send: (channel, payload, ownerId) => (Number.isInteger(ownerId)
      ? sendToOwner(channel, payload, ownerId)
      : send(channel, payload)),
    log: logger,
  });
  vncSessions = new VncSessionManager({ send, log: logger });
  rdpSessions = new RdpSessionManager({ send, log: logger });
  // 传输与连接状态事件只有 SFTP 面板消费，按面板窗口定向发送，不再广播给每个宿主窗口
  sftpManager = new SftpWorkerClient({
    send: sendToPanel, store, log: logger,
    onClose: (connId) => editManager.closeConn(connId),
  });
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
  if (vncSessions) vncSessions.destroyAll();
  if (rdpSessions) rdpSessions.destroyAll();
  if (sshSessions) sshSessions.destroyAll();
  if (sshMonitor) sshMonitor.destroyAll();
  if (homeMonitor) homeMonitor.destroyAll();
  if (aiAssistant) aiAssistant.destroyAll();
  if (editManager) editManager.destroyAll();
  for (const tests of sshTests.values()) for (const connection of tests) connection.close();
  sshTests.clear();
  sshPrompts.destroyAll();
  authRequests.destroyAll();
  externalSsh.clear();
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
    // 延迟落盘的改动（如展开状态）必须在进程退出前写完；失败只告警，不拦退出
    store
      ? Promise.resolve(store.flushPersist()).catch((err) => {
          logger.warn('store', 'flush persist on quit failed', { message: err && err.message, code: err && err.code });
        })
      : Promise.resolve(),
  ]);
  Promise.race([draining, new Promise((r) => setTimeout(r, 2500))]).then(async () => {
    quitCleanup();
    if (logStore) await Promise.race([logStore.flush(), new Promise((r) => setTimeout(r, 500))]);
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
