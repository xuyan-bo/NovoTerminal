<template>
  <div class="hw-local">
    <section class="card sys-card">
      <div class="sys-line">
        <span v-if="osShort" class="os-badge">{{ osShort }}</span>
        <span class="sys-main mono">{{ sysMain }}</span>
      </div>
      <div class="uptime-hero mono"><span class="uptime-lbl">{{ $t('home.w.uptime') }}</span>{{ uptimeText }}</div>
      <div class="sys-grid">
        <div class="sys-kv"><span class="k">{{ $t('home.w.hostname') }}</span><span class="v" :title="info.hostname">{{ info.hostname || '—' }}</span></div>
        <div class="sys-kv"><span class="k">{{ $t('home.w.os') }}</span><span class="v" :title="osText">{{ osText }}</span></div>
        <div class="sys-kv wide"><span class="k">CPU</span><span class="v" :title="info.cpuModel">{{ info.cpuModel || '—' }}</span></div>
        <div class="sys-kv"><span class="k">{{ $t('home.w.cores') }}</span><span class="v mono">{{ info.cores || '—' }}</span></div>
        <div class="sys-kv"><span class="k">{{ $t('home.w.mem') }}</span><span class="v mono">{{ memTotalText }}</span></div>
      </div>
    </section>

    <div class="metric-pair">
      <section class="card metric-card">
        <div class="sec-head">
          <span class="sec-name">CPU</span>
          <span class="sec-badge mono">{{ $t('home.w.cores') }} {{ info.cores || '—' }}</span>
        </div>
        <div class="metric-flex">
          <div class="donut-wrap">
            <div ref="cpuDonut" class="donut"></div>
            <div class="donut-center">
              <span class="dc-num mono" :style="{ color: tones.cpu }">{{ cpuText }}</span>
            </div>
          </div>
        </div>
        <div ref="cpuTrend" class="trend"></div>
      </section>

      <section class="card metric-card">
        <div class="sec-head">
          <span class="sec-name">{{ $t('home.w.mem') }}</span>
          <span class="sec-badge mono">{{ $t('home.w.used') }} {{ memUsedText }} / {{ memTotalText }}</span>
        </div>
        <div class="metric-flex">
          <div class="donut-wrap">
            <div ref="memDonut" class="donut"></div>
            <div class="donut-center">
              <span class="dc-num mono" :style="{ color: tones.mem }">{{ memPctText }}</span>
            </div>
          </div>
        </div>
        <div ref="memTrend" class="trend"></div>
      </section>
    </div>
  </div>
</template>

