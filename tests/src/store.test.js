import { expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { api, dashboard, onStoreChanged, refresh, saveDashboard, store, layoutSetSplitRatio, connectAsset, tabPayload, takeSessionHandover, markSessionHandover } from '@/src/store';
import { reconcileLayout, layoutMoveTab } from '@/src/store/tabs/layout';
import { applyDetached, applyGroupTabs, moveTabToWindow, setDockTarget, setPendingRegionDrop } from '@/src/store/tabs/docking';
import { collectRegionTabs, findRegion, layoutLeaves, pruneLayout, regionOfTab } from '@/src/lib/tabLayout';
import SideBar from '@/src/components/panels/SideBar.vue';
import { applySettings, i18n } from '@/src/i18n';

vi.mock('@/src/api', async (load) => ({
  ...await load(),
  api: { getSnapshot: vi.fn(), sessionTabMove: vi.fn(), sessionConnect: vi.fn(), updateSettings: vi.fn(), updateGroup: vi.fn(), reorderAsset: vi.fn(), logWrite: vi.fn() },
}));

vi.mock('@/src/i18n', async (load) => ({ ...await load(), applySettings: vi.fn() }));

it('外置连接通过最近记录事件更新首页，无需重复请求完整快照', async () => {
  const previous = store.snapshot.recent;
  const recent = [{ id: 'fixture', method: 'rdp', port: 3389 }];
  const snapshotCalls = api.getSnapshot.mock.calls.length;
  api.sessionConnect.mockResolvedValueOnce({ sessionId: 'external' });
  try {
    await connectAsset({ id: 'fixture' }, { id: 'rdp', advanced: { engine: 'external' } });
    expect(api.sessionConnect).toHaveBeenCalledExactlyOnceWith({ assetId: 'fixture', methodId: 'rdp' });
    onStoreChanged({ reason: 'recent', recent });
    expect(store.snapshot.recent).toEqual(recent);
    expect(api.getSnapshot.mock.calls).toHaveLength(snapshotCalls);
  } finally {
    store.snapshot.recent = previous;
  }
});

it('资产快照刷新只在语言真正切换时通知文案和图表', async () => {
  const previous = { snapshot: store.snapshot, localeTick: store.localeTick };
  const { locale } = i18n;
  try {
    api.getSnapshot.mockResolvedValueOnce({ groups: [], settings: { lang: locale } });
    await refresh();
    expect(store.localeTick).toBe(previous.localeTick);
    const lang = locale === 'zh' ? 'en' : 'zh';
    applySettings.mockImplementationOnce(() => { i18n.locale = lang; });
    api.getSnapshot.mockResolvedValueOnce({ groups: [], settings: { lang } });
    await refresh();
    expect(store.localeTick).toBe(previous.localeTick + 1);
  } finally {
    i18n.locale = locale;
    Object.assign(store, previous);
  }
});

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

it.each(['ssh', 'telnet'])('分屏同步后未消费的 %s 交接标记不会留给下次重连', async (kind) => {
  const previous = { tabs: store.tabs, layout: store.layout, activeTab: store.activeTab };
  const id = kind + '-layout-fixture';
  const moved = kind + '-host-fixture';
  store.tabs = [{ id, kind, liveSessionId: 'ssh-1', closable: true }, { id: moved, kind, liveSessionId: 'ssh-2', closable: true }];
  store.activeTab = id;
  store.layout = null;
  try {
    reconcileLayout();
    markSessionHandover(moved);
    reconcileLayout();
    await Promise.resolve();
    await nextTick();
    expect(takeSessionHandover(id)).toBe(false);
    expect(takeSessionHandover(moved)).toBe(true);
  } finally {
    takeSessionHandover(id);
    takeSessionHandover(moved);
    Object.assign(store, previous);
  }
});

it('栏内页签拖到自身前时不改变顺序', () => {
  const previous = { tabs: store.tabs, layout: store.layout, activeTab: store.activeTab };
  const tabs = ['home', 'first', 'second'];
  store.tabs = tabs.map((id) => ({ id, closable: id !== 'home' }));
  store.layout = { type: 'group', id: 'main', tabs: tabs.slice(), active: 'first' };
  try {
    layoutMoveTab('first', 'main', 'first');
    expect(store.layout.tabs).toEqual(tabs);
  } finally {
    Object.assign(store, previous);
  }
});

it('数千个页签批量加入分屏时保留原栏内顺序，未重建的会话不登记交接', () => {
  const previous = { tabs: store.tabs, layout: store.layout, activeTab: store.activeTab };
  const existing = Array.from({ length: 2500 }, (_, i) => `existing-${i}`);
  const added = Array.from({ length: 2500 }, (_, i) => `added-${i}`);
  const mainIds = ['home', ...existing.slice().reverse()];
  const left = { type: 'group', id: 'left', tabs: mainIds, active: 'home' };
  const right = { type: 'group', id: 'right', tabs: ['peer'], active: 'peer' };
  store.layout = { type: 'split', a: left, b: right };
  store.activeTab = added[added.length - 1];
  store.tabs = ['home', 'peer', ...existing.flatMap((id, i) => [id, added[i]])]
    .map((id) => ({ id, kind: 'ssh', liveSessionId: id }));
  const queue = vi.spyOn(globalThis, 'queueMicrotask');
  try {
    reconcileLayout();
    expect(queue).not.toHaveBeenCalled();
    expect(store.layout.a.tabs).toEqual(['home', ...existing.slice().reverse().flatMap((id, i) => [id, added[added.length - 1 - i]])]);
    expect(store.layout.a.active).toBe(store.activeTab);
    expect(store.layout.b.tabs).toEqual(['peer']);
  } finally {
    queue.mockRestore();
    Object.assign(store, previous);
  }
});

it.each(['host', 'group'])('跨窗请求返回原宿主时丢弃未消费的落点 (%s)', async (host) => {
  const previous = { tabs: store.tabs, layout: store.layout, activeTab: store.activeTab, workspaceMode: store.workspaceMode };
  const id = 'dock-fixture-' + host;
  const tab = { id, kind: 'ssh', closable: true, detached: true };
  const left = { type: 'group', id: 'left', tabs: ['home'], active: 'home' };
  const right = { type: 'group', id: 'right', tabs: ['peer'], active: 'peer' };
  store.tabs = [{ id: 'home' }, { id: 'peer' }, ...(host === 'host' ? [tab] : [])];
  store.layout = { type: 'split', a: left, b: right };
  store.activeTab = 'peer';
  api.sessionTabMove.mockResolvedValueOnce({ ok: true, same: true });
  try {
    if (host === 'host') setDockTarget(id, null, right.id);
    else setPendingRegionDrop(id, right.id, null);
    await moveTabToWindow(id, null, host === 'host');
    if (host === 'host') applyDetached(id, false);
    else applyGroupTabs([...store.tabs, tab]);
    expect(regionOfTab(store.layout, id)?.id).toBe(left.id);
  } finally {
    Object.assign(store, previous);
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

it('资产移动后更新所在分组，删除后清除选中项和已推送的最近记录', async () => {
  const previous = { snapshot: store.snapshot, activeAssetId: store.activeAssetId, activeGroupId: store.activeGroupId };
  const asset = { id: 'selected' };
  const source = { id: 'source', nodes: [] };
  const destination = { id: 'destination', nodes: [] };
  store.activeAssetId = asset.id;
  store.activeGroupId = source.id;
  try {
    api.getSnapshot.mockResolvedValueOnce({ groups: [source, { ...destination, nodes: [asset] }], recent: [] });
    await refresh();
    expect(store.activeGroupId).toBe(destination.id);

    const deletion = Promise.withResolvers();
    api.getSnapshot.mockReturnValueOnce(deletion.promise);
    const refreshing = refresh();
    onStoreChanged({ reason: 'recent', recent: [{ id: asset.id, method: 'ssh' }] });
    deletion.resolve({ groups: [source, destination], recent: [] });
    await refreshing;
    expect(store.snapshot.recent).toEqual([]);
    expect(store.activeAssetId).toBeNull();
    expect(store.activeGroupId).toBe(destination.id);

    api.getSnapshot.mockResolvedValueOnce({ groups: [source], recent: [] });
    await refresh();
    expect(store.activeGroupId).toBeNull();
  } finally {
    Object.assign(store, previous);
  }
});

it('保存后的看板不会被旧快照覆盖，之后的新快照仍可恢复看板设置', async () => {
  const snapshot = store.snapshot;
  const previousDashboard = { ...dashboard };
  const config = (id, x) => ({
    layout: [{ id: 'monitor', x, y: 0, w: 6, h: 5 }],
    cfg: { monitor: [id] }, monitorIntervalSec: 4, carouselSec: 20,
  });
  const before = { groups: [], recent: [], settings: { dataPath: 'fixture', homeDashboard: config('old', 0) } };
  const pending = Promise.withResolvers();
  api.getSnapshot.mockReturnValueOnce(pending.promise);
  store.snapshot = structuredClone(before);
  try {
    const refreshing = refresh();
    const homeDashboard = config('new', 1);
    api.updateSettings.mockResolvedValueOnce({ dataPath: 'fixture', homeDashboard });
    await saveDashboard(homeDashboard);
    pending.resolve(structuredClone(before));
    await refreshing;
    expect(dashboard).toMatchObject(homeDashboard);
    expect(store.snapshot.settings.homeDashboard).toEqual(homeDashboard);

    const restored = config('restored', 2);
    api.getSnapshot.mockResolvedValueOnce({ ...before, settings: { ...before.settings, homeDashboard: restored } });
    await refresh();
    expect(dashboard).toMatchObject(restored);
  } finally {
    store.snapshot = snapshot;
    Object.assign(dashboard, previousDashboard);
  }
});

it('展开写入失败时恢复快照，较早的错误不会清掉后一次操作', async () => {
  const snapshot = store.snapshot;
  const group = { id: 'lab', open: true, nodes: [] };
  const sidebar = {
    ...SideBar.data(),
    ...SideBar.methods,
    get groups() { return store.snapshot.groups; },
    syncExpansion: vi.fn(),
  };
  const old = Promise.withResolvers();
  const latest = Promise.withResolvers();
  const error = { __error: true, code: 'NO_GROUP', message: 'Group not found' };
  api.updateGroup.mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
  api.logWrite.mockResolvedValue();
  store.snapshot = { groups: [group], recent: [] };
  try {
    SideBar.created.call(sidebar);
    const expand = sidebar.persistOpen(group.id, true);
    const collapse = sidebar.persistOpen(group.id, false);
    expect(sidebar.buildExpandedKeys()).toEqual([]);
    expect(store.snapshot.groups[0].open).toBe(true);
    old.resolve(error);
    await expand;
    expect(sidebar.buildExpandedKeys()).toEqual([]);
    expect(sidebar.syncExpansion).not.toHaveBeenCalled();

    api.getSnapshot.mockResolvedValueOnce({ groups: [group], recent: [] });
    latest.resolve(error);
    await collapse;
    expect(sidebar.buildExpandedKeys()).toEqual(['f:lab']);
    expect(sidebar.syncExpansion).toHaveBeenCalledOnce();
    expect(api.logWrite).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn' }));
  } finally {
    store.snapshot = snapshot;
  }
});

it('拖放后快照未变化时重建资产树', async () => {
  const snapshot = store.snapshot;
  const groups = [{ id: 'lab', nodes: [{ id: 'asset' }] }];
  const sidebar = {
    ...SideBar.data(),
    ...SideBar.methods,
    get groups() { return store.snapshot.groups; },
    syncExpansion: vi.fn(),
  };
  store.snapshot = { groups, recent: [] };
  api.reorderAsset.mockResolvedValueOnce({ ok: true });
  api.getSnapshot.mockResolvedValueOnce({ groups: structuredClone(groups), recent: [] });
  try {
    await sidebar.onNodeDrop({ data: { kind: 'asset', id: 'asset' } }, { data: { kind: 'folder', gid: 'lab' } }, 'inner');
    expect(api.reorderAsset).toHaveBeenCalledWith({ assetId: 'asset', toGid: 'lab', beforeAssetId: null });
    expect(sidebar.treeRev).toBe(1);
  } finally {
    store.snapshot = snapshot;
  }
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
