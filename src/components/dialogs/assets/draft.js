// 主机字段只收主机名、IPv4 与 IPv6，端口一律来自各访问方式的端口框
const HOSTNAME_RE =
  /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const HEX_GROUP_RE = /^[0-9a-fA-F]{1,4}$/;

// `[fe80::1]` 只是命令行写法，持久化与 socket 都用裸地址，外部 RDP 适配器再补回方括号
export function normalizeHost(value) {
  const v = String(value || '').trim();
  return v.startsWith('[') && v.endsWith(']') ? v.slice(1, -1) : v;
}

/** 过 IPC 的参数必须是纯数据：草稿是 Vue 3 响应式对象（Proxy），结构化克隆会报 "An object could not be cloned." */
export function toPlain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** IPv6：完整 8 段，或用 `::` 省略一段（最多一处，被省略的段可以位于任意位置） */
function isIpv6(host) {
  const sides = host.split('::');
  if (sides.length > 2) return false;
  const groups = (side) => (side === '' ? [] : side.split(':'));
  if (sides.length === 1) {
    const all = groups(host);
    return all.length === 8 && all.every((g) => HEX_GROUP_RE.test(g));
  }
  const all = groups(sides[0]).concat(groups(sides[1]));
  return all.length <= 7 && all.every((g) => HEX_GROUP_RE.test(g));
}

export function isHost(value) {
  const v = normalizeHost(value);
  return !!v && (HOSTNAME_RE.test(v) || isIpv6(v));
}

/** 端口收进 1–65535 的整数；越界、空值或脏数据一律回落到协议默认端口 */
export function normalizePort(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

export function emptyMainAuth() {
  // 新建默认落在「手动输入」：先把账号口令填上，引用凭证库是后面才需要整理的分支
  return { mode: 'inline', user: '', pass: '', credentialId: '' };
}
