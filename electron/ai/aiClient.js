const { appFetch } = require('@/electron/proxy');
const { normalizeApiType, modelForPi } = require('@/electron/ai/aiSettings');

const REQUEST_TIMEOUT_MS = 90000;
const TEST_TIMEOUT_MS = 12000;
const providerModules = {
  'openai-completions': () => import('@earendil-works/pi-ai/api/openai-completions'),
  'anthropic-messages': () => import('@earendil-works/pi-ai/api/anthropic-messages'),
};

function aiError(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

function requestError(error, status, signal) {
  if (signal?.aborted || error?.name === 'AbortError') return aiError('AI_CANCELED', 'request aborted');
  const message = String(error?.message || error || 'unknown error').slice(0, 300);
  if (status === 401 || status === 403) return aiError('AI_AUTH', message, status);
  if ([400, 415, 422].includes(status) && /image|vision|multimodal|media type/i.test(message)) {
    return aiError('AI_VISION', message, status);
  }
  if ([400, 404, 422].includes(status)) return aiError('AI_MODEL', message, status);
  if (status === 429) return aiError('AI_RATE', message, status);
  if (status >= 500) return aiError('AI_SERVER', message, status);
  if (/timed? ?out|timeout/i.test(message)) return aiError('AI_TIMEOUT', message);
  if (/connection|fetch failed|network/i.test(message)) return aiError('AI_NETWORK', message);
  return aiError('AI_REQUEST', message, status || undefined);
}

function textBlock(text) {
  return { type: 'text', text: String(text ?? '') };
}

function deltaText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((part) => deltaText(part)).join('');
  return typeof value?.text === 'string' ? value.text : '';
}

function normalizeOpenAiDelta(delta) {
  if (!delta) return false;
  let changed = false;
  for (const field of ['content', 'reasoning_content', 'reasoning']) {
    if (delta[field] && typeof delta[field] === 'object') {
      delta[field] = deltaText(delta[field]);
      changed = true;
    }
  }
  return changed;
}

