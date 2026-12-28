const { contextBridge, ipcRenderer, webUtils } = require('electron');

// 首帧之前同步取回初始主题；preload 阶段 DOM 根节点未必存在，改由 head 里的 boot-theme.js 落到 html 上
let initialTheme = 'dark';
try {
  initialTheme = ipcRenderer.sendSync('app:initial-theme') || 'dark';
} catch (_) {}

const sshStateSubscribers = new Map();
const dispatchSshState = (_event, payload) => {
  for (const listener of sshStateSubscribers.get(undefined) || []) listener(payload);
  if (payload?.sessionId === undefined) return;
  for (const listener of sshStateSubscribers.get(payload.sessionId) || []) listener(payload);
};

const api = {
  initialTheme,
  /** Electron 32+: File.path may be empty; use webUtils.getPathForFile */
  getPathForFile: (file) => {
    try {
      if (file && webUtils && typeof webUtils.getPathForFile === 'function') {
        return webUtils.getPathForFile(file) || '';
      }
    } catch (_) {}
    try {
      return (file && file.path) || '';
    } catch (_) {
      return '';
    }
  },
  getSnapshot: () => ipcRenderer.invoke('store:snapshot'),
  createGroup: (payload) => ipcRenderer.invoke('store:create-group', payload),
  updateGroup: (gid, payload) => ipcRenderer.invoke('store:update-group', gid, payload),
  reorderGroups: (payload) => ipcRenderer.invoke('store:reorder-groups', payload),
  reorderAsset: (payload) => ipcRenderer.invoke('store:reorder-asset', payload),
  deleteGroup: (gid) => ipcRenderer.invoke('store:delete-group', gid),
  createAsset: (gid, payload) => ipcRenderer.invoke('store:create-asset', gid, payload),
  updateAsset: (aid, payload) => ipcRenderer.invoke('store:update-asset', aid, payload),
  deleteAsset: (aid) => ipcRenderer.invoke('store:delete-asset', aid),
  removeRecent: (payload) => ipcRenderer.invoke('store:remove-recent', payload),
  createCredential: (payload) => ipcRenderer.invoke('credential:create', payload),
  updateCredential: (cid, payload) => ipcRenderer.invoke('credential:update', cid, payload),
  deleteCredential: (cid) => ipcRenderer.invoke('credential:delete', cid),
  reorderCredential: (payload) => ipcRenderer.invoke('credential:reorder', payload),
  revealCredential: (cid) => ipcRenderer.invoke('credential:reveal', cid),
  browseCredentialKey: () => ipcRenderer.invoke('credential:browse-key'),
  getSettings: () => ipcRenderer.invoke('store:settings'),
  updateSettings: (patch) => ipcRenderer.invoke('store:update-settings', patch),
  /** 网络代理：读取当前系统代理用于展示、测试草稿配置，改动本身走 updateSettings */
  proxyStatus: () => ipcRenderer.invoke('net:proxy-status'),
  proxyTest: (network) => ipcRenderer.invoke('net:proxy-test', network),
  /** 设置页的主题预览：只切外观不落盘，取消时再用已保存的值调一次 */
  previewTheme: (theme) => ipcRenderer.invoke('theme:preview', theme),
  /** 外观预览：主题色/背景预设/不透明度/背景图一起预览，payload = { theme, appearance } */
  previewAppearance: (payload) => ipcRenderer.invoke('theme:preview', payload),
  /** 背景图上传：渲染端把文件字节传过来，主进程写入数据目录并返回文件名 */
  uploadBackgroundImage: (payload) => ipcRenderer.invoke('appearance:upload-bg-image', payload),
  clearBackgroundImage: () => ipcRenderer.invoke('appearance:clear-bg-image'),
  onThemeChanged: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('theme:changed', handler);
    return () => ipcRenderer.removeListener('theme:changed', handler);
  },
  resolveClose: (action, remember) => ipcRenderer.invoke('app:resolve-close', { action, remember }),
  onClosePrompt: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('app:close-prompt', handler);
    return () => ipcRenderer.removeListener('app:close-prompt', handler);
  },
  backupExport: (req) => ipcRenderer.invoke('backup:export', req),
  backupImport: (req) => ipcRenderer.invoke('backup:import', req),
  verifySystemAuth: (reason) => ipcRenderer.invoke('app:verify-system-auth', reason),
  browseDataPath: () => ipcRenderer.invoke('app:browse-data-path'),
  browseFileEditor: () => ipcRenderer.invoke('app:browse-file-editor'),
  clipboardReadText: () => ipcRenderer.invoke('clipboard:read-text'),
  clipboardWriteText: (text) => ipcRenderer.invoke('clipboard:write-text', text),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  // 快捷键用到的窗口级操作：最小化当前窗口、在多窗口之间循环、按步长调整页面缩放
  appMinimize: () => ipcRenderer.invoke('app:minimize-window'),
  toggleMaximize: () => ipcRenderer.invoke('app:toggle-maximize'),
  // 自绘标题栏：取初始状态、关闭当前窗口（关闭会走主窗口的页签确认）、订阅状态广播
  windowState: () => ipcRenderer.invoke('app:window-state'),
  closeWindow: () => ipcRenderer.invoke('app:close-window'),
  onWindowState: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('app:window-state', handler);
    return () => ipcRenderer.removeListener('app:window-state', handler);
  },
  cycleWindow: (dir) => ipcRenderer.invoke('app:cycle-window', dir),
  zoomStep: (payload) => ipcRenderer.invoke('app:zoom-step', payload),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: (version) => ipcRenderer.invoke('update:download', version),
  installUpdate: (version) => ipcRenderer.invoke('update:install', version),
  onUpdateEvent: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('update:event', handler);
    return () => ipcRenderer.removeListener('update:event', handler);
  },

  // Logs
  logList: (filter) => ipcRenderer.invoke('log:list', filter),
  logClear: () => ipcRenderer.invoke('log:clear'),
  logWrite: (payload) => ipcRenderer.invoke('log:write', payload),
  onLog: (cb) => {
    const handler = (_e, entry) => cb(entry);
    ipcRenderer.on('log:new', handler);
    return () => ipcRenderer.removeListener('log:new', handler);
  },

  sessionTest: (req) => ipcRenderer.invoke('session:test', req),
  sshDefaultStatus: () => ipcRenderer.invoke('app:ssh-default-status'),
  setSshDefault: (enabled) => ipcRenderer.invoke('app:ssh-default-set', enabled),
  externalSshTake: () => ipcRenderer.invoke('session:external-take'),
  onExternalSshPending: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('session:external-pending', handler);
    return () => ipcRenderer.removeListener('session:external-pending', handler);
  },
  sessionConnect: (req) => ipcRenderer.invoke('session:connect', req),
  sessionAuth: (req) => ipcRenderer.invoke('session:auth', req),
  sessionAuthReply: (requestId, answer) => ipcRenderer.invoke('session:auth-reply', requestId, answer),
  onAuthRequest: (cb) => {
    const handler = (_event, data) => cb(data);
    ipcRenderer.on('session:auth-request', handler);
    return () => ipcRenderer.removeListener('session:auth-request', handler);
  },
  onAuthCancel: (cb) => {
    const handler = (_event, data) => cb(data);
    ipcRenderer.on('session:auth-cancel', handler);
    return () => ipcRenderer.removeListener('session:auth-cancel', handler);
  },
  rdpProbeClient: (clientId) => ipcRenderer.invoke('rdp:probe-client', clientId),
  rdpPickClientBinary: (clientId) => ipcRenderer.invoke('rdp:pick-client-binary', clientId),

  // SSH terminal sessions (xterm)
  sshConnect: (req) => ipcRenderer.invoke('ssh:connect', req),
  sshWrite: (sessionId, data) => ipcRenderer.invoke('ssh:write', sessionId, data),
  sshWriteBinary: (sessionId, data) => ipcRenderer.invoke('ssh:write-binary', sessionId, data),
  sshAuthReply: (requestId, answers) => ipcRenderer.invoke('ssh:auth-reply', requestId, answers),
  onSshAuthPrompt: (cb) => {
    const handler = (_event, data) => cb(data);
    ipcRenderer.on('ssh:auth-prompt', handler);
    return () => ipcRenderer.removeListener('ssh:auth-prompt', handler);
  },
  onSshAuthCancel: (cb) => {
    const handler = (_event, data) => cb(data);
    ipcRenderer.on('ssh:auth-cancel', handler);
    return () => ipcRenderer.removeListener('ssh:auth-cancel', handler);
  },
  sshResize: (sessionId, cols, rows) => ipcRenderer.invoke('ssh:resize', sessionId, cols, rows),
  sshAcknowledgeOutput: (sessionId, offset) => ipcRenderer.invoke('ssh:ack-output', sessionId, offset),
  sshDisconnect: (sessionId) => ipcRenderer.invoke('ssh:disconnect', sessionId),
  sshAttach: (req) => ipcRenderer.invoke('ssh:attach', req),
  onSshData: (sessionId, cb) => {
    const ch = 'ssh:data:' + sessionId;
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on(ch, handler);
    return () => ipcRenderer.removeListener(ch, handler);
  },
  onSshState: (cb, sessionId) => {
    if (!sshStateSubscribers.size) ipcRenderer.on('ssh:state', dispatchSshState);
    if (!sshStateSubscribers.has(sessionId)) sshStateSubscribers.set(sessionId, new Set());
    const listeners = sshStateSubscribers.get(sessionId);
    const listener = (payload) => cb(payload);
    listeners.add(listener);
    return () => {
      if (!listeners.delete(listener) || listeners.size) return;
      sshStateSubscribers.delete(sessionId);
      if (!sshStateSubscribers.size) ipcRenderer.removeListener('ssh:state', dispatchSshState);
    };
  },
  /** AI 后台 SSH 通道不建页签，自动重连只用已保存且已信任的连接配置。 */
  aiTargetConnect: (assetId, automatic) => ipcRenderer.invoke('ai:target-connect', assetId, automatic),

  // SSH server monitor (per-session stats pushed to the owning window)
  monitorStart: (sessionId, intervalSec) => ipcRenderer.invoke('monitor:start', sessionId, intervalSec),
  monitorStop: (sessionId) => ipcRenderer.invoke('monitor:stop', sessionId),
  monitorUiGet: (tabId) => ipcRenderer.invoke('monitor:ui-get', tabId),
  monitorUiSet: (tabId, ui) => ipcRenderer.invoke('monitor:ui-set', tabId, ui),
  sessionTabForget: (req) => ipcRenderer.invoke('session:tab-forget', req),
  onMonitorSnapshot: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('monitor:snapshot', handler);
    return () => ipcRenderer.removeListener('monitor:snapshot', handler);
  },
  onMonitorEnd: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('monitor:end', handler);
    return () => ipcRenderer.removeListener('monitor:end', handler);
  },

  // 首页仪表盘（仅主窗口可用）
  homeMonitorSet: (cfg) => ipcRenderer.invoke('home:monitor-set', cfg),
  homeMonitorRetry: (assetId) => ipcRenderer.invoke('home:monitor-retry', assetId),
  homeLocalInfo: () => ipcRenderer.invoke('home:local-info'),
  homeAiUsage: (payload) => ipcRenderer.invoke('home:ai-usage', payload),
  onHomeMonitor: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('home:monitor', handler);
    return () => ipcRenderer.removeListener('home:monitor', handler);
  },

  // AI assistant (always bound to one SSH terminal session)
  aiPickFiles: () => ipcRenderer.invoke('ai:pick-files'),
  aiAddAttachments: (req) => ipcRenderer.invoke('ai:add-attachments', req),
  aiRemoveAttachments: (ids) => ipcRenderer.invoke('ai:remove-attachments', { ids }),
  aiGetAttachment: (id) => ipcRenderer.invoke('ai:get-attachment', { id }),
  aiOpenAttachment: (id) => ipcRenderer.invoke('ai:open-attachment', { id }),
  aiSend: (req) => ipcRenderer.invoke('ai:send', req),
  aiRewrite: (req) => ipcRenderer.invoke('ai:rewrite', req),
  aiApprove: (req) => ipcRenderer.invoke('ai:approve', req),
  aiCancel: (req) => ipcRenderer.invoke('ai:cancel', req),
  aiCompact: (req) => ipcRenderer.invoke('ai:compact', req),
  aiOneShot: (req) => ipcRenderer.invoke('ai:one-shot', req),
  aiOneShotCancel: (req) => ipcRenderer.invoke('ai:one-shot-cancel', req),
  aiArchiveSession: (req) => ipcRenderer.invoke('ai:session-archive', req),
  aiSessionList: (req) => ipcRenderer.invoke('ai:sessions', req),
  aiSessionOpen: (req) => ipcRenderer.invoke('ai:session-open', req),
  aiSessionRename: (req) => ipcRenderer.invoke('ai:session-rename', req),
  aiSessionDelete: (req) => ipcRenderer.invoke('ai:session-delete', req),
  aiSessionPin: (req) => ipcRenderer.invoke('ai:session-pin', req),
  aiSessionTargets: (req) => ipcRenderer.invoke('ai:session-targets', req),
  aiWorkspaceDraft: (req) => ipcRenderer.invoke('ai:workspace-draft', req),
  aiSessionExport: (req) => ipcRenderer.invoke('ai:session-export', req),
  aiSetPermission: (req) => ipcRenderer.invoke('ai:permission', req),
  aiHistory: (req) => ipcRenderer.invoke('ai:history', req),
  aiScreenReply: (req) => ipcRenderer.invoke('ai:screen-reply', req),
  aiTest: (req) => ipcRenderer.invoke('ai:test', req),
  aiSearchTest: (req) => ipcRenderer.invoke('ai:search-test', req),
  aiModels: (req) => ipcRenderer.invoke('ai:models', req),
  aiSetModel: (req) => ipcRenderer.invoke('ai:model', req),
  onAiEvent: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('ai:event', handler);
    return () => ipcRenderer.removeListener('ai:event', handler);
  },

  // VNC sessions (noVNC via WebSocket proxy)
  vncConnect: (req) => ipcRenderer.invoke('vnc:connect', req),
  vncDisconnect: (sessionId) => ipcRenderer.invoke('vnc:disconnect', sessionId),
  vncHandshake: (sessionId) => ipcRenderer.invoke('vnc:handshake', sessionId),
  onVncState: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('vnc:state', handler);
    return () => ipcRenderer.removeListener('vnc:state', handler);
  },

  // RDP embedded sessions (IronRDP-WASM via RDCleanPath WebSocket proxy)
  rdpConnect: (req) => ipcRenderer.invoke('rdp:connect', req),
  rdpHandshake: (sessionId) => ipcRenderer.invoke('rdp:handshake', sessionId),
  rdpDisconnect: (sessionId) => ipcRenderer.invoke('rdp:disconnect', sessionId),
  onRdpState: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('rdp:state', handler);
    return () => ipcRenderer.removeListener('rdp:state', handler);
  },

  // SFTP
  sftpOpenWindow: (req) => ipcRenderer.invoke('sftp:open-window', req),
  sftpOpen: (req) => ipcRenderer.invoke('sftp:open', req),
  sftpList: (connId, remotePath, mode) => ipcRenderer.invoke('sftp:list', connId, remotePath, mode),
  sftpStat: (connId, remotePath) => ipcRenderer.invoke('sftp:stat', connId, remotePath),
  sftpEditLocal: (p) => ipcRenderer.invoke('sftp:edit-local', p),
  sftpEditOpen: (connId, remotePath) => ipcRenderer.invoke('sftp:edit-open', connId, remotePath),
  sftpLocalExists: (p) => ipcRenderer.invoke('sftp:local-exists', p),
  sftpLocalList: (p, mode) => ipcRenderer.invoke('sftp:local-list', p, mode),
  sftpDrives: () => ipcRenderer.invoke('sftp:drives'),
  sftpMkdir: (connId, remotePath) => ipcRenderer.invoke('sftp:mkdir', connId, remotePath),
  sftpCreateFile: (connId, remotePath) => ipcRenderer.invoke('sftp:create-file', connId, remotePath),
  sftpMkdirp: (connId, remotePath) => ipcRenderer.invoke('sftp:mkdirp', connId, remotePath),
  sftpRename: (connId, oldPath, newPath) => ipcRenderer.invoke('sftp:rename', connId, oldPath, newPath),
  sftpUnlink: (connId, remotePath, isDir) => ipcRenderer.invoke('sftp:unlink', connId, remotePath, isDir),
  sftpChmod: (connId, remotePath, mode) => ipcRenderer.invoke('sftp:chmod', connId, remotePath, mode),
  sftpLocalMkdir: (dirPath, name) => ipcRenderer.invoke('sftp:local-mkdir', dirPath, name),
  sftpLocalCreateFile: (dirPath, name) => ipcRenderer.invoke('sftp:local-create-file', dirPath, name),
  sftpLocalRename: (oldPath, newPath) => ipcRenderer.invoke('sftp:local-rename', oldPath, newPath),
  sftpLocalUnlink: (p, isDir) => ipcRenderer.invoke('sftp:local-unlink', p, isDir),
  sftpUpload: (req) => ipcRenderer.invoke('sftp:upload', req),
  sftpDownload: (req) => ipcRenderer.invoke('sftp:download', req),
  sftpPause: (taskId, pause) => ipcRenderer.invoke('sftp:pause', taskId, pause),
  sftpCancel: (taskId) => ipcRenderer.invoke('sftp:cancel', taskId),
  sftpPauseBatch: (ids, pause) => ipcRenderer.invoke('sftp:pause-batch', ids, pause),
  sftpCancelBatch: (ids) => ipcRenderer.invoke('sftp:cancel-batch', ids),
  sftpTasks: (connId, finishedOnly) => ipcRenderer.invoke('sftp:tasks', connId, finishedOnly),
  sftpSessionsReady: () => ipcRenderer.invoke('sftp:sessions-ready'),
  sftpClose: (connId) => ipcRenderer.invoke('sftp:close', connId),
  sftpCloseAnswer: (req) => ipcRenderer.invoke('sftp:close-answer', req),
  onSftpConfirmClose: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('sftp:confirm-close', handler);
    return () => ipcRenderer.removeListener('sftp:confirm-close', handler);
  },
  sftpPickLocalDir: () => ipcRenderer.invoke('sftp:pick-local-dir'),
  sftpClipboardFiles: (fullList) => ipcRenderer.invoke('sftp:clipboard-files', !!fullList),
  sftpLocalCopy: (src, destDir) => ipcRenderer.invoke('sftp:local-copy', src, destDir),
  /** 会话级状态（当前只有连接被断开）：面板据此把页签标记为已断开 */
  onSftpState: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('sftp:state', handler);
    return () => ipcRenderer.removeListener('sftp:state', handler);
  },
  onSftpAddSession: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('sftp:add-session', handler);
    return () => ipcRenderer.removeListener('sftp:add-session', handler);
  },
  onSftpProgress: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('sftp:progress', handler);
    return () => ipcRenderer.removeListener('sftp:progress', handler);
  },

  // Detached session windows
  sessionDetach: (req) => ipcRenderer.invoke('session:detach', req),
  sessionCloseAnswer: (req) => ipcRenderer.invoke('session:close-answer', req),
  sessionTabbarBounds: (req) => ipcRenderer.invoke('session:tabbar-bounds', req),
  sessionDockPrepare: (req) => ipcRenderer.invoke('session:dock-prepare', req),
  sessionDockAbort: (req) => ipcRenderer.invoke('session:dock-abort', req),
  sessionTabMove: (req) => ipcRenderer.invoke('session:tab-move', req),
  sessionGroupTabs: (req) => ipcRenderer.invoke('session:group-tabs', req),
  sessionGroupOrder: (req) => ipcRenderer.invoke('session:group-order', req),
  sessionTabState: (req) => ipcRenderer.invoke('session:tab-state', req),
  sessionTabCopy: (req) => ipcRenderer.invoke('session:tab-copy', req),
  sessionTabClose: (req) => ipcRenderer.invoke('session:tab-close', req),
  sessionTabActive: (req) => ipcRenderer.invoke('session:tab-active', req),
  sessionFocusTab: (req) => ipcRenderer.invoke('session:focus-tab', req),
  onSessionConfirmClose: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('session:confirm-close', handler);
    return () => ipcRenderer.removeListener('session:confirm-close', handler);
  },
  onSessionDetached: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('session:detached', handler);
    return () => ipcRenderer.removeListener('session:detached', handler);
  },
  onSessionGroup: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('session:group', handler);
    return () => ipcRenderer.removeListener('session:group', handler);
  },
  onSessionTabCopyRequest: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('session:tab-copy-request', handler);
    return () => ipcRenderer.removeListener('session:tab-copy-request', handler);
  },
  onSessionTabState: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('session:tab-state', handler);
    return () => ipcRenderer.removeListener('session:tab-state', handler);
  },
  onSessionTabFocus: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('session:tab-focus', handler);
    return () => ipcRenderer.removeListener('session:tab-focus', handler);
  },
  onSessionDockStart: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('session:dock-start', handler);
    return () => ipcRenderer.removeListener('session:dock-start', handler);
  },
  onSessionDockHover: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('session:dock-hover', handler);
    return () => ipcRenderer.removeListener('session:dock-hover', handler);
  },
  onSessionDockClear: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('session:dock-clear', handler);
    return () => ipcRenderer.removeListener('session:dock-clear', handler);
  },
  onSessionClosed: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('session:closed', handler);
    return () => ipcRenderer.removeListener('session:closed', handler);
  },
  onSessionHandover: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('session:handover', handler);
    return () => ipcRenderer.removeListener('session:handover', handler);
  },

  onSessionState: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('session:state', handler);
    return () => ipcRenderer.removeListener('session:state', handler);
  },
  onStoreChanged: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('store:changed', handler);
    return () => ipcRenderer.removeListener('store:changed', handler);
  },

  platform: process.platform,
};

contextBridge.exposeInMainWorld('novoTerminal', api);
