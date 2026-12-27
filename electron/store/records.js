function newId(prefix) {
  return prefix + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
}

/** 凭证库的取值边界：秘密字段整库密文落盘，这里只收类型与长度，不做字段级加密。 */
const CREDENTIAL_KINDS = ['password', 'key'];
const CREDENTIAL_NAME_MAX = 128;
const CREDENTIAL_USER_MAX = 256;
const CREDENTIAL_NOTE_MAX = 512;
const CREDENTIAL_SECRET_MAX = 8192;
const CREDENTIAL_PASSPHRASE_MAX = 512;

/** 文本型凭证字段的边界收敛：脏值、非字符串都回落到空串。 */
function credText(value, max) {
  const s = typeof value === 'string' ? value : value == null ? '' : String(value);
  return s.slice(0, max);
}

/** 快照会下发到每个窗口，凭证只带摘要；秘密字段留在主进程，取用走 credential:reveal。 */
function credentialSummary(c) {
  return {
    id: c.id,
    kind: c.kind,
    name: c.name,
    user: c.user || '',
    note: c.note || '',
    createdAt: c.createdAt || 0,
    updatedAt: c.updatedAt || 0,
  };
}

/** 表单提交与持久化记录共用同一套归一化，只保留当前类型用到的秘密。 */
function normalizeCredential(input, base) {
  const src = input && typeof input === 'object' ? input : {};
  const kind = CREDENTIAL_KINDS.includes(src.kind) ? src.kind : 'password';
  const out = {
    id: base && base.id ? base.id : newId('c'),
    kind,
    name: credText(src.name, CREDENTIAL_NAME_MAX).trim(),
    user: credText(src.user, CREDENTIAL_USER_MAX),
    note: credText(src.note, CREDENTIAL_NOTE_MAX),
    createdAt: base && base.createdAt ? base.createdAt : Date.now(),
    updatedAt: Date.now(),
  };
  if (kind === 'key') {
    out.privateKey = credText(src.privateKey, CREDENTIAL_SECRET_MAX);
    out.passphrase = credText(src.passphrase, CREDENTIAL_PASSPHRASE_MAX);
  } else {
    out.pass = credText(src.pass, CREDENTIAL_SECRET_MAX);
  }
  return out;
}

// 与 src/constants.js 的 ASSET_ICONS 保持一致，缺项会在保存时被回落成 generic
const ASSET_ICONS = ['win', 'mac', 'linux', 'router', 'nas', 'firewall', 'generic'];
/** 主凭证三选一；方式级自定义只有两档，两边都没配凭证时由连接入口当场询问。 */
const MAIN_AUTH_MODES = ['none', 'inline', 'credential'];
const METHOD_AUTH_MODES = ['inline', 'credential'];
const ID_MAX = 64;

/**
 * 各访问方式能消费的凭证类型；与 src/protocols.js 的 authKinds 同义，
 * 主进程不 import 渲染端注册表（那份带 .vue 的动态 import）。
 */
const AUTH_KINDS_BY_METHOD = {
  ssh: ['password', 'key'],
  telnet: ['password'],
  sftp: ['password', 'key'],
  rdp: ['password'],
  vnc: ['password'],
};

function authKindsFor(methodId) {
  return Object.prototype.hasOwnProperty.call(AUTH_KINDS_BY_METHOD, methodId)
    ? AUTH_KINDS_BY_METHOD[methodId]
    : ['password'];
}

function idText(value) {
  return String(value == null ? '' : value).slice(0, ID_MAX);
}

/** 主凭证：用户名与口令同属一份凭证，换模式即清掉另一模式的残留。 */
function normalizeMainAuth(input) {
  const src = input && typeof input === 'object' ? input : {};
  const mode = MAIN_AUTH_MODES.includes(src.mode) ? src.mode : 'none';
  if (mode === 'inline') {
    return {
      mode,
      user: credText(src.user, CREDENTIAL_USER_MAX),
      pass: credText(src.pass, CREDENTIAL_SECRET_MAX),
    };
  }
  if (mode === 'credential') return { mode, credentialId: idText(src.credentialId) };
  return { mode: 'none' };
}

/** 方式级凭证：返回 null 表示沿用主凭证，界面上就是那颗「主凭证」胶囊。 */
function normalizeMethodAuth(input) {
  const src = input && typeof input === 'object' ? input : null;
  if (!src || src.use !== 'custom') return null;
  const mode = METHOD_AUTH_MODES.includes(src.mode) ? src.mode : 'inline';
  if (mode === 'credential') {
    const credentialId = idText(src.credentialId);
    return credentialId ? { use: 'custom', mode: 'credential', credentialId } : null;
  }
  return {
    use: 'custom',
    mode: 'inline',
    user: credText(src.user, CREDENTIAL_USER_MAX),
    pass: credText(src.pass, CREDENTIAL_SECRET_MAX),
  };
}

/** 行存在即启用；高级参数原样保留，取值由所属方式在使用时按 schema 收敛。 */
function normalizeAssetMethods(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const id of Object.keys(src)) {
    const conf = src[id] && typeof src[id] === 'object' ? src[id] : null;
    if (!conf) continue;
    const port = Number(conf.port);
    const row = { port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 0 };
    const advanced =
      conf.advanced && typeof conf.advanced === 'object' && !Array.isArray(conf.advanced)
        ? conf.advanced
        : null;
    if (advanced && Object.keys(advanced).length) row.advanced = advanced;
    const auth = normalizeMethodAuth(conf.auth);
    if (auth) row.auth = auth;
    out[id] = row;
  }
  return out;
}

/** 读库与导入共用的收敛：脏值、越界端口回落到默认，消费端只见到一种形状。 */
function normalizeAssets(nodes) {
  if (!Array.isArray(nodes)) return;
  nodes.forEach((node) => {
    if (!node || typeof node !== 'object') return;
    node.icon = ASSET_ICONS.includes(node.icon) ? node.icon : 'generic';
    node.auth = normalizeMainAuth(node.auth);
    node.methods = normalizeAssetMethods(node.methods);
    node.aiAccess = node.aiAccess === 'allow' ? 'allow' : 'deny';
  });
}

module.exports = {
  newId, credentialSummary, normalizeCredential, authKindsFor, normalizeMainAuth,
  normalizeMethodAuth, normalizeAssetMethods, ASSET_ICONS, CREDENTIAL_USER_MAX,
  CREDENTIAL_SECRET_MAX, CREDENTIAL_PASSPHRASE_MAX, normalizeAssets,
};
