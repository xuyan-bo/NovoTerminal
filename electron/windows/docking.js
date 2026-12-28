const { app, BrowserWindow, screen } = require('electron');

module.exports = function createDocking({ getMainWindow, detachedGroups, tabGroup, detachedTabs, tabbarRects }) {
  /** The detached group hosting a session tab, or null while it lives in the main window. */
  function groupOf(tabId) {
    const group = detachedGroups.get(tabGroup.get(tabId));
    return group && !group.window.isDestroyed() ? group : null;
  }

  /** Which window hosts a session tab's view: its detached group window, else the main window. */
  function sessionHostWindow(tabId) {
    const group = groupOf(tabId);
    return group ? group.window : getMainWindow();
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
    [getMainWindow(), ...Array.from(detachedGroups.values()).map((group) => group.window)].filter((w) => w && !w.isDestroyed());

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

  function updateDockHover(held, window, point) {
    const previous = held.hover;
    if (previous && previous.window !== window && !previous.window.isDestroyed()
      && !previous.window.webContents.isDestroyed()) {
      previous.window.webContents.send('session:dock-hover', null);
    }
    if (!window) {
      held.hover = null;
      return;
    }
    const { x, y } = window.getContentBounds();
    const zoom = window.webContents.getZoomFactor();
    const clientX = (point.x - x) / zoom;
    const clientY = (point.y - y) / zoom;
    if (previous?.window === window && previous.clientX === clientX && previous.clientY === clientY) return;
    held.hover = { window, clientX, clientY };
    window.webContents.send('session:dock-hover', { clientX, clientY });
  }

  function pollDockTarget() {
    if (!dockRaise) return;
    const source = dockRaise.source;
    if (source.isDestroyed() || source.webContents.isDestroyed()) {
      restoreDockTargets(null, false);
      return;
    }
    const point = screen.getCursorScreenPoint();
    const hit = overBar(source, point)
      ? source
      : hostWindows().find((w) => w !== source && overBar(w, point));
    if (hit && hit !== dockRaise.forward) {
      hit.moveTop();
      dockRaise.forward = hit;
    }
    // 抬层后 Chromium 可能还没向接收窗口派发 dragover。用屏幕光标位置给它补插入预览。
    updateDockHover(dockRaise, hit && hit !== source ? hit : null, point);
  }

  function raiseDockTargets(source) {
    if (!source || source.isDestroyed() || source.webContents.isDestroyed()) return;
    if (dockRaise) {
      updateDockHover(dockRaise, null);
      stopDockTracking(dockRaise);
    }
    const useCursor = canQueryGlobalCursor();
    const contents = source.webContents;
    const held = {
      source, forward: null, hover: null, focusBack: BrowserWindow.getFocusedWindow(),
      timer: useCursor ? setInterval(pollDockTarget, DOCK_POLL_MS) : null, abortTimer: null,
      stopWatching() {
        contents.removeListener('destroyed', onSourceGone);
        contents.removeListener('render-process-gone', onSourceGone);
        contents.removeListener('did-start-navigation', onNavigate);
      },
    };
    const onSourceGone = () => {
      if (dockRaise === held) restoreDockTargets(null, false);
    };
    const onNavigate = (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) onSourceGone();
    };
    dockRaise = held;
    contents.on('destroyed', onSourceGone);
    contents.on('render-process-gone', onSourceGone);
    contents.on('did-start-navigation', onNavigate);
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

  function stopDockTracking(held) {
    clearInterval(held.timer);
    clearTimeout(held.abortTimer);
    held.stopWatching();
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
  function clearDockGhosts(skipWindow) {
    for (const w of hostWindows()) {
      if (w !== skipWindow && !w.webContents.isDestroyed()) w.webContents.send('session:dock-clear', {});
    }
  }

  function restoreDockTargets(keepTop, restoreSource = true) {
    const held = dockRaise;
    dockRaise = null;
    if (held) {
      stopDockTracking(held);
      clearDockGhosts(restoreSource ? null : held.source);
    }
    if (keepTop && !keepTop.isDestroyed()) {
      raiseWindow(keepTop);
      return;
    }
    if (!held) return;
    if (restoreSource && held.timer && !held.source.isDestroyed()) held.source.moveTop();
    // 抬层不能把键盘从正在拖的窗口抢走。
    const back = held.focusBack;
    if (back && (restoreSource || back !== held.source) && !back.isDestroyed() && !back.isFocused()) back.focus();
  }

  /** 主窗口可能正在关闭，回灌与广播都要先确认它还在。 */
  function sendToHost(channel, payload) {
    const win = getMainWindow();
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

  return {
    groupOf, sessionHostWindow, tabbarScreenRect, pollDockTarget, canQueryGlobalCursor,
    raiseDockTargets, scheduleDockAbort, raiseWindow, restoreDockTargets, overBar,
    sendToHost, groupSnapshot, sendGroup, sendHostTabState,
    get activeDrag() { return dockRaise; },
  };
};
