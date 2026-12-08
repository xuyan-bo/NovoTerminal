/**
 * 联网搜索的通用适配层：服务商差异全部收敛在 PROVIDERS 里，设置侧只保存
 * provider / baseUrl / apiKey / maxResults / freshness（见 aiSettings 的 normalizeSearch），
 * baseUrl 留空即用服务商默认地址，可填自建代理或中转；freshness 是通用过滤参数，
 * 不支持的服务商（如百炼的参数名以服务端 schema 为准）自动忽略。
 *
 * 服务商有两种形态：
 * - 标准 REST：实现 request（构造 HTTP 请求）与 parse（解析响应）两个小函数，走 searchWeb 的公共流程；
 * - MCP 协议（百炼）：实现 call(query, cfg, { signal })，自带握手与解析，不走公共流程。
 *
 * 新增服务商 = 这里加一项 + src/constants.js 的 AI_SEARCH_PROVIDERS 同步一份（设置页下拉用）
 * + aiSettings.js 的 SEARCH_PROVIDERS 同步合法 id。改一处必须改其余两处。
 */

const TIMEOUT_MS = 15000;
const MCP_PROTOCOL_VERSION = '2025-06-18';

// 主进程用 Electron 的 net.fetch：走 Chromium 网络栈，自动跟随系统代理——
// Node 全局 fetch 不认系统代理，开了代理的用户访问 Brave 这类被墙端点仍会失败。
let cachedFetch = null;
function httpFetch() {
  if (cachedFetch === null) {
    let fn = null;
    try {
      const electron = require('electron');
      if (electron && electron.net) {
        // Electron 22 没有 net.fetch（25 才加入），读属性不会抛错，必须判断类型
        fn = typeof electron.net.fetch === 'function' ? electron.net.fetch : electronRequestFetch;
      }
    } catch (_) { /* 非 Electron 环境 */ }
    if (!fn && typeof fetch === 'function') fn = fetch; // 纯 Node 环境（单测/脚本）
    cachedFetch = fn;
  }
  if (typeof cachedFetch !== 'function') throw searchError('AI_SEARCH_NETWORK', 'no fetch implementation available');
  return cachedFetch;
}

/** Electron 22 没有 net.fetch / 全局 fetch：用 net.request 补齐最小 fetch 接口，仍走系统代理。 */
function electronRequestFetch(url, init = {}) {
  const net = require('electron').net;
  return new Promise((resolve, reject) => {
    const headers = {};
    if (init.headers && typeof init.headers.forEach === 'function') init.headers.forEach((v, k) => { headers[k] = v; });
    else Object.assign(headers, init.headers || {});
    if (init.body != null && headers['Content-Length'] == null && headers['content-length'] == null) {
      headers['Content-Length'] = String(Buffer.byteLength(String(init.body)));
    }
    const req = net.request({ url: String(url), method: init.method || 'GET', headers });
    if (init.signal) {
      if (init.signal.aborted) req.abort();
      else init.signal.addEventListener('abort', () => req.abort(), { once: true });
    }
    req.on('response', (res) => {
      const status = res.statusCode || 0;
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers: { get: (name) => { const v = res.headers[String(name).toLowerCase()]; return Array.isArray(v) ? v[0] : (v == null ? null : String(v)); } },
          json: async () => JSON.parse(body),
          text: async () => body,
        });
      });
      res.on('error', (error) => reject(searchError('AI_SEARCH_NETWORK', 'search response failed: ' + String((error && error.message) || error).slice(0, 200))));
    });
    req.on('error', (error) => {
      const reason = init.signal && init.signal.reason;
      if (init.signal && init.signal.aborted) reject(reason && reason.code ? reason : searchError('AI_SEARCH_CANCELED', 'search canceled'));
      else reject(searchError('AI_SEARCH_NETWORK', 'search request failed: ' + String((error && error.message) || error).slice(0, 200)));
    });
    if (init.body != null) req.write(init.body);
    req.end();
  });
}

const str = (v) => String(v == null ? '' : v).trim().slice(0, 300);

/** 通用过滤参数「时效范围」在各家的取值；'any' 不过滤。 */
const FRESH_MAP = {
  tavily: { day: 'day', week: 'week', month: 'month', year: 'year' },
  brave: { day: 'pd', week: 'pw', month: 'pm', year: 'py' },
  bocha: { day: 'oneDay', week: 'oneWeek', month: 'oneMonth', year: 'oneYear' },
};

