import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '@/src/store';
import HomeAiUsageWidget from '@/src/components/home/HomeAiUsageWidget.vue';

vi.mock('@/src/store', () => ({
  api: { homeAiUsage: vi.fn() },
  unwrap: (value) => value,
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 18, 9));
  api.homeAiUsage.mockReset();
});
afterEach(() => vi.useRealTimers());

it('定时轮询不会重复启动仍在读取的同范围查询', async () => {
  const response = Promise.withResolvers();
  api.homeAiUsage.mockReturnValue(response.promise);
  const widget = { ...HomeAiUsageWidget.methods, range: '7' };
  HomeAiUsageWidget.created.call(widget);
  widget.load = widget.load.bind(widget);
  widget.startTimer();
  await vi.advanceTimersByTimeAsync(120000);
  expect(api.homeAiUsage).toHaveBeenCalledOnce();
  response.resolve({ models: [] });
  await vi.advanceTimersByTimeAsync(0);
  expect(widget.raw).toEqual({ models: [] });
  widget.stopTimer();
});

it('切换时间范围时保留已显示的统计，并忽略晚到的上一范围结果', async () => {
  const displayedWeek = { sessions: 6 };
  const week = Promise.withResolvers();
  const month = Promise.withResolvers();
  api.homeAiUsage.mockReturnValueOnce(week.promise).mockReturnValueOnce(month.promise);
  const widget = {
    ...HomeAiUsageWidget.methods, range: '7', raw: displayedWeek,
  };
  HomeAiUsageWidget.created.call(widget);
  const loadingWeek = widget.load();
  const loadingMonth = widget.setRange('30');
  expect(widget.range).toBe('7');
  expect(widget.raw).toBe(displayedWeek);
  await widget.load();
  month.resolve({ sessions: 30 });
  await loadingMonth;
  week.resolve({ sessions: 7 });
  await loadingWeek;
  expect(api.homeAiUsage.mock.calls).toEqual([
    [{ sinceMs: new Date(2026, 11, 12).getTime() }],
    [{ sinceMs: new Date(2026, 10, 19).getTime() }],
  ]);
  expect(widget.range).toBe('30');
  expect(widget.raw).toEqual({ sessions: 30 });
});

it('范围不变也会跨日滚动，趋势从查询起点起恰好显示七个本地日期', async () => {
  api.homeAiUsage.mockResolvedValue({ days: [] });
  const widget = { ...HomeAiUsageWidget.methods, range: '7', raw: null };
  HomeAiUsageWidget.created.call(widget);
  await widget.load();
  expect(api.homeAiUsage).toHaveBeenLastCalledWith({ sinceMs: new Date(2026, 11, 12).getTime() });

  vi.setSystemTime(new Date(2026, 11, 19, 9));
  await widget.load();
  expect(api.homeAiUsage).toHaveBeenLastCalledWith({ sinceMs: new Date(2026, 11, 13).getTime() });
  expect(HomeAiUsageWidget.computed.trendDays.call(widget).map(({ d }) => d)).toEqual([
    '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19',
  ]);
});

it('峰值较大时，日用量仍按实际比例绘制，悬停显示精确的输入和输出', () => {
  const widget = { ...HomeAiUsageWidget.methods, trendMax: 1000000, $t: (key) => key };
  const first = { d: '2026-12-17', models: { fixture: { tin: 12340, tout: 5 } } };
  const second = { d: '2026-12-18', models: { fixture: { tin: 23560, tout: 7 } } };

  expect(widget.barH({ models: {} })).toBe(0);
  expect(widget.barH(first)).toBeCloseTo(1.2345);
  expect(widget.barH(second)).toBeCloseTo(2.3567);
  expect(widget.barH({ models: { fixture: { tin: 1000000, tout: 0 } } })).toBe(100);
  expect(widget.dayTitle(first)).toBe(`2026-12-17 · home.w.aiuIn ${(12340).toLocaleString()} · home.w.aiuOut 5`);
});
