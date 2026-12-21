import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '@/src/store';
import LogDialog from '@/src/components/dialogs/LogDialog.vue';

vi.mock('@/src/store', () => ({
  api: { logList: vi.fn(), logClear: vi.fn() },
  unwrap: (value) => value,
  connectionErrorMessage: (error) => error.message,
  store: {},
}));

let view;

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  view = {
    ...LogDialog.data(), ...LogDialog.methods, modalVisible: true,
    $message: { error: vi.fn(), success: vi.fn() }, $confirm: async () => {},
  };
  LogDialog.created.call(view);
});

afterEach(() => {
  LogDialog.beforeUnmount.call(view);
  vi.useRealTimers();
});

it('切换筛选后忽略旧响应和不符合筛选的实时日志', async () => {
  const old = Promise.withResolvers();
  const current = Promise.withResolvers();
  api.logList.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const older = view.load();
  view.level = 'error';
  view.keyword = 'transfer';
  const newer = view.load();
  const entry = { time: 1, level: 'error', message: 'Transfer failed' };
  current.resolve({ total: 1, entries: [entry] });
  await newer;
  const unrelated = { time: 3, level: 'error', message: 'Unrelated entry' };
  view.push([{ time: 2, level: 'info', message: 'Transfer started' }, unrelated]);
  old.resolve({ total: 300, entries: [{ time: 4, level: 'info' }] });
  await older;
  await vi.runAllTimersAsync();
  expect(api.logList).toHaveBeenCalledTimes(2);
  expect(view.rows).toEqual([entry]);
  expect(view.total).toBe(1);

  const matching = { time: 5, level: 'error', meta: { task: 'Transfer' } };
  api.logList.mockResolvedValueOnce({ total: 2, entries: [matching, entry] });
  view.push([unrelated, matching, matching]);
  await vi.runAllTimersAsync();
  expect(api.logList).toHaveBeenCalledTimes(3);
  expect(api.logList).toHaveBeenLastCalledWith(expect.objectContaining({ level: 'error', keyword: 'transfer' }));
  expect(view.rows).toEqual([matching, entry]);
  expect(view.total).toBe(2);
});

it('清空报错后重新查询剩余日志，不显示清空成功', async () => {
  const stale = Promise.withResolvers();
  const remaining = { time: 1, level: 'error' };
  api.logList.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ total: 1, entries: [remaining] });
  api.logClear.mockRejectedValue(new Error('file in use'));
  const loading = view.load();
  await view.onClear();
  stale.resolve({ total: 5, entries: [] });
  await loading;
  expect(view.rows).toEqual([remaining]);
  expect(view.total).toBe(1);
  expect(view.$message.error).toHaveBeenCalledExactlyOnceWith('file in use');
  expect(view.$message.success).not.toHaveBeenCalled();
});
