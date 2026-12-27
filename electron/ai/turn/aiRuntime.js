const { modelForPi } = require('@/electron/ai/aiSettings');

async function runAgentTurns({ model, definitions, maxTurns, signal, request }) {
  const [{ runAgentLoop }, { createAssistantMessageEventStream }] = await Promise.all([
    import('@earendil-works/pi-agent-core'),
    import('@earendil-works/pi-ai'),
  ]);
  const piModel = modelForPi(model);
  let round = -1;
  let active;
  let failure;
  const calls = new Map();
  const executed = new Map();
  const settle = async (call, rejection) => {
    const outcome = await active.execute(call, rejection);
    executed.set(call.id, outcome);
    return { content: [{ type: 'text', text: outcome.text }], isError: outcome.failed, details: undefined };
  };
  const tools = definitions.map(({ function: tool }) => ({
    ...tool,
    label: tool.name,
    // Pi validates the schema first. NovoTerminal then checks the original arguments
    // so coercion cannot turn a rejected write or approval input into an accepted one.
    execute: (id) => settle(calls.get(id)),
  }));
  const config = {
    model: piModel,
    convertToLlm: (messages) => messages,
    get toolExecution() { return active?.parallel ? 'parallel' : 'sequential'; },
    finishTurn: ({ message, toolResults }) => {
      if (!active || failure) return { action: 'end' };
      if (toolResults.length) active.record?.(toolResults.map((result) => executed.get(result.toolCallId)));
      if (signal?.aborted || round + 1 >= maxTurns || message.stopReason === 'aborted') return { action: 'end' };
      if (active.retry || toolResults.length) return { action: 'continue' };
      return { action: 'end' };
    },
  };
  await runAgentLoop([], { messages: [], tools }, config, async (event) => {
    if (event.type !== 'tool_execution_end' || executed.has(event.toolCallId)) return;
    const call = calls.get(event.toolCallId);
    if (!call) return;
    const reason = event.result.content.find((part) => part.type === 'text')?.text?.split('\n\nReceived arguments:')[0];
    const invalid = /^(?:Invalid arguments|Validation failed) for tool /.test(reason || '');
    await settle(call, { text: reason || 'Tool call rejected', ...(invalid ? { code: 'AI_TOOL_ARGUMENTS' } : {}) });
  }, signal, async () => {
    const stream = createAssistantMessageEventStream();
    const message = {
      role: 'assistant', api: piModel.api, provider: piModel.provider, model: piModel.id, timestamp: Date.now(),
      content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
    };
    round += 1;
    calls.clear();
    executed.clear();
    active = null;
    try {
      if (!signal?.aborted) active = await request(round);
      if (!active || signal?.aborted) {
        message.stopReason = 'aborted';
        stream.push({ type: 'error', reason: 'aborted', error: message });
        return stream;
      }
      const response = active.response;
      const input = Number(response.usage?.prompt_tokens) || 0;
      const output = Number(response.usage?.completion_tokens) || 0;
      Object.assign(message.usage, { input, output, totalTokens: input + output });
      for (const call of response.toolCalls) {
        if (calls.has(call.id)) throw Object.assign(new Error('Duplicate model tool call ID'), { code: 'AI_REQUEST' });
        calls.set(call.id, call);
      }
      active.prepare?.();
      if (response.text) message.content.push({ type: 'text', text: response.text });
      for (const call of calls.values()) {
        message.content.push({ type: 'toolCall', id: call.id, name: call.name, arguments: call.args,
          ...(call.argumentError ? { argumentsError: call.argumentError } : {}) });
      }
      message.stopReason = response.finishReason === 'length' ? 'length' : (calls.size ? 'toolUse' : 'stop');
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: message.stopReason, message });
    } catch (error) {
      failure = error;
      message.stopReason = signal?.aborted ? 'aborted' : 'error';
      message.errorMessage = error.message;
      stream.push({ type: 'error', reason: message.stopReason, error: message });
    }
    return stream;
  });
  if (failure) throw failure;
}

module.exports = { runAgentTurns };
