const { normalizeCredential, normalizeAssets } = require('@/electron/store/records');

function checkImportIds(store, items, seen = new Set()) {
  for (const item of items) {
    if (typeof item?.id !== 'string' || !item.id.trim() || seen.has(item.id)) {
      store.logEvent('warn', 'restore rejected: invalid or duplicate ID');
      throw Object.assign(new Error(store.L('备份中存在无效或重复的标识', 'Invalid or duplicate ID in backup')), {
        code: 'BACKUP_BAD_FORMAT',
      });
    }
    seen.add(item.id);
  }
}

function parseGroups(store, jsonText) {
  const groups = JSON.parse(jsonText);
  if (!Array.isArray(groups) || groups.some((g) => !g || typeof g !== 'object' || !g.id)) {
    throw new Error(store.L('导入内容不是有效的分组列表', 'Not a valid group list'));
  }
  // 导入内容是外部输入，与读库走同一条收敛，脏值不能绕过校验直接进运行时
  checkImportIds(store, groups);
  const assetIds = new Set();
  for (const group of groups) {
    if (group.nodes == null) group.nodes = [];
    if (!Array.isArray(group.nodes)) throw new Error(store.L('无效的资产列表', 'Invalid asset list'));
    checkImportIds(store, group.nodes, assetIds);
    group.nodes.forEach((asset) => store.assertAssetAuth(asset));
    normalizeAssets(group.nodes);
  }
  return groups;
}

function parseCredentials(store, jsonText) {
  const parsed = JSON.parse(jsonText);
  if (!Array.isArray(parsed) || parsed.some((c) => !c || typeof c !== 'object' || !c.id)) {
    throw new Error(store.L('导入内容不是有效的凭证列表', 'Not a valid credential list'));
  }
  // 保留原 id：资产里的 credentialId 只有在不换主键的情况下才还指得上
  checkImportIds(store, parsed);
  return parsed.map((c) => normalizeCredential(store.assertCredentialSecrets(c), c));
}

module.exports = { parseGroups, parseCredentials };
