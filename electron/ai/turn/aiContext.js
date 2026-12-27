const { modelForPi } = require('@/electron/ai/aiSettings');
const { REQUEST_TIMEOUT_MS, compactionStream, contextFor } = require('@/electron/ai/aiClient');

const LEGACY_SUMMARY = '[前情摘要]';
const SUMMARY_FOCUS = 'Retain terminal environment facts, verified results, user constraints and approval decisions, unfinished work, and failures. Use the conversation language.';

function compactionSettings(window, settings) {
  return {
    enabled: settings.enabled,
    reserveTokens: Math.round(window * settings.reservePercent / 100),
    keepRecentTokens: Math.round(window * settings.recentPercent / 100),
  };
}

class AiContext {
  static async open(snapshot, legacy, model) {
    const pi = await import('@earendil-works/pi-coding-agent');
    const context = new AiContext(pi, snapshot);
    if (!snapshot && legacy?.length) context.importLegacy(legacy, model);
    return context;
  }

  constructor(pi, snapshot) {
    this.pi = pi;
    this.session = this.openSession(snapshot);
    this.live = new Map();
  }

  openSession(snapshot) {
    return this.pi.SessionManager.inMemory(undefined, undefined, snapshot || undefined);
  }

  importLegacy(entries, model) {
    for (const message of contextFor({ messages: entries.filter((item) => item.role !== 'system'
      || String(item.content).startsWith(LEGACY_SUMMARY)).map((item) => item.role === 'system'
      ? { ...item, role: 'assistant' } : item) }, modelForPi(model)).messages) {
      this.session.appendMessage(message);
    }
  }

  append(message, model, userId) {
    const [native] = contextFor({ messages: [message] }, modelForPi(model)).messages;
    if (userId) native.novoUserId = userId;
    this.session.appendMessage(native);
  }

  appendToolBatch(messages, saved, model) {
    const providerModel = modelForPi(model);
    const live = contextFor({ messages }, providerModel).messages;
    const [assistant, ...replies] = contextFor({ messages: saved }, providerModel).messages;
    const durable = { ...assistant, content: assistant.content.filter((part) => part.type !== 'thinking') };
    const entryId = this.session.appendMessage(durable);
    this.live.set(entryId, live);
    for (const reply of replies) this.live.set(this.session.appendMessage(reply), []);
  }

  discardLive() {
    this.live.clear();
  }

  snapshot() {
    return [this.session.getHeader(), ...this.session.getBranch()];
  }

  rewind(userId) {
    const entry = this.session.getBranch().find((item) => item.type === 'message' && item.message.novoUserId === userId);
    if (!entry) return false;
    if (entry.parentId) this.session.branch(entry.parentId);
    else this.session.resetLeaf();
    // Pi 保留旧分支用于切回，编辑提问已明确丢弃该分支。
    this.session = this.openSession(this.snapshot());
    this.discardLive();
    return true;
  }

  omitImages(imageEntries) {
    for (const { id, content } of imageEntries) {
      const text = content.filter((part) => part.type !== 'image');
      this.session.appendContextEdit(id, text.length ? { content: text } : null);
    }
  }

  projection() {
    return this.session.buildSessionProjection().entries.map(({ sourceEntry, messages }) => ({
      sourceEntry, messages: this.live.get(sourceEntry.id) ?? messages,
    }));
  }

  tokens(messages) {
    return messages.reduce((sum, message) => sum + this.pi.estimateTokens(message), 0);
  }

