import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import http from 'node:http';

const require = createRequire(import.meta.url);
const { streamChat, completeOnce } = require('../../../electron/ai/aiClient');

let server;
let port;
let requests = [];
// 网关按字段名拒绝请求：命中的字段会被当成「未知参数」返回 400
let rejectFields = [];
let streamReply;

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
  rejectFields = [];
  streamReply = null;
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      requests.push(body);
      const hit = rejectFields.find((field) => Object.prototype.hasOwnProperty.call(body, field));
      if (hit) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Unrecognized request argument supplied: ${hit}`, type: 'invalid_request_error' } }));
        return;
      }
      if (body.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'digest' }, finish_reason: 'stop' }] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(streamReply || completion());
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
  expect(requests[2]).toMatchObject({ messages, max_completion_tokens: 1024, stream: false });
  expect(requests[2]).not.toHaveProperty('temperature');
  expect(result).toMatchObject({ text: 'digest', finishReason: 'stop' });
});

afterEach(async () => {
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
