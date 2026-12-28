import { expect, it, vi } from 'vitest';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { api, dashboard, monitoredAssets } from '@/src/store';
import HomeMonitorCard from '@/src/components/home/HomeMonitorCard.vue';
import HomeMonitorWidget from '@/src/components/home/HomeMonitorWidget.vue';
import { setLocale } from '@/src/i18n';

vi.mock('@/src/store', () => ({
  api: { homeMonitorSet: vi.fn(), homeMonitorRetry: vi.fn() },
  unwrap: (response) => response,
  dashboard: { monitorIntervalSec: 4 },
  store: { snapshot: { credentials: [] } },
  findAsset: () => null,
  monitoredAssets: vi.fn(),
}));

it('连接配置变化会重新配置监控，并清除主进程已移除的在线状态', async () => {
  const asset = { id: 'a', name: 'test', host: 'old.invalid', methods: { ssh: { port: 22 } } };
  const widget = {
    ...HomeMonitorWidget.methods,
    ids: ['a'],
    states: { a: { status: 'ok' } },
    snapshots: { a: { uptimeSec: 1 } },
    hist: { a: { rx: [1], tx: [2] } },
  };
  HomeMonitorWidget.created.call(widget);
  api.homeMonitorSet.mockResolvedValue({ ok: true, states: [], skipped: [] });
  monitoredAssets.mockReturnValue([asset]);
  const config = () => HomeMonitorWidget.computed.monitorConfig.call({ assets: HomeMonitorWidget.computed.assets() });
  const previous = config();
  HomeMonitorWidget.watch.monitorConfig.call(widget, config(), previous);
  expect(api.homeMonitorSet).not.toHaveBeenCalled();
  monitoredAssets.mockReturnValue([{ ...asset, host: 'new.invalid' }]);
  HomeMonitorWidget.watch.monitorConfig.call(widget, config(), previous);
  expect(api.homeMonitorSet).toHaveBeenCalledExactlyOnceWith({ assetIds: ['a'], intervalSec: dashboard.monitorIntervalSec, refresh: false });
  await vi.waitFor(() => {
    expect(widget.states).toEqual({});
    expect(widget.snapshots).toEqual({});
    expect(widget.hist).toEqual({});
  });
});

it('releases a chart when a failed host loses its canvas and on unmount', () => {
  const chart = { dispose: vi.fn() };
  const observer = { disconnect: vi.fn() };
  const card = { _chart: chart, _observer: observer, $refs: {} };
  HomeMonitorCard.methods.renderNetChart.call(card);
  expect(chart.dispose).toHaveBeenCalledOnce();
  expect(card._chart).toBeNull();
  HomeMonitorCard.beforeUnmount.call(card);
  expect(observer.disconnect).toHaveBeenCalledOnce();
  expect(chart.dispose).toHaveBeenCalledOnce();
});