  window(scope, fit = false) {
    const { model, settings, system, tools, maxTokens, fixedParts } = scope;
    const window = modelForPi(model).contextWindow;
    const estimateText = (content) => this.pi.estimateTokens({ role: 'user', content });
    const fixed = fixedParts || { system: estimateText(system || ''), tools: estimateText(tools?.length ? JSON.stringify(tools) : '') };
    const overhead = fixed.system + fixed.tools;
    const compaction = compactionSettings(window, settings.compaction);
    const projected = this.projection().flatMap(({ sourceEntry, messages }) => messages.map((message) => ({
      sourceId: sourceEntry.type === 'message' ? sourceEntry.id : null,
      entry: sourceEntry.type === 'compaction' ? sourceEntry : { type: 'message', message },
      message,
    })));
    const room = window - maxTokens - overhead;
    let current = projected;
    let messages = current.map(({ message }) => message);
    const estimated = this.tokens(messages);
    const input = overhead + estimated;
    const shouldCompact = this.pi.shouldCompact(input, window, {
      ...compaction, reserveTokens: Math.max(compaction.reserveTokens, maxTokens),
    });
    if (fit && input + maxTokens > window && current.length) {
      const entries = current.map(({ entry }) => entry);
      const cut = this.pi.findCutPoint(entries, 0, entries.length, Math.max(0, room));
      const lastUser = current.findLastIndex(({ message }) => message.role === 'user');
      let at = lastUser < 0 ? cut.firstKeptEntryIndex : Math.min(lastUser, cut.firstKeptEntryIndex);
      if (at < lastUser && this.tokens(messages.slice(at)) > room) {
        // Pi includes the entry that crossed the target. Use its next valid boundary for a hard request limit.
        const next = this.pi.findCutPoint(entries, at + 1, entries.length, Number.MAX_SAFE_INTEGER);
        at = Math.min(lastUser, next.firstKeptEntryIndex);
      }
      current = current.slice(at);
      messages = current.map(({ message }) => message);
    }
    const parts = { ...fixed, messages: current === projected ? estimated : this.tokens(messages) };
    const used = overhead + parts.messages;
    const imageEntries = model.supportImages === false ? [] : current.filter(({ sourceId, message }) =>
      sourceId && message.role === 'user' && Array.isArray(message.content) && message.content.some((part) => part.type === 'image'))
      .map(({ sourceId, message }) => ({ id: sourceId, content: message.content }));
    return {
      window, used, pct: Math.min(100, Math.round(used / window * 100)), parts, reserve: maxTokens,
      messages: this.pi.convertToLlm(messages), imageEntries, shouldCompact, overflow: used + maxTokens > window,
      omitted: projected.length - current.length,
    };
  }

  async compact(model, settings, signal, { protectUser = false } = {}) {
    if (signal.aborted) return null;
    const { InMemoryCredentialStore } = await import('@earendil-works/pi-ai');
    const { createAgentSession, ModelRuntime, SettingsManager, DefaultResourceLoader } = this.pi;
    const native = modelForPi(model);
    const sessionManager = this.openSession(this.snapshot());
    const settingsManager = SettingsManager.inMemory({
      compaction: compactionSettings(native.contextWindow, settings), cacheWarming: 'off', retry: { enabled: false },
    });
    const cwd = sessionManager.getCwd();
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
      noThemes: true, noContextFiles: true, disabledBuiltinExtensions: ['mcp'],
    });
    const [modelRuntime, stream] = await Promise.all([
      ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false }),
      compactionStream(model),
    ]);
    if (signal.aborted) return null;
    const { session } = await createAgentSession({
      model: native, thinkingLevel: 'off', modelRuntime, resourceLoader, sessionManager, settingsManager, noTools: 'all',
    });
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const requestSignal = AbortSignal.any([signal, deadline]);
    const summaries = [];
    session.agent.streamFunction = (_requestModel, context, options) => {
      const events = stream(native, context, {
        ...options, headers: undefined, signal: options?.signal ? AbortSignal.any([requestSignal, options.signal]) : requestSignal,
      });
      summaries.push(events.result().then((message) => message.stopReason === 'stop'
        && message.content.some((part) => part.type === 'text' && part.text.trim()), () => false));
      return events;
    };
    const cancel = () => session.abortCompaction();
    requestSignal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) return null;
      const before = this.session.buildSessionProjection();
      const result = await session.compact(SUMMARY_FOCUS);
      if (deadline.aborted) throw deadline.reason;
      if (signal.aborted || !result.summary.trim() || (await Promise.all(summaries)).includes(false)) return null;
      const after = sessionManager.buildSessionProjection();
      const lastUser = before.entries.findLast((entry) => entry.messages.some((message) => message.role === 'user'));
      if (protectUser && lastUser && !after.entries.some((entry) => entry.sourceEntry.id === lastUser.sourceEntry.id)) return null;
      this.session = sessionManager;
      const kept = new Set(after.entries.map((entry) => entry.sourceEntry.id));
      return {
        moved: before.entries.filter((entry) => entry.messages.length && !kept.has(entry.sourceEntry.id)).length,
        from: result.tokensBefore, to: result.estimatedTokensAfter,
      };
    } catch (error) {
      if (signal.aborted) return null;
      if (deadline.aborted) throw Object.assign(new Error('context compaction timed out'), { code: 'AI_TIMEOUT' });
      if (['Already compacted', 'Nothing to compact (session too small)'].includes(error.message)) return null;
      throw error;
    } finally {
      requestSignal.removeEventListener('abort', cancel);
      session.dispose();
    }
  }
}

module.exports = { AiContext, compactionSettings };
