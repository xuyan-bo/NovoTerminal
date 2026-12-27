const { aiError, MIN_REASON_CHARS, userContent, attachmentMeta } = require('@/electron/ai/turn/messages');
const { systemPrompt } = require('@/electron/ai/turn/aiPrompt');
const { toolBatch } = require('@/electron/ai/turn/toolBatch');

async function requestRound(turn, round) {
  const {
    conv, context, model, tools, ctx, settings, skills, sessionId, hostLabel, abort, stats,
    emit, record, log, streamChat, scopeAllText, outputCap, requestContext, stepDown,
  } = turn;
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
      record({ role: 'user', text: item.text, steer: true, id: item.id, attachments: atts.map(attachmentMeta) });
      emit({ type: 'steer', state: 'injected', id: item.id, text: item.text, attachments: atts.map(attachmentMeta) });
    }
    log && log.info('ai', 'ai steer injected', { sessionId, host: hostLabel, count: arrived.length });
  }
  // 计划与技能每轮现读：todowrite 可能刚更新过，压缩后也要靠这里把当前状态重新声明
  const system = systemPrompt({ ...ctx, todos: conv.todos, skills }, scopeAllText);
  stats.scope = { model, settings, system, tools: tools.definitions, maxTokens: outputCap() };
  let state = await requestContext(stats.scope);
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
    log: log,
    onText: (piece) => {
      bodyStarted = true;
      emit({ type: 'delta', text: piece });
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
      if (reasonOpen) emit({ type: 'think', state: 'delta', text: piece });
      else if (reasonBuf.trim().length >= MIN_REASON_CHARS) {
        reasonOpen = true;
        emit({ type: 'think', state: 'delta', text: reasonBuf });
      }
    },
    onCall: (name) => {
      callStarted = true;
      emit({ type: 'call', name });
    },
  });
  // 猜高的输出上限只会换来一次 400：被拒就降档重问，学到的高度按模型钉在这一场会话上
  let cap = stats.scope.maxTokens;
  let result;
  stats.roundOut = 0;
  for (;;) {
    stats.requestedImages = state.imageEntries;
    thinkStart = 0;
    thinkEnd = 0;
    reasonBuf = '';
    try {
      result = await ask(cap);
      stats.lastCap = cap;
      break;
    } catch (error) {
      if (abort.signal.aborted || bodyStarted || reasonOpen || callStarted) throw error;
      if (error.code === 'AI_CONTEXT_LIMIT' && settings.compaction.enabled && conv.compressTurn !== conv.turnSeq) {
        const retry = await requestContext(stats.scope, true);
        if (abort.signal.aborted) return null;
        if (!retry.overflow && retry.compacted) {
          state = retry;
          cap = Math.min(cap, stats.scope.maxTokens);
          continue;
        }
        throw error;
      }
      const next = stepDown(error, cap);
      if (!next) throw error;
      log && log.warn('ai', 'ai output limit rejected, retrying with lower cap', { sessionId, host: hostLabel, model: model.model, from: cap, to: next });
      cap = next;
      stats.scope.maxTokens = cap;
    }
  }
  if (abort.signal.aborted) return null;
  if (result.usage) {
    const inTok = Number(result.usage.prompt_tokens) || 0;
    stats.tokenIn += inTok;
    stats.roundOut = Number(result.usage.completion_tokens) || 0;
    stats.tokenOut += stats.roundOut;
  }
  if (reasonOpen) {
    const ms = Math.max(0, thinkEnd - thinkStart);
    emit({ type: 'think', state: 'end', ms });
    // 落盘用开播时攒下的文本，历史回放才会和当时屏幕上看到的一模一样；长度上限交给 sessionStore
    record({ role: 'think', text: reasonBuf, ms });
  }
  log && log.info('ai', 'ai round completed', {
    sessionId, host: hostLabel, model: model.model, round,
    finish: result.finishReason, chars: result.text.length, calls: result.toolCalls.length,
  });
  if (!result.toolCalls.length) {
    if (result.text) {
      context.append({ role: 'assistant', content: result.text, piResponse: result.piResponse }, model);
      record({ role: 'ai', text: result.text });
      // length 有两种来路：砍在我们请求的 maxTokens 上（completion 接近 cap），
      // 或网关自己的额度提前耗尽也报 length——本地 Ollama 输入+输出顶满 num_ctx 最典型，
      // completion 远低于请求的 cap，回复「继续」只会再次被截断。用量缺失时维持原判定。
      stats.truncated = result.finishReason === 'length' && (!stats.roundOut || stats.roundOut >= cap * 0.9);
      stats.clipped = result.finishReason === 'length' && !stats.truncated;
      stats.finished = true;
      return { response: result };
    }
    // 只回了空正文（部分网关把内容放进 reasoning_content 时会这样）：再问一次，
    // 仍然空就明确报错，不能让会话无声停住。
    if (abort.signal.aborted) return null;
    if (!stats.emptyRetried && round + 1 < settings.maxTurns) {
      stats.emptyRetried = true;
      log && log.warn('ai', 'ai round returned empty content, retrying once', { sessionId, host: hostLabel });
      return { response: result, retry: true };
    }
    throw aiError('AI_EMPTY', 'the model returned no content');
  }
  stats.emptyRetried = false;
  return toolBatch(turn, result, round);
}

module.exports = { requestRound };
