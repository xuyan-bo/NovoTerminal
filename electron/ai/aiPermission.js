/**
 * AI 审批规则引擎：借鉴 opencode 的 permission 设计，但不引入数据库。
 *
 * 规则是 { action, resource, effect } 三元组，action 与 resource 都支持 * 与 ? 通配符。
 * 规则链由「内置默认规则 + 用户规则」按顺序拼成，最后一条匹配的规则生效；一条都不命中时，
 * 才落到「审批级别 + 只读判定」得出的基础结论。这样「始终允许」只是往用户规则末尾追加一条
 * allow，不会反过来放宽用户明确写下的 deny。
 */

const crypto = require('crypto');

const EFFECTS = ['allow', 'ask', 'deny'];
const MODES = ['ask', 'auto', 'full'];
/** 规则条数上限：规则是线性匹配，长到几百条就该让用户自己清理，而不是拖慢每次工具调用 */
const MAX_RULES = 300;
const RESOURCE_MAX = 300;
const ACTION_MAX = 40;

/**
 * 内置默认规则（写成 JS 而不是 JSON，随代码一起走评审）。
 * 询问和自动审批模式下，读取这些敏感文件时要求确认。
 * 顺序敏感：更具体的 allow 必须排在宽泛的 ask 之后，因为最后一条匹配的规则生效。
 */
const DEFAULT_RULES = [
  { action: 'read', resource: '*.env', effect: 'ask' },
  { action: 'read', resource: '*.env.*', effect: 'ask' },
  { action: 'read', resource: '*.env.example', effect: 'allow' },
  { action: 'read', resource: '*id_rsa*', effect: 'ask' },
  { action: 'read', resource: '*id_ed25519*', effect: 'ask' },
  { action: 'read', resource: '*.pem', effect: 'ask' },
  { action: 'read', resource: '*.key', effect: 'ask' },
  { action: 'read', resource: '*credentials*', effect: 'ask' },
];

const str = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/**
 * 通配符匹配：* 跨任意字符（含 /），? 匹配单个字符，其余按字面量。
 * 以「 *」结尾的模式同时匹配不带参数的命令（与 opencode 一致）：`git status *` 命中 `git status`。
 */
