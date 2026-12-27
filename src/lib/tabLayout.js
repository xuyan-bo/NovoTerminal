export function layoutLeaves(node, out) {
  out = out || [];
  if (!node) return out;
  if (node.type === 'group') out.push(node);
  else {
    layoutLeaves(node.a, out);
    layoutLeaves(node.b, out);
  }
  return out;
}

export function findRegion(node, id) {
  if (!node) return null;
  if (node.type === 'group') return node.id === id ? node : null;
  return findRegion(node.a, id) || findRegion(node.b, id);
}

export function regionOfTab(node, tabId) {
  if (!node) return null;
  if (node.type === 'group') return node.tabs.indexOf(tabId) >= 0 ? node : null;
  return regionOfTab(node.a, tabId) || regionOfTab(node.b, tabId);
}

export function collectRegionTabs(node, out) {
  out = out || new Set();
  if (!node) return out;
  if (node.type === 'group') node.tabs.forEach((id) => out.add(id));
  else {
    collectRegionTabs(node.a, out);
    collectRegionTabs(node.b, out);
  }
  return out;
}

export function pruneLayout(node) {
  if (!node) return null;
  if (node.type === 'group') return node.tabs.length ? node : null;
  node.a = pruneLayout(node.a);
  node.b = pruneLayout(node.b);
  if (!node.a) return node.b;
  if (!node.b) return node.a;
  return node;
}
