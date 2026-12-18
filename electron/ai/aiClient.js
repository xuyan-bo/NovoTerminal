/**
 * OpenAI 标准接口的流式客户端。只负责「一次请求 + 把 tool_calls 的分片拼回来」，
 * 不做任何业务判断——回合循环与审批在 aiManager。
 *
 * 错误一律抛成带 code 的 Error，消息保持英文技术描述供日志使用；
 * 面向用户的文案由渲染端按 code 翻译，避免主进程硬编码中文。
 */

const { OpenAI } = require('openai');
const { appFetch } = require('@/electron/proxy');

const REQUEST_TIMEOUT_MS = 90000;
const TEST_TIMEOUT_MS = 12000;
const MAX_TEXT_CHUNK = 4096;
const MAX_REASON_CHUNK = 4096;
/** 兼容阶梯的级数：原样 / 去掉可选字段 / 再换掉 max_tokens */
const COMPAT_STEPS = 3;

function aiError(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

function clientFor(baseUrl, apiKey) {
  return new OpenAI({
    apiKey,
    baseURL: baseUrl,
    maxRetries: 0,
    timeout: REQUEST_TIMEOUT_MS,
    // SDK 默认用全局 fetch（Node 内置 undici），不认 Chromium 的代理设置；
    // 换成 defaultSession 的 fetch 后，AI 请求才和更新、联网搜索走同一条出口
    fetch: appFetch,
  });
}

/** 兼容阶梯：0 原样，1 去掉缓存键与 usage 选项，2 再把 max_tokens 换成新字段名 */
function degrade(body, step) {
  if (step === 0) return body;
  delete body.prompt_cache_key;
  delete body.stream_options;
  if (step >= 2 && body.max_tokens != null) {
    body.max_completion_tokens = body.max_tokens;
    delete body.max_tokens;
  }
  return body;
}

/** 多模态请求被拒通常带 400/415/422 与 image/vision 字样的错误体，单独归类才能给出可操作的提示。 */
function isVisionError(status, message) {
  if (status !== 400 && status !== 415 && status !== 422) return false;
  return /image|vision|multimodal|image_url|media type|图片|视觉|多模态/i.test(message);
}

/** SDK 的异常类型不带我们自己的 code，这里按状态码归一，401/404/429 是最常见的三类。 */
function toAiError(error) {
  // openai v4 的取消异常 name 就是 'Error'，只按 name 判会把「停止」报成请求失败
  if (error && (error instanceof OpenAI.APIUserAbortError || error.name === 'AbortError')) {
    return aiError('AI_CANCELED', 'request aborted');
  }
  const status = Number(error && error.status);
  const message = String((error && error.message) || error || 'unknown error').slice(0, 300);
  if (status === 401 || status === 403) return aiError('AI_AUTH', message, status);
  if (isVisionError(status, message)) return aiError('AI_VISION', message, status);
  if (status === 404 || status === 400 || status === 422) return aiError('AI_MODEL', message, status);
  if (status === 429) return aiError('AI_RATE', message, status);
  if (status >= 500) return aiError('AI_SERVER', message, status);
  if (error && error.name === 'APIConnectionTimeoutError') return aiError('AI_TIMEOUT', message);
  if (error && error.name === 'APIConnectionError') return aiError('AI_NETWORK', message);
  return aiError('AI_REQUEST', message, status || undefined);
}

function textOf(delta) {
  const content = delta && delta.content;
  if (typeof content === 'string') return content;
  // 少数兼容网关把 content 发成 [{type:'text',text}] 数组
  if (Array.isArray(content)) {
    return content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('');
  }
  return '';
}

/** 思考增量：DeepSeek-R1 用 reasoning_content，o1 类网关用 reasoning，两者都归到同一条流里。 */
function reasonOf(delta) {
  const raw = (delta && (delta.reasoning_content || delta.reasoning)) || '';
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw.map((p) => (typeof p === 'string' ? p : (p && p.text) || '')).join('');
  if (raw && typeof raw.text === 'string') return raw.text;
  return '';
}

/**
 * 发一轮对话并流式回调文本增量，返回聚合后的完整文本与工具调用列表。
 * tool_calls 在流里是按 index 分片到达的（arguments 是 JSON 字符串碎片），必须自己累加。
 * 第一条分片到达就用 onCall 报出工具名：参数要整轮跑完才有 tool 事件，这段静默面板得先知道。
 */
async function streamChat(opts) {
  const { baseUrl, apiKey, model, messages, tools, maxTokens, temperature, signal, cacheKey, onText, onReason, onCall, log, extraBody } = opts;
  const body = () => {
    const b = {
      // 用户自填的思考参数先展开：核心字段后写，防止参数名撞上 model/messages 把请求改坏
      ...extraBody,
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: true,
      // 不声明就要不到流式末帧的 usage，用量行会一直是空
      stream_options: { include_usage: true },
    };
    // 同一会话用同一个缓存键，长会话能命中供应商的前缀缓存；长度按官方上限截断
    if (cacheKey) b.prompt_cache_key = String(cacheKey).slice(0, 64);
    if (Array.isArray(tools) && tools.length) b.tools = tools;
    return b;
  };
  const client = clientFor(baseUrl, apiKey);
  let stream;
  let failure = null;
  // 第三方兼容网关遇到不认识的字段常常直接 400（vLLM 0.4 之前的 stream_options 就是典型），
  // 逐级剥到最小可用请求；每级只试一次，最多三个请求，不会把失败放大成重试风暴。
  for (let step = 0; step < COMPAT_STEPS; step += 1) {
    try {
      stream = await client.chat.completions.create(degrade(body(), step), { signal });
      if (step > 0) log && log.warn('ai', 'ai request accepted after dropping optional fields', { model, step });
      failure = null;
      break;
    } catch (error) {
      failure = error;
      const status = Number(error && error.status);
      if ((status !== 400 && status !== 422) || step === COMPAT_STEPS - 1) break;
      log && log.warn('ai', 'ai request rejected, retrying with fewer optional fields', { model, status, step });
    }
  }
  if (failure) throw toAiError(failure);
  const calls = new Map();
  let text = '';
  let finishReason = '';
  let usage = null;
  let firstCallKey = null;
  let firstCallName = '';
  try {
    for await (const part of stream) {
      if (signal && signal.aborted) break;
      if (part.usage) usage = part.usage;
      const choice = part.choices && part.choices[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta || {};
      const piece = textOf(delta);
      if (piece) {
        text += piece;
        if (onText) onText(piece.slice(0, MAX_TEXT_CHUNK));
      }
      const thought = reasonOf(delta);
      if (thought && onReason) onReason(thought.slice(0, MAX_REASON_CHUNK));
      for (const tc of delta.tool_calls || []) {
        let key = tc.index;
        if (key == null) {
          const byId = tc.id && [...calls].find(([, call]) => call.id === tc.id);
          if (byId) key = byId[0];
          else if (tc.id || !calls.size) key = Symbol();
          else if (calls.size === 1) key = calls.keys().next().value;
          else {
            for (const call of calls.values()) call.argumentError = 'ambiguous_fragment';
            continue;
          }
        }
        if (!calls.has(key)) calls.set(key, { id: '', name: '', args: '' });
        const acc = calls.get(key);
        if (tc.id) acc.id = tc.id;
        if (tc.function && tc.function.name) acc.name += tc.function.name;
        // 第一条 tool_call 的名字一到就报给面板，参数还要跑完整轮才成事件；
        // 网关把名字也分片送时（首片空或半截），名字每长一截就重报一次，面板只是替换占位文案。
        if (firstCallKey === null) firstCallKey = key;
        if (key === firstCallKey && acc.name && acc.name !== firstCallName) {
          firstCallName = acc.name;
          if (onCall) onCall(acc.name);
        }
        if (tc.function && typeof tc.function.arguments === 'string') acc.args += tc.function.arguments;
      }
    }
  } catch (error) {
    throw toAiError(error);
  }
  const toolCalls = [...calls.values()].filter((c) => c.name).map((c) => ({
    id: c.id || 'call-' + Math.random().toString(36).slice(2, 10),
    name: c.name,
    ...(c.argumentError ? { args: {}, argumentError: c.argumentError } : parseArgs(c.args)),
  }));
  return { text, toolCalls, finishReason, usage };
}

function parseArgs(raw) {
  const text = String(raw || '').trim();
  if (!text) return { args: {}, argumentError: 'empty' };
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { args: parsed }
      : { args: {}, argumentError: 'not_object' };
  } catch (_) {
    return { args: {}, argumentError: 'invalid_json' };
  }
}

/**
 * 压缩历史用的单次补全：只要一段备忘文本，不要工具调用，也不流式。
 * 失败由调用方退回裁剪，所以这里保持「要么给出正文，要么抛出带 code 的错误」。
 */
async function completeOnce(opts) {
  const { baseUrl, apiKey, model, messages, maxTokens, temperature, signal } = opts;
  const client = clientFor(baseUrl, apiKey);
  const body = { model, messages, temperature: temperature ?? 0, max_tokens: maxTokens, stream: false };
  for (;;) {
    try {
      const res = await client.chat.completions.create(body, { signal });
      const choice = res?.choices?.[0];
      return { text: textOf(choice?.message), finishReason: choice?.finish_reason || '', usage: res?.usage || null };
    } catch (error) {
      const status = Number(error?.status);
      const message = String(error?.message || '');
      if (signal?.aborted || (status !== 400 && status !== 422)) throw toAiError(error);
      if (body.max_tokens != null && /\bmax_tokens\b/i.test(message) && /unsupported|unrecognized|not supported|unknown|use max_completion_tokens/i.test(message)) {
        degrade(body, 2);
      } else if (body.temperature != null && /\btemperature\b/i.test(message) && /unsupported|unrecognized|not supported|unknown|default/i.test(message)) {
        delete body.temperature;
      } else {
        throw toAiError(error);
      }
    }
  }
}

/**
 * 设置页的「测试连接」：只验证地址与 Key 可用，不把模型清单带回去（清单由「添加模型」单独拉）。
 * 优先打 /models；网关不支持该端点时退化成一次 1 token 的补全，此时必须有模型名。
 * 模型行的「测试连接」传 requireModel：跳过 /models 捷径，直接用指定模型发一次真实补全，
 * /models 通了不代表列表里登记的那个模型名在该网关上真的可用。
 */
async function testConnection(opts) {
  const { baseUrl, apiKey, model, signal } = opts;
  const requireModel = !!opts.requireModel && !!model;
  const client = new OpenAI({ apiKey, baseURL: baseUrl, maxRetries: 0, timeout: TEST_TIMEOUT_MS });
  const started = Date.now();
  let probeError = null;
  if (!requireModel) {
    try {
      await client.models.list({ signal });
      return { ok: true, ms: Date.now() - started, via: 'models' };
    } catch (error) {
      const mapped = toAiError(error);
      if (mapped.code === 'AI_AUTH' || mapped.code === 'AI_CANCELED') throw mapped;
      probeError = mapped;
    }
  }
  if (!model) throw probeError;
  try {
    await client.chat.completions.create(
      { model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 },
      { signal }
    );
    return { ok: true, ms: Date.now() - started, via: 'completion' };
  } catch (error) {
    throw toAiError(error);
  }
}

/** 「添加模型」用：拉 /models 的模型 id，最多 200 条。 */
async function listModels(opts) {
  const { baseUrl, apiKey, signal } = opts;
  const client = new OpenAI({ apiKey, baseURL: baseUrl, maxRetries: 0, timeout: TEST_TIMEOUT_MS });
  const started = Date.now();
  try {
    const list = await client.models.list({ signal });
    const models = (list && list.data ? list.data : []).map((m) => m && m.id).filter(Boolean).slice(0, 200);
    return { ms: Date.now() - started, models };
  } catch (error) {
    throw toAiError(error);
  }
}

module.exports = { streamChat, completeOnce, testConnection, listModels };