it.each([
  [true, 0, ['a']],
  [true, 1, ['b']],
  [false, 1, []],
])('首页可见性为 %s、当前页为 %s 时只启用对应图表', async (visible, page, expected) => {
  const app = createSSRApp({
    ...HomeMonitorWidget,
    data: () => ({ ...HomeMonitorWidget.data(), page }),
    computed: { ...HomeMonitorWidget.computed, assets: () => [{ id: 'a' }, { id: 'b' }] },
    components: {
      HomeMonitorCard: {
        props: ['chartVisible', 'state'],
        render() {
          return h('div', { 'data-chart': this.chartVisible ? this.state.name : undefined });
        },
      },
    },
  }, { visible });
  for (const name of ['el-icon', 'ArrowLeft', 'ArrowRight']) app.component(name, { render: () => null });
  const html = await renderToString(app);
  expect(Array.from(html.matchAll(/data-chart="([^"]+)"/g), ([, id]) => id)).toEqual(expected);
});

it('监控图表只在当前轮播页更新，回到该页使用最新历史数据', () => {
  const chart = { setOption: vi.fn(), resize: vi.fn() };
  const el = { clientWidth: 200, clientHeight: 85 };
  const card = {
    ...HomeMonitorCard.methods, _chart: chart, _chartWidth: 200, _chartHeight: 85,
    $refs: { chart: el }, history: { rx: [1, 2], tx: [3, 4] },
    chartVisible: false, palette: () => ({}),
  };
  card.renderNetChart();
  expect(chart.setOption).not.toHaveBeenCalled();
  card.history.rx.push(5);
  card.chartVisible = true;
  card.renderNetChart();
  expect(chart.setOption.mock.calls[0][0].series[0].data).toEqual([1, 2, 5]);
  expect(chart.resize).not.toHaveBeenCalled();
  el.clientWidth = 250;
  card.renderNetChart();
  expect(chart.resize).toHaveBeenCalledOnce();
});

it('资产监控首个样本画成水平线，后续按真实采样画折线', () => {
  const chart = { setOption: vi.fn() };
  const card = {
    ...HomeMonitorCard.methods, _chart: chart, _chartWidth: 200, _chartHeight: 60,
    $refs: { chart: { clientWidth: 200, clientHeight: 60 } }, history: { rx: [4], tx: [9] },
    chartVisible: true, palette: () => ({}),
  };
  card.renderNetChart();
  expect(card.history).toEqual({ rx: [4], tx: [9] });
  card.history.rx.push(5);
  card.history.tx.push(8);
  card.renderNetChart();
  const [[first], [next]] = chart.setOption.mock.calls;
  expect(first.xAxis.data).toEqual([0, 1]);
  expect(first.series.map(({ data, symbol }) => ({ data, symbol }))).toEqual([
    { data: [4, 4], symbol: 'none' },
    { data: [9, 9], symbol: 'none' },
  ]);
  expect(next.series.map(({ data }) => data)).toEqual([[4, 5], [9, 8]]);
});

it('keeps metric thresholds and handles missing monitor samples', () => {
  const card = { ...HomeMonitorCard.methods, snapshot: null };
  expect(card.cpuPct()).toBe(0);
  expect(card.memPct()).toBe(0);
  expect(card.diskPct()).toBe(0);
  expect(card.tone(70, 'cpu')).toBe('var(--accent)');
  expect(card.tone(70, 'mem')).toBe('var(--success)');
  expect(card.tone(85, 'disk')).toBe('var(--warning)');
  expect(card.tone(86, 'cpu')).toBe('var(--danger)');
});

it('远端监控的运行天数随界面语言切换', () => {
  const card = { snapshot: { uptimeSec: 90000 } };
  vi.stubGlobal('document', { documentElement: {} });
  try {
    setLocale('en');
    expect(HomeMonitorCard.computed.uptimeText.call(card)).toBe('1d 01:00');
    setLocale('zh');
    expect(HomeMonitorCard.computed.uptimeText.call(card)).toBe('1 天 01:00');
  } finally {
    setLocale('zh');
    vi.unstubAllGlobals();
  }
});

it('监控列表从空到有以及清空后重新选择时绑定当前视口', () => {
  const observer = { disconnect: vi.fn(), observe: vi.fn() };
  const widget = { ...HomeMonitorWidget.methods, visible: true, _ro: observer };
  const first = { clientWidth: 900, clientHeight: 400 };
  widget.setViewport(first);
  expect(widget.viewW).toBe(900);
  widget.setViewport(null);
  expect(observer.disconnect).toHaveBeenCalled();
  const second = { clientWidth: 550, clientHeight: 200 };
  widget.setViewport(second);
  expect(observer.observe.mock.calls).toEqual([[first], [second]]);
  expect(widget.viewW).toBe(550);
});

it.each(['success', 'failure', 'hidden', 'normal'])('重试仅更新目标且保留新事件 %s', async (mode) => {
  const widget = {
    ...HomeMonitorWidget.methods, visible: true, _offMonitor: vi.fn(),
    ids: ['a', 'b'], idSet: new Set(['a', 'b']), states: { b: { status: 'ok' } },
    skipped: {}, hist: {}, snapshots: {},
  };
  const { promise, resolve, reject } = Promise.withResolvers();
  api.homeMonitorRetry.mockReturnValueOnce(promise);
  const result = widget.retry('a');
  widget.visible = mode !== 'hidden';
  if (mode !== 'normal') widget.onMonitorEvent({ type: 'state', assetId: 'a', status: 'ok' });
  if (mode === 'failure') reject(new Error('late'));
  else resolve({ states: widget.ids.map(assetId => ({ assetId, status: 'fail' })) });
  await result;
  widget.flushPending();
  expect(widget.states.a.status).toBe(mode === 'normal' ? 'fail' : 'ok');
  expect(widget.states.b.status).toBe('ok');
});

it('重新分页时允许卡片在 mounted 前卸载', () => {
  const card = {};
  HomeMonitorCard.created.call(card);
  HomeMonitorCard.beforeUnmount.call(card);
  expect(card._chart).toBeNull();
});

it.each([true, false])('配置回包保留更新的在线状态并清除已移除资产的样本 (visible=%s)', async (visible) => {
  const widget = {
    ...HomeMonitorWidget.methods, visible,
    ids: ['a', 'b'], idSet: new Set(['a', 'b']), states: {}, skipped: {},
    snapshots: { b: { uptimeSec: 5 } }, hist: { b: { rx: [1], tx: [2] } },
  };
  HomeMonitorWidget.created.call(widget);
  const pending = Promise.withResolvers();
  api.homeMonitorSet.mockReturnValueOnce(pending.promise);
  const configuring = widget.applyConfig();

  widget.onMonitorEvent({ type: 'state', assetId: 'a', status: 'ok' });
  widget.onMonitorEvent({ type: 'state', assetId: 'b', status: 'ok' });
  pending.resolve({ ok: true, states: [{ assetId: 'a', status: 'connecting' }] });
  await configuring;
  widget.flushPending();
  expect(widget.states.a.status).toBe('ok');
  expect(widget.states.b).toBeUndefined();
  expect(widget.snapshots.b).toBeUndefined();
  expect(widget.hist.b).toBeUndefined();
});
