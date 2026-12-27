const path = require('path');

/** 拆分窗分组序号：只在 session 通道里递增，跨窗口搬运时用来生成 gid */
let detachedGroupSeq = 0;

function isCopyRequestId(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

module.exports = function registerSessionWindowsIpc(ctx) {
  const {
    handle, logger, externalSsh, externalSshLog, liveState, sendToHost, sendGroup, sendHostTabState,
    groupSnapshot, groupOf, loadIndexWithRetry, raiseDockTargets, scheduleDockAbort,
    restoreDockTargets, canQueryGlobalCursor, overBar, mainWinSize, sizedTo,
    SESSION_WIN, isDev, detachedGroups, detachedTabs, tabGroup, tabbarRects, windowChrome,
    bindWindowChrome, BrowserWindow, screen, terminalOf, monitorUi, isMainWindow, cancelPendingTerminal, disconnectTerminal,
  } = ctx;
  // ---- Detached session windows ----
  const DETACHABLE_KINDS = ['ssh', 'telnet', 'vnc', 'rdp'];
  const pendingDetaches = new Map();

  /** 主窗口关掉自己承载的页签：搬运描述符与监控偏好都按 tabId 记账，一起清掉才不会长期累积。 */
  handle('session:tab-forget', (sender, req) => {
    if (!isMainWindow(sender)) return { ok: false };
    const id = String((req && req.tabId) || '');
    // 仍挂在某个独立窗口上的页签由那条窗口记账，主窗口这份副本还要用于收回落位
    if (!id || groupOf(id)) return { ok: true };
    const pending = pendingDetaches.get(id);
    if (pending) pending.canceled = true;
    detachedTabs.delete(id);
    monitorUi.delete(id);
    externalSsh.forgetTab(id);
    return { ok: true };
  }, true);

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
      temporary: !!externalSsh.get(String(req.assetId || '')),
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
    if (sid && fromId !== null && !holder) cancelPendingTerminal(sid, fromId);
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
    const sid = handoverTab(tab, group.window, liveState.win);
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
      backgroundColor: '#0a0b0d',
      icon: path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
      ...windowChrome,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload.js'),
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
    const group = { id: gid, window: new BrowserWindow(options), tabIds: [], ready: false, confirming: false, dead: false, reason: '', temporary: !!tab.temporary };
    detachedGroups.set(gid, group);

    const detached = group.window;
    bindWindowChrome(detached);
    const wcId = detached.webContents.id;
    detached.on('page-title-updated', (e) => {
      e.preventDefault();
    });
    detached.on('closed', () => {
      if (detachedGroups.get(gid) !== group) return;
      detachedGroups.delete(gid);
      // closed 之后 webContents 已经没了，只能用创建时记下的 id 摘掉它上报的页签栏矩形。
      tabbarRects.delete(wcId);
      if (liveState.dockRaise?.source === detached) restoreDockTargets();
      // 还留在这里的页签是跟着窗口一起没的；搬走的页签早已从 tabIds 里摘掉。
      const temporary = group.temporary;
      for (const tabId of group.tabIds) {
        tabGroup.delete(tabId);
        detachedTabs.delete(tabId);
        monitorUi.delete(tabId);
        externalSsh.forgetTab(tabId);
        sendToHost('session:closed', { tabId });
      }
      (temporary ? externalSshLog : logger).info('session', 'detached window closed', { groupId: gid, reason: group.reason || 'window', tabs: group.tabIds.length });
    });
    /**
     * 关窗先问该窗口：只有它知道每个页签的连接状态，所以拦截 close 并把页签清单交给页面答复；
     * 页面确认后由这里真关，留下的会话随该窗口 webContents 一起释放。
     * 渲染进程已死、尚未就绪或应用正在退出时不能弹这个确认，否则窗口永远关不掉。
     */
    detached.on('close', (e) => {
      if (!group.ready || group.reason || group.dead || liveState.appQuitting) return;
      // 确认框还挂着时第二次点 X 也必须拦住，否则窗口带着全部会话被静默关掉；
      // 重复询问是为了上一次答复没送达时，用户还能靠再点一次 X 走通（close-answer 对重复答复是幂等的）。
      e.preventDefault();
      group.confirming = true;
      const tabIds = group.tabIds.slice();
      const activeTabIds = tabIds.filter((id) => {
        const state = detachedTabs.get(id)?.connState;
        return !state || state === 'connecting' || state === 'ready';
      });
      detached.webContents.send('session:confirm-close', { tabIds, activeTabIds });
    });
    detached.webContents.on('render-process-gone', () => {
      group.dead = true;
      group.reason = 'renderer-gone';
      if (!detached.isDestroyed()) detached.destroy();
    });
    detached.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (!isMainFrame) return;
      (group.temporary ? externalSshLog : logger).error('session', 'detached window did-fail-load', { groupId: gid, code, desc, url });
    });
    try {
      await loadSessionRoute(detached, 'window?gid=' + gid);
    } catch (e) {
      if (!detached.isDestroyed()) detached.destroy();
      logger.error('session', 'detach window load failed', { groupId: gid, tabId: tab.id, message: e.message, code: e.code });
      throw e;
    }
    if (detached.isDestroyed() || group.dead || detachedGroups.get(gid) !== group) {
      if (!detached.isDestroyed()) detached.destroy();
      return null;
    }
    group.ready = true;
    return group;
  }

  /**
   * 拖出栏外＝把页签交给新建的独立窗口。请求方可以是主窗口，也可以是某个独立窗口
   * （从它的页签栏再拆出去），所以只校验"请求方当前确实持有这个页签"。
   */
  handle('session:detach', async (sender, req) => {
    let pending;
    try {
      const fromWindow = BrowserWindow.fromWebContents(sender);
      if (!fromWindow) return { ok: true, cancelled: true };
      const tab = readTab(req && req.tab);
      if (pendingDetaches.has(tab.id)) return { ok: true, cancelled: true };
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
      const dragAtDetach = liveState.dockRaise;
      if (req?.fromDrag && !req.fromSurface && !canQueryGlobalCursor()) {
        logger.info('session', 'drag detach canceled without global cursor', { tabId: tab.id });
        return { ok: true, cancelled: true };
      }
      if (req?.fromDrag && canQueryGlobalCursor()) {
        const point = screen.getCursorScreenPoint();
        // dragend 落回源窗口的栏内仍是栏内操作，其它窗口的矩形不能拦截拆出。
        if (!req.fromSurface && overBar(fromWindow, point)) return { ok: true, cancelled: true };
        dropAt = point;
        // getDisplayMatching requires a full rect (x/y/width/height) in Electron 33.
        dropArea = screen.getDisplayMatching({ x: point.x, y: point.y, width: 1, height: 1 }).workArea;
      }

      const dropInto = req && req.groupId ? String(req.groupId) : '';
      pending = { tabId: tab.id, canceled: false };
      pendingDetaches.set(tab.id, pending);
      const group = dropInto
        ? detachedGroups.get(dropInto)
        : await createGroup(tab, dropAt, dropArea);
      if (!group || group.dead || group.reason || group.confirming || group.window.isDestroyed()) {
        if (dropInto) throw Object.assign(new Error('Unknown target group'), { code: 'SSH_OWNER' });
        return { ok: true, cancelled: true };
      }
      if (pending.canceled || fromWindow.isDestroyed()
        || (ownGroup && (ownGroup.reason || groupOf(tab.id) !== ownGroup || !ownGroup.tabIds.includes(tab.id)))) {
        if (!dropInto) closeGroupIfEmpty(group);
        return { ok: true, cancelled: true };
      }
      if (group === ownGroup) return { ok: true, reused: true };

      const held = ownGroup ? detachedTabs.get(tab.id) || tab : tab;
      if (fromWindow === liveState.win && dropInto && isCopyRequestId(req.copyRequestId)) {
        held.copyRequestId = req.copyRequestId;
      }
      if (ownGroup || held.liveSessionId) handoverTab(held, fromWindow, group.window);
      const at = req.beforeTabId ? group.tabIds.indexOf(String(req.beforeTabId)) : -1;
      if (at >= 0) group.tabIds.splice(at, 0, tab.id);
      else group.tabIds.push(tab.id);
      tabGroup.set(tab.id, group.id);
      detachedTabs.set(tab.id, held);
      if (ownGroup) {
        ownGroup.tabIds = ownGroup.tabIds.filter((id) => id !== tab.id);
        sendGroup(ownGroup);
        closeGroupIfEmpty(ownGroup);
      }
      sendGroup(group);
      if (!ownGroup) sendToHost('session:detached', { tabId: tab.id, detached: true });
      // 新窗口加载可能比 dragend 的焦点恢复慢，完成交接后再把新宿主抬到最前。
      if (!dropInto && (!liveState.dockRaise || liveState.dockRaise === dragAtDetach)) restoreDockTargets(group.window);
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
    } finally {
      if (pending) pendingDetaches.delete(pending.tabId);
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
    if (ids.length !== group.tabIds.length || new Set(ids).size !== ids.length
      || ids.some((id) => !group.tabIds.includes(id))) return { ok: false };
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
    const requestId = req?.requestId;
    if (!isCopyRequestId(requestId)) {
      throw Object.assign(new Error('Invalid session copy request ID'), { code: 'SESSION_COPY_REQUEST' });
    }
    sendToHost('session:tab-copy-request', { tab: { ...source }, groupId: group.id, requestId });
    logger.info('session', 'session copy requested', { groupId: group.id, tabId, kind: source.kind });
    return { ok: true };
  }, true);

  /** 独立窗口里关掉一个页签：会话随该窗口的 webContents 结束，主窗口那份副本也要删除。 */
  handle('session:tab-close', (sender, req) => {
    const group = senderGroup(sender);
    const tabId = String((req && req.tabId) || '');
    // 页签刚被别的窗口接走时这条会晚到，重复关闭按已完成处理；否则会误删归属别组的状态。
    if (!group || !group.tabIds.includes(tabId)) return { ok: true, same: true };
    const tab = detachedTabs.get(tabId);
    if ((tab?.kind === 'ssh' || tab?.kind === 'telnet') && tab.liveSessionId) {
      const holder = terminalOf(tab.liveSessionId);
      if (!holder || holder.owns(tab.liveSessionId, sender.id)) disconnectTerminal(sender, tab.liveSessionId);
    }
    group.tabIds = group.tabIds.filter((id) => id !== tabId);
    tabGroup.delete(tabId);
    detachedTabs.delete(tabId);
    monitorUi.delete(tabId);
    externalSsh.forgetTab(tabId);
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
      const temporary = group.tabIds.length > 0 && group.tabIds.every((id) => detachedTabs.get(id)?.temporary);
      group.reason = 'window';
      group.window.close();
      (temporary ? externalSshLog : logger).info('session', 'detached window closed after confirm', { groupId: group.id, tabs: group.tabIds.length });
      return { ok: true, closed: true };
    }
    logger.info('session', 'detached window close refused', { groupId: group.id, live: (req && req.liveCount) || 0 });
    return { ok: true, closed: false };
  }, true);

  /** 每个宿主窗口都上报自己的页签栏矩形，"拖出栏外"只跟自己那条栏比。 */
  handle('session:tabbar-bounds', (sender, req) => {
    const w = BrowserWindow.fromWebContents(sender);
    if (!w || (w !== liveState.win && !senderGroup(sender))) {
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
    scheduleDockAbort(BrowserWindow.fromWebContents(sender));
    // 描述符不在这里清：源窗口的 dragend 可能早于目标窗口的 drop 到达，清了会把一次正常投放
    // 误判成"未知页签"。它只会被下一次同 id 的 prepare 覆盖，留着不影响任何判定。
    return { ok: true };
  }, true);

  /** 落点在哪个窗口，哪个窗口来报；主窗口收到就是收回，独立窗口收到就是换宿主。 */
  handle('session:tab-move', (sender, req) => {
    const toWindow = req && req.to === 'host' ? liveState.win : BrowserWindow.fromWebContents(sender);
    const tabId = String((req && req.tabId) || '');
    if (pendingDetaches.has(tabId)) {
      throw Object.assign(new Error('Session tab is already moving'), { code: 'DOCK_TAB' });
    }
    const tab = detachedTabs.get(tabId);
    if (!toWindow || toWindow.isDestroyed()) throw Object.assign(new Error('Unknown target window'), { code: 'SSH_OWNER' });
    if (!tab) throw Object.assign(new Error('Unknown session tab'), { code: 'DOCK_TAB' });
    if (toWindow === liveState.win) {
      const fromGroup = groupOf(tabId);
      if (sender !== toWindow.webContents && (!fromGroup || senderGroup(sender) !== fromGroup)) {
        throw Object.assign(new Error('This window does not host that tab'), { code: 'SSH_OWNER' });
      }
      const result = dockToHost(tabId);
      restoreDockTargets(toWindow);
      return result;
    }
    const toGroup = senderGroup(sender);
    if (!toGroup || toGroup.dead || toGroup.reason || toGroup.confirming) {
      throw Object.assign(new Error('Target window is closing or unavailable'), { code: 'SSH_OWNER' });
    }
    const fromGroup = groupOf(tabId);
    if (fromGroup === toGroup) {
      restoreDockTargets(toWindow);
      return { ok: true, same: true };
    }
    if (fromGroup) {
      handoverTab(tab, fromGroup.window, toWindow);
      fromGroup.tabIds = fromGroup.tabIds.filter((id) => id !== tabId);
      sendGroup(fromGroup);
      closeGroupIfEmpty(fromGroup);
    } else {
      // 从主窗口页签栏拖进来：主窗口那份副本要标成已拆出，否则同一条页签会出现在两处。
      handoverTab(tab, liveState.win, toWindow);
      sendToHost('session:detached', { tabId, detached: true });
    }
    const at = req && req.beforeTabId ? toGroup.tabIds.indexOf(String(req.beforeTabId)) : -1;
    if (at >= 0) toGroup.tabIds.splice(at, 0, tabId);
    else toGroup.tabIds.push(tabId);
    tabGroup.set(tabId, toGroup.id);
    sendGroup(toGroup);
    restoreDockTargets(toWindow);
    logger.info('session', 'session tab moved between windows', {
      tabId, kind: tab.kind, from: fromGroup ? fromGroup.id : 'host', to: toGroup.id,
    });
    return { ok: true };
  }, true);
};