function normalizeOpenAiStream(response) {
  if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) return response;
  const encoder = new TextEncoder();
  const indexes = new Map();
  const usedIndexes = new Set();
  let pending = '';
  const transformLine = (line) => {
    if (!line.startsWith('data:') || line.slice(5).trim() === '[DONE]') return line;
    let event;
    try { event = JSON.parse(line.slice(5)); } catch { return line; }
    const delta = event?.choices?.[0]?.delta;
    let changed = normalizeOpenAiDelta(delta);
    for (const call of delta?.tool_calls || []) {
      if (call.index == null) {
        let index = call.id ? indexes.get(call.id) : (usedIndexes.size === 1 ? usedIndexes.values().next().value : undefined);
        if (index === undefined && call.id && call.function?.name) {
          index = 0;
          while (usedIndexes.has(index)) index += 1;
        }
        if (index !== undefined) {
          call.index = index;
          changed = true;
        }
        if (index === undefined && !call.id && call.function?.arguments && usedIndexes.size > 1) {
          throw new Error('Cannot associate tool arguments with an OpenAI stream call');
        }
      }
      if (call.index != null) {
        usedIndexes.add(call.index);
        if (call.id) indexes.set(call.id, call.index);
      }
    }
    return changed ? 'data: ' + JSON.stringify(event) : line;
  };
  const body = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream({
    transform(chunk, controller) {
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) controller.enqueue(encoder.encode(transformLine(line) + '\n'));
    },
    flush(controller) {
      if (pending) controller.enqueue(encoder.encode(transformLine(pending)));
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

async function fetchOpenAi(input, init, compatible = false) {
  let response = await appFetch(input, init);
  while (compatible && [400, 405, 415, 422, 501].includes(response.status) && !init.signal?.aborted) {
    const message = await response.clone().text().catch(() => '');
    if (!/unsupported|not support|not implemented|not allowed|unrecognized|unknown|use max_completion_tokens|only the default/i.test(message)) break;
    const payload = JSON.parse(init.body);
    if (payload.stream && /\bstream(?:ing)?\b/i.test(message)) {
      payload.stream = false;
      delete payload.stream_options;
    } else if (payload.stream_options && /\bstream_options\b/i.test(message)) {
      delete payload.stream_options;
    } else if (payload.max_tokens != null && /\bmax_tokens\b/i.test(message)) {
      payload.max_completion_tokens = payload.max_tokens;
      delete payload.max_tokens;
    } else if (payload.temperature != null && /\btemperature\b/i.test(message)) {
      delete payload.temperature;
    } else {
      break;
    }
    await response.body?.cancel();
    init = { ...init, body: JSON.stringify(payload) };
    response = await appFetch(input, init);
  }
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
    return normalizeOpenAiStream(response);
  }
  const body = await response.text();
  let completion;
  try { completion = JSON.parse(body); } catch { /* Leave malformed responses for the provider to report. */ }
  const choice = completion?.choices?.[0];
  if (!choice?.message || !choice.finish_reason) return new Response(body, response);
  const delta = choice.message;
  normalizeOpenAiDelta(delta);
  if (Array.isArray(delta.tool_calls)) delta.tool_calls = delta.tool_calls.map((call, index) => ({ ...call, index }));
  const chunk = { ...completion, choices: [{ ...choice, message: undefined, delta }] };
  const headers = new Headers(response.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  headers.set('content-type', 'text/event-stream');
  return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { status: response.status, headers });
}

function contextFor(opts, model) {
  const system = [];
  const messages = [];
  const toolNames = new Map();
  for (const entry of opts.messages || []) {
    const timestamp = Date.now();
    if (entry.role === 'system') {
      system.push(entry.content);
    } else if (entry.role === 'user') {
      const content = Array.isArray(entry.content) ? entry.content.flatMap((part) => {
        if (part.type === 'text') return [textBlock(part.text)];
        const image = /^data:([^;,]+);base64,(.+)$/s.exec(part.image_url?.url || '');
        return image ? [{ type: 'image', mimeType: image[1], data: image[2] }] : [];
      }) : entry.content;
      messages.push({ role: 'user', content, timestamp });
    } else if (entry.role === 'assistant') {
      const content = entry.content ? [textBlock(entry.content)] : [];
      for (const call of entry.tool_calls || []) {
        toolNames.set(call.id, call.function.name);
        content.push({ type: 'toolCall', id: call.id, name: call.function.name, arguments: JSON.parse(call.function.arguments || '{}') });
      }
      const native = entry.piResponse;
      const replay = entry.tool_calls?.length && native && native.baseUrl === model.baseUrl && native.message.api === 'anthropic-messages'
        && native.message.provider === model.provider && native.message.model === model.id
        && native.message.content.some((part) => part.type === 'thinking');
      if (replay) {
        const calls = new Map(content.filter((part) => part.type === 'toolCall').map((part) => [part.id, part]));
        const blocks = native.message.content.flatMap((part) => {
          if (part.type !== 'toolCall') return [part];
          const call = calls.get(part.id);
          return call ? [call] : [];
        });
        messages.push({ ...native.message, content: blocks });
      } else {
        messages.push({
          role: 'assistant', content, timestamp, api: model.api, provider: model.provider, model: model.id,
          stopReason: content.some((part) => part.type === 'toolCall') ? 'toolUse' : 'stop',
          ...(native?.message.usage ? { usage: native.message.usage } : {}),
        });
      }
    } else if (entry.role === 'tool') {
      const toolCallId = entry.tool_call_id;
      messages.push({ role: 'toolResult', toolCallId, toolName: toolNames.get(toolCallId) || '', content: [textBlock(entry.content)], isError: entry.isError === true, timestamp });
    }
  }
  const tools = opts.tools?.map(({ function: tool }) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
  return { systemPrompt: opts.systemPrompt ?? system.join('\n\n'), messages: opts.piMessages ?? messages, tools };
}

async function streamChat(opts) {
  const api = normalizeApiType(opts.apiType);
  const [{ isContextOverflow, normalizeContext }, { stream, streamSimple }] = await Promise.all([
    import('@earendil-works/pi-ai'), providerModules[api](),
  ]);
  const model = modelForPi(opts, api);
  const thinkingLevel = opts.thinkingLevel || 'default';
  const explicit = thinkingLevel !== 'default';
  if (explicit) {
    const { getBuiltinModel } = await import('@earendil-works/pi-ai/providers/all');
    const known = getBuiltinModel(api === 'anthropic-messages' ? 'anthropic' : 'openai', model.id);
    if (known) {
      model.reasoning = known.reasoning;
      model.thinkingLevelMap = known.thinkingLevelMap;
      if (known.api === api) model.compat = { ...known.compat, ...model.compat };
    }
  }
  const startStream = explicit && model.reasoning ? streamSimple : stream;
  const context = normalizeContext(contextFor(opts, model));
  for (let step = 0; ; step += 1) {
    let status;
    let reportedCall = false;
    const events = startStream(model, context, {
      apiKey: opts.apiKey,
      signal: opts.signal,
      fetch: api === 'openai-completions' ? (input, init) => fetchOpenAi(input, init, opts.single) : appFetch,
      timeoutMs: opts.timeoutMs || REQUEST_TIMEOUT_MS,
      maxRetries: 0,
      maxTokens: opts.maxTokens,
      temperature: opts.temperature,
      ...(explicit && thinkingLevel !== 'off' ? { reasoning: thinkingLevel } : {}),
      onResponse: (response) => { status = response.status; },
      onPayload: (payload) => {
        const body = { ...payload };
        if (api === 'openai-completions') {
          if (step === 0 && opts.cacheKey) body.prompt_cache_key = String(opts.cacheKey).slice(0, 64);
          if (step > 0) delete body.stream_options;
          if (step > 1 && body.max_tokens != null) {
            body.max_completion_tokens = body.max_tokens;
            delete body.max_tokens;
          }
        } else if (body.thinking?.type === 'enabled' || body.thinking?.type === 'adaptive') {
          delete body.temperature;
        }
        return body;
      },
    });
    for await (const event of events) {
      if (event.type === 'text_delta') opts.onText?.(event.delta);
      if (event.type === 'thinking_delta') opts.onReason?.(event.delta);
      if (!reportedCall && event.type === 'toolcall_start') {
        const name = event.partial.content[event.contentIndex]?.name;
        if (name) {
          reportedCall = true;
          opts.onCall?.(name);
        }
      }
    }
    const result = await events.result();
    if (result.stopReason === 'error' || result.stopReason === 'aborted') {
      if (result.stopReason === 'aborted') throw aiError('AI_CANCELED', 'request aborted');
      if (isContextOverflow(result)) throw aiError('AI_CONTEXT_LIMIT', result.errorMessage, status);
      if (api === 'openai-completions' && !opts.single && !opts.signal?.aborted && [400, 422].includes(status) && step < 2) {
        opts.log?.warn('ai', 'ai request rejected, retrying with fewer optional fields', { model: model.id, status, step });
        continue;
      }
      throw requestError(result.errorMessage, status, opts.signal);
    }
    const text = [];
    const toolCalls = [];
    for (const part of result.content) {
      if (part.type === 'text') text.push(part.text);
      if (part.type === 'toolCall' && part.name && part.id) {
        const argumentError = part.argumentsError
          ? (/object/i.test(part.argumentsError) && !/invalid json/i.test(part.argumentsError) ? 'not_object' : 'invalid_json')
          : '';
        toolCalls.push({ id: part.id, name: part.name, args: part.arguments, ...(argumentError ? { argumentError } : {}) });
      }
    }
    const reply = {
      text: text.join(''), toolCalls,
      finishReason: result.rawStopReason === 'content_filter' ? 'content_filter'
        : (result.stopReason === 'toolUse' ? 'tool_calls' : result.stopReason),
      usage: result.usage ? {
        prompt_tokens: result.usage.input + result.usage.cacheRead + result.usage.cacheWrite,
        completion_tokens: result.usage.output,
      } : null,
    };
    Object.defineProperty(reply, 'piResponse', { value: { baseUrl: model.baseUrl, message: result } });
    return reply;
  }
}

async function completeOnce(opts) {
  const { text, finishReason, usage } = await streamChat({ ...opts, single: true });
  return { text, finishReason, usage };
}

async function compactionStream(opts) {
  const api = normalizeApiType(opts.apiType);
  const { stream } = await providerModules[api]();
  return (model, context, options) => stream(model, context, {
    ...options,
    apiKey: opts.apiKey,
    fetch: api === 'openai-completions' ? (input, init) => fetchOpenAi(input, init, true) : appFetch,
    timeoutMs: REQUEST_TIMEOUT_MS,
    maxRetries: 0,
  });
}

async function listModels(opts, firstPage = false) {
  const started = Date.now();
  const anthropic = normalizeApiType(opts.apiType) === 'anthropic-messages';
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  const endpoint = anthropic ? baseUrl.replace(/\/v1$/, '') + '/v1/models' : baseUrl + '/models';
  const headers = anthropic
    ? { 'x-api-key': opts.apiKey, 'anthropic-version': '2023-06-01' }
    : { Authorization: 'Bearer ' + opts.apiKey };
  const timeout = AbortSignal.timeout(TEST_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let status;
  try {
    const url = new URL(endpoint);
    const seenCursors = new Set();
    const models = new Set();
    do {
      const response = await appFetch(url.toString(), { headers, signal });
      status = response.status;
      const body = await response.json();
      if (!response.ok) throw new Error(body?.error?.message || 'HTTP ' + status);
      if (!Array.isArray(body?.data)) throw new Error('Missing model list in response');
      for (const model of body.data) {
        if (typeof model?.id === 'string' && model.id) models.add(model.id);
      }
      if (firstPage || !anthropic || !body.has_more) break;
      const cursor = body.last_id;
      if (typeof cursor !== 'string' || !cursor || seenCursors.has(cursor)) {
        throw new Error('Invalid Anthropic model list cursor');
      }
      seenCursors.add(cursor);
      url.searchParams.set('after_id', cursor);
    } while (models.size < 200);
    return { ms: Date.now() - started, models: [...models].slice(0, 200) };
  } catch (error) {
    throw requestError(error, status, opts.signal);
  }
}

async function testConnection(opts) {
  const started = Date.now();
  if (!opts.requireModel) {
    try {
      await listModels(opts, true);
      return { ok: true, ms: Date.now() - started, via: 'models' };
    } catch (error) {
      if (!opts.model || error.code === 'AI_AUTH' || error.code === 'AI_CANCELED') throw error;
    }
  }
  await completeOnce({ ...opts, timeoutMs: TEST_TIMEOUT_MS, maxTokens: 1, messages: [{ role: 'user', content: 'ping' }] });
  return { ok: true, ms: Date.now() - started, via: 'completion' };
}

module.exports = { streamChat, completeOnce, compactionStream, contextFor, testConnection, listModels };
