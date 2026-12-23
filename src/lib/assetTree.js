/**
 * Pure helpers over the flat `groups[]` snapshot: hierarchy lives in `pid` ('' = root),
 * assets stay inside each folder's `nodes[]`. Main process owns the data; these functions
 * only read it.
 */

import { toRaw } from 'vue';

function foldersByParent(groups) {
  const byParent = new Map();
  for (const group of groups || []) {
    const parent = group.pid || '';
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push(group);
  }
  return byParent;
}

function findGroup(groups, gid) {
  return gid ? (groups || []).find((g) => g.id === gid) || null : null;
}

/** 从根到该文件夹父级的 id 列表，不含自己；遇到损坏的父级链时停止而不是死循环 */
function ancestorsOf(groups, gid) {
  const out = [];
  const seen = new Set([gid]);
  let cur = findGroup(groups, gid);
  while (cur && cur.pid) {
    if (seen.has(cur.pid)) break;
    seen.add(cur.pid);
    out.unshift(cur.pid);
    cur = findGroup(groups, cur.pid);
  }
  return out;
}

export function isDescendantOf(groups, gid, ancestorId) {
  if (!gid || !ancestorId) return false;
  return ancestorsOf(groups, gid).includes(ancestorId);
}

/** 自身 + 全部子孙文件夹的 id，用于删除前的占用判断和级联选项裁剪 */
export function subtreeIds(groups, gid) {
  const byParent = foldersByParent(groups);
  const out = [];
  const seen = new Set();
  const pending = [gid];
  while (pending.length) {
    const id = pending.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    const children = byParent.get(id || '') || [];
    for (let i = children.length - 1; i >= 0; i--) pending.push(children[i].id);
  }
  return out;
}

function folderName(groups, gid) {
  return (findGroup(groups, gid) || {}).name || '';
}

/** 从根到该文件夹的名称路径，供详情页与级联回显使用 */
function folderPath(groups, gid) {
  if (!gid) return [];
  return ancestorsOf(groups, gid)
    .concat(gid)
    .map((id) => folderName(groups, id))
    .filter((n) => n !== '');
}

export function folderPathText(groups, gid, sep = ' / ') {
  return folderPath(groups, gid).join(sep);
}

/** 从根到该文件夹的 id 路径，el-cascader 的 v-model 需要它 */
export function folderIdPath(groups, gid) {
  if (!gid) return [];
  return ancestorsOf(groups, gid).concat(gid);
}

/** 同级分组名查重：忽略首尾空白与大小写；excludeId 用于编辑时排除自身 */
export function siblingGroupNameTaken(groups, name, pid, excludeId = null) {
  const target = String(name || '').trim().toLowerCase();
  if (!target) return false;
  const parent = pid || '';
  return (groups || []).some(
    (g) =>
      g.id !== excludeId &&
      (g.pid || '') === parent &&
      String(g.name || '').trim().toLowerCase() === target
  );
}

/**
 * 级联选择用的树；omitIds 用于编辑文件夹时排除自身与子孙，避免把父级选成自己的后代。
 * value 取文件夹 id，因此即使同名文件夹也能唯一回显。
 */
export function cascaderOptions(groups, omitIds = []) {
  const skip = new Set(omitIds);
  const byParent = foldersByParent(groups);
  const build = (pid) =>
    (byParent.get(pid) || [])
      .filter((g) => !skip.has(g.id))
      .map((g) => {
        const children = build(g.id);
        const node = { value: g.id, label: g.name || '' };
        if (children.length) node.children = children;
        return node;
      });
  return build('');
}

/**
 * el-tree 的数据：文件夹携带子文件夹与资产，资产以 kind 区分，顺序沿用持久化数组。
 * key 前缀 f:/a: 保证文件夹与资产 id 不会相撞；raw 挂原始对象供插槽渲染。
 * count 是本节点及以下全部资产数，folderCount 只记直接子分组（删除前的占用判断要用）。
 *
 * raw 必须取 toRaw：el-tree 对 :data 挂了 deep watcher，只要数据里还挂着响应式对象，
 * 改任何字段（例如展开时写 group.open）都会触发它，而它内部比较 props.data 与响应式
 * root.data 恒不相等，于是整棵树重建、所有节点展开态被打回 default-expanded-keys 的旧值。
 */
export function buildAssetTree(groups) {
  const byParent = foldersByParent(groups);
  const build = (pid) =>
    (byParent.get(pid) || []).map((g) => {
      const folders = build(g.id);
      return {
        key: 'f:' + g.id,
        kind: 'folder',
        gid: g.id,
        pid: g.pid || '',
        name: g.name || '',
        color: g.color || '#409EFF',
        count: g.nodes.length + folders.reduce((sum, f) => sum + f.count, 0),
        folderCount: folders.length,
        raw: toRaw(g),
        children: folders.concat(
          g.nodes.map((asset) => ({
            key: 'a:' + asset.id,
            kind: 'asset',
            id: asset.id,
            gid: g.id,
            name: asset.name || '',
            raw: toRaw(asset),
          }))
        ),
      };
    });
  return build('');
}

/**
 * 搜索时保留命中节点及其祖先链；文件夹自身命中则整棵子树留下。
 * 登录名属于凭证，资产对象上没有 user 字段，由调用方给 userOf 回查（保持本模块不碰状态）。
 */
export function filterTree(nodes, keyword, userOf) {
  const kw = (keyword || '').trim().toLowerCase();
  if (!kw) return nodes;
  const walk = (list) => {
    const out = [];
    list.forEach((n) => {
      if (n.kind === 'asset') {
        const user = typeof userOf === 'function' ? userOf(n.raw) : (n.raw && n.raw.user) || '';
        const hit =
          (n.name || '').toLowerCase().includes(kw) ||
          ((n.raw.host || '') + ' ' + (user || '')).toLowerCase().includes(kw);
        if (hit) out.push({ ...n, children: [] });
        return;
      }
      const selfHit = (n.name || '').toLowerCase().includes(kw);
      const kids = selfHit ? n.children : walk(n.children);
      if (selfHit || kids.length) out.push({ ...n, children: kids });
    });
    return out;
  };
  return walk(nodes);
}

/** 树中全部文件夹 key，供展开/折叠全部与命中祖先使用 */
export function folderKeys(nodes) {
  const out = [];
  const walk = (list) =>
    list.forEach((n) => {
      if (n.kind !== 'folder') return;
      out.push(n.key);
      walk(n.children);
    });
  walk(nodes);
  return out;
}
