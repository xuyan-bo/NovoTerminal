import { AI_CONTEXT_DEFAULT_K, AI_CONTEXT_PRESETS, AI_CTX_OUT_PRESETS, AI_LIMITS, AI_THINKING_LEVELS } from '@/src/constants';

/** 上下文窗口：界面按 k token 输入（1k = 1000 token），落盘仍是 token。 */
export const K_UNIT = 1000;
const clampK = (n) => Math.min(AI_LIMITS.contextK[1], Math.max(AI_LIMITS.contextK[0], n));

/** 模型 ID 对应的窗口初值（k token）：只在新增、拉取和旧记录缺字段时预填，保存后以设置值为准。 */
function presetContextK(id) {
  const key = String(id || '').toLowerCase();
  const hit = AI_CONTEXT_PRESETS.find(([prefix]) => key.startsWith(prefix));
  return clampK(hit ? hit[1] : AI_CONTEXT_DEFAULT_K);
}

/** 存的始终是 token，界面按 k 输入：把任何来源都收敛成一个可显示的 k 值。 */
export function contextK(tokens, id) {
  const n = Math.round(Number(tokens));
  return n > 0 ? clampK(n / K_UNIT) : presetContextK(id);
}

/** 输入框里的 k 值 → token：越界夹住，清空视为未填并按模型 ID 的预置兜底。 */
export function toTokens(k, id) {
  const n = Number(k);
  return Math.round((n > 0 ? clampK(n) : presetContextK(id)) * K_UNIT);
}

/** 落盘/读入的输出值已经是 token：只做范围收敛，不能当 k 再乘一次。 */
function clampOutputTokens(tokens) {
  const n = Math.round(Number(tokens));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(1024 * K_UNIT, n);
}

/** 输出 token → 界面下拉档位（k）：命中预设才显示具体档，否则显示默认值（0）。 */
export function outputK(tokens) {
  const k = Math.round(Number(tokens) / K_UNIT);
  return AI_CTX_OUT_PRESETS.includes(k) ? k : 0;
}

/** 新模型的默认高级配置：窗口按 ID 预置，输出自适应，图片输入放开，思考参数不发送。 */
export function newModel(id) {
  return {
    id,
    alias: id,
    contextTokens: presetContextK(id) * K_UNIT,
    outputTokens: 0,
    supportImages: true,
    thinkingLevel: 'default',
  };
}

/** 服务与模型的临时字段（测试状态、新增草稿）不进持久化对象；窗口一律落成明确的 token 数。 */
function cleanModel(m) {
  return {
    id: m.id,
    alias: m.alias || m.id,
    contextTokens: toTokens(contextK(m.contextTokens, m.id), m.id),
    outputTokens: clampOutputTokens(m.outputTokens),
    supportImages: m.supportImages !== false,
    thinkingLevel: AI_THINKING_LEVELS.includes(m.thinkingLevel) ? m.thinkingLevel : 'default',
  };
}

export function cleanService(svc) {
  return { id: svc.id, name: String(svc.name || '').trim(), apiType: svc.apiType === 'anthropic-messages' ? svc.apiType : 'openai-completions', baseUrl: String(svc.baseUrl || '').trim(), apiKey: String(svc.apiKey || ''), models: (svc.models || []).map(cleanModel) };
}