<script>
import * as echarts from 'echarts/core';
import { PieChart, LineChart } from 'echarts/charts';
import { GridComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { api, store, unwrap } from '@/src/store';

echarts.use([PieChart, LineChart, GridComponent, TooltipComponent, CanvasRenderer]);

const HISTORY = 45;

/** 与资产性能监控同一套水位色：中负载橙、高负载红，低负载按指标区分（CPU 蓝、内存绿）。 */
function toneOf(pct, c, low) {
  return pct > 85 ? c.danger : pct > 70 ? c.warning : low;
}

export default {
  name: 'HomeLocalInfoWidget',
  props: {
    /** 首页隐藏时停掉轮询，回首页先采一次再续上，显示效果不变 */
    visible: { type: Boolean, default: true },
  },
  data() {
    return {
      info: {},
      cpuPercent: 0,
      memPercent: 0,
      cpuHist: [],
      memHist: [],
      tick: 0,
      tones: { cpu: 'var(--accent)', mem: 'var(--success)' },
    };
  },
  computed: {
    themeTick() {
      return store.themeTick;
    },
    osShort() {
      const names = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
      return names[this.info.platform] || this.info.platform || '';
    },
    osText() {
      return [this.info.release, this.info.arch].filter(Boolean).join(' ') || '—';
    },
    sysMain() {
      return [this.info.platform, this.info.release].filter(Boolean).join(' · ') || '—';
    },
    memTotalText() {
      return this.info.totalMemGB ? this.info.totalMemGB + ' GB' : '—';
    },
    memPctText() {
      return Math.round(this.memPercent) + '%';
    },
    cpuText() {
      return Math.round(this.cpuPercent) + '%';
    },
    memUsedText() {
      const total = Number(this.info.totalMemGB) || 0;
      const free = Number(this.info.freeMemGB) || 0;
      return Math.max(0, total - free).toFixed(1) + 'G';
    },
    /** 用快照时间戳外推，表每秒走一次 */
    uptimeText() {
      void this.tick;
      const sec = Number(this.info.uptimeSec) || 0;
      if (!sec) return '—';
      const ts = Number(this.info.ts) || Date.now();
      const elapsed = Math.max(0, (Date.now() - ts) / 1000);
      const total = Math.floor(sec + elapsed);
      const days = Math.floor(total / 86400);
      const h = String(Math.floor((total % 86400) / 3600)).padStart(2, '0');
      const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
      return (days ? this.$t('monitor.uptimeDays', { n: days }) + ' ' : '') + `${h}:${m}`;
    },
  },
  watch: {
    themeTick() {
      this.renderAll();
    },
    visible(v) {
      if (v) this.startTimers();
      else this.stopTimers();
    },
  },
  created() {
    this._charts = {};
    this._pollId = 0;
    this._polling = null;
    this._pollFailed = false;
    this._disposed = false;
  },
  mounted() {
    if (this.visible) this.startTimers();
    if (window.ResizeObserver) {
      this._ro = new ResizeObserver(() => this.queueRender());
      this._ro.observe(this.$el);
    }
  },
  beforeUnmount() {
    this._disposed = true;
    this.stopTimers();
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = null;
    if (this._ro) {
      try {
        this._ro.disconnect();
      } catch (_) {}
      this._ro = null;
    }
    for (const chart of Object.values(this._charts)) {
      try {
        chart.dispose();
      } catch (_) {}
    }
    this._charts = {};
  },
  methods: {
    startTimers() {
      if (this._disposed || this._pollTimer) return;
      this.poll();
      this._pollTimer = setInterval(this.poll, 2000);
      this._tickTimer = setInterval(() => {
        this.tick += 1;
      }, 1000);
    },
    stopTimers() {
      this._pollId += 1;
      this._polling = null;
      clearInterval(this._pollTimer);
      this._pollTimer = null;
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    },
    async poll() {
      if (this._disposed || !this.visible || this._polling !== null) return;
      const requestId = ++this._pollId;
      this._polling = requestId;
      try {
        const r = unwrap(await api.homeLocalInfo());
        if (this._disposed || !this.visible || requestId !== this._pollId) return;
        this._pollFailed = false;
        this.cpuPercent = Math.max(0, Math.min(100, Number(r.cpuPercent) || 0));
        this.memPercent = r.totalMemGB
          ? Math.max(0, Math.min(100, ((r.totalMemGB - r.freeMemGB) / r.totalMemGB) * 100))
          : 0;
        this.info = r;
        this.cpuHist.push(this.cpuPercent);
        while (this.cpuHist.length > HISTORY) this.cpuHist.shift();
        this.memHist.push(this.memPercent);
        while (this.memHist.length > HISTORY) this.memHist.shift();
        this.$nextTick(() => {
          if (!this._disposed && this.visible && requestId === this._pollId) this.renderAll();
        });
      } catch (error) {
        if (this._disposed || requestId !== this._pollId || this._pollFailed) return;
        this._pollFailed = true;
        api.logWrite?.({
          level: 'warn', source: 'home', message: 'local resource poll failed',
          meta: { code: error.code, message: error.message },
        })?.catch(() => {});
      } finally {
        if (this._polling === requestId) this._polling = null;
      }
    },
    palette() {
      const s = getComputedStyle(document.documentElement);
      const read = (key) => s.getPropertyValue(key).trim();
      return {
        text: read('--text'),
        text3: read('--text-3'),
        border: read('--border'),
        elevated: read('--bg-elevated'),
        accent: read('--accent'),
        success: read('--success'),
        warning: read('--warning'),
        danger: read('--danger'),
      };
    },
    ensureChart(name, el) {
      const width = el?.clientWidth;
      const height = el?.clientHeight;
      if (!width || !height) return null;
      const existing = this._charts[name];
      if (existing) {
        if (existing.getDom() === el) {
          if (existing.getWidth() !== width || existing.getHeight() !== height) existing.resize({ width, height });
          return existing;
        }
        try {
          existing.dispose();
        } catch (_) {}
      }
      this._charts[name] = echarts.init(el, null, { width, height });
      return this._charts[name];
    },
    renderDonut(name, pct, color, c) {
      const chart = this.ensureChart(name, this.$refs[name]);
      if (!chart) return;
      // 与资产性能监控卡片同一个口径：一条已用进度 + 底色轨道，环心读数就是这条进度的占比
      const data = [
        { value: Math.max(0.1, pct), itemStyle: { color } },
        { value: Math.max(0.1, 100 - pct), itemStyle: { color: c.border } },
      ];
      chart.setOption(
        {
          animation: false,
          series: [
            {
              type: 'pie',
              radius: ['64%', '86%'],
              center: ['50%', '50%'],
              label: { show: false },
              labelLine: { show: false },
              itemStyle: { borderColor: c.elevated, borderWidth: 2 },
              data,
            },
          ],
        },
        true
      );
    },
    renderTrend(name, el, hist, color, label, c) {
      const chart = this.ensureChart(name, el);
      if (!chart) return;
      // 走势条只有 20~40px 高，按迷你图渲染：去掉坐标轴与网格，只留曲线和悬停读数
      chart.setOption(
        {
          animation: false,
          grid: { left: 0, right: 0, top: 4, bottom: 0 },
          tooltip: {
            trigger: 'axis',
            confine: true,
            backgroundColor: c.elevated,
            borderColor: c.border,
            textStyle: { color: c.text, fontSize: 11 },
            axisPointer: { type: 'line', lineStyle: { color: c.text3, type: 'dashed' } },
            formatter: (params) =>
              params.map((p) => p.marker + ' ' + label + '&nbsp;&nbsp;' + Number(p.value).toFixed(0) + '%').join('<br>'),
          },
          xAxis: {
            type: 'category',
            boundaryGap: false,
            data: hist.map((_, i) => i),
            axisLine: { show: false },
            axisTick: { show: false },
            axisLabel: { show: false },
          },
          yAxis: {
            type: 'value',
            min: 0,
            max: 100,
            axisLine: { show: false },
            axisTick: { show: false },
            splitLine: { show: false },
            axisLabel: { show: false },
          },
          series: [
            {
              name: label,
              type: 'line',
              data: hist.map((v) => +v.toFixed(1)),
              symbol: hist.length === 1 ? 'circle' : 'none',
              itemStyle: { color },
              lineStyle: { color, width: 1.4 },
              areaStyle: { color, opacity: 0.14 },
            },
          ],
        },
        true
      );
    },
    renderAll() {
      if (!this.visible || this._disposed) return;
      const c = this.palette();
      // 图例圆点与环形扇区共用这两个色，颜色不脱节，也和资产性能监控的水位色一致
      this.tones = { cpu: toneOf(this.cpuPercent, c, c.accent), mem: toneOf(this.memPercent, c, c.success) };
      this.renderDonut('cpuDonut', this.cpuPercent, this.tones.cpu, c);
      this.renderDonut('memDonut', this.memPercent, this.tones.mem, c);
      this.renderTrend('cpuTrend', this.$refs.cpuTrend, this.cpuHist, this.tones.cpu, 'CPU', c);
      this.renderTrend('memTrend', this.$refs.memTrend, this.memHist, this.tones.mem, this.$t('home.w.mem'), c);
    },
    queueRender() {
      // 隐藏时容器尺寸为零，重画没有意义；回首页 ResizeObserver 会再触发一次
      if (this._disposed || !this.visible) return;
      // 缩放时容器查询先改环的尺寸，下一帧重画才能拿到新直径
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => {
        this._raf = null;
        if (!this._disposed && this.visible) this.renderAll();
      });
    },
  },
};
</script>

