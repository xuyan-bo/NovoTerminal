const crypto = require('crypto');
const { redactToolOutput } = require('@/electron/logs/logStore');
const { AiContext } = require('@/electron/ai/turn/aiContext');
const { runAgentTurns } = require('@/electron/ai/turn/aiRuntime');
const { MIN_REASON_CHARS, contextToolCall, aiError } = require('@/electron/ai/turn/messages');
const { explorePrompt } = require('@/electron/ai/turn/aiPrompt');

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

/**
 * 只读子代理：独立消息列表 + 只读工具子集，跑完只把结论交回主会话。
 * 权限强制 auto：只读命令静默执行，写操作在闸门处被拦，不会弹主会话的审批卡片。
 * 只做一层，不支持嵌套（工具清单里也没有 explore）。
 */
async function runExplore(task, info, { conv, emit: emitTurn, record, log, createTools, streamChat, outputCap, lang }) {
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
  const emit = (payload) => emitTurn({
    type: 'agent',
    agentId,
    state: payload.state,
    steps,
    // 任务只在起止两个事件里带上：增量事件每秒十几条，不重复塞长文本
    ...(payload.state === 'start' || payload.state === 'done' ? { task } : {}),
    ...payload,
  });
  emit({ state: 'start' });
  log?.info('ai', 'ai explore started', { sessionId: conv.sessionId, agentId });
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
  const system = explorePrompt({ lang, hosts: toolsCtx.hosts.map((h) => h.host), hostRows: toolsCtx.hosts.map((h) => ({ host: h.host, assetName: h.assetName || '' })) });
  let result = { channel: 'agent', text: '子代理没有在限定轮次内得出结论，请缩小任务范围后重试。' };
  try {
    const context = await AiContext.open();
    context.append({ role: 'user', content: task }, model);
    const request = async () => {
      const maxTokens = outputCap();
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
        log,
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
    log && log.warn('ai', 'ai explore failed', {
      sessionId: conv.sessionId, agentId, ms: Date.now() - started, message: error.message, code: error.code,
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
  record({
    role: 'agent',
    agentId,
    task,
    steps,
    entries: entries.slice(-300),
    state: result.canceled ? 'canceled' : result.failed ? 'failed' : 'done',
    summary: String(result.text || ''),
    ms: Date.now() - started,
  });
  log && log.info('ai', 'ai explore finished', {
    sessionId: conv.sessionId, agentId, ms: Date.now() - started, steps, chars: String(result.text || '').length,
  });
  return result;
}

module.exports = { runExplore };