function freshOf(id, cfg) {
  return (FRESH_MAP[id] && FRESH_MAP[id][cfg.freshness]) || '';
}

/** Exa 没有时效枚举，只有起始日期：按天数回溯。 */
const FRESH_DAYS = { day: 1, week: 7, month: 30, year: 365 };

function searchError(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

/** 统一的「编号 + 标题 + 链接 + 摘要」输出格式，直接回填给模型。 */
function formatRows(rows) {
  return rows
    .map((r, i) => (i + 1) + '. ' + (r.title || '(no title)') + '\n   ' + (r.url || '') + (r.snippet ? '\n   ' + r.snippet : ''))
    .join('\n\n');
}

/** 从不同服务商的响应里认出结果数组：裸数组、{results} 与 Bing 风格的 webPages.value。 */
function pickRows(data) {
  const arr = Array.isArray(data) ? data
    : data && Array.isArray(data.results) ? data.results
      : data && data.data && data.data.webPages && Array.isArray(data.data.webPages.value) ? data.data.webPages.value
        : [];
  return arr.map((r) => ({
    title: str(r && (r.title || r.name)),
    url: str(r && r.url),
    snippet: str(r && (r.snippet || r.summary || r.content || r.description)),
  }));
}

const PROVIDERS = {
  tavily: {
    baseUrl: 'https://api.tavily.com',
    request(query, cfg) {
      const body = { query, max_results: cfg.maxResults };
      const fresh = freshOf('tavily', cfg);
      if (fresh) body.time_range = fresh;
      return {
        url: cfg.baseUrl + '/search',
        init: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
          body: JSON.stringify(body),
        },
      };
    },
    parse(data) {
      const rows = Array.isArray(data && data.results) ? data.results : [];
      return rows.map((r) => ({ title: str(r && r.title), url: str(r && r.url), snippet: str(r && r.content) }));
    },
  },
  brave: {
    baseUrl: 'https://api.search.brave.com',
    request(query, cfg) {
      let url = cfg.baseUrl + '/res/v1/web/search?q=' + encodeURIComponent(query) + '&count=' + cfg.maxResults;
      const fresh = freshOf('brave', cfg);
      if (fresh) url += '&freshness=' + fresh;
      return { url, init: { method: 'GET', headers: { Accept: 'application/json', 'X-Subscription-Token': cfg.apiKey } } };
    },
    parse(data) {
      const rows = data && data.web && Array.isArray(data.web.results) ? data.web.results : [];
      return rows.map((r) => ({ title: str(r && r.title), url: str(r && r.url), snippet: str(r && r.description) }));
    },
  },
  bocha: {
    baseUrl: 'https://api.bochaai.com',
    request(query, cfg) {
      const body = { query, count: cfg.maxResults, summary: true };
      const fresh = freshOf('bocha', cfg);
      if (fresh) body.freshness = fresh;
      return {
        url: cfg.baseUrl + '/v1/web-search',
        init: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
          body: JSON.stringify(body),
        },
      };
    },
    parse(data) {
      return pickRows(data);
    },
  },
  exa: {
    baseUrl: 'https://api.exa.ai',
    request(query, cfg) {
      const body = { query, numResults: cfg.maxResults, contents: { highlights: true } };
      const days = FRESH_DAYS[cfg.freshness];
      // 官方 schema 是 date-time：传完整 RFC3339 时间戳，纯日期在部分实现下会被拒
      if (days) body.startPublishedDate = new Date(Date.now() - days * 86400000).toISOString();
      return {
        url: cfg.baseUrl + '/search',
        init: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': cfg.apiKey },
          // highlights 是官方推荐的输出形态：按 query 摘录相关段落，不占整页正文，也不额外计费
          body: JSON.stringify(body),
        },
      };
    },
    parse(data) {
      const rows = Array.isArray(data && data.results) ? data.results : [];
      return rows.map((r) => ({
        title: str(r && r.title),
        url: str(r && r.url),
        snippet: str(Array.isArray(r && r.highlights) ? r.highlights.join(' … ') : (r && (r.text || r.summary))),
      }));
    },
  },
  bailian: {
    baseUrl: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch',
    /** 百炼的 WebSearch 是 MCP Streamable HTTP 服务：initialize → tools/list → tools/call 三段握手。 */
    async call(query, cfg, { signal } = {}) {
      const url = cfg.baseUrl.replace(/\/+$/, '') + '/mcp';
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + cfg.apiKey,
        'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
      };
      const init = await mcpPost(url, headers, {
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'novoterminal', version: '1.0.0' } },
      }, null, signal);
      if (!init.message || init.message.error) {
        throw searchError('AI_SEARCH_HTTP', 'MCP initialize failed: ' + mcpFailText(init.message));
      }
      // initialized 通知不期待回包（202），失败也不致命：个别网关不支持时不必中断
      try {
        await httpFetch()(url, {
          method: 'POST',
          headers: { ...headers, ...(init.sessionId ? { 'Mcp-Session-Id': init.sessionId } : {}) },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
          signal,
        });
      } catch (_) { /* 通知丢失不致命 */ }
      const listed = await mcpPost(url, headers, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, init.sessionId, signal);
      const tools = listed.message && listed.message.result && Array.isArray(listed.message.result.tools)
        ? listed.message.result.tools
        : [];
      const tool = tools.find((t) => String((t && t.name) || '').toLowerCase().includes('search')) || tools[0];
      if (!tool) throw searchError('AI_SEARCH_HTTP', 'no search tool found on the MCP server');
      // 参数名以服务端 schema 为准：查询词取第一个可辨认的键，数量只在 schema 有对应键时传
      const props = (tool.inputSchema && tool.inputSchema.properties) || {};
      const args = {};
      const qKey = ['query', 'search_query', 'keyword', 'keywords', 'q'].find((k) => k in props) || Object.keys(props)[0];
      if (qKey) args[qKey] = query;
      const cKey = ['count', 'num_results', 'numResults', 'max_results', 'top_k'].find((k) => k in props);
      if (cKey) args[cKey] = cfg.maxResults;
      const done = await mcpPost(url, headers, {
        jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: tool.name, arguments: args },
      }, init.sessionId, signal);
      const msg = done.message;
      if (!msg) throw searchError('AI_SEARCH_HTTP', 'empty MCP tool result');
      if (msg.error) throw searchError('AI_SEARCH_HTTP', 'MCP tool call failed: ' + mcpFailText(msg));
      const content = Array.isArray(msg.result && msg.result.content) ? msg.result.content : [];
      const text = content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join('\n\n').trim();
      if (!text) throw searchError('AI_SEARCH_EMPTY', 'search returned no results');
      return normalizeMcpText(text);
    },
  },
};

