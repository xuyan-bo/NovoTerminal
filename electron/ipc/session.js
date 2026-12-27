/**
 * 会话通道：SSH/Telnet/VNC/RDP 连接与输入、监控、拆分窗与页签搬运
 * 由 electron/main.js 的 registerIpc 调用。
 */
const { BrowserWindow, dialog, screen } = require('electron');
const { createHostKeyVerifier } = require('@/electron/ssh/hostKeys');
const registerDisplayIpc = require('@/electron/ipc/display');
const registerSessionWindowsIpc = require('@/electron/ipc/sessionWindows');

module.exports = function registerSessionIpc(ctx) {
  const {
    handle, logger, store, sessions, sshSessions, telnetSessions, externalSsh, externalSshLog,
    takeExternalSsh, sshMonitor, sshPrompts, authRequests, sshRequestContext, resolveAuthForWindow,
    ownSsh, aiAssistant, liveState, recordRecent, groupOf, sessionHostWindow,
    mapRdpDisplay, resolveAdvanced, protocolKey, SSH_AUTH_RETRY,
  } = ctx;
  handle('session:external-take', (sender) => takeExternalSsh(sender), true);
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
    const parent = liveState.win && !liveState.win.isDestroyed() ? liveState.win : BrowserWindow.getFocusedWindow();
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
  const pendingTerminalConnects = new Map();
  function cancelPendingTerminal(sid, ownerId) {
    const pending = pendingTerminalConnects.get(sid);
    if (pending && (ownerId === undefined || pending.ownerId === ownerId)) pending.controller.abort();
  }
  handle('ssh:connect', async (sender, req) => {
    const sid = req?.requestId;
    if (sid && pendingTerminalConnects.has(sid)) {
      throw Object.assign(new Error('Terminal connection already pending'), { code: 'SSH_REQUEST' });
    }
    const controller = new globalThis.AbortController();
    if (sid) pendingTerminalConnects.set(sid, { ownerId: sender.id, controller });
    try {
      return await connectTerminal(sender, req, controller.signal);
    } finally {
      if (sid) pendingTerminalConnects.delete(sid);
    }
  }, true);

  async function connectTerminal(sender, req, signal) {
    if (!req || (req.methodId !== 'ssh' && req.methodId !== 'telnet')) {
      throw Object.assign(new Error('Invalid terminal method'), { code: 'SSH_METHOD' });
    }
    const external = req.methodId === 'ssh' && externalSsh.get(req.assetId);
    const hit = external || store.findAsset(req.assetId);
    if (external && sessionHostWindow(`ssh-${external.asset.id}-ssh`)?.webContents !== sender) {
      throw Object.assign(new Error('External session is not hosted by this window'), { code: 'SSH_OWNER' });
    }
    if (!hit) throw new Error('asset not found');
    const ownerId = sender.id;
    // 握手期间移走最后一个页签会销毁原窗口，已交接的连接由新宿主回收。
    const canceledAfterConnect = (manager, sessionId) => {
      if (signal.aborted) return true;
      if (!sender.isDestroyed()) return false;
      if (!manager.sessions.has(sessionId) || manager.owns(sessionId, ownerId)) return true;
      (external ? externalSshLog : logger).info(req.methodId, 'terminal connected after handover', { sessionId, ownerId });
      return false;
    };
    const ensureActive = () => {
      if (signal.aborted || sender.isDestroyed()) {
        const code = req.methodId === 'telnet' ? 'TELNET_CANCELED' : 'SSH_CANCELED';
        throw Object.assign(new Error('Terminal connection canceled'), { code });
      }
    };
    // Telnet 与 SSH 同为字符终端，共用本通道；按 methodId 分流到各自的会话管理器。
    if (req.methodId === 'telnet') {
      const telnetMethod = hit.asset.methods && hit.asset.methods.telnet;
      if (!telnetMethod) throw new Error('method not found');
      const telnetPort = telnetMethod.port || 23;
      const { auth } = await resolveAuthForWindow(sender, hit.asset, 'telnet', telnetPort, false, signal);
      ensureActive();
      const telnetResult = await telnetSessions.connect({
        requestId: req.requestId,
        ownerId: sender.id,
        assetId: hit.asset.id,
        asset: { host: hit.asset.host },
        auth,
        method: { id: 'telnet', port: telnetPort, advanced: telnetMethod.advanced },
        cols: req.cols, rows: req.rows,
      });
      if (canceledAfterConnect(telnetSessions, telnetResult.sessionId)) {
        telnetSessions.disconnect(telnetResult.sessionId);
        throw Object.assign(new Error('Telnet connection canceled'), { code: 'TELNET_CANCELED' });
      }
      recordRecent(hit.asset, 'telnet', telnetPort);
      return telnetResult;
    }
    const method = hit.asset.methods && hit.asset.methods.ssh;
    if (!method) throw new Error('method not found');
    const port = method.port || 22;
    const { auth, askAgain } = await resolveAuthForWindow(sender, hit.asset, 'ssh', port, false, signal);
    let used = auth;
    let result;
    for (let attempt = 1; ; attempt += 1) {
      ensureActive();
      try {
        result = await sshSessions.connect({
          ...sshRequestContext(sender, external ? externalSshLog : logger), requestId: req.requestId,
          assetId: external ? '' : hit.asset.id,
          temporary: !!external,
          log: external ? externalSshLog : logger,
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
        if (!reaskable || attempt >= SSH_AUTH_RETRY || signal.aborted || sender.isDestroyed()) throw error;
        const again = await askAgain('rejected');
        if (!again || again.needsPrompt) throw error;
        (external ? externalSshLog : logger).warn('ssh', 'ssh authentication rejected, asking again', { host: hit.asset.host, port, attempt });
        used = again;
      }
    }
    if (canceledAfterConnect(sshSessions, result.sessionId)) {
      sshSessions.disconnect(result.sessionId);
      throw Object.assign(new Error('SSH connection canceled'), { code: 'SSH_CANCELED' });
    }
    if (!external) recordRecent(hit.asset, 'ssh', port);
    return result;
  }
  /**
   * AI 多机目标的后台 SSH 通道：与终端会话同一套会话管理器与安全交互（主机密钥确认、缺凭证
   * 弹一次输入框），但不建页签——像首页监控一样静默连，chips 的状态点由 ssh:state 广播驱动。
   * 不记「最近连接」：这是 AI 面板代用户建立的通道，不该污染连接历史。
   */
  handle('ai:target-connect', async (sender, assetId, automatic) => {
    const hit = store.findAsset(String(assetId || ''));
    if (!hit) throw Object.assign(new Error('asset not found'), { code: 'SSH_ASSET' });
    if (hit.asset.aiAccess !== 'allow') {
      throw Object.assign(new Error('AI control is disabled for this asset'), { code: 'AI_CONTROL_DISABLED' });
    }
    const method = hit.asset.methods && hit.asset.methods.ssh;
    if (!method) throw Object.assign(new Error('method not found'), { code: 'SSH_METHOD' });
    const port = method.port || 22;
    const reconnecting = automatic === true;
    const auth = reconnecting
      ? store.resolveAssetAuth(hit.asset, 'ssh')
      : (await resolveAuthForWindow(sender, hit.asset, 'ssh', port)).auth;
    if (reconnecting) {
      logger.info('ssh', 'ai workspace reconnecting', { assetId: hit.asset.id, host: hit.asset.host, port });
      if (auth.needsPrompt) {
        throw Object.assign(new Error('Saved SSH credentials required for automatic reconnect'), { code: 'AUTH_REQUIRED' });
      }
    }
    const result = await sshSessions.connect({
      ...(reconnecting
        ? { ownerId: sender.id, verifyHostKey: createHostKeyVerifier({ log: logger }) }
        : sshRequestContext(sender)),
      assetId: hit.asset.id,
      asset: { host: hit.asset.host },
      auth,
      method: { id: 'ssh', port, advanced: method.advanced },
    });
    if (sender.isDestroyed()) {
      sshSessions.disconnect(result.sessionId);
      throw Object.assign(new Error('SSH connection canceled'), { code: 'SSH_CANCELED' });
    }
    return { sessionId: result.sessionId, host: result.host, port: result.port, charset: result.charset };
  }, true);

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
  handle('ssh:ack-output', (sender, sessionId, offset) => {
    const mgr = terminalOf(sessionId);
    if (mgr?.owns(sessionId, sender.id)) mgr.acknowledgeOutput(sessionId, offset);
  }, true);
  function disconnectTerminal(sender, sid) {
    const mgr = terminalOf(sid);
    if (mgr) ownTerminal(sender, sid);
    cancelPendingTerminal(sid, mgr ? undefined : sender.id);
    return mgr ? mgr.disconnect(sid) : { ok: true, existed: false };
  }
  handle('ssh:disconnect', disconnectTerminal, true);
  handle('monitor:start', (sender, sessionId, intervalSec) => {
    ownSsh(sender, sessionId);
    if (sshSessions.sessions.get(sessionId)?.temporary) {
      throw Object.assign(new Error('Monitoring is unavailable for temporary sessions'), { code: 'SSH_EXTERNAL_ISOLATED' });
    }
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
      cancelPendingTerminal(sid, sender.id);
      throw Object.assign(new Error('Terminal session no longer exists'), { code: 'SSH_GONE' });
    }
    mgr.transferOwner(sid, sender.id);
    const tail = mgr.tail(sid);
    // 回放与实时输出走同一通道，先前已转发的输出包含在快照中，后续输出排在回放之后。
    sender.send('ssh:data:' + sid, { replayId: req.replayId, chunks: tail.chunks, ready: tail.ready });
    const cols = Number(req.cols), rows = Number(req.rows);
    const resized = mgr.resize(sid, cols, rows);
    const ai = mgr === sshSessions ? aiAssistant?.handoffState(sid) : null;
    logger.info('ssh', 'terminal session re-hosted', {
      sessionId: sid, tabId, detached: groupOf(tabId) !== null, tailChunks: tail.chunks.length, aiPending: !!ai?.pending,
    });
    return { ok: true, sessionId: sid, resized, ...(ai ? { ai } : {}) };
  }, true);

  registerDisplayIpc(ctx);
  registerSessionWindowsIpc({ ...ctx, BrowserWindow, screen, terminalOf, monitorUi, cancelPendingTerminal, disconnectTerminal });
};
