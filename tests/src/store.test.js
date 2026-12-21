import { expect, it, vi } from 'vitest';
import { api, onStoreChanged, refresh, store } from '@/src/store';

vi.mock('@/src/api', async (load) => ({
  ...await load(),
  api: { getSnapshot: vi.fn() },
}));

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
