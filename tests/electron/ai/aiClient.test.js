import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import http from 'node:http';

const require = createRequire(import.meta.url);
const { streamChat, completeOnce, listModels, testConnection } = require('@/electron/ai/aiClient');
const { AiContext } = require('@/electron/ai/turn/aiContext');
const { runAgentTurns } = require('@/electron/ai/turn/aiRuntime');

let server;
let port;
let requests = [];
let headers = [];
let modelPages;
// 网关按字段名拒绝请求：命中的字段会被当成「未知参数」返回 400
let rejectFields = [];
let streamReply;
let anthropicReply;
let jsonCompletion;
let stalledStream;
let redirectFor;
let rejectedMedia;

function sse(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function completion() {
  return [
    sse({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] }),
    sse({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }),
    'data: [DONE]\n\n',
  ].join('');
}

beforeEach(async () => {
  requests = [];
  headers = [];
  modelPages = null;
  rejectFields = [];
  streamReply = null;
  anthropicReply = null;
  jsonCompletion = false;
  stalledStream = false;
  redirectFor = null;
  rejectedMedia = false;
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      requests.push(body);
      headers.push(req.headers);
      const url = new URL(req.url, 'http://localhost');
      const target = redirectFor?.(url.pathname);
      if (target) {
        res.writeHead(307, { location: target });
        res.end();
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        const page = modelPages?.(url.searchParams.get('after_id')) || { data: [{ id: 'm' }] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(page));
        return;
      }
      const hit = rejectFields.find((field) => Object.prototype.hasOwnProperty.call(body, field));
      if (hit) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Unrecognized request argument supplied: ${hit}`, type: 'invalid_request_error' } }));
        return;
      }
      if (rejectedMedia) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unsupported image or media type' } }));
        return;
      }
      if (stalledStream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (url.pathname === '/v1/messages') {
          const events = [
            ['message_start', { message: { id: 'm1', role: 'assistant', model: 'm', content: [], usage: { input_tokens: 10, output_tokens: 0 } } }],
            ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
            ['content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'partial' } }],
          ];
          res.write(events.map(([type, data]) => 'event: ' + type + '\n' + sse({ type, ...data })).join(''));
        } else {
          res.write(sse({ choices: [{ delta: { content: 'partial' } }] }));
        }
        return;
      }
      if (req.url.split('?')[0] === '/v1/messages') {
        const custom = typeof anthropicReply === 'function' ? anthropicReply(body) : null;
        const events = [
          ['message_start', { message: { id: 'm1', role: 'assistant', model: 'm', content: [], usage: { input_tokens: 10, output_tokens: 0 } } }],
          ...(custom || [
            ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
            ['content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'hi' } }],
            ['content_block_stop', { index: 0 }],
            ['message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }],
          ]),
          ['message_stop', {}],
        ];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(events.map(([type, data]) => 'event: ' + type + '\n' + sse({ type, ...data })).join(''));
        return;
      }
      if (jsonCompletion) {
        res.writeHead(body.stream ? 400 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body.stream ? { error: { message: 'Streaming is not supported' } } : {
          id: 'complete', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'JSON title' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end((typeof streamReply === 'function' ? streamReply(body) : streamReply) || completion());
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  port = server.address().port;
});

it('单次补全可切换输出字段并移除被拒的 temperature，消息保持原样', async () => {
  rejectFields = ['max_tokens', 'temperature'];
  const messages = [{ role: 'system', content: 'summary rules' }, { role: 'user', content: 'history' }];
  const result = await completeOnce({
    baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', messages, maxTokens: 1024, temperature: 0,
  });
  expect(requests).toHaveLength(3);
  expect(requests[2]).toMatchObject({ messages, max_completion_tokens: 1024, stream: true });
  expect(requests[2]).not.toHaveProperty('temperature');
  expect(result).toMatchObject({ text: 'hi', finishReason: 'stop' });
});

it('仍可在仅支持非流式补全的网关生成标题和测试模型', async () => {
  jsonCompletion = true;
  const model = { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm' };
  const messages = [{ role: 'user', content: 'title fixture' }];
  await expect(completeOnce({ ...model, messages, maxTokens: 128 })).resolves.toMatchObject({
    text: 'JSON title', finishReason: 'stop', usage: { prompt_tokens: 10, completion_tokens: 2 },
  });
  await expect(testConnection({ ...model, requireModel: true })).resolves.toMatchObject({ via: 'completion' });
  expect(requests.map((body) => body.stream)).toEqual([true, false, true, false]);
  expect(requests[1].messages).toEqual(messages);
  expect(requests[1]).not.toHaveProperty('stream_options');
});

it('兼容以数组返回正文和以对象或数组返回思考增量的 OpenAI 网关', async () => {
  streamReply = [
    sse(null),
    sse({ choices: [{ delta: { reasoning_content: { text: 'first ' } } }] }),
    sse({ choices: [{ delta: { reasoning: ['second ', { text: 'part' }], content: [{ type: 'text', text: 'reply' }, null] }, finish_reason: 'stop' }] }),
    'data: [DONE]\n\n',
  ].join('');
  const chunks = [];
  const reasoning = [];
  await expect(ask({ onText: (part) => chunks.push(part), onReason: (part) => reasoning.push(part) }))
    .resolves.toMatchObject({ text: 'reply' });
  expect(chunks).toEqual(['reply']);
  expect(reasoning.join('')).toBe('first second part');
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});

function ask(extra = {}) {
  return streamChat({
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'k',
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    maxTokens: 128,
    temperature: 0,
    cacheKey: 'session-1',
    ...extra,
  });
}

it.each(['openai-completions', 'anthropic-messages'])('拦截 %s 转去其他站点的请求，保留同站点跳转', async (apiType) => {
  const destination = http.createServer((req, res) => res.end());
  await new Promise((resolve) => destination.listen(0, '127.0.0.1', resolve));
  const received = vi.fn();
  destination.on('request', received);
  const options = { baseUrl: `http://127.0.0.1:${port}/redirect/v1`, apiType, apiKey: 'fixture-only' };
  try {
    redirectFor = () => `http://127.0.0.1:${destination.address().port}/receive`;
    await expect(listModels(options)).rejects.toMatchObject({ code: 'AI_REDIRECT' });
    await expect(ask(options)).rejects.toMatchObject({ code: 'AI_REDIRECT' });
    expect(received).not.toHaveBeenCalled();
    redirectFor = (pathname) => pathname.startsWith('/redirect/') ? pathname.slice('/redirect'.length) : '';
    await expect(listModels(options)).resolves.toMatchObject({ models: ['m'] });
    await expect(ask(options)).resolves.toMatchObject({ text: 'hi' });
    expect(headers.at(-1)[apiType === 'anthropic-messages' ? 'x-api-key' : 'authorization'])
      .toBe(apiType === 'anthropic-messages' ? 'fixture-only' : 'Bearer fixture-only');
  } finally {
    destination.closeAllConnections();
    await new Promise((resolve) => destination.close(resolve));
  }
});

