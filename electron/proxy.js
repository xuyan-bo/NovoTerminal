/**
 * 应用级网络代理：唯一的出口配置。
 *
 * 自动更新、Release 列表、联网搜索、AI 联网下载全都用 Chromium 的 defaultSession 发请求，
 * 所以代理只在 defaultSession 上设一次就覆盖全部入口——任何模块都不要自己再读代理配置，
 * 否则会出现「更新走了代理、下载没走」这种三套行为。
 *
 * settings.network = { proxyMode: 'none' | 'system' | 'manual', proxyUrl, proxyBypass }
 * - none   ：直连，谁都不问
 * - system ：跟随操作系统代理（PAC/手动代理都认，梯子通常是这一档）
 * - manual ：用 proxyUrl（支持 http:// 与 socks5://），proxyBypass 里是逗号分隔的例外
 */

const { isDeepStrictEqual } = require('node:util');
const { Readable } = require('node:stream');

const PROXY_MODES = ['none', 'system', 'manual'];
/** 代理地址必须是带协议的主机[:端口]；不带协议会让 Chromium 猜错类型 */
const PROXY_URL_RE = /^(https?|socks[45]?):\/\/[^\s/]+$/i;
/** 测试连接打的是 204 探针：被墙的典型目标，能判断代理是否真的生效 */
const TEST_URL = 'https://www.gstatic.com/generate_204';
const TEST_TIMEOUT_MS = 8000;

function normalizeNetwork(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const mode = PROXY_MODES.includes(src.proxyMode) ? src.proxyMode : 'system';
  const url = String(src.proxyUrl == null ? '' : src.proxyUrl).trim().slice(0, 300);
  const bypass = String(src.proxyBypass == null ? '' : src.proxyBypass).trim().slice(0, 600);
  // 手动模式没有可用地址就等于把整个应用断网：退回系统代理，让用户在设置里改回来
  if (mode === 'manual' && !PROXY_URL_RE.test(url)) return { proxyMode: 'system', proxyUrl: url, proxyBypass: bypass };
  return { proxyMode: mode, proxyUrl: url, proxyBypass: bypass };
}

/** 把设置翻成 setProxy 的参数；config = 归一化后的 network */
function setProxyConfig(network) {
  const cfg = normalizeNetwork(network);
  if (cfg.proxyMode === 'none') return { mode: 'direct' };
  if (cfg.proxyMode === 'manual') {
    return {
      mode: 'fixed_servers',
      proxyRules: cfg.proxyUrl,
      // 例外地址留空时交给 Chromium 的内置本机/内网直连规则
      proxyBypassRules: cfg.proxyBypass || undefined,
    };
  }
  return { mode: 'system' };
}

/** 启动时与保存设置后都调这一个口子；旧连接要掐掉，否则 keep-alive 会继续走老路由 */
let appliedConfig;
let pendingConnectionClose = false;
let applyTail = Promise.resolve();

function applyProxy(network, log) {
  const config = setProxyConfig(network);
  const applying = applyTail.then(async () => {
    const changed = !isDeepStrictEqual(config, appliedConfig);
    if (!changed && !pendingConnectionClose) return null;
    const { session } = require('electron');
    if (changed) {
      await session.defaultSession.setProxy(config);
      appliedConfig = config;
      pendingConnectionClose = true;
    }
    try {
      await session.defaultSession.closeAllConnections();
      pendingConnectionClose = false;
    } catch (error) {
      log?.warn('settings', 'old proxy connections could not be closed', { mode: config.mode, code: error.code });
    }
    return { mode: config.mode };
  });
  applyTail = applying.catch(() => {});
  return applying;
}

let systemProxySession;

/** 单独解析系统代理，避免读取应用当前保存的直连或手动配置。 */
async function systemProxyText(url = 'https://github.com') {
  try {
    const { session } = require('electron');
    systemProxySession ??= (async () => {
      const part = session.fromPartition('novo-system-proxy-status', { cache: false });
      await part.setProxy(setProxyConfig({ proxyMode: 'system' }));
      return part;
    })().catch((error) => {
      systemProxySession = undefined;
      throw error;
    });
    const part = await systemProxySession;
    const raw = await part.resolveProxy(url);
    const rule = raw.split(';', 1)[0].trim();
    if (rule === 'DIRECT') return '';
    return rule.replace(/^PROXY\s+/i, '') || null;
  } catch (_) {
    return null;
  }
}

