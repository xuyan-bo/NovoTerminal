import { expect, it, vi } from 'vitest';
import { api } from '../../../../src/store';
import HomeAiUsageWidget from '../../../../src/components/home/HomeAiUsageWidget.vue';

vi.mock('../../../../src/store', () => ({
  api: { homeAiUsage: vi.fn() },
  unwrap: (value) => value,
}));

it('切换时间范围后忽略晚到的上一范围结果', async () => {
  const week = Promise.withResolvers();
  const month = Promise.withResolvers();
  api.homeAiUsage.mockReturnValueOnce(week.promise).mockReturnValueOnce(month.promise);
  const widget = {
    ...HomeAiUsageWidget.methods, range: '7', raw: null,
    get sinceMs() { return Number(this.range); },
  };
  HomeAiUsageWidget.created.call(widget);
  const loadingWeek = widget.load();
  widget.range = '30';
  const loadingMonth = widget.load();
  month.resolve({ sessions: 30 });
  await loadingMonth;
  week.resolve({ sessions: 7 });
  await loadingWeek;
  expect(api.homeAiUsage.mock.calls).toEqual([[{ sinceMs: 7 }], [{ sinceMs: 30 }]]);
  expect(widget.raw).toEqual({ sessions: 30 });
});
