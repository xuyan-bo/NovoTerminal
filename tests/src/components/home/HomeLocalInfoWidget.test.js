import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '@/src/store';
import { setLocale, t } from '@/src/i18n';
import HomeLocalInfoWidget from '@/src/components/home/HomeLocalInfoWidget.vue';

vi.mock('@/src/store', () => ({
  api: { homeLocalInfo: vi.fn(), logWrite: vi.fn().mockResolvedValue(undefined) },
  store: {},
  unwrap: (value) => value,
}));

function widget() {
  const view = {
    ...HomeLocalInfoWidget.data(), ...HomeLocalInfoWidget.methods,
    visible: true, renderAll: vi.fn(), $nextTick: vi.fn(),
  };
  HomeLocalInfoWidget.created.call(view);
  return view;
}

beforeEach(() => {
  vi.stubGlobal('document', { documentElement: {} });
  vi.useFakeTimers();
  api.homeLocalInfo.mockReset();
  api.logWrite.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  setLocale('zh');
  vi.unstubAllGlobals();
});

it('本机资源轮询未完成时不重复发送请求', async () => {
  const pending = Promise.withResolvers();
  api.homeLocalInfo.mockReturnValue(pending.promise);
  const view = widget();
  const first = view.poll();
  const duplicate = view.poll();
  expect(api.homeLocalInfo).toHaveBeenCalledTimes(1);
  pending.resolve({ cpuPercent: 25 });
  await Promise.all([first, duplicate]);
  expect(view.cpuHist).toEqual([25]);
});

it('隐藏后重新采样时，晚到的旧数据不会覆盖新数据或解开新请求的锁', async () => {
  const old = Promise.withResolvers();
  const current = Promise.withResolvers();
  api.homeLocalInfo.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const view = widget();
  const first = view.poll();
  view.visible = false;
  view.stopTimers();
  view.visible = true;
  const second = view.poll();
  old.resolve({ cpuPercent: 10 });
  await first;
  expect(view.cpuHist).toEqual([]);
  await view.poll();
  expect(api.homeLocalInfo).toHaveBeenCalledTimes(2);
  current.resolve({ cpuPercent: 90 });
  await second;
  expect(view.cpuHist).toEqual([90]);
});

it('销毁后不再处理请求结果或排队的图表绘制', async () => {
  const view = widget();
  api.homeLocalInfo.mockResolvedValue({ cpuPercent: 20 });
  await view.poll();
  const draw = view.$nextTick.mock.calls[0][0];
  const late = Promise.withResolvers();
  api.homeLocalInfo.mockReturnValue(late.promise);
  const pending = view.poll();
  HomeLocalInfoWidget.beforeUnmount.call(view);
  draw();
  late.resolve({ cpuPercent: 80 });
  await pending;
  expect(view.cpuHist).toEqual([20]);
  expect(view.renderAll).not.toHaveBeenCalled();
});

it('持续轮询故障只记录一次，恢复后再失败可以重新记录', async () => {
  const view = widget();
  api.homeLocalInfo.mockRejectedValue(new Error('fixture failure'));
  await view.poll();
  await view.poll();
  expect(api.logWrite).toHaveBeenCalledTimes(1);
  api.homeLocalInfo.mockResolvedValue({ cpuPercent: 20 });
  await view.poll();
  api.homeLocalInfo.mockRejectedValue(new Error('second failure'));
  await view.poll();
  expect(api.logWrite).toHaveBeenCalledTimes(2);
});

it('运行天数沿用已有双语文案', () => {
  const view = { info: { uptimeSec: 90000, ts: Date.now() }, tick: 0, $t: t };
  setLocale('en');
  expect(HomeLocalInfoWidget.computed.uptimeText.call(view)).toBe('1d 01:00');
  setLocale('zh');
  expect(HomeLocalInfoWidget.computed.uptimeText.call(view)).toBe('1 天 01:00');
});

it('本机图表只在容器尺寸变化时调整画布大小', () => {
  const view = widget();
  const el = { clientWidth: 180, clientHeight: 120 };
  const chart = { getDom: () => el, getWidth: () => 180, getHeight: () => 120, resize: vi.fn() };
  view._charts.cpuDonut = chart;
  expect(view.ensureChart('cpuDonut', el)).toBe(chart);
  expect(chart.resize).not.toHaveBeenCalled();
  el.clientWidth = 210;
  expect(view.ensureChart('cpuDonut', el)).toBe(chart);
  expect(chart.resize).toHaveBeenCalledExactlyOnceWith({ width: 210, height: 120 });
});

it('本机资源趋势在第二个样本到来前显示首个采样点', () => {
  const chart = { setOption: vi.fn() };
  const view = { ...widget(), ensureChart: () => chart };
  view.renderTrend('cpuTrend', {}, [25], '#abc', 'CPU', {});
  view.renderTrend('cpuTrend', {}, [25, 50], '#abc', 'CPU', {});
  expect(chart.setOption.mock.calls.map(([option]) => option.series[0].symbol)).toEqual(['circle', 'none']);
});