/**
 * 用临时 partition 自己发一次请求，只关心状态码。
 * session.fetch 走的就是这条 partition 的代理配置，行为与原来的 net.request 一致。
 */
async function requestStatus(target, partSession) {
  try {
    const res = await partSession.fetch(target, { signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
    // 探针只要状态码，正文丢掉，避免占着连接
    try { await res.body?.cancel(); } catch (_) { /* 已经读完就算了 */ }
    return Number(res.status) || 0;
  } catch (error) {
    if (error && error.name === 'TimeoutError') {
      throw Object.assign(new Error('timeout'), { code: 'AI_FETCH_TIMEOUT' });
    }
    throw error;
  }
}

/**
 * 给其他模块用的 fetch：走 defaultSession，因此自动跟随上面配好的代理。
 * 主进程里的全局 fetch 是 Node 内置的 undici，不认 Chromium 的代理设置，
 * 自带 fetch 的库（openai SDK 等）必须注入这个口子，否则会绕开代理走出第三条路。
 */
async function chromiumManualFetch(net, session, input, init) {
  const source = new Request(input, init);
  const payload = source.body ? Buffer.from(await source.arrayBuffer()) : undefined;
  source.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const request = net.request({
      url: source.url, method: source.method, session, credentials: 'omit', redirect: 'manual',
    });
    let uploadFinished = false;
    let incoming;
    const cleanup = () => source.signal.removeEventListener('abort', abort);
    const fail = (error) => {
      cleanup();
      if (incoming && !incoming.destroyed) incoming.destroy(error);
      reject(error);
    };
    const stopRequest = () => {
      try { request.abort(); } catch (_) {}
    };
    const abort = () => {
      fail(source.signal.reason);
      stopRequest();
    };
    source.signal.addEventListener('abort', abort, { once: true });
    request.once('finish', () => { uploadFinished = true; });
    request.once('close', () => {
      // Electron 的可写端可能先触发 finish/close，随后才收到 Chromium 的响应。
      if (uploadFinished) return;
      fail(source.signal.aborted ? source.signal.reason
        : Object.assign(new Error('Chromium request closed before a response'), { code: 'PROXY_REQUEST_CLOSED' }));
    });
    request.once('error', fail);
    // session.fetch() cancels manual redirects before returning headers.
    request.once('redirect', (status, _method, target) => {
      cleanup();
      resolve(new Response(null, { status, headers: { location: target } }));
      stopRequest();
    });
    request.once('response', (response) => {
      incoming = response;
      response.once('end', cleanup);
      response.once('close', cleanup);
      const headers = new Headers();
      for (const [name, values] of Object.entries(response.headers)) {
        for (const value of Array.isArray(values) ? values : [values]) headers.append(name, value);
      }
      response.once('aborted', () => response.destroy(source.signal.reason || new Error('response aborted')));
      const noBody = source.method === 'HEAD' || [204, 205, 304].includes(response.statusCode);
      if (noBody) response.resume();
      resolve(new Response(noBody ? null : Readable.toWeb(response, {
        strategy: { highWaterMark: 64 * 1024, size: (chunk) => chunk.length },
      }), { status: response.statusCode, statusText: response.statusMessage, headers }));
    });
    try {
      for (const [name, value] of source.headers) request.setHeader(name, value);
      request.end(payload);
    } catch (error) {
      fail(error);
      stopRequest();
    }
  });
}

function appFetch(input, init) {
  if (process.versions.electron && process.type === 'browser') {
    const { net, session } = require('electron');
    const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
    if (redirect === 'manual') return chromiumManualFetch(net, session.defaultSession, input, init);
    return session.defaultSession.fetch(input, init);
  }
  return fetch(input, init);
}

/**
 * 设置页的「测试连接」：临时 partition 上试，不改全局代理——
 * 用户还没点保存，不能让测试把正在用的网络换掉。
 */
let testTail = Promise.resolve();

function testProxy(network) {
  const config = setProxyConfig(network);
  const testing = testTail.then(async () => {
    const { session } = require('electron');
    const part = session.fromPartition('novo-proxy-test', { cache: false });
    try {
      await part.setProxy(config);
      const status = await requestStatus(TEST_URL, part);
      return { ok: status >= 200 && status < 400, status };
    } finally {
      try {
        await part.closeAllConnections();
      } catch (_) { /* 忽略 */ }
    }
  });
  testTail = testing.catch(() => {});
  return testing;
}

module.exports = {
  normalizeNetwork,
  applyProxy,
  appFetch,
  systemProxyText,
  testProxy,
};
