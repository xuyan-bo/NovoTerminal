/**
 * 持久化边界：资产/分组/凭证、设置读写、备份导入导出
 * 由 electron/main.js 的 registerIpc 拆出，通道、参数与返回形状与拆分前完全一致。
 */
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, dialog } = require('electron');
const { packBackup, unpackBackup, restoreBackup, MIN_PASSWORD, MAX_PASSWORD } = require('../store/backup');
const { normalize: normalizeAi } = require('../ai/aiSettings');
const { isPrivateKeyUsable } = require('../ssh/connection');
const { verifySystemAuth } = require('../auth/systemAuth');
const {
  CREDENTIAL_SECRET_MAX, cleanHexColor, sanitizeShortcuts, sanitizeTerminalTheme,
} = require('../store/assetStore');

module.exports = function registerStoreIpc(ctx) {
  const {
    handle, unwrap, logger, store, logStore, send, isMainWindow, withoutAiKeys, mainWindowHwnd,
    untrustedSenderError, clampedLogTotalMb, clampedZoom, cleanOpacity, isProgramPath,
    isPrivateKeyFileText, applyZoom, applyAutoLaunch, rebuildTrayMenu, publishTheme, switchDataPath,
    liveState, MB, SETTING_THEMES, SETTING_CLOSE_ACTIONS, SETTING_FONT_SIZES,
  } = ctx;
  /** 备份密码长度边界由 backup 模块定义，两端共用同一组常量与错误码 */
  function checkBackupPassword(password) {
    const pw = typeof password === 'string' ? password : '';
    if (pw.length < MIN_PASSWORD || pw.length > MAX_PASSWORD) {
      const en = store.getSettings().lang === 'en';
      throw Object.assign(
        new Error(en ? `Backup password must be ${MIN_PASSWORD}-${MAX_PASSWORD} characters` : `备份密码长度需为 ${MIN_PASSWORD}-${MAX_PASSWORD} 位`),
        { code: 'BACKUP_PASSWORD_LEN' }
      );
    }
    return pw;
  }

  // 快照会进每个窗口的 store，AI 配置里的凭证不能跟着扩散
  handle('store:snapshot', () => {
    const snap = store.snapshot();
    return snap && snap.settings ? { ...snap, settings: withoutAiKeys(snap.settings) } : snap;
  });

  handle('store:create-group', (sender, p) => unwrap(store.createGroup(p)), true);
  handle('store:update-group', (sender, gid, p) => unwrap(store.updateGroup(gid, p)), true);
  handle('store:reorder-groups', (sender, p) => unwrap(store.reorderGroups(p)), true);
  handle('store:reorder-asset', (sender, p) => unwrap(store.reorderAsset(p)), true);
  handle('store:delete-group', (sender, gid) => unwrap(store.deleteGroup(gid)), true);
  handle('store:create-asset', (sender, gid, p) => unwrap(store.createAsset(gid, p)), true);
  handle('store:update-asset', (sender, aid, p) => unwrap(store.updateAsset(aid, p)), true);
  handle('store:delete-asset', (sender, aid) => unwrap(store.deleteAsset(aid)), true);
  handle('store:remove-recent', (sender, p) => unwrap(store.removeRecent(p && p.id, p && p.method)), true);
  /**
   * 凭证入库前的两道边界：长度由 store 报错（不静默截断），私钥必须当场就能按给定口令解析。
   * 后者是为了别让「加密私钥没填口令」混到连接时才报「无法解析私钥」——那时用户已看不出
   * 是没存口令还是内容被剪过；解析用的就是连接同一条 parseKey 判定。
   */
  function prepareCredentialPayload(payload) {
    const src = store.assertCredentialSecrets(payload);
    if (src.kind !== 'key' || !src.privateKey) return src;
    if (!isPrivateKeyUsable(src.privateKey, src.passphrase)) {
      throw Object.assign(
        new Error(store.L(
          '私钥无法解析：请确认内容完整，加密私钥必须填写口令',
          'Private key cannot be parsed — check the content, and set the passphrase for an encrypted key'
        )),
        { code: 'CREDENTIAL_KEY_UNREADABLE' }
      );
    }
    return src;
  }

  handle('credential:create', (sender, p) => unwrap(store.createCredential(prepareCredentialPayload(p))), true);
  handle('credential:update', (sender, cid, p) => unwrap(store.updateCredential(cid, prepareCredentialPayload(p))), true);
  handle('credential:delete', (sender, cid) => unwrap(store.deleteCredential(cid)), true);
  handle('credential:reorder', (sender, p) => unwrap(store.reorderCredential(p)), true);
  /** 凭证的秘密字段只从这条通道离开主进程：限宿主窗口，且必须先过系统身份验证。 */
  handle('credential:reveal', async (sender, cid) => {
    if (!isMainWindow(sender)) {
      throw Object.assign(new Error('credential reveal is limited to the main window'), {
        code: 'CREDENTIAL_SCOPE',
      });
    }
    const lang = store.getSettings().lang;
    const auth = await verifySystemAuth(store.L('查看凭证内容', 'Reveal credential'), mainWindowHwnd(), {
      lang,
      log: logger,
    });
    if (!auth.ok) {
      throw Object.assign(
        new Error(auth.message || (lang === 'en' ? 'System identity verification failed' : '系统身份验证失败')),
        { code: auth.code || 'AUTH_FAILED' }
      );
    }
    logger.info('credentials', 'credential revealed', { credentialId: cid });
    return store.requireCredential(cid);
  }, true);
  /** 私钥文件浏览：只挑文件、读内容回渲染端填表，落库仍走 credential:create/update；取消回 null。 */
  handle('credential:browse-key', async (sender) => {
    if (!isMainWindow(sender)) {
      throw Object.assign(new Error('credential key pick is limited to the main window'), {
        code: 'CREDENTIAL_SCOPE',
      });
    }
    const en = store.getSettings().lang === 'en';
    const r = await dialog.showOpenDialog(liveState.win, {
      properties: ['openFile'],
      title: en ? 'Select private key file' : '选择私钥文件',
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const p = r.filePaths[0];
    // 私钥文件按约定都是文本封装（含 OpenSSH 与 PPK 的 base64 段），超限或带 NUL 一律不收
    const st = await fs.promises.stat(p);
    if (!st.isFile()) throw Object.assign(new Error('picked path is not a file'), { code: 'NOT_PRIVATE_KEY' });
    if (st.size > CREDENTIAL_SECRET_MAX) {
      logger.warn('credentials', 'private key pick rejected', { path: p, size: st.size });
      throw Object.assign(new Error('private key file is too large'), { code: 'KEY_TOO_LARGE' });
    }
    const content = await fs.promises.readFile(p, 'utf8');
    if (!isPrivateKeyFileText(content)) {
      logger.warn('credentials', 'private key pick rejected', { path: p, reason: 'not-a-private-key' });
      throw Object.assign(new Error('picked file is not a private key'), { code: 'NOT_PRIVATE_KEY' });
    }
    logger.info('credentials', 'private key loaded', { path: p, bytes: st.size });
    return { content };
  }, true);
  handle('store:settings', (sender) => {
    const s = store.getSettings();
    return isMainWindow(sender) ? s : withoutAiKeys(s);
  }, true);
  handle('store:update-settings', (sender, patch) => {
    const clean = patch && typeof patch === 'object' ? { ...patch } : {};
    // 存储位置只经 app:browse-data-path 走 switchDataPath 生效，那里会一起搬日志与 AI 会话；
    // 从这条通道写 dataPath 会让指针文件、日志目录和数据文件三者分家，一律拒收。
    delete clean.dataPath;
    // AI 配置由主进程收敛类型与取值范围，渲染端递来的对象不直接落盘
    if ('ai' in clean) clean.ai = normalizeAi(clean.ai);
    if ('logTotalMb' in clean) clean.logTotalMb = clampedLogTotalMb(clean.logTotalMb);
    if ('fileEditor' in clean) {
      const editor = String(clean.fileEditor == null ? '' : clean.fileEditor).trim().slice(0, 1000);
      // 文件编辑器最终交给 spawn，变更过的那条路径要走与选择器同一道可执行文件闸门；
      // 原样回存的旧值不重判，否则程序被卸载或移到别处后连其它设置都保存不了。
      if (editor && editor !== String(store.getSettings().fileEditor || '') && !isProgramPath(editor)) {
        logger.warn('settings', 'file editor update rejected', { path: editor });
        throw Object.assign(new Error('file editor is not an executable program'), { code: 'INVALID_EDITOR' });
      }
      clean.fileEditor = editor;
    }
    if ('zoom' in clean) clean.zoom = clampedZoom(clean.zoom);
    if ('theme' in clean && !SETTING_THEMES.includes(clean.theme)) clean.theme = 'system';
    if ('lang' in clean) clean.lang = clean.lang === 'en' ? 'en' : 'zh';
    if ('closeAction' in clean && !SETTING_CLOSE_ACTIONS.includes(clean.closeAction)) clean.closeAction = 'ask';
    if ('autoUpdateCheck' in clean) clean.autoUpdateCheck = !!clean.autoUpdateCheck;
    if ('autoLaunch' in clean) clean.autoLaunch = !!clean.autoLaunch;
    // 外观：预设 id 只做长度收敛，具体配色表在渲染端；主题色只认十六进制
    if ('bgPreset' in clean) clean.bgPreset = String(clean.bgPreset || '').trim().slice(0, 40);
    if ('bgCustom' in clean) clean.bgCustom = cleanHexColor(clean.bgCustom);
    if ('fontSize' in clean) {
      clean.fontSize = SETTING_FONT_SIZES.includes(clean.fontSize) ? clean.fontSize : 'normal';
    }
    if ('accentColor' in clean) clean.accentColor = cleanHexColor(clean.accentColor);
    if ('bgImage' in clean) clean.bgImage = String(clean.bgImage || '').trim().slice(0, 120);
    if ('uiOpacity' in clean) clean.uiOpacity = cleanOpacity(clean.uiOpacity);
    if ('terminalTheme' in clean) clean.terminalTheme = sanitizeTerminalTheme(clean.terminalTheme);
    if ('skippedUpdateVersion' in clean) clean.skippedUpdateVersion = String(clean.skippedUpdateVersion || '').trim().slice(0, 60);
    if ('shortcuts' in clean) clean.shortcuts = sanitizeShortcuts(clean.shortcuts);
    const s = unwrap(store.updateSettings(clean));
    if ('logTotalMb' in clean) logStore.setTotalBytes(clean.logTotalMb * MB);
    applyZoom();
    if ('autoLaunch' in clean) applyAutoLaunch(clean.autoLaunch);
    rebuildTrayMenu();
    // 落盘后按设置值广播一次，已打开的子窗口才会跟着换（预览是临时的，这条才是永久生效）
    if ('theme' in clean || 'bgPreset' in clean || 'bgCustom' in clean || 'accentColor' in clean
      || 'fontSize' in clean || 'uiOpacity' in clean || 'bgImage' in clean || 'terminalTheme' in clean) {
      publishTheme(clean.theme || undefined);
    }
    // AI 只记汇总，服务清单里有 baseUrl 与凭证，不进日志
    const ai = clean.ai;
    logger.info('settings', 'settings updated', {
      keys: Object.keys(clean).sort().join(','),
      theme: clean.theme,
      lang: clean.lang,
      zoom: clean.zoom,
      font: clean.font,
      closeAction: clean.closeAction,
      autoLaunch: clean.autoLaunch,
      logTotalMb: clean.logTotalMb,
      shortcuts: clean.shortcuts ? Object.keys(clean.shortcuts).length : undefined,
      logDir: logStore.dir,
      aiEnabled: ai ? ai.enabled : undefined,
      aiPermission: ai ? ai.permission : undefined,
      aiServices: ai ? ai.services.length : undefined,
      aiModels: ai ? ai.services.reduce((n, sv) => n + sv.models.length, 0) : undefined,
    });
    // 回包里带着 AI Key，所以与 store:settings 共用同一道闸门：只有宿主窗口拿得到完整设置。
    return isMainWindow(sender) ? { ...s } : withoutAiKeys(s);
  }, true);

  handle('backup:export', async (payload) => {
    const en = store.getSettings().lang === 'en';
    const include = payload && Array.isArray(payload.include) ? payload.include : [];
    const password = checkBackupPassword(payload && payload.password);
    let buffer;
    try {
      buffer = packBackup({ store, include, password, appVersion: app.getVersion() });
    } catch (e) {
      logger.error('backup', 'backup pack failed', { include, code: e.code, message: e.message });
      throw e;
    }
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const parent = liveState.win && !liveState.win.isDestroyed() ? liveState.win : BrowserWindow.getFocusedWindow();
    const r = await dialog.showSaveDialog(parent, {
      title: en ? 'Save backup file' : '保存备份文件',
      defaultPath: path.join(app.getPath('documents'), 'novoterminal-backup-' + stamp + '.ntbak'),
      filters: [{ name: 'NovoTerminal Backup', extensions: ['ntbak'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    try {
      fs.writeFileSync(r.filePath, buffer);
    } catch (e) {
      logger.error('backup', 'backup write failed', { file: path.basename(r.filePath), code: e.code, message: e.message });
      throw e;
    }
    logger.info('backup', 'backup exported', { include, bytes: buffer.length, file: path.basename(r.filePath) });
    return { ok: true, path: r.filePath, bytes: buffer.length };
  });

  // 身份验证在「导入备份」按钮那一步做完（见 SettingsDialog.openBackup），这里不再重复认证。
  handle('backup:import', async (sender, payload) => {
    // 导入会整库覆盖本机数据，只认主窗口：备份对话框只可能出现在那里
    if (!isMainWindow(sender)) throw untrustedSenderError();
    const password = checkBackupPassword(payload && payload.password);
    let parsed;
    try {
      parsed = unpackBackup({ data: payload && payload.data, password });
    } catch (e) {
      logger.warn('backup', 'backup open failed', { code: e.code, message: e.message });
      throw e;
    }
    const summary = restoreBackup({ store, entries: parsed.entries });
    logStore.setTotalBytes(clampedLogTotalMb(store.getSettings().logTotalMb) * MB);
    applyZoom();
    rebuildTrayMenu();
    // 备份里带着主题，导入后已打开的窗口也要跟着换
    publishTheme();
    send('store:changed', { reason: 'backup-import' });
    logger.info('backup', 'backup imported', {
      categories: (parsed.manifest && parsed.manifest.categories) || [],
      settings: summary.settings,
      assets: summary.assets,
      credentials: summary.credentials,
      aiSessions: summary.aiSessions,
    });
    return { ok: true, summary, manifest: parsed.manifest };
  }, true);
  /** 设置里的「文件编辑器」浏览：只允许挑可执行程序，选到别的当场拒绝，不回路径。 */
  handle('app:browse-file-editor', async () => {
    const en = store.getSettings().lang === 'en';
    const r = await dialog.showOpenDialog(liveState.win, {
      properties: ['openFile'],
      title: en ? 'Select file editor executable' : '选择文件编辑器可执行文件',
      filters: [
        {
          name: en ? 'Programs' : '应用程序',
          extensions: process.platform === 'win32' ? ['exe', 'com'] : ['*'],
        },
      ],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const p = r.filePaths[0];
    if (!isProgramPath(p)) {
      logger.warn('sftp', 'file editor pick rejected', { path: p });
      throw Object.assign(new Error('picked file is not an executable program'), { code: 'NOT_EXECUTABLE' });
    }
    return { path: p };
  });
  handle('app:browse-data-path', async () => {
    const en = store.getSettings().lang === 'en';
    const r = await dialog.showOpenDialog(liveState.win, {
      properties: ['openDirectory', 'createDirectory'],
      title: en ? 'Select application data path' : '选择应用数据存储路径',
    });
    if (r.canceled || !r.filePaths[0]) return null;
    await switchDataPath(r.filePaths[0]);
    // 这个返回值给的是"切换后的当前设置"，和快照一样不能带 API Key
    return withoutAiKeys(store.snapshot().settings);
  });

};