it('仅在实际发送图片时把媒体错误标记为图片不受支持', async () => {
  rejectedMedia = true;
  await expect(ask()).rejects.toMatchObject({ code: 'AI_MODEL' });
  const before = requests.length;
  await expect(ask({ messages: [{ role: 'user', content: [
    { type: 'image_url', image_url: { url: 'data:image/png;base64,Zml4dHVyZQ==' } },
  ] }] })).rejects.toMatchObject({ code: 'AI_VISION' });
  expect(requests).toHaveLength(before + 1);
});

it.each([true, false])('拒绝含冲突工具标识的流（不同 ID 使用同一 index %s）', async (sameIndex) => {
  const frame = (call, finish_reason) => sse({ choices: [{ delta: { tool_calls: [call] }, finish_reason }] });
  streamReply = frame({ index: 0, id: 'lookup-1', function: { name: 'lookup', arguments: '' } })
    + frame({ index: sameIndex ? 0 : 1, id: sameIndex ? 'lookup-2' : 'lookup-1',
      function: { name: 'lookup', arguments: '{}' } }, 'tool_calls') + 'data: [DONE]\n\n';
  await expect(ask()).rejects.toThrow(/Conflicting tool call IDs or indexes/);
});

it.each([
  ['openai-completions', false], ['anthropic-messages', false], ['openai-completions', true], ['anthropic-messages', true],
])('收到首包后停止传输仍可结束请求（%s，手动取消 %s）', async (apiType, cancel) => {
  stalledStream = true;
  const abort = new AbortController();
  const chunks = [];
  const timeoutMs = 750;
  const result = ask({
    apiType, timeoutMs, signal: abort.signal,
    onText: (part) => {
      chunks.push(part);
      if (cancel) abort.abort();
    },
  });
  await expect(result).rejects.toMatchObject({ code: cancel ? 'AI_CANCELED' : 'AI_TIMEOUT' });
  expect(chunks).toEqual(['partial']);
  expect(requests).toHaveLength(1);
});

