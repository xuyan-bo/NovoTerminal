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
const { streamChat, completeOnce } = require('@/electron/ai/aiClient');
const { runAgentTurns } = require('@/electron/ai/aiRuntime');
const { readMany: readAttachments, attachmentIds, draftAttachments, retainDraftAttachment } = require('@/electron/ai/aiAttachments');
const { normalize, resolveModel, PERMISSIONS } = require('@/electron/ai/aiSettings');
const { createTools, cancelSessionJobs, commandBrief } = require('@/electron/ai/aiTools');
const { redactToolOutput } = require('@/electron/logs/logStore');
const { normalizeWorkflow, normalizeJob } = require('@/electron/ai/aiOps');
const { channelDegraded } = require('@/electron/ssh/exec');
const { discover: discoverSkills, load: loadSkill } = require('@/electron/ai/aiSkills');
const { appendRules } = require('@/electron/ai/aiPermission');
const { normalizeTargetAssets } = require('@/electron/ai/sessionStore');
const { AiContext } = require('@/electron/ai/aiContext');

const SCREEN_TIMEOUT_MS = 3000;
const TITLE_CHARS = 40;
const USER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
/** 会话内部接续的私有标记：Symbol 键无法经 IPC 传入，外部请求伪造不出这个放行位。 */
const INTERNAL_TURN = Symbol('internal-turn');
/** 思考增量攒够这个长度才开播，避免把网关的收尾噪声显示成一次思考。 */
const MIN_REASON_CHARS = 12;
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

function aiError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * 工具这一步的真实结果：被拒、被停止、失败与成功必须区分开，
 * 否则一条报错的命令在折叠头上也显示「已完成」。
 */
function stepState(outcome, exitCode) {
  if (outcome.unknown) return 'unknown';
  // 审批在等待中被停止或会话结束：命令没跑，但不是用户点了拒绝，状态要和审批卡片讲同一个故事
  if (outcome.canceled || (outcome.denied && outcome.denied !== 'deny')) return 'stopped';
  if (outcome.denied) return 'denied';
  if (outcome.channel === 'error' || outcome.failed || (exitCode != null && exitCode !== 0)) return 'failed';
  if (outcome.background) return 'background';
  return 'done';
}

const FILE_WRITE_TOOLS = new Set(['write_file', 'edit_file']);

function outputCapKey(model) {
  return JSON.stringify([model.serviceId, model.apiType, model.baseUrl, model.model, model.outputTokens]);
}

function contextToolCall(call) {
  const args = { ...call.args };
  if (call.name === 'run_workflow') delete args.steps;
  for (const key of Object.keys(args)) {
    if (typeof args[key] === 'string' && !FILE_WRITE_TOOLS.has(call.name)) args[key] = redactToolOutput(args[key]);
  }
  return { id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(args) } };
}

function archiveToolMessages(messages) {
  const archived = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    const writes = message.tool_calls?.filter((call) => FILE_WRITE_TOOLS.has(call.function.name));
    if (!writes?.length) {
      archived.push(message);
      continue;
    }
    // 保留操作结果，避免把脱敏占位符当作曾经成功写入的参数展示给模型。
    const names = new Map(writes.map((call) => [call.id, call.function.name]));
    const toolCalls = message.tool_calls.filter((call) => !names.has(call.id));
    const text = [message.content];
    const replies = [];
    while (messages[i + 1]?.role === 'tool') {
      const reply = messages[++i];
      const name = names.get(reply.tool_call_id);
      if (name) text.push(name + ' 历史结果：' + redactToolOutput(reply.content));
      else replies.push(reply);
    }
    const content = text.filter(Boolean).join('\n');
    if (toolCalls.length) archived.push({ ...message, content: content || null, tool_calls: toolCalls }, ...replies);
    else if (content) archived.push({ role: 'assistant', content });
  }
  return archived;
}

const PARALLEL_READ_TOOLS = new Set(['read_file', 'grep', 'list_assets', 'list_dir', 'read_local_file', 'read_terminal_screen', 'web_search',
  'verify', 'run_checks', 'job_list', 'job_status', 'query_evidence']);
const TRANSFER_DESTINATIONS = { upload_file: 'remote_path', download_file: 'local_path', copy_between_hosts: 'target_path' };
const LOCAL_FILE_WRITE_REJECTIONS = new Set(['AI_ARGS', 'AI_TOOL_ARGUMENTS', 'AI_FILE_VERSION',
  'AI_FILE_MATCH', 'AI_FILE_MISSING', 'AI_FILE_REDACTED']);

function distinctDestinations(calls, field) {
  const paths = calls.map((call) => String(call.args?.[field] ?? '').trim().replace(/\\/g, '/').replace(/\/$/, '').toLowerCase());
  return paths.every((file, index) => file && !/(?:^|\/)\.{1,2}(?:\/|$)|\/\//.test(file)
    && !paths.slice(0, index).some((other) => other === file || other.startsWith(file + '/') || file.startsWith(other + '/')));
}

function canRunTogether(calls) {
  if (calls.every((call) => PARALLEL_READ_TOOLS.has(call.name))) return true;
  const name = calls[0]?.name;
  const field = Object.hasOwn(TRANSFER_DESTINATIONS, name) ? TRANSFER_DESTINATIONS[name] : '';
  if (!field || !calls.every((call) => call.name === name && call.args?.recursive !== true)) return false;
  return distinctDestinations(calls, field);
}

/**
 * 传输类工具的卡片标题：直接写成「源 → 目标」，
 * 用户不用展开就知道在搬什么、落到哪台机器——这是它和 run_command 最需要区分的地方。
 */
function xferLabel(call) {
  const a = call.args || {};
  const clip400 = (s) => String(s).trim().slice(0, 400);
  const joinArrow = (parts) => parts
    .filter((x) => typeof x === 'string' && x.trim())
    .map(clip400)
    .join(' → ');
  if (call.name === 'list_dir') {
    return typeof a.path === 'string' ? clip400(a.path) : '';
  }
  if (call.name === 'upload_file') {
    return joinArrow([a.local_path, a.remote_path]);
  }
  if (call.name === 'download_file') {
    return joinArrow([a.remote_path, a.local_path || '(默认下载目录)']);
  }
  if (call.name === 'fetch_url') {
    return joinArrow([a.url, a.filename || '']);
  }
  if (call.name === 'copy_between_hosts') {
    return joinArrow([
      [a.source_host, a.source_path].filter((x) => typeof x === 'string' && x).join(':'),
      [a.target_host, a.target_path].filter((x) => typeof x === 'string' && x).join(':'),
    ]);
  }
  return '';
}

/**
 * 子代理每一步的可读摘要：卡片上要能看出它正在跑什么，
 * 只给工具名的话，用户只能看到一个「grep」在闪，等于没有交代。
 */
function stepLabel(call) {
  const a = call.args || {};
  const brief = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 80);
  if (call.name === 'run_command') return brief(a.command);
  if (call.name === 'grep') return brief([a.pattern, a.path].filter(Boolean).join('  '));
  if (call.name === 'read_file') return brief(a.file_path || a.path);
  if (call.name === 'list_dir') return brief(a.path);
  return '';
}

/** 没改名时用首条用户提问当会话名；只有附件时退到文件名。 */
function autoTitle(record) {
  const first = record.find((m) => m.role === 'user') || {};
  const text = first.text || (first.attachments || []).map((a) => a.name).join(' ');
  return String(text).replace(/\s+/g, ' ').trim().slice(0, TITLE_CHARS);
}

