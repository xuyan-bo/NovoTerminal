/**
 * SFTP 通道：面板窗口、远端与本地文件操作、传输队列
 * 由 electron/main.js 的 registerIpc 拆出，通道、参数与返回形状与拆分前完全一致。
 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { fileURLToPath } = require('url');
const { BrowserWindow, clipboard, dialog } = require('electron');

module.exports = function registerSftpIpc(ctx) {
  const {
    handle, logger, store, sftpManager, editManager, sshRequestContext, resolveAuthForWindow,
    deliverSftpSession, resolveSftpInitialPath, recordRecent, liveState,
    loadIndexWithRetry, mainWinSize, sizedTo, isDev, sftpWindow, sftpCloseGuard,
    sftpPendingSessions, SFTP_WIN, SSH_AUTH_RETRY,
  } = ctx;
  // ---- SFTP panel window & transfers ----
  const loadSftpPanel = async (panel) => {
    if (isDev && process.env.VITE_DEV_SERVER_URL) {
      const cacheQs = `t=${Date.now()}`;
      await panel.loadURL(`${process.env.VITE_DEV_SERVER_URL}?${cacheQs}#/sftp`);
    } else {
      await loadIndexWithRetry(panel, 'sftp');
    }
  };

  handle('sftp:open-window', async (sender, req) => {
    const assetId = req && req.assetId;
    if (!assetId) throw new Error('assetId required');
    const hit = store.findAsset(assetId);
    if (!hit) throw Object.assign(new Error('asset not found'), { code: 'SFTP_NO_ASSET' });
    const started = Date.now();
    const reuse = !!sftpWindow.panel && !sftpWindow.panel.isDestroyed();
    logger.info('sftp', 'sftp open requested', { assetId, host: hit.asset.host, reused: reuse, fromTerminal: !!req.sshSessionId });
    const meta = sftpManager.sessionMeta(hit.asset);
    // 目录探测与建窗/加载并行；探测本身出任何问题都不能挡住面板打开
    const initialPath = resolveSftpInitialPath(sender, req, assetId).catch(() => null);

    if (reuse) {
      // 复用面板时绝不重载页面：现有会话可能正在传输，重载会全部断开
      const panel = sftpWindow.panel;
      panel.show();
      panel.focus();
      meta.initialPath = await initialPath;
      if (sftpWindow.panel !== panel || panel.isDestroyed()) return { ok: false, canceled: true };
      deliverSftpSession(meta);
      logger.info('sftp', 'sftp session delivered', { assetId, reused: true, ms: Date.now() - started });
      return { ok: true, reused: true };
    }

    sftpWindow.ready = false;
    sftpPendingSessions.length = 0;
    const panelSize = sizedTo(mainWinSize(), SFTP_WIN);
    const panel = new BrowserWindow({
      width: panelSize.width,
      height: panelSize.height,
      minWidth: 800,
      minHeight: 520,
      title: 'SFTP',
      icon: path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
      backgroundColor: '#0a0b0d',
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    sftpWindow.panel = panel;
    panel.on('page-title-updated', (e) => {
      e.preventDefault();
    });
    panel.on('closed', () => {
      if (sftpWindow.panel === panel) {
        sftpWindow.panel = null;
        sftpWindow.ready = false;
        sftpPendingSessions.length = 0;
        sftpCloseGuard.bypass = false;
        sftpCloseGuard.asking = false;
      }
    });
    /**
     * 关窗会断开面板里的全部 SFTP 会话，而连接状态只有面板自己知道，所以把决定发过去问。
     * 页面还没加载完、渲染进程已死或应用正在退出时必须放行，否则窗口会关不掉。
     */
    panel.on('close', (e) => {
      if (liveState.trayDestroying || liveState.appQuitting || sftpCloseGuard.bypass || !sftpWindow.ready) return;
      // 询问进行中第二次点 X 同样拦下：面板里的会话与在途传输不能被一次误点带走。
      // 重发询问让「答复没送达」还能靠再点一次 X 恢复，sftp:close-answer 对重复答复是幂等的。
      e.preventDefault();
      sftpCloseGuard.asking = true;
      panel.webContents.send('sftp:confirm-close');
    });
    panel.webContents.on('render-process-gone', () => {
      // 渲染进程已死：既不会再答复关闭询问，也不能被 open-window 当作可复用面板
      sftpCloseGuard.bypass = true;
      if (!panel.isDestroyed()) panel.destroy();
    });
    panel.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (!isMainFrame) return;
      logger.error('sftp', 'panel did-fail-load', { code, desc, url });
      if (!sftpWindow.ready && !panel.isDestroyed()) panel.destroy();
    });
    let loadError = null;
    const loading = loadSftpPanel(panel).catch((error) => {
      loadError = error;
    });
    meta.initialPath = await initialPath;
    if (sftpWindow.panel === panel && !panel.isDestroyed()) {
      deliverSftpSession(meta);
      logger.info('sftp', 'sftp session delivered', { assetId, reused: false, ms: Date.now() - started });
    }
    await loading;
    if (loadError) {
      // 留着一个空白面板会让后续打开一直复用它，会话就此丢失
      logger.error('sftp', 'panel load failed', { code: loadError.code || 'LOAD', message: loadError.message });
      if (!panel.isDestroyed()) panel.destroy();
      throw loadError;
    }
    if (sftpWindow.panel !== panel || panel.isDestroyed()) return { ok: false, canceled: true };
    return { ok: true, reused: false };
  }, true);

  /** 面板订阅完 sftp:add-session 后报到，交出排队期间的会话，避免订阅前丢事件。 */
  handle('sftp:sessions-ready', (sender) => {
    if (!sftpWindow.panel || sftpWindow.panel.isDestroyed() || sftpWindow.panel.webContents !== sender) {
      throw Object.assign(new Error('Untrusted SFTP panel sender'), { code: 'SSH_OWNER' });
    }
    sftpWindow.ready = true;
    const sessions = sftpPendingSessions.splice(0, sftpPendingSessions.length);
    return { ok: true, sessions };
  }, true);

  /** 面板对关窗询问的答复：确认后解除拦截并真正关窗，面板内会话随 webContents 一起结束。 */
  handle('sftp:close-answer', (sender, req) => {
    if (!sftpWindow.panel || sftpWindow.panel.isDestroyed() || sftpWindow.panel.webContents !== sender) {
      throw Object.assign(new Error('Untrusted SFTP panel sender'), { code: 'SSH_OWNER' });
    }
    if (!sftpCloseGuard.asking) return { ok: true, closed: false };
    sftpCloseGuard.asking = false;
    if (!(req && req.confirmed === true)) {
      logger.info('sftp', 'panel close cancelled');
      return { ok: true, closed: false };
    }
    sftpCloseGuard.bypass = true;
    sftpWindow.panel.close();
    logger.info('sftp', 'panel closed after confirm');
    return { ok: true, closed: true };
  }, true);

  /**
   * SFTP 的通道全部按「调用来源 + 会话归属」放行：connId/taskId 只能操作发起窗口自己持有的会话，
   * 本机的删除/改名/复制只接受绝对路径，目录项名不得带分隔符。
   */
  const sftpNotOwner = () =>
    Object.assign(new Error('SFTP session is not owned by this window'), { code: 'SFTP_OWNER' });
  const sftpBadPath = () => Object.assign(new Error('invalid local path'), { code: 'LOCAL_PATH' });
  const sftpConnOwner = (sender, connId) => {
    const rec = sftpManager.conns.get(connId);
    // 会话不存在要说「已断开」，别报成「不属于本窗口」
    if (!rec) throw Object.assign(new Error('SFTP session not found'), { code: 'SFTP_NO_CONN' });
    if (rec.ownerId !== sender.id) throw sftpNotOwner();
    return connId;
  };
  const sftpTaskOwner = (sender, ids) => {
    const list = (Array.isArray(ids) ? ids : [ids]).filter((x) => typeof x === 'string' && x.length > 0);
    list.forEach((id) => {
      const task = sftpManager.tasks.get(id);
      if (task) sftpConnOwner(sender, task.connId);
    });
    return list;
  };
  const sftpRemotePath = (p) => {
    if (p != null && typeof p !== 'string') throw sftpBadPath();
    return typeof p === 'string' ? p : '';
  };
  /** 权限只收 1~4 位八进制数字串，交给 parseInt 之前先挡住任意字符串 */
  const sftpMode = (v) => {
    const s = String(v == null ? '' : v).trim();
    if (!/^[0-7]{1,4}$/.test(s)) {
      throw Object.assign(new Error('invalid file mode'), { code: 'SFTP_MODE' });
    }
    return parseInt(s, 8);
  };
  const sftpLocalPath = (p) => {
    if (typeof p !== 'string' || !p || !path.isAbsolute(p)) throw sftpBadPath();
    // Windows 下 '/x' 只是当前盘的根相对路径，不能当作绝对目录用
    if (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(p) && p.indexOf('\\\\') !== 0) throw sftpBadPath();
    return p;
  };
  const sftpLocalPathOrHome = (p) => (p == null || p === '' ? p : sftpLocalPath(p));
  const sftpLocalName = (name) => {
    if (typeof name !== 'string' || !name || name === '.' || name === '..') throw sftpBadPath();
    /**
     * '/' 在任何平台都是分隔符，一律拒绝——下载扫描会把服务器可控的名字传进来，
     * 放行就等于让对端越过目标目录写文件。反斜杠只有 Windows 是分隔符，POSIX 下是合法字符。
     */
    if (name.includes('/') || name.includes('\0')) throw sftpBadPath();
    if (process.platform === 'win32' && (name.includes('\\') || /[. ]$/.test(name))) throw sftpBadPath();
    return name;
  };

  handle('sftp:open', async (sender, req) => {
    const hit = store.findAsset(req && req.assetId);
    if (!hit) throw Object.assign(new Error('asset not found'), { code: 'SFTP_NO_ASSET' });
    const methods = hit.asset.methods || {};
    const port = methods.sftp?.port || methods.ssh?.port || 22;
    // reask：上一次握手被服务器按认证拒绝（或私钥解析不了），面板的「重试」要能当场重问凭证
    const { auth, askAgain } = await resolveAuthForWindow(sender, hit.asset, 'sftp', port, !!(req && req.reask));
    let used = auth;
    // 与 ssh:connect 同一套当场重问：握手被拒不让面板先吃一句报错再去点「重新连接」
    for (let attempt = 1; ; attempt += 1) {
      try {
        const result = await sftpManager.openSession({ assetId: hit.asset.id, auth: used, ...sshRequestContext(sender) });
        if (sender.isDestroyed()) {
          sftpManager.closeSession(result.connId);
          throw Object.assign(new Error('SFTP connection canceled'), { code: 'SFTP_CANCELED' });
        }
        recordRecent(hit.asset, 'sftp', result.port);
        return result;
      } catch (error) {
        const reaskable = error.code === 'SSH_AUTH_FAILED' || error.code === 'SSH_KEY_PARSE';
        if (!reaskable || attempt >= SSH_AUTH_RETRY || sender.isDestroyed()) throw error;
        const again = await askAgain('rejected');
        if (!again || again.needsPrompt) throw error;
        logger.warn('sftp', 'sftp authentication rejected, asking again', {
          assetId: hit.asset.id, host: hit.asset.host, port, attempt,
        });
        used = again;
      }
    }
  }, true);
  function panelListing({ items, ...rest }) {
    const rows = items.map(({ name, isDir, size, sizeText, mtime, mtimeMs, mode }) => [name, isDir, size, sizeText, mtime, mtimeMs, mode]);
    return { ...rest, rows: Buffer.from(JSON.stringify(rows), 'utf8'), sortLocale: Intl.Collator().resolvedOptions().locale };
  }
  handle('sftp:list', async (sender, connId, remotePath, compact) => {
    const listing = await sftpManager.list(sftpConnOwner(sender, connId), sftpRemotePath(remotePath));
    return compact === true ? panelListing(listing) : listing;
  }, true);
  handle('sftp:stat', (sender, connId, remotePath) => sftpManager.stat(sftpConnOwner(sender, connId), sftpRemotePath(remotePath)), true);
  handle('sftp:edit-local', (sender, p) => editManager.openLocal(sftpLocalPath(p)), true);
  handle('sftp:edit-open', (sender, connId, remotePath) =>
    editManager.openRemote({ ownerId: sender.id, connId: sftpConnOwner(sender, connId), remotePath: sftpRemotePath(remotePath) }), true);
  handle('sftp:local-exists', (sender, p) => sftpManager.localExists(sftpLocalPath(p)), true);
  handle('sftp:local-list', async (sender, p, compact) => {
    const listing = await sftpManager.localList(sftpLocalPathOrHome(p));
    return compact === true ? panelListing(listing) : listing;
  }, true);
  handle('sftp:drives', () => sftpManager.drives(), true);
  handle('sftp:mkdir', (sender, connId, remotePath) => sftpManager.mkdir(sftpConnOwner(sender, connId), sftpRemotePath(remotePath)), true);
  handle('sftp:mkdirp', (sender, connId, remotePath) => sftpManager.mkdirp(sftpConnOwner(sender, connId), sftpRemotePath(remotePath)), true);
  handle('sftp:rename', (sender, connId, oldPath, newPath) => sftpManager.rename(sftpConnOwner(sender, connId), sftpRemotePath(oldPath), sftpRemotePath(newPath)), true);
  handle('sftp:unlink', (sender, connId, remotePath, isDir) =>
    sftpManager.unlink(sftpConnOwner(sender, connId), sftpRemotePath(remotePath), !!isDir), true);
  handle('sftp:chmod', (sender, connId, remotePath, mode) =>
    sftpManager.chmod(sftpConnOwner(sender, connId), sftpRemotePath(remotePath), sftpMode(mode)), true);
  handle('sftp:local-mkdir', (sender, dirPath, name) => sftpManager.localMkdir(sftpLocalPath(dirPath), sftpLocalName(name)), true);
  handle('sftp:create-file', (sender, connId, remotePath) =>
    sftpManager.createFile(sftpConnOwner(sender, connId), sftpRemotePath(remotePath)), true);
  handle('sftp:local-create-file', (sender, dirPath, name) =>
    sftpManager.localCreateFile(sftpLocalPath(dirPath), sftpLocalName(name)), true);
  handle('sftp:local-rename', (sender, oldPath, newPath) => sftpManager.localRename(sftpLocalPath(oldPath), sftpLocalPath(newPath)), true);
  handle('sftp:local-unlink', (sender, p, isDir) => sftpManager.localUnlink(sftpLocalPath(p), !!isDir), true);
  handle('sftp:local-copy', async (sender, src, destDir) => {
    const from = sftpLocalPath(src);
    const to = sftpLocalPath(destDir);
    const dest = path.join(to, path.basename(from));
    // 整树同步复制会冻住主进程：所有窗口的 IPC、终端输入都要等它跑完
    try {
      const st = await fsp.stat(from);
      if (st.isDirectory()) {
        await fsp.cp(from, dest, { recursive: true, force: false, errorOnExist: true });
      } else {
        await fsp.copyFile(from, dest, fs.constants.COPYFILE_EXCL);
      }
    } catch (error) {
      logger.warn('sftp', 'local copy failed', { code: error.code });
      if (error.code === 'EEXIST' || error.code === 'ERR_FS_CP_EEXIST') {
        throw Object.assign(new Error('Target already exists'), { code: 'LOCAL_EXISTS' });
      }
      throw error;
    }
    logger.info('sftp', 'local copy finished', { source: from, target: dest });
    return { ok: true, path: dest };
  }, true);
  handle('sftp:upload', (sender, req) => {
    const connId = sftpConnOwner(sender, req && req.connId);
    return sftpManager.upload({ connId, localPath: sftpLocalPath(req.localPath), remotePath: sftpRemotePath(req.remotePath), taskId: req.taskId, overwrite: req.overwrite === true });
  }, true);
  handle('sftp:download', (sender, req) => {
    const connId = sftpConnOwner(sender, req && req.connId);
    return sftpManager.download({ connId, remotePath: sftpRemotePath(req.remotePath), localPath: sftpLocalPath(req.localPath), taskId: req.taskId, overwrite: req.overwrite === true });
  }, true);
  handle('sftp:pause', (sender, taskId, pause) => sftpManager.pauseTask(sftpTaskOwner(sender, taskId)[0], !!pause), true);
  handle('sftp:cancel', (sender, taskId) => sftpManager.markCanceled(sftpTaskOwner(sender, taskId)[0]), true);
  handle('sftp:pause-batch', (sender, ids, pause) => sftpManager.pauseTasks(sftpTaskOwner(sender, ids), !!pause), true);
  handle('sftp:cancel-batch', (sender, ids) => sftpManager.cancelTasks(sftpTaskOwner(sender, ids)), true);
  handle('sftp:tasks', (sender, connId) => sftpManager.listTasks(sftpConnOwner(sender, connId)), true);
  handle('sftp:close', (sender, connId) => {
    const rec = sftpManager.conns.get(connId);
    if (rec && rec.ownerId !== sender.id) throw sftpNotOwner();
    return sftpManager.closeSession(connId);
  }, true);
  handle('sftp:clipboard-files', async () => {
    const files = new Set();
    function collect(text, allowLocalPaths = false) {
      for (const line of text.split(/\r?\n/)) {
        try {
          const url = line.trim();
          const file = /^file:\/\//i.test(url) ? fileURLToPath(url)
            : allowLocalPaths && line.startsWith('/') ? line : '';
          if (file && fs.existsSync(file)) files.add(file);
        } catch (_) {}
      }
    }

    try {
      const fileType = 'text/uri-list';
      const items = await clipboard.read();
      for (const item of items) {
        if (item.types.includes(fileType)) collect(await (await item.getType(fileType)).text());
      }
      if (!files.size && process.platform !== 'win32') {
        collect(await clipboard.readText(), process.platform === 'linux');
      }
    } catch (error) {
      logger.warn('sftp', 'clipboard file list failed', { code: error.code });
      throw error;
    }
    return [...files];
  }, true);
  handle('sftp:pick-local-dir', (sender) => {
    const en = store.getSettings().lang === 'en';
    const parent = BrowserWindow.fromWebContents(sender) || liveState.win;
    return dialog
      .showOpenDialog(parent, {
        properties: ['openDirectory', 'createDirectory'],
        title: en ? 'Select save folder' : '选择保存目录',
      })
      .then((r) => (r.canceled ? null : r.filePaths[0]));
  }, true);
};
