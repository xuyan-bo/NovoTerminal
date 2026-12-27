/**
 * 把持久化的 groups[] 收敛成可用的分组树：groups 仍是扁平数组，层级由 pid 表达。
 */
function normalizeTree(data) {
  if (!Array.isArray(data.groups)) data.groups = [];
  const ids = new Set();
  data.groups.forEach((g) => {
    if (!g || typeof g !== 'object') return;
    if (!Array.isArray(g.nodes)) g.nodes = [];
    if (typeof g.open !== 'boolean') g.open = true;
    if (typeof g.pid !== 'string') g.pid = '';
    if (g.pid && g.pid === g.id) g.pid = '';
    ids.add(g.id);
  });
  // 父级不存在的节点回落到根，避免断链分支从界面上消失
  data.groups.forEach((g) => {
    if (g.pid && !ids.has(g.pid)) g.pid = '';
  });
  breakParentCycles(data.groups);
  // 记录只在资产存在时才有意义：还原备份或手改数据后，指向已消失资产的记录一并收敛掉
  const alive = new Set();
  data.groups.forEach((g) => g.nodes.forEach((n) => alive.add(n.id)));
  data.recent = (data.recent || []).filter((r) => alive.has(r.id));
}

/** pid 链成环（手改数据或导入异常）时断掉成环的那一条 */
function breakParentCycles(groups) {
  groups.forEach((g) => {
    const seen = new Set([g.id]);
    let cur = g;
    while (cur.pid) {
      if (seen.has(cur.pid)) {
        g.pid = '';
        break;
      }
      seen.add(cur.pid);
      cur = groups.find((x) => x.id === cur.pid);
      if (!cur) break;
    }
  });
}

/** 把分组放到同一父级的兄弟之后；根级则接到数组末尾 */
function placeFolder(groups, g) {
  const cur = groups.indexOf(g);
  if (cur >= 0) groups.splice(cur, 1);
  const last = groups.findLast((group) => (group.pid || '') === (g.pid || ''));
  const parent = groups.find((group) => group.id === g.pid);
  const after = last || parent;
  groups.splice(after ? groups.indexOf(after) + 1 : groups.length, 0, g);
}

function isDescendantOf(groups, gid, ancestorId) {
  if (!gid || !ancestorId) return false;
  const seen = new Set([gid]);
  let current = groups.find((g) => g.id === gid);
  while (current?.pid && !seen.has(current.pid)) {
    if (current.pid === ancestorId) return true;
    seen.add(current.pid);
    current = groups.find((g) => g.id === current.pid);
  }
  return false;
}

module.exports = { normalizeTree, placeFolder, isDescendantOf };