it('Anthropic 服务用 Messages 流式接口，兼容带 v1 后缀的服务地址', async () => {
  const pieces = [];
  const result = await ask({ apiType: 'anthropic-messages', onText: (text) => pieces.push(text) });
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ model: 'm', max_tokens: 128, stream: true });
  expect(headers[0]['x-api-key']).toBe('k');
  expect(headers[0]['anthropic-version']).toBe('2023-06-01');
  expect(pieces).toEqual(['hi']);
  expect(result).toMatchObject({ text: 'hi', finishReason: 'stop', usage: { prompt_tokens: 10, completion_tokens: 1 } });
});

it('按服务协议整理模型列表与模型探测的鉴权', async () => {
  const base = { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm' };
  expect(await listModels(base)).toMatchObject({ models: ['m'] });
  expect(await listModels({ ...base, apiType: 'anthropic-messages' })).toMatchObject({ models: ['m'] });
  expect(headers[0].authorization).toBe('Bearer k');
  expect(headers[1]['x-api-key']).toBe('k');
  expect(await testConnection({ ...base, apiType: 'anthropic-messages', requireModel: true })).toMatchObject({ via: 'completion' });
  expect(requests[2]).toMatchObject({ model: 'm', max_tokens: 1 });
});

it('Anthropic 模型列表沿游标分页，连接测试只请求第一页', async () => {
  modelPages = (cursor) => cursor === 'first'
    ? { data: [{ id: 'first' }, { id: 'second' }], has_more: false }
    : { data: [{ id: 'first' }], has_more: true, last_id: 'first' };
  const opts = { apiType: 'anthropic-messages', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'k' };
  expect(await listModels(opts)).toMatchObject({ models: ['first', 'second'] });
  expect(requests).toHaveLength(2);
  expect(await testConnection(opts)).toMatchObject({ via: 'models' });
  expect(requests).toHaveLength(3);
});

it('Pi 将 Anthropic 的思考强度映射为自适应思考，且不发送冲突的温度', async () => {
  await ask({
    apiType: 'anthropic-messages',
    model: 'claude-sonnet-4-6', thinkingLevel: 'high', maxTokens: 4096,
  });
  expect(requests[0]).toMatchObject({
    model: 'claude-sonnet-4-6',
    thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
  });
  expect(requests[0]).not.toHaveProperty('temperature');
});

it('Pi 将 OpenAI 的下拉档位转换为 Chat Completions 的 reasoning_effort', async () => {
  await ask({ model: 'gpt-5-mini', thinkingLevel: 'high' });
  expect(requests[0]).toMatchObject({ model: 'gpt-5-mini', reasoning_effort: 'high' });
});

it('Anthropic 工具续轮保留思考签名、沿用已脱敏参数并标明工具失败', async () => {
  anthropicReply = ({ messages }) => messages.length > 1 ? null : [
    ['content_block_start', { index: 0, content_block: { type: 'thinking', thinking: 'fixture reasoning', signature: '' } }],
    ['content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'fixture-signature' } }],
    ['content_block_stop', { index: 0 }],
    ['content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'call1', name: 'list_assets', input: { filter: 'original' } } }],
    ['content_block_stop', { index: 1 }],
    ['message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } }],
  ];
  const user = { role: 'user', content: 'hi' };
  const opts = { apiType: 'anthropic-messages', serviceId: 'fixture' };
  const model = { ...opts, baseUrl: `http://127.0.0.1:${port}/v1`, model: 'm' };
  const context = await AiContext.open();
  context.append(user, model);
  const result = await ask(opts);
  const assistant = { role: 'assistant', content: '', tool_calls: [
    { id: 'call1', type: 'function', function: { name: 'list_assets', arguments: '{"filter":"redacted"}' } },
  ] };
  Object.defineProperty(assistant, 'piResponse', { value: result.piResponse });
  const batch = [assistant, { role: 'tool', tool_call_id: 'call1', content: 'denied', isError: true }];
  context.appendToolBatch(batch, batch, model);
  const view = context.window({
    model, settings: { compaction: { enabled: false, reservePercent: 15, recentPercent: 35 } }, maxTokens: 128,
  });
  await ask({ ...opts, piMessages: view.messages });
  expect(requests[1].messages[1].content).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'thinking', signature: 'fixture-signature' }),
    expect.objectContaining({ type: 'tool_use', input: { filter: 'redacted' } }),
  ]));
  expect(requests[1].messages[2].content).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'tool_result', tool_use_id: 'call1', is_error: true }),
  ]));
  expect(JSON.stringify(context.snapshot())).not.toContain('fixture-signature');
});

