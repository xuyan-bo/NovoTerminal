/**
 * 应用外壳：首帧主题、外观预览与背景图、剪贴板、外部浏览器、更新、窗口控制与日志通道
 * 由 electron/main.js 的 registerIpc 拆出，通道、参数与返回形状与拆分前完全一致。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  app, BrowserWindow, clipboard, ipcMain, shell,
} = require('electron');
const { prepareBackgroundUpload } = require('@/electron/store/backgroundImage');
const { verifySystemAuth } = require('@/electron/auth/systemAuth');

function sameExecutable(a, b) {
  if (!a || !b) return false;
  const clean = (p) => String(p).trim().replace(/^"|"$/g, '').toLowerCase();
  return clean(a) === clean(b);
}

/**
 * Electron 在 Linux 上的 removeAsDefaultProtocolClient 是空实现，
 * 只清掉本应用写入 mimeapps.list 的 x-scheme-handler/ssh 默认值。
 */
async function removeDefaultSshMime() {
  const file = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'mimeapps.list');
  let content;
  try {
    content = await fs.promises.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const desktop = String(process.env.CHROME_DESKTOP || 'novoterminal.desktop').trim();
  const ours = new Set([desktop, desktop.endsWith('.desktop') ? desktop : `${desktop}.desktop`]);
  let section = '';
  let changed = false;
  const lines = content.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed.slice(1, -1);
      return line;
    }
    if (section !== 'Default Applications' || !/^x-scheme-handler\/ssh\s*=/i.test(trimmed)) return line;
    const eq = trimmed.indexOf('=');
    const key = trimmed.slice(0, eq).trim();
    const values = trimmed.slice(eq + 1).split(';').map((v) => v.trim()).filter((v) => v && !ours.has(v));
    const next = values.length ? `${key}=${values.join(';')};` : '';
    if (next !== trimmed) changed = true;
    return next;
  });
  if (changed) await fs.promises.writeFile(file, lines.join('\n'));
}

function protocolError(code, message) {
  return Object.assign(new Error(message), { code });
}

