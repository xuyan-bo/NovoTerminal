/**
 * AI 助手的回合循环：一次用户输入可能触发多轮「模型请求 → 执行工具 → 回填结果」。
 *
 * 会话状态按 SSH sessionId 归并，所以面板收起再打开、页签拆成独立窗口都接得上；
 * 事件一律按会话当前 ownerId 定向发送（见 emit），拆分期间换宿主不会丢流。
 * 每条会话另存两份东西：「展示记录」（提问、思考、正文、命令、审批/选择、压缩行、整轮统计）
 * 与「模型上下文」（Pi 会话条目与压缩检查点）。两份一起落盘，
 * 加载会话时按原样恢复上下文，不再靠展示记录反推。内存里不保留 system 提示词与凭证。
 * 上下文的口径（什么进、进多少、怎么裁、怎么压）都在 aiContext，这里只管时序。
 */

const crypto = require('crypto');
const path = require('path');
const { aiError, archiveToolMessages, attachmentMeta, userContent } = require('@/electron/ai/turn/messages');
const { resolveTargets } = require('@/electron/ai/turn/targets');
const { requestRound } = require('@/electron/ai/turn/requestRound');
const { runExplore } = require('@/electron/ai/turn/explore');
const { exportMarkdown } = require('@/electron/ai/sessions/aiExport');
const { accumulateLive } = require('@/electron/ai/sessions/aiLiveState');
const { streamChat, completeOnce } = require('@/electron/ai/aiClient');
const { runAgentTurns } = require('@/electron/ai/turn/aiRuntime');
const { readMany: readAttachments, attachmentIds, draftAttachments, retainDraftAttachment } = require('@/electron/ai/sessions/aiAttachments');
const { normalize, resolveModel, PERMISSIONS } = require('@/electron/ai/aiSettings');
const { createTools, cancelSessionJobs, hasSessionJobs, commandBrief } = require('@/electron/ai/tools/aiTools');
const { redactToolOutput } = require('@/electron/logs/logStore');
const { normalizeWorkflow, normalizeJob } = require('@/electron/ai/tools/aiOps');
const { channelDegraded } = require('@/electron/ssh/exec');
const { discover: discoverSkills, load: loadSkill } = require('@/electron/ai/aiSkills');
const { appendRules } = require('@/electron/ai/tools/aiPermission');
const { AiContext } = require('@/electron/ai/turn/aiContext');

const SCREEN_TIMEOUT_MS = 3000;
const TITLE_CHARS = 40;
const USER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
/** 会话内部接续的私有标记：Symbol 键无法经 IPC 传入，外部请求伪造不出这个放行位。 */
const INTERNAL_TURN = Symbol('internal-turn');
/**
 * 单次输出上限按模型窗口推：窗口的 1/8，夹在 [1024, 8192]。
 * 窗口大不代表能吐得多——输出上限在真实模型上是独立的一条线（128k 窗口的 GLM-4 只给 4k，
 * DeepSeek-V3 给 8k），所以这里取「几乎所有模型都接受」的 8192 当天花板，超出的部分靠逐档降载。
 */
const OUTPUT_RATIO = 0.125;
const OUTPUT_MIN = 1024;
const OUTPUT_MAX = 8192;
/**
 * AI 工作台的伪会话 id：不绑定任何 SSH 会话，对话归属 a-workspace--workspace 目录落盘。
 * 首页旁的固定页签用它提问——0 目标时只能聊天，选了资产就走后台 SSH 通道执行。
 */
const WORKSPACE_ID = 'ai-workspace';
const WORKSPACE_RECORD_KEY = /^ws:ais-[a-zA-Z0-9-]{1,64}$/;
const IDLE_WORKSPACE_CACHE_SIZE = 3;
const WORKSPACE_META = {
  assetId: 'a-workspace', assetName: 'AI 工作台', protocol: 'workspace', host: 'workspace', port: 0,
};
/**
 * 会话 id 校验：普通 SSH 会话是 ssh-<uuid>，工作台伪会话是 ai-workspace（WORKSPACE_ID）。
 * 校验点必须两者都放行，否则工作台的提问/插话/历史会被当非法 id 拒掉。
 */
const SESSION_ID_RE = /^(ssh-[a-zA-Z0-9-]{1,100}|ai-workspace)$/;
/** 执行目标上限：上下文要按台数承受逐台输出，16 台之外让用户分批。 */
const TARGET_CAP = 16;
/** 降载的下限：再低就写不完整段答复，不如把网关的报错如实抛给用户。 */
const OUTPUT_FLOOR = 512;
/** 只有「这次要的输出太多」这一类拒绝才值得砍 max_tokens；模型名、鉴权错砍了也没用。 */
const OUTPUT_REJECT = /max[_ ]?tokens?|maximum context|context length|too long|exceed|output length/i;
/**
 * 但「光输入就超窗口」砍输出没有意义——prompt 是固定的，砍到底还是 400，
 * 只是白跑五趟。这种报错里没提输出/max_tokens 时直接把网关原文抛给用户。
 */
const INPUT_OVERFLOW = /\b(input|prompt)[\s\S]{0,40}(length|tokens?|too long|too large|exceed)/i;
/** 网关最常见的那句 "maximum context length is 8192 tokens, you requested 9000 tokens" 既没说 input 也没说 prompt。 */
const CONTEXT_TOTAL_OVERFLOW = /maximum context length[\s\S]{0,80}you requested|context (?:length|window)[\s\S]{0,40}exceed/i;

function outputCapKey(model) {
  return JSON.stringify([model.serviceId, model.apiType, model.baseUrl, model.model, model.outputTokens]);
}


/** 没改名时用首条用户提问当会话名；只有附件时退到文件名。 */
function autoTitle(record) {
  const first = record.find((m) => m.role === 'user') || {};
  const text = first.text || (first.attachments || []).map((a) => a.name).join(' ');
  return String(text).replace(/\s+/g, ' ').trim().slice(0, TITLE_CHARS);
}

class AiManager {
  constructor({ ssh, store, sessions, send, log, homeMonitor }) {
    this.ssh = ssh;
    this.store = store;
    /** AiSessionStore：会话记录的落盘位置；没有它时归档动作整体跳过。 */
    this.sessions = sessions;
    /** HomeAssetMonitor：首页监控的逐资产探测状态，list_assets 用来标注 SSH 可达性。 */
    this.homeMonitor = homeMonitor || null;
    this.send = send || (() => {});
    this.log = log;
    this.conversations = new Map(); // sessionId -> conversation
    /** 会话内的偏好覆盖（审批级别、模型）；没有覆盖的项跟随设置里的默认值，随会话一起销毁。 */
    this.overrides = new Map(); // sessionId -> { permission?, modelRef? }
    this.deletedWorkspaceIds = new Set();
    this.workspaceHistorySeq = 0;
    this.workspaceViewKey = '';
    this.pendingScreens = new Map(); // requestId -> { sessionId, finish }
    this.eventSeq = 0;
    this.retiring = new Set();
    /** 选区翻译/释义这类一次性请求：不建会话、不落盘，发完即从表里移除。 */
    this.oneShots = new Map(); // requestId -> { abort, ownerId }
  }

  settings() {
    const raw = this.store && this.store.getSettings ? this.store.getSettings() : {};
    return normalize(raw && raw.ai);
  }

  _conversation(sessionId, convKey) {
    // 工作台的所有会话共用伪 sessionId「ai-workspace」：对话上下文必须按会话身份（convKey）分槽，
    // 否则整个工作台只有一个 conv，切换会话要么互踩、要么被 AI_BUSY 串行锁死。
    const slot = this._convSlot(sessionId, convKey);
    let conv = this.conversations.get(slot);
    if (!conv) {
      conv = {
        sessionId, convKey: convKey || '', piContext: null, savedContext: null, legacyContext: null, record: [], running: false, abort: null, approvals: new Map(), seq: 0,
        library: this.store?.library || { dataDir: this.store?.dataDir?.() },
        turnSeq: 0, turnId: '',
        /** 进行中轮次的节点快照：流式 think/正文/tool 都要聚合在这里，供切回时还原最新进展；
         *  落盘由 record 负责，本字段仅内存、轮末/回合末清空。 */
        liveNodes: [],
        /** 运行中的插话：按提交顺序挂在会话上，在下一轮模型请求前的安全边界注入。 */
        steering: [],
        /** 按模型记的降载结果（model id -> token 数）：网关嫌输出太大时学到一次就够用一整场会话。 */
        outputCaps: {},
        /** 最近一次的预算快照，面板圆环与落盘都读它。 */
        context: null,
        /** 一次提问里最多压缩一次，避免多轮工具调用把压缩请求刷成后台任务。 */
        compressTurn: 0,
        /** 归档归属与记录身份：第一次用到时从 SSH 会话取，之后即使连接已断也还能归档。 */
        meta: null, recordId: '', title: '',
        /**
         * 标题还是 autoTitle 兜底名（没被用户改过、也没被 AI 命名过）时为 true：
         * 首轮问答成功后据此决定要不要让模型自动起名。
         */
        titleAuto: false,
        /** 自动命名请求在途标记：防止同一场会话并发起多个命名请求。 */
        titleAbort: null,
        /** 当前任务计划（todowrite）：随轮次保存，system 提示里会重新声明，压缩后也不丢。 */
        todos: [],
        /** 审批卡片串行锁：并行工具调用可能同时要确认，同一时刻只给用户看一张。 */
        approvalLock: Promise.resolve(),
      };
      this.conversations.set(slot, conv);
    }
    return conv;
  }

  /** 对话槽位键：工作台按会话身份分槽，其余（SSH 会话）sessionId 本身就是身份。 */
  _convSlot(sessionId, convKey) {
    return sessionId === WORKSPACE_ID && convKey ? sessionId + '|' + String(convKey) : sessionId;
  }

  isCurrentLibrary(conv) {
    return !conv.invalidated && (!this.store?.library || conv.library === this.store.library);
  }