<style scoped>
.hw-local {
  display: flex;
  flex-direction: column;
  gap: 10px;
  height: 100%;
  min-height: 0;
}

.card {
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-panel);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-1);
  padding: 10px 12px;
}

.sys-line {
  display: flex;
  align-items: center;
  gap: 8px;
}

.os-badge {
  font-size: calc(11px * var(--fs-scale));
  font-weight: 600;
  padding: 1px 6px;
  border-radius: var(--r-ctl);
  background: var(--bg-hover);
  color: var(--accent);
}

.sys-main {
  flex: 1;
  min-width: 0;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.uptime-hero {
  margin: 6px 0;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: calc(21px * var(--fs-scale));
  font-weight: 700;
  line-height: 1.2;
  color: var(--text);
  letter-spacing: 0.5px;
}

.uptime-lbl {
  margin-right: 6px;
  font-size: calc(11px * var(--fs-scale));
  font-weight: 500;
  color: var(--text-3);
  letter-spacing: 0;
}

.sys-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 12px;
}

.sys-kv {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  font-size: calc(11px * var(--fs-scale));
}

.sys-kv .k {
  flex-shrink: 0;
  color: var(--text-3);
}

.sys-kv.wide {
  grid-column: 1 / -1;
}

.sys-kv .v {
  flex: 1;
  min-width: 0;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.metric-pair {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  flex: 1;
  min-height: 0;
}

.metric-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  /* 尺寸容器：环按卡片宽高双向取小，卡片再矮也不会把内容顶出卡片 */
  container-type: size;
}

.sec-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 2px;
  flex: 0 0 auto;
}

.sec-name {
  flex-shrink: 0;
  font-size: calc(12px * var(--fs-scale));
  font-weight: 600;
  color: var(--text);
}

.sec-badge {
  margin-left: auto;
  min-width: 0;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 环占满卡片剩余空间并居中，读数写在环心，图例不再单占一行 */
.metric-flex {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}

/* 尺寸按卡片高度给（卡片越高环越大），上下限保证不至于太小或撑破卡片 */
.donut-wrap {
  position: relative;
  flex: 0 0 auto;
  width: clamp(56px, 54cqb, 132px);
  height: clamp(56px, 54cqb, 132px);
}

.donut {
  position: absolute;
  inset: 0;
}

.donut-center {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}

.dc-num {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: clamp(16px, 11cqb, 30px);
  font-weight: 700;
  line-height: 1;
  letter-spacing: 0.5px;
}

.trend {
  flex: 0 0 auto;
  height: clamp(22px, 22%, 46px);
  width: 100%;
  margin-top: 4px;
}
</style>
