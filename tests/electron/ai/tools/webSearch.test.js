import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';

const require = createRequire(import.meta.url);
function searchWith(fetch) {
  const filename = require.resolve('@/electron/ai/tools/webSearch');
  const load = (name) => name === 'electron' ? { net: { fetch } } : require(name);
  return compileFunction(fs.readFileSync(filename, 'utf8') + '\nreturn module.exports.searchWeb;',
    ['require', 'module'], { filename })(load, { exports: {} });
}
const cfg = { provider: 'bailian', apiKey: 'fixture', maxResults: 3 };

it.each(['constructor', '__proto__', 'toString'])('搜索拒绝未注册的提供商 %s', async (provider) => {
  const fetch = vi.fn();
  await expect(searchWith(fetch)('fixture', { ...cfg, provider })).rejects.toMatchObject({ code: 'AI_SEARCH_PROVIDER' });
  expect(fetch).not.toHaveBeenCalled();
});

it('MCP 流收到匹配响应后立即结束，不等待服务端关闭，并解析多行 data', async () => {
  let controller;
  const cancel = vi.fn();
  const stream = new ReadableStream({ start(value) { controller = value; }, cancel });
  const tool = { name: 'search-中文', inputSchema: { properties: { query: {} } } };
  const event = 'data: {"id":999,"result":{}}\r\n\r\n'
    + 'data: {"id":2,\r\ndata: "result":{"tools":' + JSON.stringify([tool]) + '}}\r\n\r\n';
  const bytes = new TextEncoder().encode(event);
  for (let index = 0; index < bytes.length; index += 7) controller.enqueue(bytes.slice(index, index + 7));
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ id: 1, result: {} }))
    .mockResolvedValueOnce(new Response(null, { status: 202 }))
    .mockResolvedValueOnce(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }))
    .mockResolvedValueOnce(Response.json({ id: 3, result: { content: [{ text: 'fixture-result' }] } }));
  let result;
  const pending = searchWith(fetch)('fixture', cfg).then((value) => { result = value; }, () => {});
  try {
    await vi.waitFor(() => expect(result).toBe('fixture-result'), { timeout: 300 });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  } finally {
    if (!cancel.mock.calls.length) controller.close();
    await pending;
  }
});

it('停止 MCP 搜索会释放等待读取的流并保留取消错误码', async () => {
  let controller;
  const stream = new ReadableStream({ start(value) { controller = value; } });
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ id: 1, result: {} }))
    .mockResolvedValueOnce(new Response(null, { status: 202 }))
    .mockImplementationOnce(async (_url, { signal }) => {
      signal.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    });
  const abort = new AbortController();
  const pending = expect(searchWith(fetch)('fixture', cfg, { signal: abort.signal }))
    .rejects.toMatchObject({ code: 'AI_SEARCH_CANCELED' });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  abort.abort();
  await pending;
  expect(stream.locked).toBe(false);
});

it('REST 搜索仍使用现有请求与文本输出格式', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ results: [{ title: 'fixture title', url: 'https://fixture.invalid', content: 'fixture snippet' }] }));
  const result = await searchWith(fetch)('fixture', { provider: 'tavily', apiKey: 'fixture', maxResults: 3 });
  expect(result).toContain('fixture title');
  expect(result).toContain('fixture snippet');
  expect(fetch).toHaveBeenCalledOnce();
});