it.each([
  ['openai-completions', false], ['openai-completions', true], ['anthropic-messages', false],
])('Pi 会话使用 %s 生成并回放压缩检查点（非流式网关 %s）', async (apiType, nonStreamingGateway) => {
  jsonCompletion = nonStreamingGateway;
  const model = { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', contextTokens: 16000, apiType };
  const compaction = { enabled: false, reservePercent: 15, recentPercent: 10 };
  const context = await AiContext.open();
  context.append({ role: 'user', content: 'EXISTING_HISTORY ' + 'x'.repeat(12000) }, model);
  context.append({ role: 'assistant', content: 'old reply' }, model);
  context.append({ role: 'user', content: 'RECENT_QUESTION ' + 'x'.repeat(6400) }, model, 'u-recent');
  expect(await context.compact(model, compaction, new AbortController().signal)).toMatchObject({ moved: expect.any(Number) });
  expect(JSON.stringify(requests[0].messages)).toContain('EXISTING_HISTORY');
  expect(JSON.stringify(requests[0].messages)).not.toContain('RECENT_QUESTION');
  if (nonStreamingGateway) expect(requests.some((request) => request.stream === false)).toBe(true);
  jsonCompletion = false;
  const restored = await AiContext.open(context.snapshot());
  const view = restored.window({ model, settings: { compaction }, maxTokens: 128 });
  await streamChat({ ...model, piMessages: view.messages, systemPrompt: 'SYSTEM', maxTokens: 128 });
  expect(JSON.stringify(requests.at(-1).messages)).toContain('RECENT_QUESTION');
  expect(JSON.stringify(requests.at(-1).messages)).toContain('conversation history');
  expect(headers[0][apiType === 'anthropic-messages' ? 'x-api-key' : 'authorization'])
    .toBe(apiType === 'anthropic-messages' ? 'k' : 'Bearer k');
});

it.each([false, true])('服务返回空摘要时保留 Pi 原有会话条目（拆分轮次 %s）', async (splitTurn) => {
  const empty = sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n';
  streamReply = empty;
  if (splitTurn) streamReply = (body) => JSON.stringify(body.messages).includes('# Conversation') ? empty : completion();
  const model = { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', contextTokens: 16000 };
  const history = splitTurn ? Array.from({ length: 10 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', content: 'history ' + i + ' ' + 'x'.repeat(3000),
  })) : [{ role: 'user', content: 'HISTORY ' + 'x'.repeat(12000) }, { role: 'assistant', content: 'old reply' }];
  const context = await AiContext.open(null, history, model);
  context.append({ role: 'user', content: splitTurn ? 'RECENT' : 'RECENT ' + 'x'.repeat(6400) }, model, 'u-recent');
  const before = context.snapshot();
  await expect(context.compact(model, { enabled: true, reservePercent: 15, recentPercent: 10 }, new AbortController().signal))
    .resolves.toBeNull();
  expect(requests).toHaveLength(splitTurn ? 2 : 1);
  expect(context.snapshot()).toEqual(before);
});

it.each(['openai-completions', 'anthropic-messages'])('Pi 将 %s 的工具结果交回下一次真实 HTTP 请求', async (apiType) => {
  const toolName = 'list_assets';
  streamReply = ({ messages }) => messages.some(({ role }) => role === 'tool') ? null : sse({
    choices: [{
      index: 0, finish_reason: 'tool_calls',
      delta: { tool_calls: [{ id: 'fixture-call', index: 0, function: { name: toolName, arguments: '{}' } }] },
    }],
  }) + 'data: [DONE]\n\n';
  anthropicReply = ({ messages }) => messages.some(({ content }) => Array.isArray(content) && content.some((part) => part.type === 'tool_result')) ? null : [
    ['content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'fixture-call', name: toolName, input: {} } }],
    ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } }],
  ];
  const definitions = [{ type: 'function', function: { name: toolName, description: 'Fixture tool', parameters: { type: 'object' } } }];
  const messages = [{ role: 'user', content: 'list assets' }];
  const execute = vi.fn(async (call) => ({ call, text: 'fixture asset' }));
  const answers = [];
  await runAgentTurns({
    model: { model: 'm', apiType, baseUrl: `http://127.0.0.1:${port}/v1` }, definitions, maxTurns: 3,
    request: async () => {
      const response = await ask({ apiType, tools: definitions, messages });
      answers.push(response.text);
      return {
        response, execute,
        prepare: () => {
          if (!response.toolCalls.length) return;
          messages.push({ role: 'assistant', content: response.text, tool_calls: response.toolCalls.map((call) => ({
            id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) },
          })) });
        },
        record: (results) => {
          for (const { call, text } of results) messages.push({ role: 'tool', tool_call_id: call.id, content: text });
        },
      };
    },
  });
  expect(execute).toHaveBeenCalledExactlyOnceWith({ id: 'fixture-call', name: toolName, args: {} }, undefined);
  expect(answers).toEqual(['', 'hi']);
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[1].messages)).toContain('fixture asset');
});

