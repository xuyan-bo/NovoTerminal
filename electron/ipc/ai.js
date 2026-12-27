/**
 * AI 助手通道：附件、对话、会话记录、模型探测
 * 由 electron/main.js 的 registerIpc 拆出，通道、参数与返回形状与拆分前完全一致。
 */
const fs = require('fs');
const path = require('path');
const { BrowserWindow, dialog, app, shell } = require('electron');
const {
  fileOf: aiAttachmentFile,
  pickFiles: pickAiFiles,
  stagePaths: stageAiPaths,
  stageImages: stageAiImages,
  stageTexts: stageAiTexts,
  readMany: readAiAttachments,
  removeMany: removeAiAttachments,
} = require('@/electron/ai/sessions/aiAttachments');
const { testConnection, listModels } = require('@/electron/ai/aiClient');
const { normalize: normalizeAi, normalizeApiType } = require('@/electron/ai/aiSettings');
const { searchWeb } = require('@/electron/ai/tools/webSearch');

module.exports = function registerAiIpc(ctx) {
  const {
    handle, logger, store, aiAssistant, ownSsh, liveState, sshSessions,
  } = ctx;
  /**
   * AI 会话归属判定：普通会话仍要求「这条 SSH 会话归本窗口」；
   * ai-workspace 伪会话（首页 AI 工作台）不绑定 SSH，允许任意窗口——
   * 事件本来就不带 ownerId，广播给全部窗口，各自的面板按 sessionId 过滤。
   */
  const ownAi = (sender, sessionId) => {
    if (sshSessions.sessions.get(sessionId)?.temporary) {
      throw Object.assign(new Error('AI is unavailable for temporary sessions'), { code: 'SSH_EXTERNAL_ISOLATED' });
    }
    if (sessionId && sessionId !== 'ai-workspace') ownSsh(sender, sessionId);
  };
  // ---- AI 助手：一切动作都以「是否拥有这条 SSH 会话」为权限边界 ----
  /** 附件落地在数据目录的 ai-uploads/，跨进程只传 id 与缩略图；只认可信渲染进程。 */
  handle('ai:pick-files', async (sender) => {
    const parent = BrowserWindow.fromWebContents(sender) || liveState.win;
    const r = await pickAiFiles(parent, store.getSettings().lang, store.dataDir(), logger);
    if (r.files.length) logger.info('ai', 'ai attachments picked', { count: r.files.length, kinds: r.files.map((f) => f.kind) });
    return { ok: true, ...r };
  }, true);
  handle('ai:add-attachments', (sender, req) => {
    const dataDir = store.dataDir();
    const fromPaths = stageAiPaths(req && req.paths, dataDir, logger);
    const fromImages = stageAiImages(req && req.images, dataDir, logger);
    const fromTexts = stageAiTexts(req && req.texts, dataDir, logger);
    const files = fromPaths.files.concat(fromImages.files, fromTexts.files);
    if (files.length) logger.info('ai', 'ai attachments picked', { count: files.length, kinds: files.map((f) => f.kind) });
    return { ok: true, files, failed: fromPaths.failed.concat(fromImages.failed, fromTexts.failed) };
  }, true);
  handle('ai:remove-attachments', (sender, req) => {
    const ids = req && req.ids;
    removeAiAttachments(ids, store.dataDir());
    return { ok: true, removed: (Array.isArray(ids) ? ids : []).length };
  }, true);
  handle('ai:get-attachment', (sender, req) => {
    const file = readAiAttachments([req && req.id], store.dataDir())[0];
    return { ok: true, data: file.data };
  }, true);
  handle('ai:open-attachment', async (sender, req) => {
    const id = req && req.id;
    if (!/^[a-f0-9]{32}$/.test(id)) throw Object.assign(new Error('invalid attachment id'), { code: 'AI_ATTACH_ID' });
    const file = aiAttachmentFile(store.dataDir(), id);
    if (!fs.existsSync(file)) throw Object.assign(new Error('attachment missing'), { code: 'AI_ATTACH_GONE' });
    const error = await shell.openPath(file);
    if (error) {
      logger.error('ai', 'ai attachment open failed', { code: 'AI_OPEN', message: error });
      throw Object.assign(new Error(error), { code: 'AI_OPEN' });
    }
    return { ok: true };
  }, true);
  handle('ai:send', (sender, req) => {
    ownAi(sender, req && req.sessionId);
    return req && req.mode === 'steer' ? aiAssistant.steer(req) : aiAssistant.turn(req);
  }, true);
  /** 编辑提问：从这条消息回退会话与产物，渲染端随后用新文字重新提问。 */
  handle('ai:rewrite', (sender, req) => {
    ownAi(sender, req && req.sessionId);
    return aiAssistant.rewrite(req);
  }, true);
  handle('ai:approve', (sender, req) => {
    ownAi(sender, req && req.sessionId);
    return aiAssistant.approve(req);
  }, true);
  handle('ai:cancel', (sender, req) => {
    ownAi(sender, req && req.sessionId);
    return aiAssistant.cancel(req.sessionId, req.convId);
  }, true);
  handle('ai:compact', (sender, req) => {
    ownAi(sender, req && req.sessionId);
    return aiAssistant.compact(req);
  }, true);
  /** 选区翻译/释义：一次性调用，不挂 SSH 会话；事件按发起窗口的 webContents.id 定向回传。 */
  handle('ai:one-shot', (sender, req) => aiAssistant.oneShot({ ...(req || {}), ownerId: sender.id }), true);
  handle('ai:one-shot-cancel', (sender, req) => aiAssistant.cancelOneShot(req && req.requestId, sender.id), true);
  /** 新建会话：把当前对话归档成一条会话记录，再开一条空的。 */
  handle('ai:session-archive', (sender, req) => {
    ownAi(sender, req && req.sessionId);
    return aiAssistant.archiveSession(req);
  }, true);
  /** 历史列表、载入、重命名、删除都以「这条 SSH 会话属于哪个资产」为边界，渲染端拿不到别人的目录。 */
  handle('ai:sessions', async (sender, req) => {
    ownAi(sender, req && req.sessionId);
    return aiAssistant.listSessions(req);
  }, true);
  handle('ai:session-open', (sender, req) => {
    ownAi(sender, req && req.sessionId);
    return aiAssistant.openSession(req);
  }, true);
  handle('ai:session-rename', (sender, req) => {
    ownAi(sender, req && req.sessionId);
    return aiAssistant.renameSession(req);
  }, true);
  handle('ai:session-delete', (sender, req) => {
    ownAi(sender, req && req.sessionId);
    return aiAssistant.removeSession(req);
  }, true);
  handle('ai:session-pin', (sender, req) => {
    ownAi(sender, req && req.sessionId);
    return aiAssistant.pinSession(req);
  }, true);
  /** 调整会话的目标资产范围（选定/移除）立即写盘：切走再切回不能把删掉的还原回来。 */
  handle('ai:session-targets', (sender, req) => {
    ownAi(sender, req && req.sessionId);
    return aiAssistant.updateSessionTargets(req);
  }, true);
  handle('ai:workspace-draft', (_sender, req) => aiAssistant.saveWorkspaceDraft(req), true);
  /** 导出会话为 Markdown：主进程起保存对话框并写文件，渲染端只拿到结果路径。 */
  handle('ai:session-export', async (sender, req) => {
    ownAi(sender, req && req.sessionId);
    const { title, markdown } = aiAssistant.exportSession(req);
    const en = store.getSettings().lang === 'en';
    // 文件名只保留跨平台安全字符；非法字符与超长一并折成下划线
    const safeName = (String(title || '').replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 60)) || 'ai-session';
    const parent = liveState.win && !liveState.win.isDestroyed() ? liveState.win : BrowserWindow.getFocusedWindow();
    const r = await dialog.showSaveDialog(parent, {
      title: en ? 'Export session as Markdown' : '导出会话（Markdown）',
      defaultPath: path.join(app.getPath('documents'), safeName + '.md'),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(r.filePath, markdown, 'utf8');
    logger.info('ai', 'ai session exported', { file: path.basename(r.filePath), bytes: Buffer.byteLength(markdown, 'utf8') });
    return { ok: true, path: r.filePath };
  }, true);
  /** 审批级别只改这条会话，不回写设置里的默认值。 */
  handle('ai:permission', (sender, req) => {
    ownAi(sender, req && req.sessionId);
    return aiAssistant.setPermission(req);
  }, true);
  /** 会话级模型选择立即落槽位：只选不发、切走再切回也不该被重置成默认模型。 */
  handle('ai:model', (sender, req) => {
    ownAi(sender, req && req.sessionId);
    return aiAssistant.setModel(req);
  }, true);
  handle('ai:history', (sender, req) => {
    ownAi(sender, req && req.sessionId);
    return aiAssistant.history(req);
  }, true);
  /** 模型中途要读屏幕时主进程会发 screen-request，渲染端取到 buffer 文本后回到这里。 */
  handle('ai:screen-reply', (sender, req) => {
    ownAi(sender, req && req.sessionId);
    return aiAssistant.screenReply(req);
  }, true);
  /** 测试连接与拉取模型清单共用同一份入参校验，凭证只在进程内使用。 */
  function aiProbe(req) {
    const baseUrl = typeof (req && req.baseUrl) === 'string' ? req.baseUrl.trim().replace(/\/+$/, '') : '';
    if (!/^https?:\/\//i.test(baseUrl)) throw Object.assign(new Error('Invalid base URL'), { code: 'AI_URL' });
    const apiKey = typeof (req && req.apiKey) === 'string' ? req.apiKey.slice(0, 400) : '';
    if (!apiKey) throw Object.assign(new Error('Missing API key'), { code: 'AI_NO_KEY' });
    const model = typeof (req && req.model) === 'string' ? req.model.slice(0, 120) : '';
    // 模型行的测试连接要求真实打到该模型，不走 /models 捷径
    const requireModel = !!(req && req.requireModel) && !!model;
    return { baseUrl, apiKey, model, requireModel, apiType: normalizeApiType(req?.apiType) };
  }
  /** 日志只留协议+主机+端口+路径：有人把凭证写进 URL（userinfo 或 query）时不能跟着进日志文件。 */
  function safeBaseUrl(baseUrl) {
    try {
      const u = new URL(baseUrl);
      u.username = '';
      u.password = '';
      u.search = '';
      u.hash = '';
      return u.toString();
    } catch (_) {
      return '';
    }
  }
  // 这两条通道带着用户填的 baseUrl 与 Key 出网，和其他 AI 通道一样只接受可信渲染来源
  handle('ai:test', async (sender, req) => {
    const probe = aiProbe(req);
    try {
      const r = await testConnection(probe);
      logger.info('ai', 'ai service test ok', { baseUrl: safeBaseUrl(probe.baseUrl), model: probe.requireModel ? probe.model : '', via: r.via, ms: r.ms });
      return r;
    } catch (e) {
      logger.warn('ai', 'ai service test failed', { baseUrl: safeBaseUrl(probe.baseUrl), model: probe.requireModel ? probe.model : '', code: e.code || 'AI_REQUEST', message: e.message });
      throw e;
    }
  }, true);
  // 搜索测试按服务商发一条真实查询：探活不通不等于能搜到内容，能返回结果才算通过
  handle('ai:search-test', async (sender, req) => {
    const src = req && typeof req === 'object' ? req : {};
    const cfg = normalizeAi({ search: src }).search;
    const query = typeof src.query === 'string' && src.query.trim() ? src.query.trim().slice(0, 100) : 'test';
    if (!cfg.apiKey) throw Object.assign(new Error('Missing API key'), { code: 'AI_NO_KEY' });
    const started = Date.now();
    try {
      await searchWeb(query, cfg);
      logger.info('ai', 'ai search test ok', { provider: cfg.provider, baseUrl: cfg.baseUrl || '', ms: Date.now() - started });
      return { ms: Date.now() - started };
    } catch (e) {
      logger.warn('ai', 'ai search test failed', { provider: cfg.provider, baseUrl: cfg.baseUrl || '', code: e.code || 'AI_SEARCH_HTTP', message: e.message });
      throw e;
    }
  }, true);
  handle('ai:models', async (sender, req) => {
    const probe = aiProbe(req);
    try {
      const r = await listModels(probe);
      logger.info('ai', 'ai model list fetched', { baseUrl: safeBaseUrl(probe.baseUrl), ms: r.ms, models: r.models.length });
      return r;
    } catch (e) {
      logger.warn('ai', 'ai model list failed', { baseUrl: safeBaseUrl(probe.baseUrl), code: e.code || 'AI_REQUEST', message: e.message });
      throw e;
    }
  }, true);
};
