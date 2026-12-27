const { screen } = require('electron');
const path = require('path');

/**
 * 主窗口按工作区比例计算启动尺寸，再应用上限；子窗口按这套基准计算默认尺寸。
 * workAreaSize 和尺寸上限均使用 DIP。floor 只在小屏兜底，不会超出基准区域。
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
  const { width, height } = sizedTo(area || screen.getPrimaryDisplay().workAreaSize, MAIN_WIN);
  return {
    width: Math.min(width, 1500),
    height: Math.min(height, 840),
  };
}

const windowChrome = process.platform === 'darwin'
  ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 12 } }
  : { titleBarStyle: 'hidden' };
// Windows 任务栏与 Alt+Tab 的小图标按多尺寸帧取用；传单张 512 PNG 时系统只能自行缩放，小尺寸会出锯齿
const windowIcon = path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');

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

module.exports = { mainWinSize, sizedTo, SESSION_WIN, SFTP_WIN, windowChrome, windowIcon, bindWindowChrome };