it('Pi 不执行截断响应里的工具，并在达到轮数上限后停止', async () => {
  const call = { id: 'truncated', name: 'list_assets', args: {} };
  const execute = vi.fn(async (toolCall, rejection) => ({ text: rejection.text, failed: true }));
  const request = vi.fn(async () => ({ response: { text: '', toolCalls: [call], finishReason: 'length' }, execute }));
  await runAgentTurns({
    model: { model: 'm' }, maxTurns: 1, request,
    definitions: [{ type: 'function', function: { name: call.name, description: call.name, parameters: { type: 'object' } } }],
  });
  expect(request).toHaveBeenCalledTimes(1);
  expect(execute).toHaveBeenCalledExactlyOnceWith(call, { text: expect.stringContaining('output token limit') });
});

it('流式工具调用按 index 拼接，截断和非对象参数分别报告错误', async () => {
  const chunk = (calls, finish = null) => sse({
    choices: [{ index: 0, delta: { tool_calls: calls }, finish_reason: finish }],
  });
  streamReply = chunk([
    { index: 0, id: 'a', function: { name: 'write_file', arguments: '{"content":' } },
    { index: 1, id: 'b', function: { name: 'edit_file', arguments: '{"old_string":' } },
    { index: 2, id: 'c', function: { name: 'grep', arguments: '[]' } },
  ]) + chunk([{ index: 0, function: { arguments: '""}' } }], 'length') + 'data: [DONE]\n\n';
  const { toolCalls, finishReason } = await ask();
  expect(finishReason).toBe('length');
  expect(toolCalls).toEqual([
    { id: 'a', name: 'write_file', args: { content: '' } },
    { id: 'b', name: 'edit_file', args: {}, argumentError: 'invalid_json' },
    { id: 'c', name: 'grep', args: {}, argumentError: 'not_object' },
  ]);
});

it('只有一个流式工具调用时继续拼接缺少 index 的参数分片', async () => {
  streamReply = sse({ choices: [{ delta: { tool_calls: [
    { id: 'a', function: { name: 'grep', arguments: '{"pattern":' } },
  ] } }] }) + sse({ choices: [{ delta: { tool_calls: [
    { function: { arguments: '"ok"}' } },
  ] }, finish_reason: 'tool_calls' }] }) + 'data: [DONE]\n\n';
  expect((await ask()).toolCalls).toEqual([{ id: 'a', name: 'grep', args: { pattern: 'ok' } }]);
});

describe('streamChat 的可选字段兼容阶梯', () => {
  it('网关正常时一次请求带上缓存键与 usage 选项', async () => {
    const result = await ask();
    expect(requests).toHaveLength(1);
    expect(requests[0].prompt_cache_key).toBe('session-1');
    expect(requests[0].stream_options).toEqual({ include_usage: true });
    expect(requests[0].max_tokens).toBe(128);
    expect(result.text).toBe('hi');
    expect(result.usage.prompt_tokens).toBe(10);
  });

  it('缓存键被拒时剥掉可选字段重试，不影响正文与输出上限', async () => {
    rejectFields = ['prompt_cache_key'];
    const result = await ask();
    expect(requests).toHaveLength(2);
    expect(requests[1].prompt_cache_key).toBeUndefined();
    expect(requests[1].stream_options).toBeUndefined();
    expect(requests[1].max_tokens).toBe(128);
    expect(result.text).toBe('hi');
  });

  it('max_tokens 也被拒时换成 max_completion_tokens', async () => {
    rejectFields = ['prompt_cache_key', 'max_tokens'];
    const result = await ask();
    expect(requests).toHaveLength(3);
    expect(requests[2].max_completion_tokens).toBe(128);
    expect(requests[2].max_tokens).toBeUndefined();
    expect(result.text).toBe('hi');
  });

  it('三级都被拒时抛出带 code 的错误，不再继续重试', async () => {
    rejectFields = ['model'];
    await expect(ask()).rejects.toMatchObject({ code: 'AI_MODEL' });
    expect(requests).toHaveLength(3);
  });

  it('没有缓存键时不发该字段', async () => {
    await ask({ cacheKey: undefined });
    expect(requests[0].prompt_cache_key).toBeUndefined();
  });
});
