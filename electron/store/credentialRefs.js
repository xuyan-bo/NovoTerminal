function credentialIds(asset) {
  if (!asset || typeof asset !== 'object') return [];
  const auths = [asset.auth, ...Object.values(asset.methods || {}).map((method) => method?.auth)];
  return auths.filter((auth) => auth?.mode === 'credential').map((auth) => auth.credentialId);
}

function credentialRefCount(groups, id) {
  if (!id) return 0;
  let count = 0;
  for (const group of groups || []) {
    for (const asset of group?.nodes || []) {
      if (credentialIds(asset).includes(id)) count++;
    }
  }
  return count;
}

module.exports = { credentialIds, credentialRefCount };