function wildcard(pattern, value, ignoreCase) {
  let text = String(pattern);
  let tail = '';
  if (text.endsWith(' *')) {
    text = text.slice(0, -2);
    tail = '(?: .*)?';
  }
  let source = '';
  for (const ch of text) {
    if (ch === '*') source += '.*';
    else if (ch === '?') source += '.';
    else source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  source += tail;
  try {
    return new RegExp('^' + source + '$', ignoreCase ? 'i' : '').test(String(value));
  } catch (_) {
    // 构造不出正则（理论上不会发生，字符都已转义）时按不匹配处理，让调用方落到基础结论
    return false;
  }
}

/** 文件路径在 Windows 与 macOS 上默认不区分大小写，Linux 区分；命令文本只在 Windows 上不区分。 */
const PATH_CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';

function ignoresCase(action) {
  if (action === 'read' || action === 'edit') return PATH_CASE_INSENSITIVE;
  return process.platform === 'win32';
}

function matchesAction(ruleAction, action) {
  return wildcard(ruleAction, action, false);
}

/**
 * 从后往前找最后一条匹配的规则。segments 默认只有整条资源；
 * 复合 shell 命令会拆成多个子命令段，deny / ask 规则只要命中任一段就生效
 * （否则 `rm *` 的 deny 拦不住 `cd /tmp && rm -rf x`）。
 */
function findLastRule(rules, action, segments, whole, compound, assetId) {
  const ignoreCase = ignoresCase(action);
  for (let i = rules.length - 1; i >= 0; i -= 1) {
    const rule = rules[i];
    if (!rule || !matchesAction(rule.action, action)) continue;
    if (rule.assetId) {
      if (rule.assetId === assetId && rule.resource === whole) return rule;
      continue;
    }
    // 旧版保存的远端文件放行只有路径，无法还原当时批准的资产。
    if (assetId && rule.effect === 'allow' && rule.action === action
      && (action === 'read' || action === 'edit') && rule.resource.startsWith('/') && !/[*?]/.test(rule.resource)) continue;
    // 复合命令上的通配 allow 不可信：只认与整条命令逐字相同的规则
    if (rule.effect === 'allow' && compound && rule.resource !== whole) continue;
    if (segments.some((value) => wildcard(rule.resource, value, ignoreCase))) return rule;
  }
  return null;
}

/**
 * 复合命令（管道、重定向、命令连接、子 shell、变量展开）无法用一条前缀安全概括：
 * `git status *` 的 allow 会顺带放行 `git status; rm -rf /`。这类命令只认 deny 与 ask，
 * allow 规则一律跳过；要用 allow 覆盖它们，只能整条命令精确匹配（resource 里不带 *）。
 */
function isCompoundShell(command) {
  return /[;&|<>`$(){}\n]/.test(String(command || ''));
}

/** 基础结论：完全访问直接放行；自动审批只读放行；询问档一律过目。 */
function baseline(mode, readOnly) {
  if (mode === 'full') return 'allow';
  if (mode === 'auto') return readOnly ? 'allow' : 'ask';
  return 'ask';
}

/**
 * 求值：返回 { effect, rule }。rule 是命中的那条规则（被规则拒绝时便于说明原因），
 * 落到基础结论时为 null。
 */
function evaluate(input) {
  const src = input || {};
  const action = typeof src.action === 'string' ? src.action : '';
  const resource = typeof src.resource === 'string' ? src.resource : '';
  const mode = MODES.includes(src.mode) ? src.mode : 'ask';
  const readOnly = src.readOnly === true;
  const rules = Array.isArray(src.rules) ? src.rules : [];
  const compound = action === 'shell' && isCompoundShell(resource);
  const segments = compound
    ? resource.split(/&&|\|\||[|;]/).map((part) => part.trim()).filter(Boolean)
    : [resource];
  const chain = (mode === 'full' && action === 'read' ? rules : DEFAULT_RULES.concat(rules)).filter(Boolean);
  const hit = findLastRule(chain, action, segments.length ? segments : [resource], resource, compound, src.assetId);
  if (hit) return { effect: hit.effect, rule: hit };
  return { effect: baseline(mode, readOnly), rule: null };
}

/** 规则归一化：设置页与「始终允许」都从这里过一道，脏数据不能进入判定链。 */
function normalizeRules(raw) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || typeof item !== 'object') continue;
    const action = str(item.action, ACTION_MAX);
    const resource = str(item.resource, RESOURCE_MAX);
    const effect = EFFECTS.includes(item.effect) ? item.effect : '';
    const assetId = str(item.assetId, 100);
    if (!action || !resource || !effect) continue;
    // 同一 action + resource 只保留一条，先写的生效；appendRules 追加时会显式替换旧条目
    const key = action + '\n' + resource + '\n' + assetId;
    if (seen.has(key)) continue;
    seen.add(key);
    const id = typeof item.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(item.id) ? item.id : 'pr-' + crypto.randomUUID();
    const createdAt = Number.isFinite(item.createdAt) ? item.createdAt : Date.now();
    out.push({ id, action, resource, effect, createdAt, ...(assetId ? { assetId } : {}) });
  }
  return out.slice(-MAX_RULES);
}

/** 把新规则追加到已有规则之后；同 action + resource 的旧规则先移除，保证新结论生效。 */
function appendRules(existing, additions) {
  const merged = normalizeRules(existing);
  for (const rule of normalizeRules(additions)) {
    const at = merged.findIndex((item) => item.action === rule.action && item.resource === rule.resource && item.assetId === rule.assetId);
    if (at >= 0) merged.splice(at, 1);
    merged.push(rule);
  }
  return merged.slice(-MAX_RULES);
}

/**
 * shell 的「始终允许」模式：只对简单命令生成「前两个词 + *」的前缀；
 * 复合命令返回空串（不提供该选项），避免一次批准把 `cd x && ...` 整类命令都放行。
 */
function shellPattern(command) {
  const text = String(command || '').trim();
  if (!text || isCompoundShell(text)) return '';
  const words = text.split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  // 包装器要连它包住的命令一起写进模式，否则 `sudo apt-get install *` 这种实际命令永远匹配不上
  const take = ['sudo', 'env', 'nohup', 'time'].includes(words[0]) ? 3 : 2;
  const head = [words[0]];
  for (let i = 1; i < Math.min(take, words.length); i += 1) {
    // 参数（-la、--short）不进前缀：把选项写进模式会让「始终允许」只对带同一组选项的调用生效
    if (words[i].startsWith('-') || !/^[A-Za-z0-9_.:@-]+$/.test(words[i])) break;
    head.push(words[i]);
  }
  return head.join(' ') + ' *';
}

/**
 * 网页的「始终允许」模式：只保存站点（带与不带路径两种写法），
 * 避免批准一个页面就把任意 URL 都放行。带凭据或空白的站点不生成模式。
 */
function urlPattern(url) {
  const origin = /^https?:\/\/[^/\\?#@\s*]+(?=[/\\?#]|$)/i.exec(String(url || ''))?.[0];
  if (!origin) return [];
  return [origin, origin + '/*'];
}

/** 供工具层直接拼 save 数组的便捷函数：文件路径精确保存，不泛化成目录。 */
function pathRule(action, path, assetId) {
  const value = typeof path === 'string' ? path.trim() : '';
  return value && value.length <= RESOURCE_MAX && assetId ? [{ action, resource: value, effect: 'allow', assetId }] : [];
}

module.exports = {
  DEFAULT_RULES,
  EFFECTS,
  MODES,
  MAX_RULES,
  wildcard,
  isCompoundShell,
  baseline,
  evaluate,
  normalizeRules,
  appendRules,
  shellPattern,
  urlPattern,
  pathRule,
};
