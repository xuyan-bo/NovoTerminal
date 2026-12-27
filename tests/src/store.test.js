import { expect, it, vi } from 'vitest';
import { api, onStoreChanged, refresh, store, layoutSetSplitRatio, connectAsset, tabPayload } from '@/src/store';
import { collectRegionTabs, findRegion, layoutLeaves, pruneLayout, regionOfTab } from '@/src/lib/tabLayout';

vi.mock('@/src/api', async (load) => ({
  ...await load(),
  api: { getSnapshot: vi.fn() },
}));

it('外部临时会话只加入页签且搬运描述符不携带凭据，不改资产与最近记录', async () => {
  const previous = { tabs: store.tabs, layout: store.layout, activeTab: store.activeTab, workspaceMode: store.workspaceMode };
  const snapshot = JSON.stringify(store.snapshot);
  store.tabs = [{ id: 'home', kind: 'home' }];
  store.layout = null;
  try {
    const asset = { id: 'external-fixture', host: 'gateway.example.com', temporary: true };
    await connectAsset(asset, { id: 'ssh', port: 2222 });
    const tab = store.tabs.find((entry) => entry.assetId === asset.id);
    expect(tab).toMatchObject({ kind: 'ssh', temporary: true, port: 2222 });
    expect(tabPayload(tab)).toMatchObject({ temporary: true, assetId: asset.id });
    expect(JSON.stringify(store.snapshot)).toBe(snapshot);
  } finally { Object.assign(store, previous); }
});

it('分屏比例只更新仍属于当前布局的节点，并限制有效范围', () => {
  const previous = store.layout;
  const node = { type: 'split', ratio: 0.5, a: { type: 'group', tabs: [] }, b: { type: 'group', tabs: [] } };
  store.layout = node;
  try {
    expect(layoutSetSplitRatio(node, 0.95)).toBe(true);
    expect(store.layout.ratio).toBe(0.85);
    expect(layoutSetSplitRatio(store.layout, 0.1)).toBe(true);
    expect(store.layout.ratio).toBe(0.15);
    expect(layoutSetSplitRatio(store.layout, NaN)).toBe(false);
    store.layout = node.a;
    expect(layoutSetSplitRatio(node, 0.5)).toBe(false);
    expect(node.ratio).toBe(0.15);
  } finally {
    store.layout = previous;
  }
});

it('最近连接推送只更新记录，旧快照迟到时不会回退记录', async () => {
  const groups = [{ id: 'lab', nodes: [{ id: 'fixture' }] }];
  api.getSnapshot.mockResolvedValueOnce({ groups, recent: [] });
  await refresh();
  const existingGroups = store.snapshot.groups;
  const pending = Promise.withResolvers();
  api.getSnapshot.mockReturnValueOnce(pending.promise);
  const refreshing = refresh();

  const recent = [{ id: 'fixture', method: 'ssh', port: 22 }];
  onStoreChanged({ reason: 'recent', recent });
  expect(store.snapshot.recent).toEqual(recent);
  expect(store.snapshot.groups).toBe(existingGroups);
  expect(api.getSnapshot).toHaveBeenCalledTimes(2);

  pending.resolve({ groups: structuredClone(groups), recent: [] });
  await refreshing;
  expect(store.snapshot.recent).toEqual(recent);
  expect(store.snapshot.groups).toBe(existingGroups);
});

it('collapses empty split panes without replacing live groups or changing tab order', () => {
  const group = (id, ...tabs) => ({ type: 'group', id, tabs, active: tabs[0] });
  const left = group('main', 'home', 'ssh');
  const right = group('other', 'rdp');
  const root = { type: 'split', a: left, b: { type: 'split', a: group('empty'), b: right } };
  expect(pruneLayout(root)).toBe(root);
  expect(layoutLeaves(root)).toEqual([left, right]);
  expect(findRegion(root, 'other')).toBe(right);
  expect(regionOfTab(root, 'ssh')).toBe(left);
  expect([...collectRegionTabs(root)]).toEqual(['home', 'ssh', 'rdp']);
  right.tabs.length = 0;
  expect(pruneLayout(root)).toBe(left);
  left.tabs.length = 0;
  expect(pruneLayout(left)).toBeNull();
});
