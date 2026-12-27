const { app, BrowserWindow, webContents, ipcMain, dialog, Menu, net, protocol } = require('electron');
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
const { AssetStore } = require('@/electron/store/assetStore');
const { clampedLogTotalMb, clampedZoom } = require('@/electron/store/settings');
const { mainWinSize, sizedTo, SESSION_WIN, SFTP_WIN, windowChrome, windowIcon, bindWindowChrome } = require('@/electron/windows/geometry');
const createDocking = require('@/electron/windows/docking');
const configureNavigation = require('@/electron/windows/navigation');
const createTrayController = require('@/electron/system/tray');
const createAppearance = require('@/electron/system/appearance');
const { applyAutoLaunch: setAutoLaunch } = require('@/electron/system/autoLaunch');
const createWindowAuth = require('@/electron/ssh/windowAuth');
const { migrateSideData } = require('@/electron/store/dataMigration');
const { SessionManager } = require('@/electron/session/SessionManager');
const { SshSessionManager } = require('@/electron/ssh/SshSessionManager');
const { TelnetSessionManager } = require('@/electron/telnet/TelnetSessionManager');
const { protocolKey, resolveAdvanced, mapRdpDisplay } = require('@/electron/session/advanced');
const { SshMonitorManager } = require('@/electron/ssh/SshMonitorManager');
const { HomeAssetMonitor } = require('@/electron/ssh/HomeAssetMonitor');
const { AiManager } = require('@/electron/ai/aiManager');
const { AiSessionStore } = require('@/electron/ai/sessions/sessionStore');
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

/**
 * 背景图协议：必须在 app ready 之前登记，渲染端 CSS 才能直接引用 novo-bg://local/<文件名>。
 * 不把图片转 base64 塞进设置，否则快照广播与备份文件都会被图片撑大。
 */
const BG_SCHEME = 'novo-bg';
protocol.registerSchemesAsPrivileged([
  { scheme: BG_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: true } },
]);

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
    if (await store.verifyActiveFile()) {
      const { removed, remaining } = store.discardMovedFiles(fromDir);
      discarded = removed;
      migrationIncomplete = remaining.length > 0;
    } else {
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
    return trayController.destroying;
  },
  get dockRaise() {
    return docking.activeDrag;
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

const getStore = () => store;
const { isDev, isInternalUrl, INDEX_HTML_PATH, loadIndexWithRetry, sleep } = configureNavigation(logger);
const docking = createDocking({ getMainWindow, detachedGroups, tabGroup, detachedTabs, tabbarRects });
const {
  groupOf, sessionHostWindow, tabbarScreenRect, pollDockTarget, canQueryGlobalCursor,
  raiseDockTargets, scheduleDockAbort, raiseWindow, restoreDockTargets, overBar,
  sendToHost, groupSnapshot, sendGroup, sendHostTabState,
} = docking;
let mainWindowInitialized = false;
const trayController = createTrayController({
  getMainWindow, getStore, logger, isQuitting: () => appQuitting,
  createMainWindow: () => { if (mainWindowInitialized) createWindow(); },
});
const { showMainWindow, doMinimizeToTray, doQuit, handleCloseIntent, createTray, rebuildTrayMenu, destroyTray, isHiddenToTray } = trayController;
const { applyZoom, resolveInitialTheme, publishTheme, applyNativeTheme, appearanceOf } = createAppearance({ getStore, send });
const applyAutoLaunch = (enabled) => setAutoLaunch(enabled, logger);

// ---------- Single instance lock ----------
const startupArgs = process.argv.slice(process.defaultApp ? 2 : 1);
const gotLock = app.requestSingleInstanceLock({ args: startupArgs });
if (!gotLock) {
  app.quit();
  return;
}
app.on('second-instance', (_event, argv, workingDirectory, additionalData) => {
  // second-instance 的 argv 会被重新排序并插入 Chromium 开关，不能当原始参数用；
  // 以第二实例自己传来的参数为准，缺失时再回退到 argv
  const args = Array.isArray(additionalData && additionalData.args)
    ? additionalData.args
    : argv.slice(process.defaultApp ? 2 : 1);
  receiveExternalSsh(args, workingDirectory);
  if (app.isReady()) showMainWindow();
});
app.on('open-url', (event, url) => {
  event.preventDefault();
  if (/^ssh:\/\//i.test(url)) receiveExternalSsh([url]);
  if (app.isReady()) showMainWindow();
});
receiveExternalSsh(startupArgs);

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
  if (!Number.isInteger(ownerId)) return;
  const contents = webContents.fromId(ownerId);
  if (!contents || contents.isDestroyed() || !BrowserWindow.fromWebContents(contents)) return;
  try {
    contents.send(channel, payload);
  } catch (_) {}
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

  logger.info('app', 'main window created', size);
  bindWindowChrome(win);

  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[load-fail]', code, desc, url);
  });

  // 首帧（启动画面）画好后再显示；超时兜底，避免 ready-to-show 不触发时窗口永不出现
  const openingWindow = win;
  const cancelReveal = () => {
    clearTimeout(revealTimer);
    openingWindow.removeListener('ready-to-show', reveal);
  };
  const reveal = () => {
    cancelReveal();
    if (!openingWindow.isDestroyed()) openingWindow.show();
  };
  const revealTimer = setTimeout(reveal, 3000);
  openingWindow.once('ready-to-show', reveal);
  openingWindow.once('closed', cancelReveal);
  // Electron 35 起 level/message 改为事件对象上的字段，且 level 从 0-3 整数变成字符串
  win.webContents.on('console-message', (event) => {
    if (event.level !== 'warning' && event.level !== 'error') return;
    console.error('[renderer]', event.message);
    logStore && logStore.error('renderer', event.message);
  });

  // Close → delegate to handleCloseIntent (prefs or renderer custom prompt)
  win.on('close', (e) => {
    // 退出流程里会话已经回收完，此时弹关闭询问会让应用卡在"窗口还在、会话全死"的状态。
    if (trayController.destroying || appQuitting) return;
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
  const { sshRequestContext, authHint, authFromAnswer, resolveAuthForWindow, SSH_AUTH_RETRY } = createWindowAuth({
    logger, store, sshPrompts, externalSshLog, sshTests, externalSsh, authRequests, send,
  });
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
    isHiddenToTray,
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
  applyProxy(store.getSettings().network, logger).then((r) => {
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
      if (sshMonitor) sshMonitor.stop(sessionId);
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
    send: (channel, payload, ownerId) => {
      if (Number.isInteger(ownerId)) return sendToOwner(channel, payload, ownerId);
      if (payload.sessionId === 'ai-workspace') return sendToHost(channel, payload);
      return send(channel, payload);
    },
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
  mainWindowInitialized = true;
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
    showMainWindow();
    createTray();
  });
});

