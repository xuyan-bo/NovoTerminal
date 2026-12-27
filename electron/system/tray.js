const { app, Tray, Menu, nativeImage } = require('electron');
const path = require('path');

module.exports = function createTrayController({ getMainWindow, getStore, createMainWindow, isQuitting, logger }) {
  let tray = null;
  let trayDestroying = false;
  let hiddenWindow = null;

  function showMainWindow() {
    if (trayDestroying || isQuitting?.()) return;
    const win = getMainWindow();
    if (!win || win.isDestroyed()) {
      hiddenWindow = null;
      createMainWindow();
      return;
    }
    hiddenWindow = null;
    win.setSkipTaskbar(false);
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  function doMinimizeToTray() {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      if (!tray) {
        logger.warn('app', 'tray unavailable, minimizing main window');
        win.minimize();
        return;
      }
      win.setSkipTaskbar(true);
      win.hide();
      hiddenWindow = win;
    }
  }

  function doQuit() {
    trayDestroying = true;
    app.quit();
  }

  function handleCloseIntent() {
    const win = getMainWindow();
    const store = getStore();
    const settings = store && store.getSettings ? store.getSettings() : {};
    const useTray = !!tray;
    const prefs = settings.closeAction || 'ask'; // 'ask' | 'minimize' | 'quit'

    // 明确偏好：直接走
    if (prefs === 'minimize') {
      doMinimizeToTray();
      return;
    }
    if (prefs === 'quit' || !useTray) {
      doQuit();
      return;
    }

    // ask（默认）：通知渲染进程弹自定义对话框
    if (win && !win.isDestroyed()) {
      try {
        win.webContents.send('app:close-prompt');
        return;
      } catch (error) {
        logger.warn('app', 'close prompt unavailable', { code: error.code });
      }
    }
    doMinimizeToTray();
  }

  function createTray() {
    if (tray || trayDestroying || isQuitting?.()) return;
    const iconFile = process.platform === 'win32' ? 'icon.ico' : 'icon-32.png';
    const iconPath = path.join(__dirname, '..', 'assets', iconFile);
    let trayIcon;
    try {
      trayIcon = nativeImage.createFromPath(iconPath);
      if (!trayIcon || trayIcon.isEmpty()) {
        trayIcon = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png'));
      }
    } catch (_) {
      trayIcon = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png'));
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
      logger.warn('app', 'failed to create tray icon', { code: e.code, message: e.message });
      destroyTray();
    }
  }

  function rebuildTrayMenu() {
    if (!tray) return;
    const en = getStore().getSettings().lang === 'en';
    const menu = Menu.buildFromTemplate([
      { label: en ? 'Open Main Window' : '打开主窗口', click: () => showMainWindow() },
      { type: 'separator' },
      { label: en ? 'Quit NovoTerminal' : '退出 NovoTerminal', click: doQuit },
    ]);
    tray.setContextMenu(menu);
  }

  function destroyTray() {
    if (tray) {
      try { tray.destroy(); } catch (_) {}
      tray = null;
    }
  }

  return {
    showMainWindow, doMinimizeToTray, doQuit, handleCloseIntent, createTray, rebuildTrayMenu, destroyTray,
    isHiddenToTray: (win) => hiddenWindow === win,
    get destroying() { return trayDestroying; },
    get available() { return !!tray; },
  };
};