/** 记录消息转 Markdown 段落；命令与输出收进代码围栏，保持可读可粘贴。 */
function exportMarkdown(rec, en) {
  const L = (zh, en2) => (en ? en2 : zh);
  const fmt = (ts) => {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const stateText = {
    done: L('完成', 'done'), denied: L('被拒绝', 'denied'), failed: L('失败', 'failed'),
    background: L('已转后台', 'in background'), unknown: L('结果未知', 'outcome unknown'),
    stopped: L('已停止', 'stopped'), canceled: L('已取消', 'canceled'), ended: L('未执行', 'not run'),
    allow: L('允许', 'allowed'), deny: L('拒绝', 'denied'),
  };
  const lines = [
    '# ' + (rec.title || L('未命名会话', 'Untitled session')),
    '',
    L('- 资产：', '- Asset: ') + (rec.assetName || rec.host || '-') + ' · `' + (rec.host || '-') + (rec.port ? ':' + rec.port : '') + ' · ' + String(rec.protocol || '').toUpperCase() + '`',
    L('- 创建：', '- Created: ') + fmt(rec.createdAt) + L('　更新：', ' · Updated: ') + fmt(rec.updatedAt),
    '',
    '---',
    '',
  ];
  const fence = (text) => '```\n' + redactToolOutput(text).replace(/```/g, '``\u200b`') + '\n```';
  for (const m of rec.messages || []) {
    if (m.role === 'user') {
      lines.push('## ' + (m.steer ? L('💬 插话', '💬 Steer') : L('🧑 提问', '🧑 User')));
      lines.push('');
      lines.push(m.text || '');
      const atts = (m.attachments || []).map((a) => a.name).filter(Boolean);
      if (atts.length) lines.push('', L('> 附件：', '> Attachments: ') + atts.join('、'));
      lines.push('');
    } else if (m.role === 'think') {
      lines.push('> 💭 ' + L('思考', 'Thinking'), '', '> ' + String(m.text || '').replace(/\n/g, '\n> '), '');
    } else if (m.role === 'ai') {
      lines.push('## ' + L('🤖 回答', '🤖 Assistant'), '', m.text || '', '');
    } else if (m.role === 'step') {
      lines.push('### ⚙️ ' + (m.name || 'run_command') + (m.hosts && m.hosts.length
        ? ' → ' + m.hosts.map((h) => h.assetName || h.host).join('、') : ''));
      lines.push('');
      if (m.command) lines.push(fence('$ ' + m.command), '');
      const bits = [stateText[m.state] || m.state];
      if (Number.isInteger(m.exitCode)) bits.push('exit=' + m.exitCode);
      if (Number.isFinite(m.ms)) bits.push(Math.round(m.ms) + 'ms');
      lines.push('**' + bits.join(' · ') + '**', '');
      if (m.output) lines.push(fence(m.output), '');
    } else if (m.role === 'approval') {
      lines.push('### ✅ ' + L('审批', 'Approval') + '：' + (m.name || 'run_command')
        + ' — ' + (stateText[m.decision] || m.decision), '');
      if (m.command) lines.push(fence('$ ' + m.command), '');
    } else if (m.role === 'choice') {
      lines.push('### ❓ ' + L('反问', 'Question'), '', m.question || '', '');
      for (const o of m.options || []) lines.push('- ' + (o === m.choice ? '**' + o + '** ✓' : o));
      lines.push('');
    } else if (m.role === 'compress') {
      lines.push('> 🗜️ ' + L(`上下文压缩：${m.moved || 0} 条消息（${m.from || 0} → ${m.to || 0}）`, `Context compressed: ${m.moved || 0} messages (${m.from || 0} → ${m.to || 0})`), '');
    } else if (m.role === 'todo') {
      const todos = Array.isArray(m.todos) ? m.todos : [];
      lines.push('### 📋 ' + L('任务计划', 'Plan'), '');
      for (const t of todos) {
        lines.push('- [' + (t.status === 'completed' ? 'x' : ' ') + '] ' + String(t.content || ''));
      }
      lines.push('');
    } else if (m.role === 'agent') {
      const state = m.state === 'canceled' || m.state === 'failed' ? m.state : 'done';
      lines.push('### 🤖 ' + L('子代理', 'Subagent') + ' · ' + (stateText[state] || state)
        + (m.task ? '：' + String(m.task) : ''), '');
      for (const e of Array.isArray(m.entries) ? m.entries : []) {
        if (e.k === 'think') lines.push('> 💭 ' + String(e.text || '').replace(/\n/g, '\n> '), '');
        else if (e.k === 'say') lines.push(String(e.text || ''), '');
        else if (e.k === 'step') {
          lines.push('**⚙️ ' + (e.label || e.tool || 'tool') + '**'
            + (Number.isFinite(e.elapsed) ? ' · ' + Math.round(e.elapsed) + 'ms' : '')
            + (e.failed || e.state === 'failed' ? ' · ' + L('失败', 'failed') : ''), '');
          if (e.out) lines.push(fence(e.out), '');
        }
      }
      if (m.summary) lines.push('**' + L('结论', 'Conclusion') + '：**', '', String(m.summary), '');
    } else if (m.role === 'turn') {
      const bits = [];
      if (Number.isFinite(m.ms)) bits.push(Math.round(m.ms) + 'ms');
      if (m.promptTokens) bits.push('in ' + m.promptTokens + ' tok');
      if (m.completionTokens) bits.push('out ' + m.completionTokens + ' tok');
      if (m.model) bits.push(m.model);
      if (bits.length) lines.push('---', '', '*' + bits.join(' · ') + '*', '');
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

/** 展示记录只留附件元信息，图片 data URL 与文本内容都随临时文件一起清理。 */
function attachmentMeta(att) {
  return { id: att.id, name: att.name, kind: att.kind, mime: att.mime, size: att.size, fileUrl: att.fileUrl || '', preview: att.preview || '' };
}

/**
 * 图片走多模态 part，文本按文件名标段注入；没有附件时仍保持纯字符串 content。
 * envText 是本轮易变环境块（屏幕快照等）：挂在用户消息末尾而不是 system，
 * system 前缀因此可以跨轮保持字节一致，长会话才能持续命中供应商的前缀缓存。
 */
function userContent(text, attachments, supportImages, envText) {
  const env = typeof envText === 'string' ? envText.trim() : '';
  if (!attachments.length) {
    if (!env) return text;
    return (text ? text + '\n\n' : '') + env;
  }
  const parts = [];
  if (text) parts.push({ type: 'text', text });
  for (const a of attachments) {
    // 面板已按模型门控上传；这里兜住「传图后才切到不支持图片的模型」这种队列竞态
    if (a.kind === 'image' && supportImages === false) continue;
    if (a.kind === 'image') parts.push({ type: 'image_url', image_url: { url: a.data } });
    else parts.push({ type: 'text', text: '--- attachment: ' + a.name + ' ---\n' + a.data });
  }
  if (env) parts.push({ type: 'text', text: env });
  return parts;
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
    this.pendingScreens = new Map(); // requestId -> { sessionId, resolve, timer }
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
        titlePending: false,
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
      if (!conv.meta) {
        conv.meta = {
          // 伪资产 id/协议必须能过 sessionStore 的目录名校验，工作台的历史才有落点
          assetId: 'a-workspace',
          assetName: 'AI 工作台',
          protocol: 'workspace',
          host: 'workspace',
          port: 0,
        };
      }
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
    if (req && req.sessionId === WORKSPACE_ID) return this._meta(WORKSPACE_ID).meta;
    const assetId = req && req.assetId;
    const protocol = req && req.protocol;
    if (typeof assetId === 'string' && /^a-[a-zA-Z0-9-]{1,64}$/.test(assetId)
      && typeof protocol === 'string' && /^[a-z0-9-]{1,16}$/.test(protocol)) {
      return { assetId, protocol };
    }
    return this._meta(req && req.sessionId, req && req.convId).meta;
  }

  _workspaceSession(req, create = false) {
    const key = req && req.convId;
    if (req?.sessionId !== WORKSPACE_ID || typeof key !== 'string' || !/^ws:ais-[a-zA-Z0-9-]{1,64}$/.test(key)) {
      throw aiError('AI_REQUEST', 'invalid workspace conversation');
    }
    if (this.deletedWorkspaceIds.has(key)) throw aiError('AI_SESSION_GONE', '会话记录不存在');
    const conv = this._meta(WORKSPACE_ID, key);
    if (conv.recordId) return conv;
    const id = key.slice(3);
    const { assetId, protocol } = conv.meta;
    const saved = this.sessions.read(assetId, protocol, id);
    if (!saved && !create) throw aiError('AI_SESSION_GONE', '会话记录不存在');
    if (saved) {
      this.openSession({ ...req, id });
      return conv;
    }
    const defaults = this._workspaceDefaults();
    this.sessions.write({ ...conv.meta, id, ...defaults, messages: [] });
    Object.assign(this._override(WORKSPACE_ID, key), defaults);
    conv.recordId = id;
    return conv;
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
    this._accumulateLive(conv, payload);
    this.emit(conv.sessionId, { turnId: conv.turnId || '', convKey: conv.convKey || '', eventSeq: ++this.eventSeq, ...payload });
  }

  /**
   * 把进行中轮次的可上屏节点累积到 conv.liveNodes，供切回会话时还原最新进展。
   * 结构对齐渲染端 onEvent 产生的节点，切回后直接渲染，不重播打字机、不误判为「处理中」。
   * 只在内存维护；落盘仍由 record 负责，回合收尾时清空。
   */
  _accumulateLive(conv, p) {
    if (!Array.isArray(conv.liveNodes)) conv.liveNodes = [];
    const nodes = conv.liveNodes;
    const textOf = (s) => typeof s === 'string' ? s : '';
    if (p.type === 'think' && p.state === 'delta') {
      let n = nodes.filter((x) => x.nk === 'think').pop();
      if (!n) { n = { nk: 'think', text: '', running: true }; nodes.push(n); }
      n.text += textOf(p.text);
    } else if (p.type === 'delta') {
      let n = nodes.filter((x) => x.nk === 'say').pop();
      if (!n || n.closed) { n = { nk: 'say', text: '', closed: false }; nodes.push(n); }
      n.text += textOf(p.text);
    } else if (p.type === 'todo') {
      const say = nodes.filter((x) => x.nk === 'say').pop();
      if (say) say.closed = true;
    } else if (p.type === 'agent') {
      const say = nodes.filter((x) => x.nk === 'say').pop();
      if (say) say.closed = true;
      // 按 agentId 归并：并行派出的多个子代理各自一张卡，不能互相覆盖
      let n = p.agentId
        ? nodes.filter((x) => x.nk === 'agent' && x.agentId === p.agentId).pop()
        : nodes.filter((x) => x.nk === 'agent' && x.state === 'running').pop();
      if (!n) {
        n = {
          nk: 'agent', agentId: p.agentId || '', task: textOf(p.task), steps: 0, entries: [],
          state: 'running', summary: '', ms: null,
        };
        nodes.push(n);
      }
      if (p.task) n.task = textOf(p.task);
      if (Number.isFinite(p.steps)) n.steps = p.steps;
      // 思考/正文按增量拼进同一条，遇到下一步或换类型就另起一段
      if (p.state === 'think' || p.state === 'say') {
        const last = n.entries[n.entries.length - 1];
        if (last && last.k === p.state && !last.closed) {
          last.text = (String(last.text || '') + textOf(p.text)).slice(-8000);
        } else {
          for (const e of n.entries) {
            if (e.k === 'think' && e.running) {
              e.running = false;
              e.ms = e.startedAt ? Date.now() - e.startedAt : 0;
              e.open = false;
            }
          }
          const entry = { k: p.state, text: textOf(p.text).slice(-8000), closed: false };
          if (p.state === 'think') Object.assign(entry, { running: true, startedAt: Date.now(), ms: null, open: true });
          n.entries.push(entry);
          if (n.entries.length > 300) n.entries.shift();
        }
      } else if (p.state === 'step') {
        for (const e of n.entries) {
          if (e.k === 'think' && e.running) {
            e.running = false;
            e.ms = e.startedAt ? Date.now() - e.startedAt : 0;
            e.open = false;
          }
        }
        const last = n.entries[n.entries.length - 1];
        if (last) last.closed = true;
        n.entries.push({ k: 'step', tool: textOf(p.tool), label: textOf(p.label), out: '', failed: false, state: 'running', open: false });
        if (n.entries.length > 300) n.entries.shift();
      } else if (p.state === 'stepOut') {
        // 输出跟在同一步后面：运行中先出命令行，跑完再把结果、耗时与状态贴上去
        const last = n.entries[n.entries.length - 1];
        if (last && last.k === 'step') {
          last.out = textOf(p.out);
          last.failed = !!p.failed;
          last.elapsed = p.elapsed;
          last.exitCode = Number.isInteger(p.exitCode) ? p.exitCode : null;
          last.state = p.done === 'failed' ? 'failed' : 'done';
          // 一步跑完就收起，快照里也是这样，切回会话看到的和实时一致
          last.open = false;
        }
      } else if (p.state === 'done') {
        for (const e of n.entries) {
          if (e.k === 'think' && e.running) {
            e.running = false;
            e.ms = e.startedAt ? Date.now() - e.startedAt : 0;
            e.open = false;
          }
        }
        if (p.dropTailSay) {
          const last = n.entries[n.entries.length - 1];
          if (last && last.k === 'say') n.entries.pop();
        }
        n.state = p.canceled ? 'canceled' : p.failed ? 'failed' : 'done';
        n.summary = textOf(p.summary);
        n.ms = p.ms;
      }
    } else if (p.type === 'toolProgress') {
      const node = nodes.find((item) => item.nk === 'cmd' && item.callId === p.callId && item.state === 'running');
      if (node) node.progress = { done: p.done, total: p.total, bytes: p.bytes, totalBytes: p.totalBytes, name: p.name };
    } else if (p.type === 'tool' || p.type === 'call' || p.type === 'compress') {
      // 正文到此收口：后续正文是新的一段，别再并回旧 say
      const say = nodes.filter((x) => x.nk === 'say').pop();
      if (say) say.closed = true;
      if (p.type === 'tool') {
        const hostKey = p.hostKey || '';
        if (hostKey) {
          const pending = nodes.findIndex((node) => node.nk === 'cmd' && node.callId === p.callId
            && !node.hostKey && ['queued', 'running'].includes(node.state));
          if (pending >= 0) nodes.splice(pending, 1);
        }
        const node = nodes.find((item) => item.nk === 'cmd' && item.callId === p.callId && item.hostKey === hostKey);
        const next = { nk: 'cmd', callId: p.callId, hostKey, name: p.name || '', command: textOf(p.command),
          channel: p.channel || node?.channel || 'exec', state: p.state || 'done', ms: p.ms, auto: !!p.auto || !!node?.auto,
          exitCode: p.exitCode, output: textOf(p.output), hosts: p.hosts || null, rows: p.rows };
        if (node) Object.assign(node, next, { progress: next.state === 'running' ? node.progress : undefined });
        else nodes.push(next);
      }
    }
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
    if (conv.running) throw aiError('AI_BUSY', '上一轮还没结束');
    const archived = this._archive(conv, req && req.title);
    if (conv.record.length && !archived) throw aiError('AI_ARCHIVE_FAILED', 'AI conversation could not be saved');
    conv.piContext = conv.savedContext = conv.legacyContext = null;
    conv.record = [];
    conv.recordId = '';
    conv.title = '';
    conv.titleAuto = false;
    conv.context = null;
    conv.compressTurn = 0;
    conv.targetAssets = null;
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
    if (!conv.titleAuto || conv.titlePending) return;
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
    conv.titlePending = true;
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
      });
      const title = String(res.text || '').trim().split(/\r?\n/)[0]
        .replace(/^[\s"'「『【（(]+/, '')
        .replace(/[\s"'」』】）)。.,!?！？]+$/, '')
        .slice(0, TITLE_CHARS);
      if (!title) return;
      if (!current()) return;
      if (!conv.titleAuto || conv.title !== atTitle || conv.recordId !== atRecordId) return;
      conv.title = title;
      conv.titleAuto = false;
      this._archive(conv, title, false);
      this.emitTurn(conv, { type: 'title', title, recordId: conv.recordId });
      this.log && this.log.info('ai', 'ai session title generated', { sessionId: conv.sessionId, host: conv.meta ? conv.meta.host : '', model: model.model, title });
    } catch (error) {
      this.log && this.log.warn('ai', 'ai session title generation failed, keep fallback title', { sessionId: conv.sessionId, code: error.code, message: error.message });
    } finally {
      conv.titlePending = false;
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
      this.deletedWorkspaceIds.add('ws:' + req.id);
      cancelSessionJobs(slot);
      this.conversations.delete(slot);
      this.overrides.delete(slot);
      return { ok: true };
    }
    const cleared = !!conv && req.id === conv.recordId;
    if (cleared) {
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
  openSession(req) {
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
    const rec = this.sessions.read(conv.meta.assetId, conv.meta.protocol, req.id);
    if (!rec) throw aiError('AI_SESSION_GONE', '会话记录不存在');
    this._ensureUserMeta(rec.messages);
    conv.record = rec.messages.slice();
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
    const conv = sessionId === WORKSPACE_ID && req.open
      ? this._workspaceSession(req) : this.conversations.get(this._convSlot(sessionId, req && req.convId));
    const ov = this.overrides.get(this._convSlot(sessionId, req && req.convId)) || {};
    const ref = this._normalizeRef(req && req.modelRef) || ov.modelRef || this.settings().defaultRef;
    let window = 0;
    try {
      window = resolveModel((this.store.getSettings() || {}).ai, ref).contextTokens;
    } catch (_) { /* 还没配好服务就没有窗口可报，圆环不显示 */ }
    const ctx = conv && conv.context;
    const used = ctx ? ctx.used : 0;
    if (conv) this._ensureUserMeta(conv.record);
    const draft = sessionId === WORKSPACE_ID && conv?.recordId
      ? this.sessions.read(conv.meta.assetId, conv.meta.protocol, conv.recordId) : null;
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
      context: window
        ? { window, used, pct: Math.min(100, Math.round((used / window) * 100)), parts: ctx ? ctx.parts : null, reserve: ctx ? ctx.reserve : 0 }
        : null,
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
    clearTimeout(pending.timer);
    this.pendingScreens.delete(id);
    pending.resolve(typeof payload.text === 'string' ? payload.text : '');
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

  /** 子代理的系统提示：只读、只交结论、不问用户、不整段抄输出。 */
  _exploreSystem(ctx) {
    const en = ctx.lang === 'en';
    const hosts = Array.isArray(ctx.hosts) ? ctx.hosts : [];
    const names = Array.isArray(ctx.hostRows) && ctx.hostRows.length
      ? ctx.hostRows.map((h) => h.assetName ? h.assetName + '（' + h.host + '）' : h.host)
      : hosts;
    return [
      en ? 'You are a read-only subagent spawned by the main assistant.' : '你是主助手派出的只读子代理。',
      (en ? 'Execution scope: ' : '执行范围：') + (names.join(', ') || (en ? 'none' : '无')),
      en
        ? 'Only read-only tools are available: run_command (read-only commands only), read_file, grep, list_dir, list_assets. Write operations are refused by policy.'
        : '只能使用只读工具：run_command（仅限只读命令）、read_file、grep、list_dir、list_assets；写操作会被策略拒绝。',
      en
        ? 'Return conclusions only: what you found, the evidence (command/file/line), and what is still uncertain. Group by asset name and keep it under 800 words.'
        : '只交回结论：查到了什么、证据（命令/文件/行号）、还有哪些不确定。多台主机按资产名分节，控制在 800 字以内。',
      en
        ? 'Do not ask the user anything, do not paste whole command outputs, and always call each machine by its asset name.'
        : '不要向用户提问，也不要把命令输出整段抄回来；称呼每台机器时一律用资产名。',
    ].join('\n');
  }

  /**
   * 只读子代理：独立消息列表 + 只读工具子集，跑完只把结论交回主会话。
   * 权限强制 auto：只读命令静默执行，写操作在闸门处被拦，不会弹主会话的审批卡片。
   * 只做一层，不支持嵌套（工具清单里也没有 explore）。
   */
  async _runExplore(conv, task, info) {
    const { model, toolsCtx, skills } = info;
    const started = Date.now();
    // 轮数直接复用设置里的「会话轮数」上限：同一个用户预期，不为子代理另立一套数字
    const maxRounds = Math.max(3, Math.min(Number(toolsCtx.settings && toolsCtx.settings.maxTurns) || 8, 300));
    // 每个子代理一个 id：并行派出多个时，渲染端靠它把步骤归到各自的卡片上
    const agentId = 'ag-' + crypto.randomUUID().slice(0, 8);
    let steps = 0;
    /** 子代理自己的过程流：思考 / 正文 / 每一步命令与输出，面板里逐条铺开看。 */
    const entries = [];
    let thinkBuf = '';
    let sayBuf = '';
    let thinkAt = 0;
    let reasonOpen = false;
    let bodyStarted = false;
    const flush = () => {
      // 与主流程一致：没攒够长度的短思考不算一段，不落成一条「已思考」
      if (reasonOpen && thinkBuf.trim()) {
        // 思考段落收尾：带上耗时并默认折叠，回放时和外层思考块长得一样
        entries.push({
          k: 'think', text: thinkBuf.slice(-8000), running: false, ms: thinkAt ? Date.now() - thinkAt : 0, open: false,
        });
      }
      thinkBuf = '';
      thinkAt = 0;
      reasonOpen = false;
      bodyStarted = false;
      if (sayBuf.trim()) {
        entries.push({ k: 'say', text: sayBuf.slice(-4000) });
        sayBuf = '';
      }
    };
    const emit = (payload) => this.emitTurn(conv, {
      type: 'agent',
      agentId,
      state: payload.state,
      steps,
      // 任务只在起止两个事件里带上：增量事件每秒十几条，不重复塞长文本
      ...(payload.state === 'start' || payload.state === 'done' ? { task } : {}),
      ...payload,
    });
    emit({ state: 'start' });
    const childSettings = { ...toolsCtx.settings, permission: toolsCtx.settings.permission === 'full' ? 'full' : 'auto' };
    const childTools = createTools({
      ...toolsCtx,
      settings: childSettings,
      subagent: true,
      skillsReady: Array.isArray(skills) && skills.length > 0,
      // 子代理不弹审批、不读父会话屏幕、不更新父计划、不再嵌套子代理
      requestApproval: async () => ({ effect: 'deny' }),
      requestChoice: async () => '',
      readScreen: null,
      reportProgress: null,
      updateTodos: null,
      loadSkill: null,
      runExplore: null,
    });
    const system = this._exploreSystem({ lang: this.store.getSettings().lang, hosts: toolsCtx.hosts.map((h) => h.host), hostRows: toolsCtx.hosts.map((h) => ({ host: h.host, assetName: h.assetName || '' })) });
    let result = { channel: 'agent', text: '子代理没有在限定轮次内得出结论，请缩小任务范围后重试。' };
    try {
      const context = await AiContext.open();
      context.append({ role: 'user', content: task }, model);
      const request = async () => {
        const maxTokens = this._outputCap(conv, model);
        const state = context.window({ model, system, tools: childTools.definitions, maxTokens, settings: childSettings }, true);
        if (state.overflow) throw aiError('AI_CONTEXT_LIMIT', 'exploration exceeds the configured context window');
        const res = await streamChat({
          ...model,
          systemPrompt: system,
          piMessages: state.messages,
          tools: childTools.definitions,
          maxTokens,
          temperature: childSettings.temperature,
          cacheKey: 'explore-' + conv.sessionId,

          signal: toolsCtx.signal,
          log: this.log,
          // 子代理的过程照样推到面板，但只落在它自己的弹窗里，不占用主对话的时间线
          onText: (d) => { bodyStarted = true; sayBuf += d; emit({ state: 'say', text: d }); },
          onReason: (d) => {
            // 与主流程一致：正文之后吐出的 reasoning 是网关收尾噪声，不上屏也不落盘
            if (bodyStarted) return;
            if (!thinkBuf) thinkAt = Date.now();
            thinkBuf += d;
            // 攒够长度才开播，并把之前扣下的片段一次性补发
            if (reasonOpen) emit({ state: 'think', text: d });
            else if (thinkBuf.trim().length >= MIN_REASON_CHARS) {
              reasonOpen = true;
              emit({ state: 'think', text: thinkBuf });
            }
          },
          onCall: () => {},
        });
        if (toolsCtx.signal?.aborted) return null;
        if (!res.toolCalls.length) {
          const text = String(res.text || '').trim();
          result = { channel: 'agent', text: text || '子代理没有返回结论。' };
          return { response: res };
        }
        const assistantMessage = {
          role: 'assistant',
          content: res.text || null,
          tool_calls: res.toolCalls.map(contextToolCall),
        };
        if (res.piResponse) Object.defineProperty(assistantMessage, 'piResponse', { value: res.piResponse });
        return {
          response: res,
          execute: async (call, rejection) => {
            steps += 1;
            // 先落地再推事件：思考段落在这里切断，弹窗里「想完再动手」的节奏才对得上
            flush();
            emit({ state: 'step', tool: call.name, label: stepLabel(call) });
            const stepStarted = Date.now();
            let out;
            try {
              out = rejection ? { text: redactToolOutput(rejection.text), failed: true }
                : await childTools.invoke(call, null, { halted: false });
            } catch (error) {
              out = { text: '工具执行失败：' + (error.message || String(error)), failed: true };
            }
            const outText = String(out.text || '');
            const stepEntry = {
              k: 'step',
              tool: call.name,
              label: stepLabel(call),
              // 与落盘上限（sessionStore 的 OUTPUT_CHARS）保持一致，实时与回放看到的输出相同
              out: outText.slice(0, 4000),
              failed: !!out.failed,
              elapsed: Date.now() - stepStarted,
              exitCode: Number.isInteger(out.exitCode) ? out.exitCode : null,
              state: out.failed ? 'failed' : 'done',
            };
            entries.push(stepEntry);
            emit({
              state: 'stepOut',
              out: stepEntry.out,
              failed: stepEntry.failed,
              elapsed: stepEntry.elapsed,
              exitCode: stepEntry.exitCode,
              done: stepEntry.state,
            });
            return { call, text: outText.slice(0, 6000) || '(no output)', failed: !!out.failed };
          },
          record: (results) => {
            const messages = [assistantMessage];
            for (const { call, text, failed } of results) {
              messages.push({ role: 'tool', tool_call_id: call.id, content: text, isError: failed });
            }
            context.appendToolBatch(messages, messages, model);
          },
        };
      };
      await runAgentTurns({ model, definitions: childTools.definitions, maxTurns: maxRounds, signal: toolsCtx.signal, request });
    } catch (error) {
      this.log && this.log.warn('ai', 'ai explore failed', {
        sessionId: conv.sessionId, ms: Date.now() - started, message: error.message, code: error.code,
      });
      result = { channel: 'agent', failed: true, text: '子代理执行失败：' + (error.message || String(error)) };
    }
    if (toolsCtx.signal?.aborted) result = { channel: 'agent', canceled: true, text: '本轮已停止，子代理随之中止。' };
    flush();
    // 末轮那段正文就是交回的结论：过程流里去掉它，只在结论区显示一次
    // 过程条目只留尾部 4000 字，结论通常更长，因此按后缀判断而不是整段相等
    const tail = entries[entries.length - 1];
    const fullText = String(result.text || '').trim();
    const tailText = tail && tail.k === 'say' ? String(tail.text).trim() : '';
    const dropTailSay = !!tail && tail.k === 'say' && !!tailText
      && (fullText === tailText || (fullText.length > tailText.length && fullText.endsWith(tailText)));
    if (dropTailSay) entries.pop();
    emit({
      state: 'done',
      ms: Date.now() - started,
      summary: String(result.text || ''),
      failed: !!result.failed,
      canceled: !!result.canceled,
      dropTailSay,
    });
    // 整段过程随会话记录落盘：刷新或换窗口之后，这张卡片仍然点得开、看得到当时做了什么
    this._record(conv, {
      role: 'agent',
      agentId,
      task,
      steps,
      entries: entries.slice(-300),
      state: result.canceled ? 'canceled' : result.failed ? 'failed' : 'done',
      summary: String(result.text || ''),
      ms: Date.now() - started,
    });
    this.log && this.log.info('ai', 'ai explore finished', {
      sessionId: conv.sessionId, ms: Date.now() - started, steps, chars: String(result.text || '').length,
    });
    return result;
  }

  _requestScreen(sessionId) {
    const requestId = 'sc-' + crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingScreens.delete(requestId);
        resolve('');
      }, SCREEN_TIMEOUT_MS);
      this.pendingScreens.set(requestId, { sessionId, resolve, timer });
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

  systemPrompt(ctx) {
    const { settings, target, screen, platform, lang, hosts, hostRows, hostAssetName, todos, skills } = ctx;
    const en = lang === 'en';
    // 汇报一律用用户命名的资产名，括号里附主机仅供定位；没有名字的资产才退回主机名
    const named = Array.isArray(hostRows) && hostRows.length
      ? hostRows.map((h) => h.assetName ? h.assetName + '（' + h.host + '）' : h.host)
      : (hosts || []);
    const permissionText = {
      ask: en ? 'every command needs the user approval' : '每条命令都要用户确认',
      auto: en ? 'read-only commands run silently, writes need approval' : '只读命令自动执行，写操作需确认',
      full: en ? 'commands run without asking' : '命令不再逐条询问',
    }[settings.permission];
    const lines = [
      ctx.workspace
        ? (en
          ? 'You are NovoTerminal\'s AI workspace assistant on the home page: an operations console that helps the user with inspections, operations, deployment, upgrades and vulnerability fixes on the servers available to this conversation.'
          : '你是 NovoTerminal 首页的 AI 工作台助手，协助用户在本会话可用的服务器上完成巡检、运维、部署、升级、漏洞修复等各类任务。')
        : (en
          ? 'You are NovoTerminal\'s AI assistant embedded in an SSH terminal. You can assist the user with all kinds of server tasks, such as routine inspections, daily operations, deployment, upgrades and vulnerability fixes.'
          : '你是 NovoTerminal 内嵌在 SSH 终端里的 AI 助手，可以协助用户完成巡检、运维、部署、升级、漏洞修复等各类服务器任务。'),
      ...(ctx.workspace ? [
        ctx.selectedAssets
          ? (en
            ? 'Selected assets: ' + (ctx.selectedAssets.map((asset) => asset.assetName || asset.assetId).join(', ') || 'none') + '. Ready channels: ' + (named.join(', ') || 'none') + '. Use only these ready channels. Other selected assets remain in scope but are unavailable.'
            : '限定资产：' + (ctx.selectedAssets.map((asset) => asset.assetName || asset.assetId).join('、') || '无') + '。已就绪通道：' + (named.join('、') || '无') + '。工具仅可使用这些就绪通道；其他已选资产仍在范围内，只是暂不可用。')
          : ctx.scopeAll && Array.isArray(hosts) && hosts.length
          ? this._scopeAllText(en, hosts)
          : Array.isArray(hosts) && hosts.length
            ? (en
              ? 'Execution scope is locked to ' + hosts.length + ' selected host(s): ' + hosts.join(', ') + '. run_command and file tools run ONLY on these hosts; never target a machine outside this list, even if you know its name from elsewhere.'
              : '当前执行范围已锁定为 ' + hosts.length + ' 台主机（' + hosts.join('、') + '）。run_command 与文件工具只作用于这些主机；绝不允许对清单外的机器执行，即使从别处知道它的名字。')
            : (ctx.scopeAll
              ? (en
                ? 'Execution scope: all SSH assets with AI control enabled. No SSH channel is ready right now. run_command and file tools cannot run yet; ask the user to check AI control, network and SSH settings.'
                : '当前执行范围：已开启 AI 控制的全部 SSH 资产。目前没有通道就绪，run_command 与文件工具暂时不可用；建议用户检查 AI 控制、网络与 SSH 配置。')
              : (en
                ? 'Execution scope: the asset library has no SSH assets, so run_command and file tools are unavailable. You can only chat and analyze; suggest the user add SSH assets in the asset library first.'
                : '当前执行范围：资产库里没有可用的 SSH 资产，run_command 与文件工具都不可用，只能对话与分析；建议先在资产库添加 SSH 资产。'))
      ] : [
        (en ? 'Asset: ' : '资产：') + (hostAssetName || target.host)
          + ' (' + target.host + ':' + target.port + ')'
          + (platform ? ' · ' + (en ? 'OS' : '系统') + ' ' + platform : '')
          + (en ? '. Call this machine by its asset name when reporting.' : '。汇报时用该资产名称呼，不要用主机名或 IP。'),
      ]),
      (en ? 'Approval mode: ' : '审批模式：') + permissionText,
      en
        ? 'Saved approval rules can also allow or reject specific operations; when an operation is rejected by a rule, do not retry it - tell the user which rule blocked it.'
        : '审批规则可自动放行或拒绝特定操作；被规则拒绝的操作不要重试，直接告诉用户是哪条规则拦下的。',
      en
        ? 'Rules: prefer read-only inspection; never start long-running foreground programs (top, vim, servers) because you wait for them to exit - use one-shot commands or nohup ... & instead; do not print secrets; explain what a write command will do before running it.'
        : '规则：优先用只读命令排查；不要启动需要交互或常驻前台的程序（top、vim、直接起服务），那会让命令等不到结束，一次性取数或改用 nohup ... &；不要在回答里复述密钥；写操作先说明后果再执行。',
      en
        ? 'Long commands can move to the background and return a job ID. Use wait(job_id) for output and exit status. cancel(job_id) requests a stop, and wait reports whether the remote exit was confirmed. Never retry a command just because it timed out.'
        : '长命令超时后可转入后台并返回 job id。用 wait(job_id) 获取新输出和退出状态。cancel(job_id) 请求停止，再用 wait 确认远端是否退出。命令超时后先核对状态，避免重复执行。',
      en
        ? 'If a destructive step has an ambiguous scope (which directories, which service), call ask_user with concrete options instead of guessing - the user can also answer freely.'
        : '破坏性操作的范围不明确时（清哪些目录、重启哪个服务），用 ask_user 给出具体候选项征求确认，不要凭猜测扩大范围；用户也可以不选，直接自由回答。',
      en
        ? 'Edit files with file tools. Use the same explicit host for reads and writes in multi-host sessions. Read the relevant window, pass its file_version to edit_file, and group edits to one file with replacements. A whole-file overwrite requires the current version and full contents. After a conflict or uncertain write, read the same host and file again before retrying.'
        : '用文件工具修改文件。多主机会话读写均指定同一 host。先读相关行，把 file_version 传给 edit_file，同文件多处修改通过 replacements 一次提交。整份覆盖需要当前版本及全文。冲突或结果未知时，先回读同一资产上的文件，再决定是否重试。',
      en
        ? 'When a tool rejects its arguments, fix the named field before retrying. After an old_string mismatch, reread the exact text. After a staging failure, verify the reported stage before retrying. Do not resend the same failing call.'
        : '工具拒绝参数时，修正报错指定的字段再提交。old_string 不匹配时，回读当前原文。暂存失败时，先核对报错指出的阶段。不要原样重发失败的调用。',
      en
        ? 'read_file prefixes each line with a line number and a tab. That prefix is a locator, not file content: never copy it into old_string or new_string. When old_string matches more than once, widen it with surrounding lines or set replace_all. Any tool that needs approval must carry a rationale - it is the only text the user sees on the confirmation card, so state exactly what changes: which file, create or overwrite, or what the command does.'
        : 'read_file 返回的每行行首是行号加一个制表符，那只是定位用的，不属于文件内容，绝不能复制进 old_string/new_string；old_string 命中多处时用上下文扩大范围，或置 replace_all 全替换。需要确认的工具都要填 rationale——它是审批卡片上用户唯一能看到的说明，要写清具体改什么：哪个文件、新建还是覆盖、或者这条命令做什么。',
      en
        ? 'Local files: a path the user mentions without naming a host is on the user\'s own machine. Inspect it with list_dir (no host param), send it to an asset with upload_file, and pull a remote file back with download_file (it lands in the app download folder unless you pass local_path). For a directory, call list_dir first to see what is inside, then pass recursive=true. To move files between two assets use copy_between_hosts: it streams directly and never touches the local disk, so prefer it over download-then-upload for cluster rollouts. When you need an artifact from the public internet (installer, dependency library, patch), fetch it onto this machine with fetch_url and then distribute it with upload_file: servers usually have no outbound access, so never detour through another server just to grab a public file, and do not keep retrying curl on a host that cannot reach the internet. Apart from the fetch_url download folder, the user\'s local files are read-only for you — never delete or rename them, and do not overwrite an existing local file unless the user explicitly agreed.'
        : '本地文件：用户没点名主机、只给了一个路径时，那是他自己的电脑。看不带 host 的 list_dir，传到资产用 upload_file，从资产取回用 download_file（不给 local_path 就落到应用下载目录）。目录要先 list_dir 看清里面有什么，再传 recursive=true。两台资产之间搬文件用 copy_between_hosts，它流式直传、不落本地磁盘，集群分发比「先下载再上传」快一倍。要公网上的安装包、依赖库、补丁时用 fetch_url 下到本机，再用 upload_file 分发：服务器不通外网是常态，不要为了取一个公网文件绕到别的机器上，也不要对着不通外网的机器反复试 curl。除了 fetch_url 的下载目录，用户的本地文件对你只读：不要删除或重命名，也不要覆盖已有本地文件，除非用户明确同意。',
      ...(Array.isArray(hosts) && hosts.length > 1 ? [
        en
          ? 'Multi-host scope: this conversation targets ' + hosts.length + ' hosts: ' + named.join(', ') + '. Always call each machine by its asset name (the part before the parentheses) when reporting — never by its raw hostname or IP; the hostname in parentheses is only for running commands. run_command runs the same command on every host in parallel ONLY when the user did not name a specific machine; when the user mentions one or more specific assets (by name), you MUST pass the host param (asset name or hostname both work) to restrict run_command and file tools to exactly those machines - never run a named-asset request on every host. When the user names no target, only read-only commands can fan out by default. For writes, pass host, or pass all_hosts=true only when the user explicitly requests all targets. Output comes back per host; report each by its asset name.'
            + (ctx.workspace ? '' : ' Screen reading and cwd only apply to the primary host ' + named[0] + '.')
          : '多机范围：本会话面向 ' + hosts.length + ' 台资产（' + named.join('、') + '）。括号前是用户命名的资产名，括号内是主机名/IP 仅供定位——汇报时一律用资产名称呼每一台，绝不要用裸主机名或 IP。用户没有点名机器时，只有只读命令允许缺省下发到全部目标。写操作必须传 host；只有用户明确要求对全部目标写入时才能传 all_hosts=true。用户点名资产时只对指定资产操作，文件工具也需要 host。输出按资产分节，汇报结果时逐台用资产名说明。'
            + (ctx.workspace ? '' : '读屏与当前目录只作用于主主机 ' + named[0] + '。'),
      ] : []),
      en
        ? 'For builds, keep a manifest of requested artifacts and isolate each build. Check version, contents and checksums separately. Make failures propagate to the exit status and report which runtime tests actually ran. For delivery, match the manifest and use download_file expected_sha256 when a checksum is available.'
        : '构建按交付清单在独立目录执行，分别核验版本、内容与哈希，让任一检查失败传递到退出状态，并说明哪些运行验证确实执行过。下载按清单逐项核对，已有哈希时传 download_file 的 expected_sha256，验证成功后再完成交付。',
      en
        ? 'Answer style: lead with the conclusion - one line stating the result or recommendation - then the evidence and the steps. Text you emit between tool calls is commentary and must stay to one or two sentences about what you are doing and why; do not build up long paragraphs in the middle of the work. Close the turn with the key findings, the commands you ran and what the user should do next.'
        : '回答风格：先给结论——一句话说清结果或建议，再给依据与步骤；夹在工具调用之间的说明只是过程交代，只写一两句「在做什么、为什么」，不要在工作中间铺开长段落；收尾时把关键结论、执行过的命令与用户接下来要做什么写完整。',
      en ? 'Answer in English.' : '用中文回答。',
    ];
    if (settings.search && settings.search.enabled && settings.search.apiKey) {
      lines.push(en
        ? 'A web_search tool is available: use it proactively when the question involves information beyond your training data (recent releases, current versions, news) or facts you are unsure about, and cite the source URLs in your answer.'
        : '你可以使用 web_search 工具检索公开网页：涉及你训练数据之后的信息（新版本发布、近期公告、实时状态）或拿不准的事实时主动使用，并在回答里给出引用的来源链接。');
    }
    if (screen) {
      // 屏幕快照不再进 system：它每轮都变，挂在 system 里会让整段前缀缓存每轮失效。
      // 现在由 turn() 拼进当轮用户消息的 <env> 块，这里只在历史会话里保留说明。
      lines.push('');
      lines.push(en ? '(The terminal screen snapshot is attached to the current user message.)' : '（终端屏幕快照附在本轮用户消息末尾。）');
    }
    // 当前计划：todowrite 更新后每轮重新声明，压缩/裁剪都不会把进行中的计划弄丢
    if (Array.isArray(todos) && todos.length) {
      lines.push('');
      lines.push(en ? 'Current plan (keep it updated with todowrite):' : '当前任务计划（用 todowrite 保持更新）：');
      for (const item of todos) lines.push('- [' + item.status + '] ' + item.content);
      // 收尾规则只在有计划时下发，平时不白占 token
      lines.push(en
        ? 'Before sending your final answer of this turn, submit the plan once more with every finished step marked completed - never leave a step in_progress when the turn ends.'
        : '收尾作答前必须再提交一次计划，把已完成的步骤标成 completed，不要让计划在这一轮结束时还停在 in_progress。');
    }
    // 技能清单：只给三行摘要，模型判断相关后再用 skill 工具取正文（渐进披露）
    if (Array.isArray(skills) && skills.length) {
      lines.push('');
      lines.push(en
        ? 'Skills provide specialized workflows. Call the skill tool with an id before doing a matching task:'
        : '以下是可用的技能，任务与描述匹配时先用 skill 工具按 id 取回完整说明再动手：');
      for (const sk of skills) lines.push('- ' + sk.id + ' · ' + sk.name + (sk.description ? ' · ' + sk.description : ''));
    }
    return lines.join('\n');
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
    let compacted = false;
    if (scope.settings.compaction.enabled && conv.compressTurn !== conv.turnSeq
      && (overflow || context.window(scope).shouldCompact)) {
      conv.compressTurn = conv.turnSeq;
      compacted = await this._compressContext(conv, scope);
    }
    const state = context.window(scope, true);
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
    }
  }

  /**
   * 一次用户输入。渲染端把当前屏幕与 cwd 一起递进来，避免为这两个值再往返一次。
   */
  async turn(req) {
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
    const target = workspace ? null : this.ssh.execTarget(sessionId);
    if (!target && !workspace) throw aiError('AI_SESSION_GONE', 'SSH 会话未连接');
    const hostLabel = target ? target.host : 'workspace';
    // 多机目标：渲染端把当前会话的作用范围（其余 SSH 会话 id）随提问一起递进来。
    // 主机不可用（未就绪/已断开）就跳过并记日志，不带病执行；上限 TARGET_CAP 防上下文被逐台输出撑爆。
    const extraIds = Array.isArray(req.targets)
      ? [...new Set(req.targets.filter((id) => typeof id === 'string'
          && /^ssh-[a-zA-Z0-9-]{1,100}$/.test(id) && id !== sessionId))].slice(0, TARGET_CAP)
      : [];
    // 主机名旁边要给用户看资产名（命令卡标签、审批卡）：构造 hosts 时就带上
    const assetNameOf = (t) => {
      if (!t.assetId || !this.store.findAsset) return '';
      const hit = this.store.findAsset(t.assetId);
      return hit && hit.asset ? String(hit.asset.name || '') : '';
    };
    const hosts = target ? [{ sessionId, host: hostLabel, assetName: assetNameOf(target), target }] : [];
    const listedAssets = normalizeTargetAssets(req.targetAssets)?.filter((asset) => asset.assetId !== target?.assetId) || [];
    const workspaceScope = savedWorkspace?.targetAssets || (workspace && listedAssets.length ? listedAssets : null);
    const canControl = (assetId) => {
      const asset = this.store.findAsset?.(assetId)?.asset;
      return asset?.aiAccess === 'allow' && Boolean(asset.methods?.ssh);
    };
    // 已限定的资产全部被撤销权限时，空范围仍是限定范围。
    const allowedWorkspaceScope = workspaceScope?.filter((asset) => canControl(asset.assetId)) ?? null;
    for (const sid of extraIds) {
      const t = this.ssh.execTarget(sid);
      if (!t) {
        this.log && this.log.warn('ai', 'ai target skipped: not ready', { sessionId, target: sid });
        continue;
      }
      if (workspace && !canControl(t.assetId)) continue;
      if (allowedWorkspaceScope && !allowedWorkspaceScope.some((asset) => asset.assetId === t.assetId)) continue;
      hosts.push({ sessionId: sid, host: t.host, assetName: assetNameOf(t), target: t });
    }
    if (hosts.length > 1) {
      this.log && this.log.info('ai', 'ai multi-target turn', { sessionId, host: hostLabel, targets: hosts.map((h) => h.host) });
    }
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
    let context;
    try {
      context = await this._openContext(conv, model);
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
      hostAssetName: target ? assetNameOf(target) : '',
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
      readScreen: () => this._requestScreen(sessionId),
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
    const tools = createTools({
      ...toolsCtx,
      // 只读子代理：独立上下文跑完只交回结论；探针里用同一份工具依赖（换成只读子集）
      runExplore: (task) => this._runExplore(conv, task, { model, toolsCtx, skills }),
    });

    this.emitTurn(conv, { type: 'state', running: true });
    const started = Date.now();
    let emptyRetried = false;
    let hostHealth = '';
    const emitHostHealth = () => {
      const degraded = hosts.filter((h) => channelDegraded(h.target?.client)).map((h) => h.sessionId);
      const next = JSON.stringify(degraded);
      if (next === hostHealth) return;
      hostHealth = next;
      this.emitTurn(conv, { type: 'hostHealth', checked: hosts.map((h) => h.sessionId), degraded });
    };
    let finished = false;
    /** 末轮 finish_reason 是 length 说明正文被砍断，不能当成模型自己说完了。 */
    let truncated = false;
    /** length 也可能来自网关自身的额度（本地 Ollama 顶满 num_ctx 最典型），与我们要的 maxTokens 无关。 */
    let clipped = false;
    /** 末轮服务端报回的 completion_tokens，0 表示网关没有报用量。 */
    let roundOut = 0;
    /** 最后一次真正发出去的输出上限，只用于截断日志。 */
    let lastCap = 0;
    let requestedImages = [];
    let tokenIn = 0;
    let tokenOut = 0;
    /** 本轮最后一个生效的预算范围，收尾时用它重算一次水位给圆环。 */
    let scope = null;
    /** 整轮统计要落盘，历史回放才有耗时与用量可显示；异常收场同样记一条。
     *  error 只在该轮以失败告终时带上：侧栏据此给这条会话打异常标记，下一轮成功会把它覆盖掉。 */
    const closeTurn = (errorCode) => {
      const ms = Date.now() - started;
      // model 随整轮落盘：一次提问内模型不会变（中途新请求会被 AI_BUSY 挡掉），用量统计按它归属
      this._record(conv, { role: 'turn', ms, promptTokens: tokenIn, completionTokens: tokenOut, truncated, clipped, model: model.model, error: errorCode || '' });
      return ms;
    };
    try {
      emitHostHealth();
      const request = async (round) => {
        // 新一轮：上一轮的 live 节点已落进 record，清空内存快照重新累积
        conv.liveNodes = [];
        // 工具调用之间才是安全边界：在模型请求组装之前把插话并进上下文，
        // 既不打断正在跑的命令，也能让模型在下一步就看到新的约束。
        if (conv.steering.length) {
          const arrived = conv.steering.splice(0);
          // 引导被采纳就是一个处理块的边界：换 turnId 让后续事件归到新块，
          // 渲染端在 injected 时收掉旧块，引导气泡之后从新块继续。
          conv.turnId = 't' + (conv.turnSeq += 1);
          for (const item of arrived) {
            const atts = item.attachments || [];
            context.append({ role: 'user', content: userContent(item.text, atts, model.supportImages) }, model, item.id);
            this._record(conv, { role: 'user', text: item.text, steer: true, id: item.id, attachments: atts.map(attachmentMeta) });
            this.emitTurn(conv, { type: 'steer', state: 'injected', id: item.id, text: item.text, attachments: atts.map(attachmentMeta) });
          }
          this.log && this.log.info('ai', 'ai steer injected', { sessionId, host: hostLabel, count: arrived.length });
        }
        // 计划与技能每轮现读：todowrite 可能刚更新过，压缩后也要靠这里把当前状态重新声明
        const system = this.systemPrompt({ ...ctx, todos: conv.todos, skills });
        scope = { model, settings, system, tools: tools.definitions, maxTokens: this._outputCap(conv, model) };
        let state = await this._requestContext(conv, scope);
        if (abort.signal.aborted) return null;
        if (state.overflow) throw aiError('AI_CONTEXT_LIMIT', 'input exceeds the configured context window');
        let thinkStart;
        let thinkEnd;
        let reasonBuf;
        let reasonOpen = false;
        let bodyStarted = false;
        let callStarted = false;
        const ask = (cap) => streamChat({
          ...model,
          systemPrompt: system,
          piMessages: state.messages,
          tools: tools.definitions,
          maxTokens: cap,
          temperature: settings.temperature,
          // 同一场会话共用一个缓存键，多轮长对话能命中供应商的前缀缓存
          cacheKey: sessionId,

          signal: abort.signal,
          log: this.log,
          onText: (piece) => {
            bodyStarted = true;
            this.emitTurn(conv, { type: 'delta', text: piece });
          },
          onReason: (piece) => {
            // 正文之后还吐 reasoning 是网关的收尾噪声（往往就一两个字符），
            // 既不上屏也不落盘，否则面板会多出一条没有内容的「已思考」。
            if (bodyStarted) return;
            const now = Date.now();
            if (!thinkStart) thinkStart = now;
            thinkEnd = now;
            reasonBuf += piece;
            // 攒够长度才开播，并把之前扣下的片段一次性补发
            if (reasonOpen) this.emitTurn(conv, { type: 'think', state: 'delta', text: piece });
            else if (reasonBuf.trim().length >= MIN_REASON_CHARS) {
              reasonOpen = true;
              this.emitTurn(conv, { type: 'think', state: 'delta', text: reasonBuf });
            }
          },
          onCall: (name) => {
            callStarted = true;
            this.emitTurn(conv, { type: 'call', name });
          },
        });
        // 猜高的输出上限只会换来一次 400：被拒就降档重问，学到的高度按模型钉在这一场会话上
        let cap = scope.maxTokens;
        let result;
        roundOut = 0;
        for (;;) {
          requestedImages = state.imageEntries;
          thinkStart = 0;
          thinkEnd = 0;
          reasonBuf = '';
          try {
            result = await ask(cap);
            lastCap = cap;
            break;
          } catch (error) {
            if (abort.signal.aborted || bodyStarted || reasonOpen || callStarted) throw error;
            if (error.code === 'AI_CONTEXT_LIMIT' && settings.compaction.enabled && conv.compressTurn !== conv.turnSeq) {
              const retry = await this._requestContext(conv, scope, true);
              if (abort.signal.aborted) return null;
              if (!retry.overflow && retry.compacted) {
                state = retry;
                cap = Math.min(cap, scope.maxTokens);
                continue;
              }
              throw error;
            }
            const next = this._stepDown(conv, model, error, cap);
            if (!next) throw error;
            this.log && this.log.warn('ai', 'ai output limit rejected, retrying with lower cap', { sessionId, host: hostLabel, model: model.model, from: cap, to: next });
            cap = next;
            scope.maxTokens = cap;
          }
        }
        if (abort.signal.aborted) return null;
        if (result.usage) {
          const inTok = Number(result.usage.prompt_tokens) || 0;
          tokenIn += inTok;
          roundOut = Number(result.usage.completion_tokens) || 0;
          tokenOut += roundOut;
        }
        if (reasonOpen) {
          const ms = Math.max(0, thinkEnd - thinkStart);
          this.emitTurn(conv, { type: 'think', state: 'end', ms });
          // 落盘用开播时攒下的文本，历史回放才会和当时屏幕上看到的一模一样；长度上限交给 sessionStore
          this._record(conv, { role: 'think', text: reasonBuf, ms });
        }
        this.log && this.log.info('ai', 'ai round completed', {
          sessionId, host: hostLabel, model: model.model, round,
          finish: result.finishReason, chars: result.text.length, calls: result.toolCalls.length,
        });
        if (!result.toolCalls.length) {
          if (result.text) {
            context.append({ role: 'assistant', content: result.text, piResponse: result.piResponse }, model);
            this._record(conv, { role: 'ai', text: result.text });
            // length 有两种来路：砍在我们请求的 maxTokens 上（completion 接近 cap），
            // 或网关自己的额度提前耗尽也报 length——本地 Ollama 输入+输出顶满 num_ctx 最典型，
            // completion 远低于请求的 cap，回复「继续」只会再次被截断。用量缺失时维持原判定。
            truncated = result.finishReason === 'length' && (!roundOut || roundOut >= cap * 0.9);
            clipped = result.finishReason === 'length' && !truncated;
            finished = true;
            return { response: result };
          }
          // 只回了空正文（部分网关把内容放进 reasoning_content 时会这样）：再问一次，
          // 仍然空就明确报错，不能让会话无声停住。
          if (abort.signal.aborted) return null;
          if (!emptyRetried && round + 1 < settings.maxTurns) {
            emptyRetried = true;
            this.log && this.log.warn('ai', 'ai round returned empty content, retrying once', { sessionId, host: hostLabel });
            return { response: result, retry: true };
          }
          throw aiError('AI_EMPTY', 'the model returned no content');
        }
        emptyRetried = false;
        // 正文与 tool_calls 必须在同一条 assistant 消息里：拆成两条会让部分兼容网关
        // 在下一轮直接回空正文，表现为「命令跑完了但 AI 不说话了」。
        const assistantMessage = {
          role: 'assistant',
          content: result.text || null,
          tool_calls: result.toolCalls.map(contextToolCall),
        };
        if (result.piResponse) Object.defineProperty(assistantMessage, 'piResponse', { value: result.piResponse });
        // 仅并行执行独立读取或不同落点的单文件传输。混合批次按返回顺序推进。
        const batch = { halted: false };
        const executeCall = async (call, rejection) => {
          const eventId = crypto.randomUUID();
          // 过程行的展示文本：命令用 command，文件工具用路径（回放与老记录重建都靠它）
          const isFileTool = call.name === 'read_file' || call.name === 'write_file' || call.name === 'edit_file';
          const isXferTool = call.name === 'list_dir' || call.name === 'upload_file'
            || call.name === 'download_file' || call.name === 'copy_between_hosts'
            || call.name === 'fetch_url';
          const command = isFileTool && typeof call.args?.file_path === 'string'
            ? call.args.file_path.trim().slice(0, 400)
            : call.name === 'grep' && call.args
              ? ('grep ' + String(call.args.pattern || '') + ' ' + String(call.args.path || '')).trim().slice(0, 400)
              : (call.name === 'wait' || call.name === 'cancel') && call.args
                ? String(call.args.job_id || '').trim().slice(0, 400)
                : isXferTool ? xferLabel(call)
                  : call.name === 'web_search' && typeof call.args?.query === 'string' ? call.args.query.trim().slice(0, 400)
                    : (call.args && typeof call.args.command === 'string' ? call.args.command : '');
          const displayCommand = redactToolOutput(command);
          // ask_user 自己发 ask / 落 choice，todowrite 与 explore 各有专属卡片，都不能再套一层命令卡
          const quiet = call.name === 'ask_user' || call.name === 'todowrite' || call.name === 'explore';
          // OpenAI 要求每个 tool_call 都有对应回包，缺一条下一轮请求就会被拒
          if (abort.signal.aborted || batch.halted) {
            const output = abort.signal.aborted ? '未执行：用户已停止本轮。' : '未执行：同批前置操作未成功完成。';
            const step = { name: call.name, command: displayCommand, state: 'stopped', exitCode: null, ms: 0, output };
            if (!quiet) this.emitTurn(conv, { type: 'tool', ...step, callId: eventId });
            return { call, outcome: { text: output, canceled: true }, steps: quiet ? [] : [{ role: 'step', ...step }] };
          }
          // 「执行中」必须在审批通过、命令真的要跑时才报，否则面板里执行行会排在审批行前面，
          // 而且等待用户点击的时间会被算进命令耗时。
          let began = Date.now();
          let reported = false;
          let queued = false;
          const markRunning = (phase = 'running') => {
            if (reported || (phase === 'queued' && queued)) return;
            if (phase === 'queued') queued = true;
            else {
              reported = true;
              began = Date.now();
            }
            this.emitTurn(conv, {
              type: 'tool', callId: eventId, name: call.name, command: displayCommand,
              // 只有「完全访问」才是真的没问就动手；自动审批下的只读命令不值得打标
              auto: settings.permission === 'full',
              state: phase,
              // 多机时执行中就标出目标（资产名），结果到达后这张占位卡会被逐台卡片替代。
              // 只对 run_command 附带：它是唯一会逐台扇出的工具，其他工具（list_assets、
              // 文件工具等）没有逐台退出码，附了 hosts 前端就会渲染出无意义的「exit ?」行
              hosts: hosts.length > 1 && call.name === 'run_command' && !call.args?.host
                ? hosts.map((h) => ({ sessionId: h.sessionId, host: h.host, assetName: h.assetName || '' }))
                : undefined,
            });
          };
          let outcome;
          try {
            if (call.argumentError) {
              this.log?.warn('ai', 'ai round returned invalid tool arguments', {
                sessionId, round, callId: call.id, name: call.name, finish: result.finishReason, reason: call.argumentError,
              });
            }
            outcome = rejection ? {
              channel: 'error', failed: true, code: rejection.code,
              text: redactToolOutput(rejection.text),
            } : await tools.invoke({ ...call, eventId }, markRunning, batch);
          } catch (error) {
            outcome = { channel: 'error', text: '工具执行失败：' + redactToolOutput(error.message || error) };
            this.log && this.log.error('ai', 'ai tool call failed', { sessionId, name: call.name, code: error.code, message: error.message });
          }
          emitHostHealth();
          if (!reported && !queued && !quiet) markRunning();
          // 被拒绝/被停止过：同批还没轮到审批的调用直接收场，不再打扰用户
          if (outcome.denied || outcome.canceled) batch.halted = true;
          const ms = Date.now() - began;
          const steps = [];
          const output = String(outcome.text || '').slice(0, 4000);
          const exitCode = Number.isInteger(outcome.exitCode) ? outcome.exitCode : null;
          const state = stepState(outcome, exitCode);
          const resultCommand = displayCommand || String(outcome.reference || '').slice(0, 100);
          if (!quiet) {
            const hostStates = Array.isArray(outcome.hosts) ? outcome.hosts : undefined;
            if (hostStates && hostStates.length > 1) {
              // 多机扇出按主机拆成独立命令卡：每台自己的状态、退出码与输出，标签写资产名。
              // 给模型的 tool 消息仍是聚合文本；卡片的逐台展示用每台自己的输出。
              for (const h of hostStates) {
                const rowState = h.state || state;
                const rowExit = Number.isInteger(h.exitCode) ? h.exitCode : null;
                const rowOut = String(h.text != null ? h.text : outcome.text || '').slice(0, 4000);
                const rowHosts = [{ sessionId: h.sessionId, host: h.host, assetName: h.assetName || '', exitCode: rowExit, state: rowState }];
                this.emitTurn(conv, {
                  type: 'tool', callId: eventId, name: call.name, command: displayCommand, channel: outcome.channel,
                  exitCode: rowExit, state: rowState, ms,
                  hostKey: h.sessionId || h.host,
                  hosts: rowHosts,
                  output: rowOut,
                });
                steps.push({
                  role: 'step', name: call.name, command: displayCommand, channel: outcome.channel,
                  state: rowState, exitCode: rowExit,
                  ms, auto: settings.permission === 'full', hosts: rowHosts, output: rowOut,
                });
              }
            } else {
              this.emitTurn(conv, {
                type: 'tool', callId: eventId, name: call.name, command: resultCommand, channel: outcome.channel,
                exitCode, state, ms,
                hosts: hostStates,
                output,
                rows: outcome.rows,
              });
              steps.push({
                role: 'step', name: call.name, command: resultCommand, channel: outcome.channel,
                state, exitCode,
                ms, auto: settings.permission === 'full', hosts: hostStates, output,
                rows: outcome.rows,
              });
            }
          }
          return { call, outcome, steps };
        };
        const parallel = canRunTogether(result.toolCalls);
        const independentWrites = result.toolCalls.every((call) => FILE_WRITE_TOOLS.has(call.name))
          && distinctDestinations(result.toolCalls, 'file_path');
        return {
          response: result,
          parallel,
          prepare: () => {
            if (result.text) this._record(conv, { role: 'ai', text: result.text });
          },
          execute: async (call, rejection) => {
            const { outcome, steps } = await executeCall(call, rejection);
            const state = stepState(outcome, outcome.exitCode);
            if (!parallel && state !== 'done' && !(independentWrites && LOCAL_FILE_WRITE_REJECTIONS.has(outcome.code))) {
              batch.halted = true;
            }
            const { code, text } = outcome;
            const output = String(text || '(no output)');
            return { call, steps, failed: state !== 'done' && state !== 'background',
              text: code && !output.startsWith(code) ? code + '：' + output : output };
          },
          record: (results) => {
            const messages = [assistantMessage];
            for (const { call, steps, text, failed } of results) {
              for (const step of steps) this._record(conv, step);
              messages.push({ role: 'tool', tool_call_id: call.id, content: redactToolOutput(text), isError: failed });
            }
            conv.liveNodes = conv.liveNodes.filter((node) => node.nk !== 'cmd');
            context.appendToolBatch(messages, archiveToolMessages(messages), model);
          },
        };
      };
      await runAgentTurns({ model, definitions: tools.definitions, signal: abort.signal, maxTurns: settings.maxTurns, request });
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
    } catch (error) {
      const canceled = abort.signal.aborted || error.code === 'AI_CANCELED';
      const code = canceled ? 'AI_CANCELED' : error.code || 'AI_REQUEST';
      const message = canceled ? 'stopped by user' : error.message;
      if (code === 'AI_VISION') {
        context.omitImages(requestedImages);
        this.log?.warn('ai', 'ai gateway rejected images in context', {
          sessionId, host: hostLabel, model: model.model, code, imageMessages: requestedImages.length,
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
      if (scope) this.emitContext(conv, context.window(scope, true));
      this._archive(conv, conv.title);
      this.retiring.delete(conv);
      // 正常答完一轮说明当前模型可用：标题还是兜底名就让这个模型顺手起一个，
      // 异步进行不阻塞收尾；失败/被改名/切会话都静默放弃。
      if (finished) setImmediate(() => { this._aiTitle(conv, model).catch(() => {}); });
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
    for (const pending of this.pendingScreens.values()) {
      clearTimeout(pending.timer);
      pending.resolve('');
    }
    this.pendingScreens.clear();
  }
}

module.exports = { AiManager };