module.exports = function registerAppIpc(ctx) {
  const {
    handle, logger, store, logStore, updater, publishTheme, resolveInitialTheme, isMainWindow,
    untrustedSenderError, mainWindowHwnd, doMinimizeToTray, isHiddenToTray, doQuit, applyZoom, clampedZoom,
  } = ctx;
  let uploadingBackground = false;
  let updateCheckSequence = 0;
  async function isDefaultSshTerminal() {
    if (process.platform === 'win32') {
      try {
        const info = await app.getApplicationInfoForProtocol('ssh://');
        // Windows 的 isDefaultProtocolClient 只看 HKCU 命令行，UserChoice 仍可能指向别的客户端
        return sameExecutable(info && info.path, process.execPath);
      } catch (_) {
        return false;
      }
    }
    return !!app.isDefaultProtocolClient('ssh');
  }
  handle('app:ssh-default-status', async (sender) => {
    if (!isMainWindow(sender)) throw untrustedSenderError();
    return {
      available: !!app.isPackaged,
      enabled: app.isPackaged ? await isDefaultSshTerminal() : false,
    };
  }, true);
  handle('app:ssh-default-set', async (sender, enabled) => {
    if (!isMainWindow(sender)) throw untrustedSenderError();
    if (!app.isPackaged) {
      throw protocolError('SSH_PROTOCOL_INSTALL', 'Install NovoTerminal before changing default SSH terminal');
    }
    const want = enabled === true;
    if (want) {
      const ok = app.setAsDefaultProtocolClient('ssh');
      if (!ok) {
        logger.warn('app', 'ssh default terminal set failed', { platform: process.platform });
        throw protocolError('SSH_PROTOCOL_REGISTER', 'Unable to set default SSH terminal');
      }
    } else {
      try {
        if (process.platform === 'linux') await removeDefaultSshMime();
        else {
          const ok = app.removeAsDefaultProtocolClient('ssh');
          if (!ok) throw new Error('removeAsDefaultProtocolClient returned false');
        }
      } catch (error) {
        logger.warn('app', 'ssh default terminal unset failed', { code: error.code, message: error.message });
        throw protocolError('SSH_PROTOCOL_UNREGISTER', 'Unable to unset default SSH terminal');
      }
    }
    const active = await isDefaultSshTerminal();
    logger.info('app', 'ssh default terminal changed', { enabled: want, active, platform: process.platform });
    return { enabled: active };
  }, true);
  // preload 首帧前同步读取，只回主题，不带任何输入
  ipcMain.on('app:initial-theme', (event) => {
    event.returnValue = resolveInitialTheme();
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
    if (uploadingBackground) {
      throw Object.assign(new Error('A background image upload is already in progress'), { code: 'BG_UPLOAD_BUSY' });
    }
    const previous = String(store.getSettings().bgImage || '');
    if (previous && payload?.removedCurrent !== true) {
      throw Object.assign(new Error('Delete the current background image before uploading another'), { code: 'BG_IMAGE_EXISTS' });
    }
    const prepared = prepareBackgroundUpload(payload);
    const dir = store.backgroundsDir();
    const target = path.join(dir, prepared.name);
    uploadingBackground = true;
    try {
      await fs.promises.writeFile(target, prepared.bytes, { flag: 'wx' });
      // 未保存时保留当前生效的图片，以便取消设置时恢复。
      const names = await fs.promises.readdir(dir).catch(() => []);
      const prev = String(store.getSettings().bgImage || '');
      for (const name of names) {
        if (name === prepared.name || name === prev) continue;
        await fs.promises.rm(path.join(dir, name), { force: true }).catch(() => {});
      }
      logger.info('settings', 'background image uploaded', {
        name: prepared.name, bytes: prepared.bytes.length, replaced: !!prev,
      });
      return { name: prepared.name };
    } finally {
      uploadingBackground = false;
    }
  }, true);
  /** 设置保存后，只清理未被引用的背景图。 */
  handle('appearance:clear-bg-image', async (sender) => {
    if (!isMainWindow(sender)) throw untrustedSenderError();
    if (uploadingBackground) return false;
    const dir = store.backgroundsDir();
    const current = String(store.getSettings().bgImage || '');
    for (const f of await fs.promises.readdir(dir).catch(() => [])) {
      if (f !== current) await fs.promises.rm(path.join(dir, f), { force: true }).catch(() => {});
    }
    return true;
  }, true);
  handle('clipboard:read-text', async () => {
    try {
      return (await clipboard.readText()) || '';
    } catch (error) {
      logger.warn('clipboard', 'clipboard text read failed', { code: error.code });
      return null;
    }
  }, true);
  handle('clipboard:write-text', async (text) => {
    try {
      await clipboard.writeText(text == null ? '' : String(text));
      return true;
    } catch (error) {
      logger.warn('clipboard', 'clipboard text write failed', { code: error.code });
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
    const sequence = ++updateCheckSequence;
    const current = app.getVersion();
    const cur = updater.parseVersion(current);
    const probed = await updater.probeReleases();
    if (probed.failure) {
      const blocked = probed.status === 403 || probed.status === 429;
      logger.warn('update', 'update check failed', {
        current,
        timing: probed.timing,
        status: probed.status,
        failure: probed.failure,
      });
      throw Object.assign(new Error(probed.failure), { code: blocked ? 'UPDATE_SOURCE_BLOCKED' : 'UPDATE_UNAVAILABLE' });
    }
    const best = probed.best;
    // 被忽略的版本按数值比较，避免标签大小写/前缀差异（V1.0.0 与 1.0.0 视为同一版本）
    const skipped = String((store.getSettings() || {}).skippedUpdateVersion || '').trim();
    const skippedVer = updater.parseVersion(skipped);
    const ignored = !!(best && skippedVer && skippedVer.every((n, i) => n === best.version[i]));
    // hasUpdate 只看版本是否更新；是否因忽略而不打扰用户交给渲染端按启动/手动区分
    const hasUpdate = !!(cur && best && updater.isNewerVersion(best.version, cur));
    const version = hasUpdate ? best.version.join('.') : '';
    let reason = '';
    if (!hasUpdate) {
      if (best?.githubUnavailable) reason = 'mirror_only';
      else reason = best ? 'up_to_date' : 'no_release';
    }
    if (sequence === updateCheckSequence) updater.selectVersion(version);
    logger.info('update', 'update checked', {
      current,
      latest: best ? best.tag : '',
      skipped,
      ignored,
      timing: probed.timing,
      source: best?.source,
      reason,
      hasUpdate,
    });
    return {
      current,
      hasUpdate,
      ignored,
      latest: hasUpdate ? best.tag : '',
      version,
      notes: hasUpdate ? best.notes : '',
      url: best ? best.url : updater.RELEASES_PAGE,
      reason,
      // 更新形态决定渲染端给什么按钮：auto 可直接下载并重启安装，dmg 只下载安装器，manual 只能去发布页
      mode: updater.mode(),
      // 命中的下载源：gitee / github，仅用于日志与排障，两个源走同一条下载路径
      source: best ? best.source : '',
    };
  });
  /**
   * 下载更新：两个源同一条路径。先由 updater.resolveLatestRelease 选定源（Gitee 优先），
   * 再从该源的发行版资产里挑出当前平台的安装包直接下载。
   * 进度经 update:event 广播，渲染端的弹窗据此画进度条。
   */
  handle('update:download', async (_sender, requestedVersion) => {
    if (updater.mode() === 'manual') {
      throw Object.assign(new Error('this build has no in-app update'), { code: 'UPDATE_UNAVAILABLE' });
    }
    const best = await updater.resolveLatestRelease();
    const current = updater.parseVersion(app.getVersion());
    if (!best || !current || !updater.isNewerVersion(best.version, current)) {
      updater.selectVersion('');
      throw Object.assign(new Error('no newer release found'), { code: 'UPDATE_UNAVAILABLE' });
    }
    const version = best.version.join('.');
    updater.selectVersion(version);
    if (requestedVersion !== version) {
      throw Object.assign(new Error('The available update version changed'), { code: 'UPDATE_VERSION_CHANGED' });
    }
    let asset = updater.pickInstallerAsset(best.assets);
    // 命中的源缺当前平台资产（例如镜像还没同步全）时，换另一个源再试一次
    if (!asset) {
      const other = best.source === 'gitee'
        ? await updater.fetchGithubRelease().catch(() => null)
        : await updater.fetchGiteeRelease().catch(() => null);
      asset = other?.version.join('.') === version ? updater.pickInstallerAsset(other.assets) : null;
      if (asset) logger.info('update', 'installer taken from the other source', { source: other.source });
    }
    if (!asset) {
      throw Object.assign(new Error('no installer for this platform'), { code: 'UPDATE_UNAVAILABLE' });
    }
    return updater.downloadInstaller(asset, version);
  }, true);
  handle('update:install', (_sender, version) => updater.install(version), true);

  handle('app:verify-system-auth', async (reason) => verifySystemAuth(reason, mainWindowHwnd(), {
    lang: store.getSettings().lang, log: logger,
  }));

  // Renderer resolved the "close window" custom prompt
  handle('app:resolve-close', async (sender, payload) => {
    // 这条通道能直接退出整个应用，只认主窗口：关闭确认对话框只可能来自主窗口
    if (!isMainWindow(sender)) throw untrustedSenderError();
    const action = payload?.action;
    if (action !== 'quit' && action !== 'minimize') return false;
    if (payload.remember) {
      try { await store.updateSettings({ closeAction: action }); }
      catch (error) { logger.warn('settings', 'close preference could not be saved', { code: error.code }); }
      if (!isMainWindow(sender)) return false;
    }
    if (action === 'quit') {
      doQuit();
    } else {
      doMinimizeToTray();
    }
    return true;
  }, true);
  /** 自绘标题栏：挂载时先对齐一次当前状态，之后由主进程的窗口事件推送 */
  handle('app:window-state', async (sender) => {
    const w = BrowserWindow.fromWebContents(sender);
    if (!w || w.isDestroyed()) return { ok: false };
    return {
      ok: true,
      maximized: w.isMaximized(),
      fullscreen: w.isFullScreen(),
      focused: w.isFocused(),
    };
  }, true);
  /**
   * 自绘标题栏的关闭按钮必须走 win.close()：主窗口的 close 事件会先拦下来再交给
   * handleCloseIntent()（托盘/退出偏好或页签关闭确认），直接 destroy/quit 会绕过确认。
   */
  handle('app:close-window', async (sender) => {
    const w = BrowserWindow.fromWebContents(sender);
    if (!w || w.isDestroyed()) return { ok: false };
    w.close();
    return { ok: true };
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
  /** 快捷键按稳定的窗口 ID 顺序循环，包含系统最小化的窗口，跳过收进托盘的窗口。 */
  handle('app:cycle-window', async (sender, dir) => {
    const wins = BrowserWindow.getAllWindows()
      .filter((w) => !w.isDestroyed() && !isHiddenToTray?.(w) && (w.isVisible() || w.isMinimized()))
      .sort((a, b) => a.id - b.id);
    if (wins.length < 2) return { ok: false };
    const current = BrowserWindow.fromWebContents(sender) || BrowserWindow.getFocusedWindow();
    const at = wins.indexOf(current);
    if (at < 0) return { ok: false };
    const step = Number(dir) < 0 ? -1 : 1;
    const next = wins[(at + step + wins.length) % wins.length];
    if (!next || next.isDestroyed()) return { ok: false };
    if (next.isMinimized()) next.restore();
    next.focus();
    return { ok: true };
  }, true);
  /** 快捷键：页面放大/缩小/重置。落盘走 settings.zoom，与设置页滑块同一条链路 */
  handle('app:zoom-step', async (_sender, payload) => {
    const request = payload && typeof payload === 'object' ? payload : {};
    const delta = Number(request.delta) || 0;
    const settings = await store.updateSettings(({ zoom }) => ({
      zoom: request.reset ? 100 : clampedZoom(clampedZoom(zoom) + delta),
    }));
    applyZoom();
    return { zoom: settings.zoom };
  }, true);
  /** 密码长度是主进程边界：渲染端表单校验不构成安全保证。 */
  // ---- Logs ----
  handle('log:list', (filter) => logStore.list(filter || {}));
  handle('log:clear', () => logStore.clear(), true);
  handle('log:write', (sender, p) => {
    const level =
      p && p.level && ['error', 'warn', 'info'].includes(p.level) ? p.level : 'info';
    return logStore.log(level, (p && p.source) || 'renderer', (p && p.message) || '', p && p.meta);
  }, true);

};