function mcpFailText(msg) {
  const e = msg && msg.error;
  return str((e && (e.message || e.code)) || 'unknown JSON-RPC error');
}

/** 一次 MCP POST：兼容 JSON 与 SSE 两种响应，透传 Mcp-Session-Id。 */
async function mcpPost(url, headers, payload, sessionId, signal) {
  const h = { ...headers };
  if (sessionId) h['Mcp-Session-Id'] = sessionId;
  let res;
  try {
    res = await httpFetch()(url, { method: 'POST', headers: h, body: JSON.stringify(payload), signal });
  } catch (error) {
    if (error && error.code) throw error;
    throw searchError('AI_SEARCH_NETWORK', 'MCP request failed: ' + String((error && error.message) || error).slice(0, 200));
  }
  if (res.status === 401 || res.status === 403) throw searchError('AI_SEARCH_AUTH', 'search API key rejected (HTTP ' + res.status + ')', res.status);
  if (res.status === 429) throw searchError('AI_SEARCH_RATE', 'search rate limited (HTTP 429)', res.status);
  if (!res.ok) throw searchError('AI_SEARCH_HTTP', 'MCP request failed (HTTP ' + res.status + ')', res.status);
  const sessionIdNext = res.headers.get('mcp-session-id') || sessionId;
  const ctype = String(res.headers.get('content-type') || '');
  let message = null;
  if (ctype.includes('text/event-stream')) {
    // SSE 逐事件包裹 JSON-RPC 消息，响应帧取 data: 行里最后一个带 id 的
    const raw = await res.text();
    for (const line of raw.split('\n')) {
      const m = line.match(/^data:\s*(.+)$/);
      if (!m) continue;
      try {
        const parsed = JSON.parse(m[1]);
        if (parsed && parsed.id != null) message = parsed;
      } catch (_) { /* 非 JSON 的 data 行跳过 */ }
    }
  } else {
    try {
      message = await res.json();
    } catch (_) {
      throw searchError('AI_SEARCH_HTTP', 'MCP response is not valid JSON');
    }
  }
  return { sessionId: sessionIdNext, message };
}

