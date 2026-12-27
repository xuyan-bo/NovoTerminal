const { app } = require('electron');
const path = require('path');
const fs = require('fs');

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

function applyLinuxAutoLaunch(enabled, logger) {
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
function applyAutoLaunch(enabled, logger) {
  // 开发态注册登录项会指向 electron.exe，只有在打包产物里才有意义
  if (!app.isPackaged) return;
  try {
    const openAtLogin = !!enabled;
    if (process.platform === 'linux') {
      applyLinuxAutoLaunch(openAtLogin, logger);
      return;
    }
    if (app.getLoginItemSettings().openAtLogin !== openAtLogin) {
      app.setLoginItemSettings({ openAtLogin });
    }
  } catch (e) {
    logger.warn('settings', 'auto launch update failed', { platform: process.platform, message: e.message });
  }
}

module.exports = { applyAutoLaunch };