  /** 面板要能列出历史，就得知道这条 SSH 会话属于哪个资产；断开后靠已缓存的 meta。 */
  _meta(sessionId, convKey) {
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
      throw aiError('AI_REQUEST', 'invalid sessionId');
    }
    if (sessionId === WORKSPACE_ID) {
      const conv = this._conversation(sessionId, convKey);
      conv.meta ||= { ...WORKSPACE_META };
      return conv;
    }
    const cached = this.conversations.get(sessionId);
    if (cached && cached.meta) return cached;
    const target = this.ssh.execTarget(sessionId);
    if (!target) throw aiError('AI_SESSION_GONE', 'SSH 会话未连接');
    const conv = this._conversation(sessionId);
    if (!conv.meta) {
      const hit = this.store.findAsset ? this.store.findAsset(target.assetId) : null;
      conv.meta = {
        assetId: target.assetId,
        assetName: hit && hit.asset ? String(hit.asset.name || '') : '',
        protocol: 'ssh',
        host: target.host,
        port: target.port,
      };
    }
    return conv;
  }

  /**
   * 历史行操作（导出/置顶/改名/删除）的定位：这些动作只针对已落盘的记录，
   * 行摘要自带 assetId/protocol。会话断开、换宿主后 sessionId 可能为空或不是合法会话 id，
   * 不该让纯文件操作跟着失败；没有资产身份时才回退到当前会话的 meta。
   */
  _recordScope(req) {
    if (req && req.sessionId === WORKSPACE_ID) return WORKSPACE_META;
    const assetId = req && req.assetId;
    const protocol = req && req.protocol;
    if (typeof assetId === 'string' && /^a-[a-zA-Z0-9-]{1,64}$/.test(assetId)
      && typeof protocol === 'string' && /^[a-z0-9-]{1,16}$/.test(protocol)) {
      return { assetId, protocol };
    }
    return this._meta(req && req.sessionId, req && req.convId).meta;
  }

  _workspaceSession(req, create = false, missingOk = false) {
    const key = req && req.convId;
    if (req?.sessionId !== WORKSPACE_ID || typeof key !== 'string' || !WORKSPACE_RECORD_KEY.test(key)) {
      throw aiError('AI_REQUEST', 'invalid workspace conversation');
    }
    if (this.deletedWorkspaceIds.has(key)) throw aiError('AI_SESSION_GONE', '会话记录不存在');
    const cached = this.conversations.get(this._convSlot(WORKSPACE_ID, key));
    if (cached?.recordId) return cached;
    const id = key.slice(3);
    const { assetId, protocol } = WORKSPACE_META;
    const saved = this.sessions.read(assetId, protocol, id);
    if (!saved && !create) {
      if (missingOk) return cached;
      throw aiError('AI_SESSION_GONE', '会话记录不存在');
    }
    const conv = this._meta(WORKSPACE_ID, key);
    if (saved) {
      this.openSession({ ...req, id }, saved);
      return conv;
    }
    const defaults = this._workspaceDefaults();
    this.sessions.write({ ...conv.meta, id, ...defaults, messages: [] });
    Object.assign(this._override(WORKSPACE_ID, key), defaults);
    conv.recordId = id;
    conv.workspaceSaved = true;
    return conv;
  }

  _trimWorkspaceHistory() {
    // 正在运行或尚未落盘的会话仍由当前槽位持有，后台命令也还要向该槽位写回结果。
    const idle = [...this.conversations].filter(([slot, conv]) => conv.sessionId === WORKSPACE_ID
      && WORKSPACE_RECORD_KEY.test(conv.convKey) && conv.recordId && conv.workspaceSaved
      && conv.convKey !== this.workspaceViewKey && !conv.running && !conv.restoring && !conv.titleAbort
      && !hasSessionJobs(slot));
    idle.sort(([, a], [, b]) => (b.workspaceHistorySeq || 0) - (a.workspaceHistorySeq || 0));
    const released = idle.slice(IDLE_WORKSPACE_CACHE_SIZE);
    for (const [slot] of released) {
      this.conversations.delete(slot);
      this.overrides.delete(slot);
    }
    if (released.length) this.log?.info('ai', 'idle workspace histories released', { count: released.length });
  }

  _workspaceDefaults() {
    const defaults = this.settings();
    const service = defaults.services.find((item) => item.models.length);
    return {
      permission: defaults.permission,
      modelRef: defaults.defaultRef || (service ? { serviceId: service.id, modelId: service.models[0].id } : null),
      // 工作台会话只存本会话里「始终允许」追加的规则；全局规则每轮现读设置，
      // 设置页修改后已有会话也能立即生效
      permissionRules: [],
    };
  }

  saveWorkspaceDraft(req) {
    if (typeof req?.draft !== 'string') throw aiError('AI_REQUEST', 'invalid workspace draft');
    const conv = this._workspaceSession(req, true);
    const { assetId, protocol } = conv.meta;
    const previous = conv.draftAttachmentIds || [];
    const ids = Array.isArray(req.draftAttachmentIds) ? attachmentIds(req.draftAttachmentIds) : previous;
    const added = ids.filter((id) => !previous.includes(id));
    const dataDir = this.store.dataDir?.();
    const retained = [];
    try {
      for (const id of added) {
        retainDraftAttachment(id, conv.recordId, true, dataDir);
        retained.push(id);
      }
      this.sessions.setOverrides(assetId, protocol, conv.recordId, { draft: req.draft, draftAttachmentIds: ids });
    } catch (error) {
      this.releaseDraftAttachments(retained, conv.recordId);
      throw error;
    }
    conv.draft = req.draft;
    conv.draftAttachmentIds = ids;
    this.releaseDraftAttachments(previous.filter((id) => !ids.includes(id)), conv.recordId);
    return { ok: true, recordId: conv.recordId };
  }

  releaseDraftAttachments(ids, owner) {
    for (const id of ids) {
      try {
        retainDraftAttachment(id, owner, false, this.store.dataDir());
      } catch (error) {
        this.log?.warn('ai', 'draft attachment retention cleanup failed', { id, code: error.code });
      }
    }
  }

  _record(conv, entry) {
    conv.workspaceSaved = false;
    conv.record.push(entry);
    const liveKind = entry.role === 'ai' ? 'say' : entry.role === 'think' ? 'think' : '';
    if (liveKind && conv.liveNodes.some((node) => node.nk === liveKind)) {
      conv.liveNodes = conv.liveNodes.filter((node) => node.nk !== liveKind);
    }
  }

  /** 老记录没有消息 id/时间：回放时补齐，面板才能对每条提问显示时间与提供编辑入口。 */
  _ensureUserMeta(entries) {
    for (const entry of entries) {
      if (entry.role !== 'user') continue;
      if (!USER_ID_RE.test(entry.id || '')) entry.id = 'u-' + crypto.randomUUID();
      // 插话没有独立的提问时间，气泡上不显示时间，但同样要能被编辑回退定位到
      if (!entry.steer && !Number.isFinite(entry.at)) entry.at = 0;
    }
  }

  emit(sessionId, payload) {
    const target = this.ssh.execTarget(sessionId);
    if (sessionId !== WORKSPACE_ID && !Number.isInteger(target?.ownerId)) return;
    this.send('ai:event', { ...payload, sessionId }, target ? target.ownerId : undefined);
  }

  /** 节点类事件都带当前回合 id 与会话身份（convKey），渲染端据此把事件路由到正确的会话视图。 */
  emitTurn(conv, payload) {
    if (!this.isCurrentLibrary(conv) || this.conversations.get(this._convSlot(conv.sessionId, conv.convKey)) !== conv) return;
    accumulateLive(conv, payload);
    this.emit(conv.sessionId, { turnId: conv.turnId || '', convKey: conv.convKey || '', eventSeq: ++this.eventSeq, ...payload });
  }

  /** 用户点「停止」：中断模型请求，并丢掉还在等待的审批与还没注入的插话。 */
  cancel(sessionId, convKey) {
    const conv = this.conversations.get(this._convSlot(sessionId, convKey));
    if (!conv || !conv.running) return { ok: true, running: false };
    if (conv.abort) conv.abort.abort();
    this._rejectApprovals(conv, 'canceled');
    this._dropSteering(conv, 'canceled');
    return { ok: true, running: true };
  }

  handoffState(sessionId) {
    const conv = this.conversations.get(sessionId);
    return conv?.running && this.isCurrentLibrary(conv) ? { pending: conv.approvals.size > 0 } : null;
  }

  /**
   * 运行中的插话：先登记到会话，由当前回合在工具调用之间把文本并进模型上下文，
   * 不中止正在执行的命令。面板收起或换宿主时也能靠 history 把这条补回来。
   */
  steer(req) {
    const sessionId = req && req.sessionId;
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
      throw aiError('AI_REQUEST', 'invalid sessionId');
    }
    const text = typeof req.text === 'string' ? req.text.trim().slice(0, 8000) : '';
    const attachmentIds = Array.isArray(req.attachmentIds) ? req.attachmentIds.slice(0, 6) : [];
    let attachments = [];
    if (attachmentIds.length) {
      try {
        attachments = readAttachments(attachmentIds, this.store.dataDir());
      } catch (error) {
        this.log && this.log.error('ai', 'ai steer attachments read failed', { sessionId, code: error.code, message: error.message });
        throw error;
      }
    }
    if (!text && !attachments.length) throw aiError('AI_REQUEST', 'empty message');
    const conv = this._meta(sessionId, req.convId);
    if (conv.restoring) throw aiError('AI_RESTORE_IN_PROGRESS', 'AI conversation is being restored');
    if (conv.compacting) throw aiError('AI_BUSY', 'the current conversation is compacting');
    const meta = attachments.map(attachmentMeta);
    const item = { id: 'st-' + crypto.randomUUID(), text, attachments };
    // 没在跑时没有「等待注入」这回事，按普通提问直接起一轮，不留悬挂的插话；
    // 但要把气泡补上，否则用户看不到自己发出的这条，且 record 里也记成引导，回放才一致。
    if (!conv.running) {
      this.emitTurn(conv, { type: 'steer', state: 'queued', id: item.id, text, attachments: meta });
      this.emitTurn(conv, { type: 'steer', state: 'injected', id: item.id, text, attachments: meta });
      return this.turn({ ...req, steer: true, id: item.id });
    }
    conv.steering.push(item);
    this.emitTurn(conv, { type: 'steer', state: 'queued', id: item.id, text, attachments: meta });
    this.log && this.log.info('ai', 'ai steer queued', { sessionId, host: conv.meta ? conv.meta.host : '', chars: text.length, attachments: attachments.length });
    return { ok: true, id: item.id };
  }

  _dropSteering(conv, reason) {
    if (!conv.steering.length) return;
    for (const item of conv.steering) this.emitTurn(conv, { type: 'steer', state: 'dropped', id: item.id, reason });
    conv.steering = [];
  }

  /** 新建会话：当前对话早已落盘，这里只补写最后一轮，然后清空内存重新攒。 */
  archiveSession(req) {
    const conv = this._meta(req && req.sessionId, req && req.convId);
    if (conv.running || conv.compacting) throw aiError('AI_BUSY', '上一轮还没结束');
    // 每轮结束都会写盘，内容没变时不能再写一次：write 会把 updatedAt 刷成 now，
    // 刚离开的会话会挤到列表最前并冒出未读点。
    const archived = this._archive(conv, req && req.title, !conv.workspaceSaved);
    if (conv.record.length && !archived) throw aiError('AI_ARCHIVE_FAILED', 'AI conversation could not be saved');
    conv.titleAbort?.abort();
    conv.piContext = conv.savedContext = conv.legacyContext = null;
    conv.record = [];
    conv.recordId = '';
    conv.workspaceSaved = false;
    conv.title = '';
    conv.titleAuto = false;
    conv.context = null;
    conv.compressTurn = 0;
    conv.targetAssets = null;
    // 会话级偏好与任务计划随会话一起销毁：新会话按系统默认起步、不再带着上一场的待办，
    // 否则面板看着是新的，模型与权限仍是上一场选的那套
    this.overrides.delete(this._convSlot(conv.sessionId, conv.convKey));
    conv.todos = [];
    conv.workflows = [];
    conv.jobs = [];
    conv.steering = [];
    this.log && this.log.info('ai', 'ai conversation archived for new session', {
      sessionId: conv.sessionId, host: conv.meta ? conv.meta.host : '', recordId: archived ? archived.id : '',
    });
    return { ok: true, archived };
  }

  /**
   * 把展示记录写回同一个文件；空对话不落盘，写失败只记日志，不能打断对话。
   * touch=false 用于「只换了标题、内容没变」的写回（自动命名）：不能刷新 updatedAt，
   * 否则刚看完的会话会凭空跳到列表最前，还会冒出一个未读点。
   */
  _archive(conv, title, touch = true) {
    if (!this.sessions || !conv.meta || !conv.record.length || conv.invalidated) return null;
    if (conv.restoring) {
      conv.restoring.archive = { title, touch };
      return null;
    }
    try {
      // 写文件时既没有指定名也没有内存名，说明最终用的是 autoTitle 兜底：
      // 这条对话还没有「人工确认过」的名字，标记成可被 AI 自动命名。
      const fallbackTitle = !((typeof title === 'string' && title.trim()) || conv.title);
      const ov = this.isCurrentLibrary(conv)
        ? this.overrides.get(this._convSlot(conv.sessionId, conv.convKey)) || {} : {};
      const summary = this.sessions.write({
        id: conv.recordId || 'ais-' + crypto.randomUUID(),
        ...conv.meta,
        title: (typeof title === 'string' && title.trim().slice(0, TITLE_CHARS * 3)) || conv.title || autoTitle(conv.record),
        messages: conv.record,
        workflows: conv.workflows || [],
        jobs: conv.jobs || [],
        // 目标范围跟着会话走：加载这条会话时才能把引用的资产重新连回来
        targetAssets: Array.isArray(conv.targetAssets) ? conv.targetAssets : null,
        // 会话级审批/模型选择一起落盘：重启后打开这条会话仍是当时选的那套，而不是回到默认
        ...(ov.permission ? { permission: ov.permission } : {}),
        ...(ov.modelRef ? { modelRef: ov.modelRef } : {}),
        touch,
        // 上下文与展示记录一起写：只存记录的话，加载时反推出来的上下文会跟当时发给模型的不一致
        context: {
          window: conv.context ? conv.context.window : 0,
          used: conv.context ? conv.context.used : 0,
          pi: conv.piContext?.snapshot() ?? conv.savedContext,
          messages: conv.legacyContext ?? undefined,
        },
      }, conv.library?.dataDir);
      conv.recordId = summary.id;
      conv.title = summary.title;
      conv.workspaceSaved = true;
      // 只置 true 不置 false：后续归档带着内存里的兜底名再来，不能把它洗成「用户起的名」；
      // 改成 false 的入口只有三处——用户改名、AI 命名成功、载入已有记录。
      if (fallbackTitle) conv.titleAuto = true;
      return summary;
    } catch (e) {
      this.log && this.log.error('ai', 'ai session archive failed', { sessionId: conv.sessionId, code: e.code, message: e.message });
      return null;
    }
  }

  /**
   * 会话自动命名：首轮问答成功跑完（此时会话选用的模型已被验证可用）后，
   * 用同一个模型根据用户的提问生成一个短标题。整个动作是静默的——
   * 失败只记日志、保留首条提问的兜底名；生成期间被改名、切走或新建会话就放弃这份结果。
   */
  async _aiTitle(conv, model) {
    if (!conv.titleAuto || conv.titleAbort) return;
    const slot = this._convSlot(conv.sessionId, conv.convKey);
    const current = () => this.isCurrentLibrary(conv) && this.conversations.get(slot) === conv && !conv.restoring;
    if (!current()) return;
    // 标题只看用户问了什么：助手的回答是结论（还可能是错的结论），
    // 混进素材里标题就会变成对答案的断言（比如「报错与服务器无关」），而不是对问题的概括。
    const questions = [];
    for (const m of conv.record) {
      if (m.role === 'user' && m.text) questions.push(String(m.text).slice(0, 400));
      if (questions.length >= 6) break;
    }
    if (!questions.length) return;
    // 生成期间会话可能被改名/切走/重新开档：记下此刻的身份，回来时对不上就放弃
    const atRecordId = conv.recordId;
    const atTitle = conv.title;
    const abort = new AbortController();
    conv.titleAbort = abort;
    const en = this.store.getSettings().lang === 'en';
    try {
      const res = await completeOnce({
        ...model,
        messages: [
          {
            role: 'system',
            content: en
              ? 'You name a conversation. Read the user questions below and output one short title (at most 5 words) in English that summarizes what the user asked or wants to solve. Base the title on the questions themselves; do not adopt or restate any conclusions or answers. Output the title only: no quotes, no ending punctuation, no explanation.'
              : '根据下面用户提出的问题起一个简短的会话标题，不超过 12 个字，用简体中文。标题要概括用户想要解决的问题或询问的内容，只基于用户的问题本身，不要采纳、复述或断言任何回答的结论。只输出标题本身：不要引号、不要句号等结尾标点、不要任何解释或前缀。',
          },
          { role: 'user', content: questions.join('\n\n') },
        ],
        // 思考型模型会把额度先花在 reasoning 上，给足余量免得 content 为空
        maxTokens: 512,
        temperature: 0.2,
        signal: abort.signal,
      });
      const title = String(res.text || '').trim().split(/\r?\n/)[0]
        .replace(/^[\s"'「『【（(]+/, '')
        .replace(/[\s"'」』】）)。.,!?！？]+$/, '')
        .slice(0, TITLE_CHARS);
      if (!title) return;
      if (abort.signal.aborted || !current()) return;
      if (!conv.titleAuto || conv.title !== atTitle || conv.recordId !== atRecordId) return;
      conv.workspaceSaved = false;
      conv.title = title;
      conv.titleAuto = false;
      this._archive(conv, title, false);
      this.emitTurn(conv, { type: 'title', title, recordId: conv.recordId });
      this.log && this.log.info('ai', 'ai session title generated', { sessionId: conv.sessionId, host: conv.meta ? conv.meta.host : '', model: model.model, title });
    } catch (error) {
      if (!abort.signal.aborted) this.log?.warn('ai', 'ai session title generation failed, keep fallback title', { sessionId: conv.sessionId, code: error.code, message: error.message });
    } finally {
      if (conv.titleAbort === abort) conv.titleAbort = null;
      if (conv.sessionId === WORKSPACE_ID) this._trimWorkspaceHistory();
    }
  }

  async listSessions(req) {
    const conv = this._meta(req && req.sessionId, req && req.convId);
    const sessions = this.sessions ? await this.sessions.list(conv.meta.assetId, conv.meta.protocol) : [];
    if (!this.isCurrentLibrary(conv)) throw aiError('AI_CANCELED', 'Data library changed');
    const runningIds = [];
    const runningConvs = {};
    // 卡在审批或反问上的会话：侧栏不该继续显示「转圈」，那是等用户，不是机器在跑
    const waitingIds = [];
    if (req && req.sessionId === WORKSPACE_ID) {
      const prefix = WORKSPACE_ID + '|';
      for (const [slot, c] of this.conversations) {
        if (!c || !c.running || typeof slot !== 'string' || !slot.startsWith(prefix)) continue;
        const convKey = slot.slice(prefix.length);
        if (!convKey.startsWith('ws')) continue;
        // 归档槽位 ws:<id> 直接取 id；live 槽位取 conv 上记着的 recordId（多轮会话已落过盘）
        const rid = convKey.startsWith('ws:') ? convKey.slice(3) : (c.recordId || '');
        if (rid) runningIds.push(rid);
        runningConvs[convKey] = rid;
        if (rid && c.approvals && c.approvals.size) waitingIds.push(rid);
      }
    }
    return {
      ok: true,
      asset: conv.meta,
      current: conv.recordId || '',
      sessions,
      runningIds,
      runningConvs,
      waitingIds,
    };
  }

  renameSession(req) {
    const scope = this._recordScope(req);
    const conv = this.conversations.get(this._convSlot(req && req.sessionId, req?.sessionId === WORKSPACE_ID ? 'ws:' + req.id : req?.convId));
    const session = this.sessions.rename(scope.assetId, scope.protocol, req.id, req.title);
    // 改的正是当前这条记录时，内存里的名字必须跟着变，否则下一轮写文件会覆盖回旧名
    if (conv && req.id === conv.recordId) {
      conv.titleAbort?.abort();
      conv.title = session.title;
      conv.titleAuto = false;
    }
    return { ok: true, session };
  }

  removeSession(req) {
    const scope = this._recordScope(req);
    const workspace = req?.sessionId === WORKSPACE_ID;
    const slot = this._convSlot(req?.sessionId, workspace ? 'ws:' + req.id : req?.convId);
    const conv = this.conversations.get(slot);
    // 与归档同一条护栏：回合还在跑时删当前记录，晚到的 _archive 会把整份内容原样写回来，等于没删掉
    if (conv && conv.running) throw aiError('AI_BUSY', '上一轮还没结束');
    const draftIds = workspace ? attachmentIds(this.sessions.read(scope.assetId, scope.protocol, req.id)?.draftAttachmentIds) : [];
    this.sessions.remove(scope.assetId, scope.protocol, req.id);
    this.releaseDraftAttachments(draftIds, req.id);
    if (workspace) {
      conv?.titleAbort?.abort();
      this.deletedWorkspaceIds.add('ws:' + req.id);
      cancelSessionJobs(slot);
      this.conversations.delete(slot);
      this.overrides.delete(slot);
      return { ok: true };
    }
    const cleared = !!conv && req.id === conv.recordId;
    if (cleared) {
      conv.titleAbort?.abort();
      // 删掉的就是当前对话：内存里一并丢掉，不然下一轮会把它当成新会话再写一份
      conv.recordId = '';
      conv.title = '';
      conv.titleAuto = false;
      conv.record = [];
      conv.piContext = conv.savedContext = conv.legacyContext = null;
      conv.context = null;
      conv.compressTurn = 0;
    }
    return { ok: true, cleared };
  }

  /** 置顶/取消置顶：纯落盘标记，内存态不涉及。 */
  pinSession(req) {
    const scope = this._recordScope(req);
    const session = this.sessions.pin(scope.assetId, scope.protocol, req.id, !!(req && req.pinned));
    return { ok: true, session };
  }

  /**
   * 渲染端调整目标范围（点「+」选定、chips 上移除）立即落盘：移除动作只改内存的话，
   * 切走再切回会被记录里残留的旧清单还原回来，用户眼里就是「删掉的资产又回来了」。
   * 空清单 = 回到「全部资产」，记录里的 targetAssets 字段一并删除。
   */
  updateSessionTargets(req) {
    const conv = req?.sessionId === WORKSPACE_ID && /^ws:ais-/.test(req.convId || '')
      ? this._workspaceSession(req, true) : this._meta(req?.sessionId, req?.convId);
    const seen = new Set();
    const listed = (Array.isArray(req && req.targetAssets) ? req.targetAssets : [])
      .filter((t) => t && typeof t.assetId === 'string' && /^a-[a-zA-Z0-9-]{1,64}$/.test(t.assetId)
        && !seen.has(t.assetId) && (seen.add(t.assetId), true))
      .slice(0, TARGET_CAP)
      .map((t) => ({ assetId: t.assetId, assetName: typeof t.assetName === 'string' ? t.assetName.slice(0, 120) : '' }));
    if (conv.recordId) {
      this.sessions.setTargetAssets(conv.meta.assetId, conv.meta.protocol, conv.recordId, listed);
    }
    conv.targetAssets = listed.length ? listed : null;
    return { ok: true };
  }

  /**
   * 导出会话为 Markdown：按记录原文逐条转写，命令带状态与退出码、
   * 输出收进代码围栏。只读动作，不改任何状态；保存对话框由 IPC 层负责。
   */
  exportSession(req) {
    const scope = this._recordScope(req);
    const rec = this.sessions.read(scope.assetId, scope.protocol, req.id);
    if (!rec) throw aiError('AI_SESSION_GONE', '会话记录不存在');
    const en = this.store.getSettings().lang === 'en';
    return { title: rec.title, markdown: exportMarkdown(rec, en) };
  }

  /**
   * 载入历史记录：既给面板回放，也把模型上下文恢复成当时那一份，
   * 这样用户接着提问就是在延续这条会话，而不是从空白重新开始。
   * 载入前无条件把内存里的对话写回文件，避免切走时丢掉刚产生的几轮。
   */
  openSession(req, loadedRecord) {
    if (req?.sessionId === WORKSPACE_ID && /^ws:ais-/.test(req.convId || '') && req.convId !== 'ws:' + req.id) {
      throw aiError('AI_REQUEST', 'workspace conversation does not match record');
    }
    const conv = this._meta(req && req.sessionId, req && req.convId);
    if (conv.running) throw aiError('AI_BUSY', '上一轮还没结束');
    if ([...this.retiring].some((closing) => this.isCurrentLibrary(closing) && closing.recordId === req.id
      && closing.meta?.assetId === conv.meta?.assetId && closing.meta?.protocol === conv.meta?.protocol)) {
      throw aiError('AI_BUSY', 'the previous turn is still being saved');
    }
    // 只归档还没落过盘的进行中对话（_archive 内部对空记录自会跳过）。
    // 已落盘的记录每轮结束都会写盘，这里不能再归一次：write 会把 updatedAt
    // 刷成 now，被切走的会话凭空跳到列表最前，把刚选中的会话顶到下面。
    if (!conv.recordId) this._archive(conv, conv.title);
    const rec = loadedRecord ?? this.sessions.read(conv.meta.assetId, conv.meta.protocol, req.id);
    if (!rec) throw aiError('AI_SESSION_GONE', '会话记录不存在');
    conv.titleAbort?.abort();
    this._ensureUserMeta(rec.messages);
    conv.record = rec.messages.slice();
    conv.draft = rec.draft || '';
    conv.draftAttachmentIds = attachmentIds(rec.draftAttachmentIds);
    conv.recordId = rec.id;
    conv.title = rec.title;
    // 引用的目标资产一并恢复：后续归档继续带着写，面板加载后据此重连
    conv.targetAssets = Array.isArray(rec.targetAssets) ? rec.targetAssets : null;
    // 载入的是已有记录：标题以落盘的那份为准，不再触发自动命名
    conv.titleAuto = false;
    conv.piContext = null;
    conv.savedContext = rec.context?.pi ?? null;
    conv.legacyContext = conv.savedContext ? null : this._legacyContext(rec);
    conv.workflows = Array.isArray(rec.workflows) ? rec.workflows : [];
    conv.jobs = Array.isArray(rec.jobs) ? rec.jobs : [];
    conv.todos = conv.record.findLast((entry) => entry.role === 'todo')?.todos || [];
    conv.compressTurn = 0;
    const win = Number(rec.context && rec.context.window) || 0;
    const used = Number(rec.context && rec.context.used) || 0;
    conv.context = win ? { window: win, used, pct: Math.min(100, Math.round((used / win) * 100)), parts: null, reserve: 0 } : null;
    this.log && this.log.info('ai', 'ai session loaded', { sessionId: conv.sessionId, recordId: rec.id, messages: conv.record.length, contextEntries: conv.savedContext?.length ?? conv.legacyContext?.length ?? 0 });
    // 会话级覆盖一并恢复并交出：落盘里记着的审批级别与模型选择在重启后继续生效，
    // 记录里没有覆盖时清掉该槽位的旧值，避免切到这条会话还带着上一条的偏好
    const slot = this._convSlot(conv.sessionId, conv.convKey);
    const ov = {};
    if (PERMISSIONS.includes(rec.permission)) ov.permission = rec.permission;
    const modelRef = this._normalizeRef(rec.modelRef);
    if (modelRef) ov.modelRef = modelRef;
    if (conv.sessionId === WORKSPACE_ID && /^ws:ais-/.test(conv.convKey)) {
      const defaults = this._workspaceDefaults();
      ov.permissionRules = Array.isArray(rec.permissionRules) ? rec.permissionRules : [];
      if (!Array.isArray(rec.permissionRules) || !ov.permission || (!ov.modelRef && defaults.modelRef)) {
        ov.permission ||= defaults.permission;
        ov.modelRef ||= defaults.modelRef;
        this.sessions.setOverrides(conv.meta.assetId, conv.meta.protocol, rec.id, ov);
      }
    }
    if (ov.permission || ov.modelRef || Array.isArray(ov.permissionRules)) this.overrides.set(slot, ov);
    else this.overrides.delete(slot);
    conv.workspaceSaved = true;
    const { context: _context, ...session } = rec;
    return { ok: true, session, permissionOverride: ov.permission || '', modelOverride: ov.modelRef || null };
  }

  _legacyContext(rec) {
    const saved = rec.context?.messages;
    const messages = saved?.length ? saved : this._restoreMessages(rec.messages);
    return archiveToolMessages(messages.map((message) => message.role === 'tool'
      ? { ...message, content: redactToolOutput(message.content) } : message));
  }

  /** 展示记录 → OpenAI 消息序列；命令卡片还原成 assistant.tool_calls + tool 回包成对出现。 */
  _restoreMessages(record) {
    const out = [];
    let seq = 0;
    for (const item of record) {
      if (item.role === 'user') {
        const names = (item.attachments || []).map((a) => a.name);
        const head = item.text || '';
        out.push({ role: 'user', content: names.length ? (head ? head + '\n' : '') + '附件：' + names.join('、') : head });
      }
      else if (item.role === 'ai') out.push({ role: 'assistant', content: item.text });
      // 思考全文与整轮统计只服务于界面回放，重新塞给模型只会污染上下文
      else if (item.role === 'think' || item.role === 'turn' || item.role === 'todo') continue;
      else if (item.role === 'choice') {
        seq += 1;
        const callId = 'restored-' + seq;
        out.push({
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: callId,
            type: 'function',
            function: { name: 'ask_user', arguments: JSON.stringify({ question: item.question, options: item.options }) },
          }],
        });
        out.push({ role: 'tool', tool_call_id: callId, content: item.choice ? '用户选择：' + item.choice : '用户没有做出选择。' });
      } else if (item.role === 'step') {
        seq += 1;
        const callId = 'restored-' + seq;
        // 老记录没存工具参数，只能按展示行重建：文件工具回填路径，搜索回填查询词，正文确实拿不回来
        const args = item.name === 'read_terminal_screen' ? {}
          : item.name === 'web_search' ? { query: item.command || '' }
            : item.name === 'fetch_url' ? { url: item.command || '' }
              : item.name === 'read_file' || item.name === 'write_file' || item.name === 'edit_file' ? { file_path: item.command || '' }
                : { command: item.command };
        out.push({
          role: 'assistant',
          content: null,
          tool_calls: [{ id: callId, type: 'function', function: { name: item.name, arguments: JSON.stringify(args) } }],
        });
        out.push({ role: 'tool', tool_call_id: callId, content: item.output || '(no output)' });
      }
    }
    return out;
  }

  /** 审批级别只影响这一条会话，设置里的默认值不动；没覆盖过的会话跟随设置。 */
  setPermission(req) {
    const sessionId = req && req.sessionId;
    const value = req && req.permission;
    if (!PERMISSIONS.includes(value)) throw aiError('AI_REQUEST', 'invalid permission');
    if (sessionId === WORKSPACE_ID) this._workspaceSession(req, true);
    const conv = this.conversations.get(this._convSlot(sessionId, req && req.convId));
    if (conv?.restoring) throw aiError('AI_RESTORE_IN_PROGRESS', 'AI conversation is being restored');
    const ov = this._override(sessionId, req && req.convId);
    this._persistOverride(sessionId, req && req.convId, { permission: value });
    ov.permission = value;
    if (conv?.turnSettings) conv.turnSettings.permission = value;
    if (value === 'full' && conv && !conv.abort?.signal.aborted) {
      for (const [requestId, pending] of conv.approvals) {
        if (pending.recheck?.().effect !== 'allow') continue;
        conv.approvals.delete(requestId);
        pending.resolve({ effect: 'allow' });
        this.emitTurn(conv, { type: 'approval-resolved', requestId, decision: 'allow' });
      }
    }
    this.log && this.log.info('ai', 'ai permission changed', { sessionId, permission: value });
    return { ok: true };
  }

  /** 会话级模型选择：选完立刻记进槽位，还没提问就切走也不会被重置回默认模型。 */
  setModel(req) {
    const ref = this._normalizeRef(req && req.modelRef);
    if (!ref) throw aiError('AI_REQUEST', 'invalid model ref');
    if (req.sessionId === WORKSPACE_ID) this._workspaceSession(req, true);
    this._persistOverride(req && req.sessionId, req && req.convId, { modelRef: ref });
    this._override(req && req.sessionId, req && req.convId).modelRef = ref;
    this.log && this.log.info('ai', 'ai model changed', { sessionId: req && req.sessionId, model: ref.modelId });
    return { ok: true };
  }

  /** 已落盘的会话立刻把覆盖项写进记录文件；还没归档的新对话留待首轮 _archive 一并落盘。 */
  _persistOverride(sessionId, convKey, patch) {
    const conv = this.conversations.get(this._convSlot(sessionId, convKey));
    if (!conv || !conv.recordId || !conv.meta || !this.sessions || !this.sessions.setOverrides) return;
    try {
      this.sessions.setOverrides(conv.meta.assetId, conv.meta.protocol, conv.recordId, patch);
    } catch (e) {
      this.log && this.log.warn('ai', 'ai session override persist failed', {
        sessionId, recordId: conv.recordId, code: e.code, message: e.message,
      });
      if (sessionId === WORKSPACE_ID) throw e;
    }
  }

  /** 覆盖项按槽位存：工作台多条会话共用伪 sessionId，只按 sessionId 存会让模型/权限互相串。 */
  _override(sessionId, convKey) {
    const slot = this._convSlot(sessionId, convKey);
    let ov = this.overrides.get(slot);
    if (!ov) {
      ov = {};
      this.overrides.set(slot, ov);
    }
    return ov;
  }

  /** 面板递来的「服务/模型」引用：只接受两个非空字符串，长度假设与 aiSettings 的 normalize 一致。 */
  _normalizeRef(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const serviceId = typeof raw.serviceId === 'string' ? raw.serviceId.trim().slice(0, 64) : '';
    const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim().slice(0, 120) : '';
    return serviceId && modelId ? { serviceId, modelId } : null;
  }

  /**
   * 从一条用户消息处回退：这条之后的所有展示记录（回答、思考、命令、产物）与模型上下文一起丢掉，
   * 再由渲染端用改后的文字重新发起一轮；新提问落盘时会话文件同步更新。
   * 插话也是用户消息，同样按 id 回退——改完的插话就是一条新的普通提问。
   */
  async rewrite(req) {
    const sessionId = req && req.sessionId;
    const conv = this._meta(sessionId, req && req.convId);
    if (conv.running) throw aiError('AI_BUSY', '上一轮还没结束');
    const id = req && req.id;
    const ordinal = Number.isInteger(req && req.ordinal) ? req.ordinal : -1;
    this._ensureUserMeta(conv.record);
    // 序号兜底只数正式提问（老气泡没有 id 时用）；插话自带 id，只走 id 匹配那条路
    const users = conv.record.map((m, i) => (m.role === 'user' && !m.steer ? i : -1)).filter((i) => i >= 0);
    let at = USER_ID_RE.test(id || '') ? conv.record.findIndex((m) => m.role === 'user' && m.id === id) : -1;
    let via = 'id';
    // 老消息由旧版本发出时，气泡 id 没进过主进程记录；按「第几条提问」兜底，避免编辑一律失败
    if (at < 0 && ordinal >= 0 && ordinal < users.length) {
      at = users[ordinal];
      via = 'ordinal';
    }
    // 编辑的是本轮最后一问、且它还没落进 record（发送失败的孤儿气泡）：没有可回退的内容，直接放行
    if (at < 0 && ordinal >= 0 && ordinal >= users.length) {
      this.log && this.log.warn('ai', 'ai conversation rewrite skipped: message not recorded', {
        sessionId, host: conv.meta ? conv.meta.host : '', ordinal, users: users.length, requested: id,
      });
      this.emitTurn(conv, { type: 'rewritten', id, ordinal });
      return { ok: true };
    }
    if (at < 0) {
      this.log && this.log.warn('ai', 'ai conversation rewrite missed', {
        sessionId, host: conv.meta ? conv.meta.host : '', ordinal, users: users.length, requested: id,
      });
      throw aiError('AI_REQUEST', 'message not found');
    }
    if (via === 'ordinal') {
      this.log && this.log.warn('ai', 'ai conversation rewrite matched by ordinal', {
        sessionId, ordinal, requested: id, matched: conv.record[at] && conv.record[at].id,
      });
    }
    const userId = conv.record[at].id;
    if (conv.savedContext && !conv.piContext) {
      conv.running = true;
      try {
        await this._openContext(conv);
      } finally {
        conv.running = false;
        this.retiring.delete(conv);
      }
    }
    if (!this.isCurrentLibrary(conv) || this.conversations.get(this._convSlot(conv.sessionId, conv.convKey)) !== conv) {
      throw aiError('AI_CANCELED', 'Conversation changed');
    }
    conv.workspaceSaved = false;
    conv.record.length = at;
    if (!conv.piContext?.rewind(userId)) {
      conv.piContext = conv.savedContext = null;
      conv.legacyContext = this._legacyContext({ messages: conv.record });
    }
    conv.context = null;
    conv.compressTurn = 0;
    // 落盘留给随后的 turn()：新提问没发出去时不能先把文件里的旧对话抹掉
    this.emitTurn(conv, { type: 'rewritten', id, ordinal });
    this.log && this.log.info('ai', 'ai conversation rewritten', {
      sessionId, host: conv.meta ? conv.meta.host : '', recordId: conv.recordId, kept: at,
    });
    return { ok: true };
  }

  /**
   * 面板打开、载入历史或切换模型时读一次：展示记录给回放，水位给圆环。
   * 窗口按这次请求里的模型现算，所以刚换模型、还没提问，分母就已经是新模型的。
   */
  history(req) {
    const sessionId = req && req.sessionId;
    const contextOnly = req?.contextOnly === true;
    const workspaceHistory = sessionId === WORKSPACE_ID && !contextOnly
      && (req.open || (req.open === false && WORKSPACE_RECORD_KEY.test(req.convId || '')));
    const conv = workspaceHistory ? this._workspaceSession(req, false, !req.open)
      : this.conversations.get(this._convSlot(sessionId, req && req.convId));
    if (workspaceHistory) {
      this.workspaceViewKey = req.convId;
      if (conv) conv.workspaceHistorySeq = ++this.workspaceHistorySeq;
      this._trimWorkspaceHistory();
    }
    const ov = this.overrides.get(this._convSlot(sessionId, req && req.convId)) || {};
    const ref = this._normalizeRef(req && req.modelRef) || ov.modelRef || this.settings().defaultRef;
    let window = 0;
    try {
      window = resolveModel((this.store.getSettings() || {}).ai, ref).contextTokens;
    } catch (_) { /* 还没配好服务就没有窗口可报，圆环不显示 */ }
    const ctx = conv && conv.context;
    const used = ctx ? ctx.used : 0;
    const context = window
      ? { window, used, pct: Math.min(100, Math.round((used / window) * 100)), parts: ctx ? ctx.parts : null, reserve: ctx ? ctx.reserve : 0 }
      : null;
    if (contextOnly) return { ok: true, context };
    if (conv) this._ensureUserMeta(conv.record);
    const draft = sessionId === WORKSPACE_ID ? conv : null;
    return {
      ok: true,
      eventSeq: this.eventSeq,
      running: !!(conv && conv.running),
      compacting: !!conv?.compacting,
      turnId: conv ? (conv.turnId || '') : '',
      permissionOverride: ov.permission || '',
      modelOverride: ov.modelRef || null,
      title: conv ? conv.title : '',
      recordId: conv ? conv.recordId : '',
      draft: draft?.draft || '',
      draftAttachments: draft?.draftAttachmentIds?.length ? draftAttachments(draft.draftAttachmentIds, this.store.dataDir()) : [],
      record: conv ? conv.record : [],
      // 进行中轮次的实时节点快照：record 只含已完成的轮次，切回时用它补上当前正在流式的这一轮
      liveNodes: conv && Array.isArray(conv.liveNodes) ? conv.liveNodes : [],
      // 槽位里记着的目标范围一并交出：切回还在跑的限定会话走的是 loadHistory
      // （applySession 不执行），面板据此把范围条还原成这条会话自己的限定
      targetAssets: conv && Array.isArray(conv.targetAssets) ? conv.targetAssets : null,
      // 还在等人的审批/反问：结论要等用户点完才写进 record，所以必须单独交出，
      // 否则重建面板后卡片消失，而这一轮仍然 running 把输入框锁死。
      pending: conv
        ? [...conv.approvals.entries()].map(([requestId, p]) => ({ requestId, kind: p.kind, askedAt: p.askedAt, ...p.info }))
        : [],
      steering: conv ? conv.steering.map((s) => ({
        id: s.id, text: s.text, attachments: (s.attachments || []).map(attachmentMeta),
      })) : [],
      context,
    };
  }

  approve(payload) {
    const conv = this.conversations.get(this._convSlot(payload && payload.sessionId, payload && payload.convId));
    const pending = conv && conv.approvals.get(payload.requestId);
    if (!pending || conv.abort?.signal.aborted || !this.isCurrentLibrary(conv)) return { ok: false, reason: 'stale' };
    if (conv.restoring) throw aiError('AI_RESTORE_IN_PROGRESS', 'AI conversation is being restored');
    if (pending.kind === 'approval' && !['allow', 'always', 'deny'].includes(payload.decision)) {
      throw aiError('AI_REQUEST', 'invalid approval decision');
    }
    conv.approvals.delete(payload.requestId);
    const host = conv.meta ? conv.meta.host : '';
    if (pending.kind === 'choice') {
      const wanted = typeof payload.choice === 'string' ? payload.choice.trim().slice(0, 200) : '';
      // 点选仍按本次提问的选项白名单；只有卡片里「其他」那条自由文本才允许任意内容，
      // 因为它本来就是用户自己组织的回答，会话执行期间下面的输入框是锁着的。
      const choice = ((pending.info.options || []).includes(wanted) || payload.freeform === true) ? wanted : '';
      pending.resolve(choice);
      this.emitTurn(conv, { type: 'ask-resolved', requestId: payload.requestId, choice });
      this.log && this.log.info('ai', 'ai choice answered', { sessionId: conv.sessionId, host, choice: choice || '(none)' });
      return { ok: true, choice };
    }
    const wanted = payload && payload.decision;
    const allow = wanted === 'allow' || wanted === 'always';
    // 用户在卡片里改了命令：只接受允许时的修改，改后的命令就是真正执行的那一条
    const corrected = allow && typeof payload.command === 'string' ? payload.command.trim().slice(0, 4000) : '';
    this.log && this.log.info('ai', 'ai approval answered', {
      sessionId: conv.sessionId, host, decision: allow ? 'allow' : 'deny', always: wanted === 'always',
      command: commandBrief(corrected || (pending.info && pending.info.command)),
      edited: !!corrected && corrected !== (pending.info && pending.info.command),
    });
    // 记录侧要知道这是「始终允许」：工具只认 allow/deny，历史记录靠这个标记还原文案
    pending.remember = wanted === 'always';
    pending.resolve({ effect: allow ? 'allow' : 'deny', ...(corrected ? { command: corrected } : {}) });
    this.emitTurn(conv, {
      type: 'approval-resolved', requestId: payload.requestId, decision: pending.remember ? 'always' : allow ? 'allow' : 'deny',
      ...(corrected ? { command: redactToolOutput(corrected) } : {}),
    });
    // 「始终允许」：本次照常放行，再把工具建议的模式沉淀成规则；规则写不进去不影响本次执行
    if (wanted === 'always') this._rememberRules(pending.info && pending.info.save, conv);
    return { ok: true, decision: allow ? 'allow' : 'deny' };
  }

  /**
   * 「始终允许」落盘：规则存 settings.ai.permissionRules，与其它设置共用同一个加密 JSON 库，
   * 备份与换机搬迁会一并带走。写入前读原始 ai 对象再合并，不能拿 normalize 后的快照回写，
   * 否则未来新增字段会被悄悄丢掉。
   */
  async _rememberRules(rules, conv) {
    const list = Array.isArray(rules) ? rules : [];
    if (!list.length) return;
    try {
      if (conv?.sessionId === WORKSPACE_ID) {
        if (!this.isCurrentLibrary(conv)) return;
        const ov = this._override(conv.sessionId, conv.convKey);
        const permissionRules = appendRules(ov.permissionRules, list);
        this._persistOverride(conv.sessionId, conv.convKey, { permissionRules });
        ov.permissionRules = permissionRules;
        if (conv.turnSettings) conv.turnSettings.permissionRules = permissionRules;
        this.log && this.log.info('ai', 'ai workspace permission rules saved', { recordId: conv.recordId, total: permissionRules.length });
        return;
      }
      if (!this.store || typeof this.store.updateSettings !== 'function') return;
      const saved = await this.store.updateSettings((settings) => {
        const ai = settings.ai || {};
        return { ai: { ...ai, permissionRules: appendRules(ai.permissionRules, list) } };
      }, conv?.library || this.store.library);
      if (!saved) {
        this.log?.info('ai', 'ai permission rules skipped after library switch', { added: list.length });
        return;
      }
      this.log?.info('ai', 'ai permission rules saved', { added: list.length, total: saved.ai.permissionRules.length });
    } catch (error) {
      this.log && this.log.warn('ai', 'ai permission rules save failed', { message: error.message });
    }
  }

  screenReply(payload) {
    const id = payload && payload.requestId;
    const pending = id && this.pendingScreens.get(id);
    if (!pending) return { ok: false };
    // 回包必须来自发起取屏的那条会话：ownSsh 只证明发送方拥有 payload 里的会话，
    // 单看全局 requestId 是挡不住「A 会话的面板替 B 会话作答」的。
    if (pending.sessionId !== payload.sessionId) return { ok: false };
    pending.finish(typeof payload.text === 'string' ? payload.text : '');
    return { ok: true };
  }

  /**
   * 命令审批：没有超时。用户可能走开，这一轮就一直等在卡片上，只有他点了允许/拒绝
   * （或整轮被停止、会话结束）才继续；等待期间这条会话是 running，不会重复起新一轮。
   */
  async _requestApproval(conv, info) {
    // batch 是同一批工具调用的共享标记：前一张卡被拒绝后，后面排队的调用直接按未执行收场
    const { batch, recheck, ...payload } = info;
    const signal = conv.abort?.signal;
    const run = () => {
      if (batch?.halted || !conv.running || signal?.aborted || !this.isCurrentLibrary(conv)) {
        return Promise.resolve({ effect: 'canceled' });
      }
      if (conv.restoring) return Promise.resolve({ effect: 'ended' });
      const current = recheck?.().effect;
      if (current === 'allow' || current === 'deny') {
        if (current === 'deny' && batch) batch.halted = true;
        return Promise.resolve({ effect: current === 'allow' ? 'allow' : 'rule-deny' });
      }
      const requestId = 'ap-' + crypto.randomUUID();
      const askedAt = Date.now();
      // remember 由 approve() 在「始终允许」时置位：工具侧只认 allow/deny，但落盘要能还原成「已允许并记住」
      const pending = { kind: 'approval', resolve: null, info: payload, askedAt, remember: false, recheck };
      return new Promise((resolve) => {
        pending.resolve = resolve;
        // 必须先登记再广播：渲染端可能在同一帧就把答复送回来。登记的 info 供 history() 重建卡片，
        // 否则面板换了宿主（拆分/合并、重连、重开面板）就看不见还在等的审批，这一轮只能被停止。
        conv.approvals.set(requestId, pending);
        this.emitTurn(conv, { type: 'approval', requestId, askedAt, ...payload });
      }).then((answer) => {
        const effect = answer && answer.effect ? answer.effect : 'deny';
        if (effect !== 'allow' && batch) batch.halted = true;
        const corrected = answer && typeof answer.command === 'string' ? answer.command.trim().slice(0, 4000) : '';
        const edited = !!corrected && corrected !== payload.command;
        this._record(conv, {
          role: 'approval',
          ...payload,
          command: redactToolOutput(corrected || payload.command),
          decision: pending.remember ? 'always'
            : effect === 'allow' ? 'allow'
              : effect === 'canceled' ? 'canceled'
                : effect === 'ended' ? 'ended' : 'deny',
          ...(edited ? { edited: true } : {}),
        });
        if (edited) {
          this.log && this.log.info('ai', 'ai approval command edited', {
            sessionId: conv.sessionId, host: conv.meta ? conv.meta.host : '', chars: corrected.length,
          });
        }
        return { effect, ...(corrected ? { command: corrected } : {}) };
      });
    };
    // 串行：并行批里的多个审批按调用顺序逐张展示，避免同时弹出一排卡片
    const prev = conv.approvalLock || Promise.resolve();
    const next = prev.then(run, run);
    conv.approvalLock = next.catch(() => {});
    return next;
  }

  /**
   * 模型反问（ask_user）：与审批同样一直等，不选就什么都不发；
   * 只有整轮被停止或会话结束时才按「用户没选」收场，不能像审批那样当成拒绝。
   */
  async _requestChoice(conv, info) {
    if (!conv.running || conv.abort?.signal.aborted || conv.restoring || !this.isCurrentLibrary(conv)) return '';
    const requestId = 'ch-' + crypto.randomUUID();
    const askedAt = Date.now();
    const picked = await new Promise((resolve) => {
      conv.approvals.set(requestId, { kind: 'choice', resolve, info, askedAt });
      this.emitTurn(conv, { type: 'ask', requestId, askedAt, ...info });
    });
    this._record(conv, { role: 'choice', ...info, choice: picked, state: picked ? 'picked' : 'skipped' });
    return picked;
  }

  _rejectApprovals(conv, reason) {
    if (!conv.approvals.size) return;
    this.log && this.log.info('ai', 'ai approval dropped', {
      sessionId: conv.sessionId, host: conv.meta ? conv.meta.host : '', reason, waiting: conv.approvals.size,
    });
    for (const [id, pending] of conv.approvals) {
      conv.approvals.delete(id);
      if (pending.kind === 'choice') {
        pending.resolve('');
        this.emitTurn(conv, { type: 'ask-resolved', requestId: id, choice: '', reason });
        continue;
      }
      // 落盘要能区分「用户点了拒绝」与「整轮被停止/会话结束」，工具侧仍只认 allow/deny
      pending.resolve({ effect: reason === 'canceled' ? 'canceled' : 'ended' });
      this.emitTurn(conv, { type: 'approval-resolved', requestId: id, decision: 'deny', reason });
    }
  }

  /** 计划更新：更新内存、落展示记录并广播，返回给模型的一句确认。 */
  _setTodos(conv, todos) {
    conv.todos = Array.isArray(todos) ? todos.slice(0, 12) : [];
    this._record(conv, { role: 'todo', todos: conv.todos });
    this.emitTurn(conv, { type: 'todo', todos: conv.todos });
    if (!conv.todos.length) return '计划已清空。';
    const done = conv.todos.filter((t) => t.status === 'completed').length;
    return '计划已更新：共 ' + conv.todos.length + ' 步，已完成 ' + done + ' 步。';
  }

  _requestScreen(sessionId, signal) {
    if (signal?.aborted) return Promise.resolve('');
    const requestId = 'sc-' + crypto.randomUUID();
    return new Promise((resolve) => {
      const finish = (text) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        this.pendingScreens.delete(requestId);
        resolve(text);
      };
      const cancel = () => finish('');
      const timer = setTimeout(cancel, SCREEN_TIMEOUT_MS);
      this.pendingScreens.set(requestId, { sessionId, finish });
      signal?.addEventListener('abort', cancel, { once: true });
      this.emit(sessionId, { type: 'screen-request', requestId });
    });
  }

  /**
   * 工作台的资产清单（list_assets 工具数据源）：返回已开启 AI 控制的资产（含未配 SSH 的），
   * 每台带名称与 SSH 可达状态。可达性取自两处现成的真实状态，不做同步探测——
   * SSH 会话管理器里的活连接（AI 后台通道与终端页签共用）视为可达；首页监控的
   * 逐资产探测结果次之；两者都没有的标 unknown，执行时不可达会被主进程跳过。
   */
  /**
   * 默认「全部资产」范围的提示词段：范围=开启 AI 控制的 SSH 资产，hosts 只是通道就绪的
   * 那部分。必须把「未就绪的机器也在范围内」讲清楚，否则模型会把范围误解成用户手动
   * 收窄的子集，拒绝谈论连不上（未就绪）的机器。
   */
  _scopeAllText(en, readyHosts) {
    const all = this._sshAssetList().filter((r) => r.ssh);
    const readySet = new Set(readyHosts);
    const notReady = all.filter((r) => !readySet.has(r.host) && !readySet.has(r.name));
    const notReadyNames = notReady.slice(0, 20).map((r) => r.name).join(en ? ', ' : '、');
    return en
      ? 'Execution scope: all SSH assets with AI control enabled (' + all.length + ' total). Only ' + readyHosts.length
        + ' of them have a ready SSH channel right now (' + readyHosts.join(', ') + '); run_command and file tools can only reach those. The rest'
        + (notReadyNames ? ' (' + notReadyNames + ')' : '')
        + ' are still IN scope — their channel just failed or has not been probed. Never claim they are "out of scope"; when the user asks about them, say the channel is not ready (retry happens on the next message) or suggest checking network/SSH config.'
      : '当前执行范围：已开启 AI 控制的全部 SSH 资产（共 ' + all.length + ' 台）。其中只有 ' + readyHosts.length
        + ' 台的后台 SSH 通道已就绪（' + readyHosts.join('、') + '），run_command 与文件工具只能直接作用于这几台；'
        + '其余' + (notReadyNames ? '（' + notReadyNames + '）' : '')
        + '同样在范围内，只是通道尚未建立（连接失败或未探测）。绝不要说它们「不在执行范围」——用户问到时应如实说明通道未就绪（下次发消息会自动重试连接），或建议检查网络与 SSH 配置。';
  }

  _sshAssetList(allowedIds, targets = []) {
    const rows = [];
    try {
      const allowed = allowedIds && allowedIds instanceof Set ? allowedIds : null;
      const mon = new Map();
      if (this.homeMonitor && typeof this.homeMonitor.states === 'function') {
        for (const s of this.homeMonitor.states()) mon.set(s.assetId, s.status);
      }
      const live = new Set();
      const degraded = new Set();
      const activeTargets = new Map(targets.filter((h) => h.target?.assetId).map((h) => [h.target.assetId, h.target]));
      if (this.ssh && this.ssh.sessions && typeof this.ssh.sessions.forEach === 'function') {
        for (const rec of this.ssh.sessions.values()) {
          if (rec?.ready && rec.assetId) {
            if (channelDegraded(rec.client)) degraded.add(rec.assetId);
            else live.add(rec.assetId);
          }
        }
      }
      for (const g of (this.store.getGroups ? this.store.getGroups() : [])) {
        for (const n of (g && g.nodes) || []) {
          // g.nodes 下全部是资产（分组是树上的一层，不在这份列表里）；落盘节点没有 kind 字段，
          // 「kind === 'asset'」只是渲染端视图树的概念，拿它过滤会把整份清单筛成空
          if (!n || !n.id) continue;
          if (n.aiAccess !== 'allow') continue;
          // 会话已限定目标时，清单只给这批资产：AI 查到的和能操作的是同一批，不允许跨界
          if (allowed && !allowed.has(String(n.id))) continue;
          const hasSsh = !!(n.methods && n.methods.ssh);
          let sshState = 'none';
          if (hasSsh) {
            if (activeTargets.has(n.id)) sshState = channelDegraded(activeTargets.get(n.id).client) ? 'failed' : 'ready';
            else if (live.has(n.id)) sshState = 'ready';
            else if (degraded.has(n.id)) sshState = 'failed';
            else if (mon.get(n.id) === 'ok') sshState = 'ready';
            else if (mon.get(n.id) === 'connecting') sshState = 'connecting';
            else if (mon.get(n.id) === 'fail') sshState = 'failed';
            else sshState = 'unknown';
          }
          rows.push({
            id: String(n.id || ''),
            name: String(n.name || n.host || ''),
            host: String(n.host || ''),
            port: hasSsh ? (Number(n.methods.ssh.port) || 22) : undefined,
            ssh: hasSsh,
            sshState,
          });
        }
      }
    } catch (e) {
      this.log && this.log.warn('ai', 'ai list_assets failed', { code: e.code, message: e.message });
    }
    return rows;
  }

  /**
   * 这一轮真正发给模型的输出上限：优先用降载学到的档位（用户显式配高了也在这里被压回
   * 实测可行值，避免每轮都先吃一次 400），其次用模型上显式配置的输出上限，
   * 两者都没有才按窗口推一个。显式值用户自己负责，不再代做 8192 封顶。
   */
  _outputCap(conv, model) {
    const learned = conv.outputCaps[outputCapKey(model)];
    if (Number.isFinite(learned) && learned > 0) return learned;
    if (Number.isFinite(model.outputTokens) && model.outputTokens > 0) return model.outputTokens;
    return Math.max(OUTPUT_MIN, Math.min(OUTPUT_MAX, Math.round(model.contextTokens * OUTPUT_RATIO)));
  }

  /** 被拒就砍一半再来一次，砍到下限还拒绝就不再试（返回 0，由调用方把原始错误抛出去）。 */
  _stepDown(conv, model, error, cap) {
    const status = Number(error && error.status);
    const message = String((error && error.message) || '');
    if ((status !== 400 && status !== 422) || !OUTPUT_REJECT.test(message)) return 0;
    // 输入本身就超窗口时砍输出救不回来，别把同一句话的 400 再问五遍
    if ((INPUT_OVERFLOW.test(message) || CONTEXT_TOTAL_OVERFLOW.test(message)) && !/max[_ ]?tokens|output/i.test(message)) return 0;
    if (cap <= OUTPUT_FLOOR) return 0;
    const next = Math.max(OUTPUT_FLOOR, Math.floor(cap / 2));
    conv.outputCaps[outputCapKey(model)] = next;
    return next;
  }

  async _openContext(conv, model) {
    if (!conv.piContext) {
      conv.piContext = await AiContext.open(conv.savedContext, conv.legacyContext, model);
      conv.savedContext = conv.legacyContext = null;
    }
    return conv.piContext;
  }

  emitContext(conv, state) {
    conv.context = { window: state.window, used: state.used, pct: state.pct, parts: state.parts, reserve: state.reserve };
    this.emitTurn(conv, { type: 'context', ...conv.context });
  }

  async _requestContext(conv, scope, overflow = false) {
    const context = conv.piContext;
    let state = context.window(scope, true);
    let compacted = false;
    if (scope.settings.compaction.enabled && conv.compressTurn !== conv.turnSeq
      && (overflow || state.shouldCompact)) {
      conv.compressTurn = conv.turnSeq;
      compacted = await this._compressContext(conv, scope);
      if (compacted) state = context.window(scope, true);
    }
    const availableOutput = state.window - state.used;
    if (state.overflow && availableOutput >= OUTPUT_FLOOR) {
      this.log?.info('ai', 'ai output reduced to fit context', { sessionId: conv.sessionId, from: scope.maxTokens, to: availableOutput });
      scope.maxTokens = availableOutput;
      state.reserve = availableOutput;
      state.overflow = false;
    }
    if (state.omitted) this.log?.info('ai', 'pi request context window reduced', { sessionId: conv.sessionId, omitted: state.omitted });
    this.emitContext(conv, state);
    if (compacted) this._archive(conv, conv.title);
    return { ...state, compacted };
  }

  async _compressContext(conv, { model, settings, manual = false }) {
    try {
      const result = await conv.piContext.compact(model, settings.compaction, conv.abort.signal, { protectUser: !manual });
      if (!result || conv.abort.signal.aborted || !this.isCurrentLibrary(conv)) return false;
      this._record(conv, { role: 'compress', ...result });
      this.emitTurn(conv, { type: 'compress', ...result, manual });
      this.log?.info('ai', 'pi context compacted', { sessionId: conv.sessionId, host: model.serviceName, ...result, manual });
      return true;
    } catch (error) {
      if (conv.abort.signal.aborted) return false;
      this.log?.warn('ai', 'pi context compaction failed', { sessionId: conv.sessionId, code: error.code, message: error.message, manual });
      if (manual) throw error;
      return false;
    }
  }

  async compact(req) {
    const sessionId = req?.sessionId;
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) throw aiError('AI_REQUEST', 'invalid sessionId');
    const slot = this._convSlot(sessionId, req?.convId);
    const conv = this.conversations.get(slot);
    if (!conv || !(conv.piContext || conv.savedContext || conv.legacyContext?.length)) return { compacted: false };
    if (conv.running || conv.restoring || !this.isCurrentLibrary(conv)) throw aiError('AI_BUSY', 'the current conversation is busy');
    const settings = this.settings();
    const override = this.overrides.get(slot);
    const modelRef = this._normalizeRef(req?.modelRef) || override?.modelRef || settings.defaultRef;
    const model = resolveModel(this.store.getSettings().ai, modelRef);
    const parts = conv.context?.parts;
    const scope = { model, settings, maxTokens: this._outputCap(conv, model),
      fixedParts: parts ? { tools: parts.tools, system: parts.system } : undefined };
    const abort = new AbortController();
    conv.abort = abort;
    conv.running = true;
    conv.compacting = true;
    this.log?.info('ai', 'ai manual compaction requested', { sessionId, model: model.model, recentPercent: settings.compaction.recentPercent });
    this.emitTurn(conv, { type: 'state', running: true, compacting: true });
    try {
      const context = await this._openContext(conv, model);
      const compacted = await this._compressContext(conv, { ...scope, manual: true });
      if (abort.signal.aborted) return { compacted: false, canceled: true };
      if (compacted) {
        this.emitContext(conv, context.window(scope, true));
        this._archive(conv, conv.title);
      }
      return { compacted };
    } finally {
      conv.running = false;
      conv.compacting = false;
      conv.abort = null;
      this.retiring.delete(conv);
      if (this.conversations.get(slot) === conv) this.emitTurn(conv, { type: 'state', running: false, compacting: false });
      if (sessionId === WORKSPACE_ID) this._trimWorkspaceHistory();
    }
  }

  _prepareTurn(req) {
    const sessionId = req && req.sessionId;
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
      throw aiError('AI_REQUEST', 'invalid sessionId');
    }
    const settings = this.settings();
    if (!settings.enabled) throw aiError('AI_DISABLED', 'AI 助手已在设置中关闭');
    const savedWorkspace = sessionId === WORKSPACE_ID && /^ws:ais-/.test(req.convId || '')
      ? this._workspaceSession(req, true) : null;
    const override = this.overrides.get(this._convSlot(sessionId, req && req.convId)) || {};
    if (override.permission) settings.permission = override.permission;
    // 工作台会话：全局自定义规则每轮现读设置，再叠加本会话「始终允许」追加的规则，
    // 这样设置页修改规则对已有会话也立即生效
    if (savedWorkspace) settings.permissionRules = appendRules(settings.permissionRules, override.permissionRules || []);
    // AI 工作台没有宿主 SSH 会话：target 为 null，hosts 只由渲染端选定的目标（后台通道）构成，
    // 一个都没选时本轮就是纯聊天——执行类工具会在 aiTools 里如实报错引导用户选资产。
    const workspace = sessionId === WORKSPACE_ID;
    const { target, hostLabel, hosts, listedAssets, workspaceScope, allowedWorkspaceScope } = resolveTargets({
      sessionId, req, savedWorkspace, workspace, ssh: this.ssh, store: this.store, log: this.log, limit: TARGET_CAP,
    });
    const carry = req[INTERNAL_TURN];
    const text = typeof req.text === 'string' ? req.text.trim().slice(0, 8000) : '';
    const attachmentIds = !carry && Array.isArray(req.attachmentIds) ? req.attachmentIds.slice(0, 6) : [];
    let attachments = [];
    if (attachmentIds.length) {
      try {
        attachments = readAttachments(attachmentIds, this.store.dataDir());
      } catch (error) {
        this.log && this.log.error('ai', 'ai attachments read failed', { sessionId, code: error.code, message: error.message });
        throw error;
      }
    }
    if (!carry && !text && !attachments.length) throw aiError('AI_REQUEST', 'empty message');

    const conv = this._meta(sessionId, req.convId);
    if (conv.restoring) throw aiError('AI_RESTORE_IN_PROGRESS', 'AI conversation is being restored');
    // 目标范围落盘用资产维度（页签 id 重启后会变）：优先用渲染端随提问带来的清单（断线目标也计在内），
    // 没带就退回按本轮已就绪的 hosts 推导；主主机资产与重复项剔除，归档时写进会话记录。
    const ownAssetId = target ? target.assetId : '';
    const hostAssets = hosts.slice(1).map((h) => {
      const hit = this.store.findAsset ? this.store.findAsset(h.target.assetId) : null;
      return { assetId: h.target.assetId, assetName: hit && hit.asset ? String(hit.asset.name || '') : '' };
    }).filter((t) => t.assetId && t.assetId !== ownAssetId);
    // 插话在 finally 里接成的新一轮会预置 running=true 防止面板并发 flush；
    // 这是同会话的内部接续，必须放行，否则会被自己的忙检查挡掉、插话无声丢失且会话卡死。
    if (conv.running && !req[INTERNAL_TURN]) throw aiError('AI_BUSY', '上一轮还没结束');
    // 目标清单必须在忙检查之后才写进 conv：被拒的并发请求不能覆盖正在跑那一轮的范围。
    // 工作台的「全部资产」范围绝不固化：渲染端此时刻意不发限定清单（targetAssets 为空、
    // scopeAll=true），若回退用就绪 hosts 推导，会把当时的机器集合冻进会话记录——
    // 切走再切回就被误还原成限定子集，之后每轮还按这个子集收窄，看起来就是
    // 「A 会话限定的资产跑到 B 会话/切回来不消失」。hostAssets 回退只服务于内嵌
    // 单机面板（它不发 targetAssets，hosts[0] 是宿主自己，slice(1) 剔除）。
    if (!savedWorkspace) {
      const seenAssets = new Set();
      conv.targetAssets = workspace && req.scopeAll === true ? null : (listedAssets.length ? listedAssets : hostAssets)
        .filter((t) => (seenAssets.has(t.assetId) ? false : (seenAssets.add(t.assetId), true)));
    } else if (!savedWorkspace.targetAssets && workspaceScope) conv.targetAssets = workspaceScope;
    const ref = this._normalizeRef(req.modelRef);
    if (ref && (!savedWorkspace || !override.modelRef)) {
      override.modelRef = ref;
      this.overrides.set(this._convSlot(sessionId, req && req.convId), override);
    }
    if (savedWorkspace && override.modelRef && !settings.services.some((service) => service.id === override.modelRef.serviceId
      && service.models.some((model) => model.id === override.modelRef.modelId))) {
      throw aiError('AI_NO_MODEL', '会话使用的模型已不可用');
    }
    const model = resolveModel((this.store.getSettings() || {}).ai, override.modelRef || settings.defaultRef);
    const inputs = carry || [{ text, attachments, id: USER_ID_RE.test(req.id || '') ? req.id : 'u-' + crypto.randomUUID() }];
    if (model.supportImages === false && inputs.every((item) =>
      !item.text && item.attachments.every((attachment) => attachment.kind === 'image'))) {
      this.log?.info('ai', 'image-only question rejected by model configuration', { sessionId, model: model.model });
      throw aiError('AI_VISION', 'the selected model does not support image input');
    }
    const screen = settings.readScreen ? String(req.screen || '').split(/\r?\n/).slice(-120).join('\n').slice(0, 8000) : '';
    const lang = this.store.getSettings().lang;
    // 插话接成的新一轮会预置 abort 交给这一轮复用，填住 setImmediate 前那一段停止盲区
    const abort = req.abort || new AbortController();
    conv.running = true;
    conv.turnSettings = settings;
    conv.abort = abort;
    conv.turnId = 't' + (conv.turnSeq += 1);
    // 易变环境块：屏幕快照与当前目录跟着当轮用户消息走，system 前缀才能跨轮保持字节一致，
    // 长会话持续命中供应商的前缀缓存；屏幕里也不会再出现「system 说旧目录」的错位。
    const cwdText = typeof req.cwd === 'string' ? req.cwd.slice(0, 400) : '';
    const envLines = [];
    if (cwdText) envLines.push((lang === 'en' ? 'Working directory: ' : '当前目录：') + cwdText);
    if (screen) {
      envLines.push((lang === 'en' ? '--- terminal screen (most recent lines) ---\n' : '——— 用户终端当前屏幕（最近若干行）———\n') + screen);
    }
    const envText = envLines.length ? '<env>\n' + envLines.join('\n') + '\n</env>' : '';
    return {
      conv, sessionId, model, inputs, settings, abort, envText, cwdText, screen, lang,
      target, hosts, hostLabel, workspace, workspaceScope, allowedWorkspaceScope, savedWorkspace,
    };
  }

  _recordInputs(req, { conv, sessionId, model, inputs, hostLabel }) {
    for (const item of inputs) {
      this._record(conv, {
        role: 'user', text: item.text, steer: !!req.steer, attachments: item.attachments.map(attachmentMeta),
        id: item.id, at: req.steer ? 0 : Date.now(),
      });
    }
    const attachmentCount = inputs.reduce((count, item) => count + item.attachments.length, 0);
    if (attachmentCount) {
      this.log && this.log.info('ai', 'ai attachments included', { sessionId, host: hostLabel, count: attachmentCount });
    }
    // 面板可能已经给这条对话改过名，先接住再落盘，否则首次写文件会退回自动标题
    const named = typeof req.title === 'string' ? req.title.trim().slice(0, TITLE_CHARS * 3) : '';
    if (named) {
      conv.title = named;
      // 用户亲口起的名字不作废：自动命名不会再碰这条对话
      conv.titleAuto = false;
    }
    this._archive(conv, conv.title);
    // 会话标题在提问落盘后立刻开始起：等整轮答完才命名，长回合里侧栏会一直挂着兜底名。
    // 生成失败仍静默保留兜底名，用户改过名也不会被覆盖（_aiTitle 内部按 titleAuto 判）。
    if (conv.titleAuto) setImmediate(() => { this._aiTitle(conv, model).catch(() => {}); });
    // 提问即落盘，把记录身份立刻递给面板：侧栏的时间与排序当场更新成这一次提问，
    // 不必等整轮答完（也能避免同一条会话同时出现「未归档」快照行和记录行两条）。
    if (conv.recordId) this.emitTurn(conv, { type: 'record', recordId: conv.recordId });
  }

  _createRound(req, prepared, context, stats) {
    const {
      conv, sessionId, model, settings, abort, cwdText, screen, lang,
      target, hosts, hostLabel, workspace, workspaceScope, allowedWorkspaceScope, savedWorkspace,
    } = prepared;
    const ctx = {
      settings, target, workspace,
      hosts: hosts.map((h) => h.host),
      // 资产名↔主机对照：汇报时用用户命名的资产名，而不是裸主机名/IP
      hostRows: hosts.map((h) => ({ host: h.host, assetName: h.assetName || '' })),
      // 默认「全部资产」范围：范围条没固化子集时渲染端标记 scopeAll，提示词里声明
      // 完整范围（含未就绪的机器），避免模型把「只有就绪通道」误解成用户手动收窄
      scopeAll: workspace && !workspaceScope && (Boolean(savedWorkspace) || req.scopeAll === true),
      selectedAssets: allowedWorkspaceScope,
      hostLabel,
      hostAssetName: target ? hosts[0].assetName : '',
      cwd: cwdText,
      screen,
      platform: target && target.cache && target.cache.platformInfo ? target.cache.platformInfo.platform : '',
      lang,
    };
    // 技能清单在每轮开始时读一次（目录 mtime 有缓存）：提示词只放 id/名称/描述三行
    const dataDir = conv.library?.dataDir ?? this.store.dataDir();
    const skills = discoverSkills(dataDir);
    const listedScope = workspace ? allowedWorkspaceScope : conv.targetAssets;
    const recordId = conv.recordId;
    const saveOps = (field, item, max) => {
      if (!item || this.conversations.get(this._convSlot(sessionId, conv.convKey)) !== conv || conv.recordId !== recordId) return false;
      const previous = conv[field];
      conv[field] = [...(previous || []).filter((entry) => entry.id !== item.id), item].slice(-max);
      if (this._archive(conv, conv.title, false)) return true;
      conv[field] = previous;
      return false;
    };
    // 工具层依赖一次备好：子代理要复用它（只是换成只读子集），所以先落成对象再传进去
    const toolsCtx = {
      sessionId,
      jobScope: this._convSlot(sessionId, conv.convKey),
      target,
      hosts,
      workspace,
      cwd: ctx.cwd,
      settings,
      log: this.log,
      // 目标平台全都已知为 Windows 时收起 POSIX 文件工具：模型看不到注定失败的工具
      familyHint: hosts.length && hosts.every((h) => h.target && h.target.cache && h.target.cache.platformInfo
        && h.target.cache.platformInfo.platform === 'windows') ? 'windows' : '',
      skillsReady: skills.length > 0,
      // 计划：落记录 + 广播，面板渲染成一张计划卡
      updateTodos: (todos) => this._setTodos(conv, todos),
      loadSkill: (id) => loadSkill(dataDir, id),
      // 工作台特有：给模型看的资产清单（只读元数据）。已限定目标时只暴露这批资产，
      // 与执行边界保持一致——不允许借 list_assets 跨界看到或点名范围外的资产。
      listAssets: workspace ? () => this._sshAssetList(listedScope
        ? new Set(listedScope.map((t) => t.assetId)) : null, hosts) : null,
      requestApproval: (info) => this._requestApproval(conv, info),
      requestChoice: (info) => this._requestChoice(conv, info),
      readScreen: () => this._requestScreen(sessionId, abort.signal),
      getMetrics: (assetId) => this.homeMonitor?.metrics?.(assetId) || [],
      loadWorkflow: (id) => (conv.workflows || []).find((item) => item.id === id),
      saveWorkflow: (checkpoint) => saveOps('workflows', normalizeWorkflow(checkpoint, redactToolOutput), 12),
      loadJobs: () => conv.jobs || [],
      saveJob: (job) => saveOps('jobs', normalizeJob(job, redactToolOutput), 24),
      // 下载默认落在数据目录下，和 ai-uploads 并列；工具层只调用不回写
      dataDir: () => conv.library?.dataDir ?? this.store.dataDir(),
      // 传输进度按 callId 回推面板：大文件只转圈不显示进度，用户分不清是在传还是卡死
      reportProgress: (info) => this.emitTurn(conv, { type: 'toolProgress', ...info }),
      // 停止按钮要能掐断正在跑的远程命令，否则命令得自己等到 commandTimeoutSec 才放手
      signal: abort.signal,
    };
    const emit = (payload) => this.emitTurn(conv, payload);
    const record = (entry) => this._record(conv, entry);
    const outputCap = () => this._outputCap(conv, model);
    const tools = createTools({
      ...toolsCtx,
      runExplore: (task) => runExplore(task, { model, toolsCtx, skills }, {
        conv, emit, record, log: this.log, createTools, streamChat, outputCap, lang: this.store.getSettings().lang,
      }),
    });
    let hostHealth = '';
    const emitHostHealth = () => {
      const degraded = hosts.filter((h) => channelDegraded(h.target?.client)).map((h) => h.sessionId);
      const next = JSON.stringify(degraded);
      if (next === hostHealth) return;
      hostHealth = next;
      this.emitTurn(conv, { type: 'hostHealth', checked: hosts.map((h) => h.sessionId), degraded });
    };
    return {
      conv, context, model, tools, ctx, settings, skills, hosts, sessionId, hostLabel, abort, stats,
      emit, record, emitHostHealth, log: this.log, streamChat, outputCap,
      scopeAllText: this._scopeAllText.bind(this),
      requestContext: (scope, overflow) => this._requestContext(conv, scope, overflow),
      stepDown: (error, cap) => this._stepDown(conv, model, error, cap),
    };
  }

  _reportTurnResult({ conv, settings, abort, sessionId, hostLabel, model }, stats, closeTurn, started) {
    const { finished, truncated, clipped, roundOut, lastCap, scope, tokenIn, tokenOut } = stats;
    // 跑满回合上限不是错误，但必须让用户知道这一轮没做完，否则表现为「话说一半就停了」
    const stopped = abort.signal.aborted;
    const hitLimit = !finished && !stopped;
    if (hitLimit) {
      this.log && this.log.warn('ai', 'ai turn reached max turns', { sessionId, host: hostLabel, maxTurns: settings.maxTurns });
    }
    if (truncated) {
      this.log && this.log.warn('ai', 'ai answer hit the max output tokens', { sessionId, host: hostLabel, model: model.model, maxTokens: lastCap || scope.maxTokens });
    }
    if (clipped) {
      this.log && this.log.warn('ai', 'ai answer clipped by the gateway itself', { sessionId, host: hostLabel, model: model.model, completionTokens: roundOut, requestedCap: lastCap || scope.maxTokens });
    }
    this.emitTurn(conv, {
      type: 'done',
      // 手动停止不是失败：落盘的回合统计不带错误码，列表摘要也就不会标成异常
      ms: closeTurn(hitLimit ? 'AI_MAX_TURNS' : ''),
      usage: tokenIn || tokenOut ? { promptTokens: tokenIn, completionTokens: tokenOut } : null,
      recordId: conv.recordId,
      truncated,
      clipped,
      error: hitLimit ? { code: 'AI_MAX_TURNS', message: 'reached max turns' }
        // 用户点了停止：正常收场也要打标，否则面板看起来像模型自己把话说完
        : (stopped ? { code: 'AI_CANCELED', message: 'stopped by user' } : undefined),
    });
    this.log && this.log.info('ai', stopped ? 'ai turn stopped' : 'ai turn finished', { sessionId, host: hostLabel, model: model.model, ms: Date.now() - started });
    return { ok: true };
  }

  /**
   * 一次用户输入。渲染端把当前屏幕与 cwd 一起递进来，避免为这两个值再往返一次。
   */
  async turn(req) {
    const prepared = this._prepareTurn(req);
    const { conv, sessionId, model, inputs, settings, abort, envText, hostLabel } = prepared;
    let context;
    try {
      context = await this._openContext(conv, model);
      conv.workspaceSaved = false;
      for (const [index, item] of inputs.entries()) {
        const env = index === inputs.length - 1 ? envText : '';
        context.append({ role: 'user', content: userContent(item.text, item.attachments, model.supportImages, env) }, model, item.id);
      }
    } catch (error) {
      conv.running = false;
      conv.turnSettings = null;
      conv.abort = null;
      this.retiring.delete(conv);
      this.log?.error('ai', 'pi context restore failed', { sessionId, code: error.code, message: error.message });
      this.emitTurn(conv, { type: 'state', running: false });
      throw error;
    }
    const stats = {
      emptyRetried: false, finished: false, truncated: false, clipped: false,
      roundOut: 0, lastCap: 0, tokenIn: 0, tokenOut: 0, requestedImages: [], scope: null,
    };
    let started = Date.now();
    /** 整轮统计要落盘，历史回放才有耗时与用量可显示；异常收场同样记一条。
     *  error 只在该轮以失败告终时带上：侧栏据此给这条会话打异常标记，下一轮成功会把它覆盖掉。 */
    const closeTurn = (errorCode) => {
      const ms = Date.now() - started;
      // model 随整轮落盘：一次提问内模型不会变（中途新请求会被 AI_BUSY 挡掉），用量统计按它归属
      this._record(conv, { role: 'turn', ms, promptTokens: stats.tokenIn, completionTokens: stats.tokenOut, truncated: stats.truncated, clipped: stats.clipped, model: model.model, error: errorCode || '' });
      return ms;
    };
    try {
      this._recordInputs(req, prepared);
      const turn = this._createRound(req, prepared, context, stats);
      this.emitTurn(conv, { type: 'state', running: true });
      started = Date.now();
      turn.emitHostHealth();
      await runAgentTurns({
        model, definitions: turn.tools.definitions, signal: abort.signal, maxTurns: settings.maxTurns,
        request: (round) => requestRound(turn, round),
      });
      return this._reportTurnResult(prepared, stats, closeTurn, started);
    } catch (error) {
      const canceled = abort.signal.aborted || error.code === 'AI_CANCELED';
      const code = canceled ? 'AI_CANCELED' : error.code || 'AI_REQUEST';
      const message = canceled ? 'stopped by user' : error.message;
      if (code === 'AI_VISION') {
        context.omitImages(stats.requestedImages);
        this.log?.warn('ai', 'ai gateway rejected images in context', {
          sessionId, host: hostLabel, model: model.model, code, imageMessages: stats.requestedImages.length,
        });
      }
      if (!canceled) this.log && this.log.error('ai', 'ai turn failed', { sessionId, host: hostLabel, model: model.model, code, message: error.message });
      else this.log && this.log.info('ai', 'ai turn canceled', { sessionId, host: hostLabel, ms: Date.now() - started });
      this.emitTurn(conv, { type: 'done', error: { code, message }, ms: closeTurn(canceled ? undefined : code), recordId: conv.recordId });
      return { ok: false, code, message };
    } finally {
      conv.running = false;
      conv.turnSettings = null;
      conv.abort = null;
      // 回合结束：进行中节点已全部落进 record，内存快照不再需要
      conv.liveNodes = [];
      // SFTP 通道不在这里关：同一资产的多个会话共用一条 SSH 连接和一个 SFTP 子系统，
      // 这轮结束就关会掐断另一个会话正在进行的传输。改由 aiTransfer 的空闲计时回收，
      // SSH 连接断开时它自己挂的 close 监听会兜底清理。
      this._rejectApprovals(conv, 'ended');
      context.discardLive();
      // 收尾这轮又追加了正文与工具回包，圆环要显示的是真正留下来的量
      if (stats.scope) this.emitContext(conv, context.window(stats.scope, true));
      this._archive(conv, conv.title);
      this.retiring.delete(conv);
      // 正常答完一轮说明当前模型可用：标题还是兜底名就让这个模型顺手起一个，
      // 异步进行不阻塞收尾；失败/被改名/切会话都静默放弃。
      if (stats.finished) setImmediate(() => { this._aiTitle(conv, model).catch(() => {}); });
      this._continueSteering(conv, req, abort, hostLabel);
      if (sessionId === WORKSPACE_ID) this._trimWorkspaceHistory();
    }
  }

  _continueSteering(conv, req, abort, hostLabel) {
    const { sessionId } = conv;
    // 回合在插话注入前就结束了（末轮直接作答、异常等）：接成新一轮，
    // 否则这条引导会无声消失；state 保持 running，渲染端不会并发 flush 自己的队列。
    const leftover = conv.steering.splice(0);
    let carried = false;
    // 必须按槽位键取回：工作台的对话槽位带 convKey，直接用 sessionId 永远查不到，
    // 插话会被 splice 出来后无人接续、静默消失
    const slotKey = this._convSlot(conv.sessionId, conv.convKey);
    if (leftover.length && !abort.signal.aborted && this.conversations.get(slotKey) === conv) {
      carried = true;
      conv.running = true;
      for (const item of leftover) {
        this.emitTurn(conv, {
          type: 'steer', state: 'injected', id: item.id, text: item.text,
          attachments: (item.attachments || []).map(attachmentMeta),
        });
      }
      this.log && this.log.info('ai', 'ai steer carried to next turn', { sessionId, host: hostLabel, count: leftover.length });
      const nextAbort = new AbortController();
      conv.abort = nextAbort;
      const nextReq = { ...req, steer: true, abort: nextAbort, [INTERNAL_TURN]: leftover };
      setImmediate(() => {
        if (this.conversations.get(slotKey) !== conv || conv.abort !== nextAbort) {
          this.retiring.delete(conv);
          return;
        }
        if (nextAbort.signal.aborted) {
          conv.running = false;
          conv.abort = null;
          this.retiring.delete(conv);
          this.emitTurn(conv, { type: 'state', running: false });
          return;
        }
        this.turn(nextReq).catch((error) => {
          this.retiring.delete(conv);
          if (this.conversations.get(slotKey) !== conv || conv.abort !== nextAbort) return;
          conv.running = false;
          conv.abort = null;
          const code = error.code || 'AI_REQUEST';
          this.log && this.log.error('ai', 'ai carried turn failed', { recordId: conv.recordId, code });
          this.emitTurn(conv, { type: 'done', recordId: conv.recordId, error: { code, message: error.message } });
          this.emitTurn(conv, { type: 'state', running: false });
        });
      });
    }
    this.emitTurn(conv, { type: 'state', running: carried });
  }

  /**
   * 选区的一次性调用：不建会话、不落盘、不挂 SSH 工具，只发一轮 system+user，事件按 requestId 定向回发起窗口。
   * 与 turn() 完全分离，避免翻译/释义污染助手的对话历史或占用会话的 running 位。
   */
  async oneShot(req) {
    const requestId = req && req.requestId;
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(requestId)) {
      throw aiError('AI_REQUEST', 'invalid requestId');
    }
    const mode = (req && req.mode) === 'explain' ? 'explain' : 'translate';
    const text = typeof (req && req.text) === 'string' ? req.text.trim().slice(0, 8000) : '';
    if (!text) throw aiError('AI_REQUEST', 'empty selection');
    const settings = this.settings();
    if (!settings.enabled) throw aiError('AI_DISABLED', 'AI 助手已在设置中关闭');
    const model = resolveModel((this.store.getSettings() || {}).ai, this._normalizeRef(req && req.modelRef));
    const target = (typeof req.ownerId === 'number' && req.ownerId > 0) ? req.ownerId : undefined;
    const abort = new AbortController();
    this.oneShots.set(requestId, { abort, ownerId: target });
    const emit = (payload) => this.send('ai:event', { ...payload, sessionId: requestId, requestId, oneShot: true }, target);
    const system = mode === 'explain'
      ? '你是一个终端文本释义助手。用户会选中一段终端里的文本（命令、日志、报错或路径）。用简洁的简体中文解释这段文本是什么意思、通常意味着什么；只输出释义本身，不要复述原文，不要使用 markdown。'
      : '你是一个翻译助手。把用户选中的终端文本完整翻译成简体中文，保留其中的命令、路径、参数和专有名词原样。只输出译文，不要添加解释，不要使用 markdown。';
    const started = Date.now();
    emit({ type: 'state', running: true });
    try {
      let reason = '';
      let cap = 4096;
      const caps = { outputCaps: {} };
      let result;
      for (;;) {
        reason = '';
        try {
          result = await streamChat({
            ...model,
            messages: [{ role: 'system', content: system }, { role: 'user', content: text }],
            // 思考型模型（如本地 Ollama 上的 qwen3.5）先把额度花在 reasoning 上，1024 往往只够思考
            // 就被砍成空回复；这里只是上限，翻译/释义的正常输出远用不满。
            maxTokens: cap,
            temperature: 0.2,
            signal: abort.signal,
            log: this.log,
            onText: (piece) => emit({ type: 'delta', text: piece }),
            onReason: (piece) => { reason += piece; },
          });
          break;
        } catch (error) {
          // 上限被网关 400 拒绝时降档重问，与 turn() 同一套判定；
          // 400 在建流阶段就抛出，onText 尚未发出内容，重试不会让面板出现重复正文。
          const next = this._stepDown(caps, model, error, cap);
          if (!next) throw error;
          this.log && this.log.warn('ai', 'ai one-shot output limit rejected, retrying with lower cap', { mode, model: model.model, from: cap, to: next });
          cap = next;
        }
      }
      let body = result.text;
      // 思考型模型可能把整个输出额度花在 reasoning 上、content 为空：释义其实留在思考流里，
      // 退一步把思考文本当作结果，比报「模型未返回内容」有用。
      if (!body.trim() && reason.trim()) {
        body = reason;
        emit({ type: 'delta', text: body });
      }
      if (!body.trim()) throw aiError('AI_EMPTY', 'the model returned no content');
      emit({ type: 'done', ms: Date.now() - started, chars: body.length });
      this.log && this.log.info('ai', 'ai one-shot completed', { mode, model: model.model, ms: Date.now() - started, chars: body.length, fellBackToReason: body !== result.text });
      return { ok: true };
    } catch (error) {
      const canceled = error.code === 'AI_CANCELED' || abort.signal.aborted;
      const code = error.code || 'AI_REQUEST';
      if (!canceled) this.log && this.log.error('ai', 'ai one-shot failed', { mode, model: model.model, code, message: error.message });
      emit({ type: 'done', error: { code, message: error.message }, ms: Date.now() - started });
      return { ok: false, code, message: error.message };
    } finally {
      this.oneShots.delete(requestId);
      emit({ type: 'state', running: false });
    }
  }

  /** 浮层关闭时中断还没跑完的一次性请求；请求已结束或不属于该窗口时是空操作。 */
  cancelOneShot(requestId, ownerId) {
    const shot = this.oneShots.get(requestId);
    if (!shot || (ownerId != null && shot.ownerId !== ownerId)) return { ok: true, running: false };
    if (shot.abort) shot.abort.abort();
    return { ok: true, running: true };
  }

  /** 会话断开或宿主窗口销毁：中止在跑的请求，归档还没存过的对话，丢掉审批等待。 */
  stopSession(sessionId, reason) {
    this.overrides.delete(sessionId);
    // 超时转后台的命令挂在会话的 exec 通道上：会话没了就必须把它们一起停掉
    cancelSessionJobs(sessionId);
    const conv = this.conversations.get(sessionId);
    if (!conv) return;
    if (conv.abort) conv.abort.abort();
    conv.titleAbort?.abort();
    this._rejectApprovals(conv, reason || 'session-ended');
    this._dropSteering(conv, reason || 'session-ended');
    // 进行中的回合会在自己的 finally 里带完整内容归档；这里只收尾没在跑的会话，避免同一份记录写两遍。
    // 这只是一次兜底重写、内容与磁盘上那份一致，必须 touch=false：否则退出应用或断开连接
    // 会把内存里所有会话的 updatedAt 一起刷成那一刻，侧栏整列时间变成关机时间、排序也跟着乱。
    if (!conv.running) this._archive(conv, conv.title, false);
    else if (conv.recordId) this.retiring.add(conv);
    this.conversations.delete(sessionId);
  }

  stopOwner(ownerId) {
    const ids = new Set([...this.conversations.keys(), ...this.overrides.keys()]);
    for (const sessionId of ids) {
      if (typeof sessionId !== 'string' || sessionId === WORKSPACE_ID || sessionId.startsWith(WORKSPACE_ID + '|')) continue;
      const target = this.ssh.execTarget(sessionId);
      if (!target || target.ownerId === ownerId) this.stopSession(sessionId, 'owner-closed');
    }
    for (const [requestId, shot] of this.oneShots) {
      if (shot.ownerId === ownerId) {
        if (shot.abort) shot.abort.abort();
        this.oneShots.delete(requestId);
      }
    }
  }

  beginSessionRestore(relativeFiles) {
    const root = this.sessions.root();
    const files = new Set(relativeFiles.map((file) => path.resolve(root, file)));
    const unlock = this.sessions.lockForRestore(files);
    const affected = [];
    for (const [slot, conv] of this.conversations) {
      if (!conv.recordId || !conv.meta || !this.isCurrentLibrary(conv)) continue;
      const { assetId, protocol } = conv.meta;
      if (!files.has(path.resolve(this.sessions.fileOf(assetId, protocol, conv.recordId)))) continue;
      conv.restoring = {};
      affected.push({ slot, conv });
    }
    return (committed) => {
      unlock();
      for (const { slot, conv } of affected) {
        const archive = conv.restoring.archive;
        delete conv.restoring;
        if (committed) {
          conv.invalidated = true;
          if (this.conversations.get(slot) === conv) this.stopSession(slot, 'session-restored');
        } else if (archive) {
          this._archive(conv, archive.title, archive.touch);
        }
      }
      if (committed) {
        const records = relativeFiles.map((file) => {
          const [scope, name] = file.split(path.sep);
          const separator = scope.lastIndexOf('--');
          if (!name || !name.endsWith('.json') || separator < 0) return null;
          return { id: path.basename(name, '.json'), assetId: scope.slice(0, separator), protocol: scope.slice(separator + 2) };
        }).filter(Boolean);
        for (const record of records) {
          if (record.protocol === 'workspace') this.deletedWorkspaceIds.delete('ws:' + record.id);
        }
        try {
          this.send('ai:event', { type: 'sessions-restored', records });
        } catch (error) {
          this.log?.warn('ai', 'restored session notification failed', { code: error.code, count: records.length });
        }
      }
    };
  }

  switchLibrary() {
    this.destroyAll();
    this.deletedWorkspaceIds.clear();
    this.send('ai:event', { type: 'library-changed' });
  }

  destroyAll() {
    for (const sessionId of [...this.conversations.keys()]) this.stopSession(sessionId, 'shutdown');
    for (const shot of this.oneShots.values()) if (shot.abort) shot.abort.abort();
    this.oneShots.clear();
    this.overrides.clear();
    this.workspaceViewKey = '';
    for (const pending of this.pendingScreens.values()) pending.finish('');
  }
}

module.exports = { AiManager };