/** MCP 工具返回的正文尽量还原成统一格式；认不出的结构原样交给模型（本来就是文本）。 */
function normalizeMcpText(text) {
  const t = String(text || '').trim();
  if (!/^[\[{]/.test(t)) return t;
  try {
    const rows = pickRows(JSON.parse(t)).filter((r) => r.title || r.url);
    if (rows.length) return formatRows(rows);
  } catch (_) { /* 不是结构化结果就原样返回 */ }
  return t;
}

/** 标准 REST 流程：一次请求 + parse。 */
async function defaultSearch(query, provider, cfg, signal) {
  const { url, init } = provider.request(query, cfg);
  let res;
  try {
    res = await httpFetch()(url, { ...init, signal });
  } catch (error) {
    if (error && error.code) throw error;
    throw searchError('AI_SEARCH_NETWORK', 'search request failed: ' + String((error && error.message) || error).slice(0, 200));
  }
  if (res.status === 401 || res.status === 403) throw searchError('AI_SEARCH_AUTH', 'search API key rejected (HTTP ' + res.status + ')', res.status);
  if (res.status === 429) throw searchError('AI_SEARCH_RATE', 'search rate limited (HTTP 429)', res.status);
  if (!res.ok) throw searchError('AI_SEARCH_HTTP', 'search request failed (HTTP ' + res.status + ')', res.status);
  let data;
  try {
    data = await res.json();
  } catch (_) {
    throw searchError('AI_SEARCH_HTTP', 'search response is not valid JSON');
  }
  const rows = provider.parse(data).filter((r) => r.title || r.url);
  if (!rows.length) throw searchError('AI_SEARCH_EMPTY', 'search returned no results');
  return formatRows(rows);
}

/**
 * 执行一次搜索并返回可直接回填给模型的纯文本。
 * 失败抛带 code 的 Error：AI_SEARCH_AUTH / RATE / HTTP / NETWORK / EMPTY / CANCELED / TIMEOUT / PROVIDER，
 * 文案保持英文技术描述，面向用户的翻译由工具层与渲染端按 code 处理。
 */
async function searchWeb(query, cfg, { signal } = {}) {
  const provider = PROVIDERS[cfg && cfg.provider];
  if (!provider) throw searchError('AI_SEARCH_PROVIDER', 'unknown search provider: ' + String(cfg && cfg.provider));
  if (!cfg.apiKey) throw searchError('AI_SEARCH_AUTH', 'search API key missing');
  const baseUrl = String(cfg.baseUrl || provider.baseUrl).trim().replace(/\/+$/, '');
  // 超时与用户「停止」统一在这层接管：MCP 的多段握手也共享同一个 15 秒总预算
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(searchError('AI_SEARCH_TIMEOUT', 'search request timed out')), TIMEOUT_MS);
  const onOuterAbort = () => controller.abort(searchError('AI_SEARCH_CANCELED', 'search canceled'));
  if (signal) {
    if (signal.aborted) onOuterAbort();
    else signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  try {
    if (provider.call) return await provider.call(query, { ...cfg, baseUrl }, { signal: controller.signal });
    return await defaultSearch(query, provider, { ...cfg, baseUrl }, controller.signal);
  } catch (error) {
    if (error && error.code) throw error;
    if (signal && signal.aborted) throw searchError('AI_SEARCH_CANCELED', 'search canceled');
    throw searchError('AI_SEARCH_NETWORK', 'search request failed: ' + String((error && error.message) || error).slice(0, 200));
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  }
}

module.exports = {
  searchWeb,
  SEARCH_PROVIDER_IDS: Object.keys(PROVIDERS),
  SEARCH_DEFAULT_BASE_URLS: Object.fromEntries(Object.entries(PROVIDERS).map(([id, p]) => [id, p.baseUrl])),
};