/**
 * SFTP 的会话关闭要删掉已写入的远端半截文件，是异步的；直接 quit 会让进程在清理前结束，
 * 留下无人管理的目标文件。这里把退出拦一次、等它收尾（带超时兜底）后再发一次退出。
 * 其余清理同步且只跑一次。
 */
let quitState = 'idle';
async function runQuitAction(source, message, action) {
  try {
    await action();
  } catch (error) {
    logger.warn(source, message, { code: error?.code, message: error?.message });
  }
}

async function waitForQuitActions(actions, timeout) {
  let timer;
  try {
    await Promise.race([Promise.all(actions), new Promise((resolve) => { timer = setTimeout(resolve, timeout); })]);
  } finally {
    clearTimeout(timer);
  }
}

async function quitCleanup() {
  const actions = [
    runQuitAction('auth', 'reset auth cache on quit failed', resetAuthCache),
    runQuitAction('vnc', 'close VNC sessions on quit failed', () => vncSessions?.destroyAll()),
    runQuitAction('rdp', 'close RDP proxies on quit failed', () => rdpSessions?.destroyAll()),
    runQuitAction('ssh', 'close SSH sessions on quit failed', () => sshSessions?.destroyAll()),
    runQuitAction('telnet', 'close Telnet sessions on quit failed', () => telnetSessions?.destroyAll()),
    runQuitAction('ssh', 'close SSH monitor on quit failed', () => sshMonitor?.destroyAll()),
    runQuitAction('ssh', 'close home monitor on quit failed', () => homeMonitor?.destroyAll()),
    runQuitAction('ai', 'close AI assistant on quit failed', () => aiAssistant?.destroyAll()),
    runQuitAction('ssh', 'close SSH prompts on quit failed', () => sshPrompts.destroyAll()),
    runQuitAction('auth', 'close auth requests on quit failed', () => authRequests.destroyAll()),
    runQuitAction('ssh', 'clear external SSH requests on quit failed', () => externalSsh.clear()),
    runQuitAction('app', 'destroy tray on quit failed', destroyTray),
  ];
  for (const tests of sshTests.values()) {
    for (const connection of tests) {
      actions.push(runQuitAction('ssh', 'close SSH connection test on quit failed', () => connection.close()));
    }
  }
  sshTests.clear();
  await Promise.all(actions);
}

app.on('before-quit', async (e) => {
  // before-quit fires for both tray-initiated quit AND programmatic quit.
  // 独立窗口的关窗拦截在这里让路，否则带着活动会话的子窗口会把退出卡在确认上。
  appQuitting = true;
  if (quitState === 'done') return;
  e.preventDefault();
  if (quitState === 'cleaning') return;
  quitState = 'cleaning';
  try {
    // 先停编辑监控，再清理 Worker，避免轮询在退出时提交新的文件回传。
    await runQuitAction('sftp', 'stop editing on quit failed', () => editManager?.destroyAll());
    await waitForQuitActions([
      runQuitAction('sftp', 'destroy all on quit failed', () => sftpManager?.destroyAll()),
      runQuitAction('rdp', 'destroy external sessions on quit failed', () => sessions?.destroyAll()),
      runQuitAction('store', 'flush persist on quit failed', () => store?.flushPersist()),
    ], 2500);
    await quitCleanup();
    await waitForQuitActions([runQuitAction('log', 'flush logs on quit failed', () => logStore?.flush())], 500);
  } finally {
    quitState = 'done';
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (trayController.destroying) {
    // tray-initiated quit → definitely quit
    if (process.platform !== 'darwin') app.quit();
    return;
  }
  const useTray = trayController.available;
  if (!useTray || process.platform === 'darwin') {
    if (process.platform !== 'darwin') app.quit();
  }
  // else: minimized to tray, keep running
});
