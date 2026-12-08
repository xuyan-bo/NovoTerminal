<template>
  <div class="hw-local">
    <section class="card sys-card">
      <div class="sys-line">
        <span v-if="osShort" class="os-badge">{{ osShort }}</span>
        <span class="sys-main mono">{{ sysMain }}</span>
      </div>
      <div class="uptime-hero mono">{{ uptimeText }}</div>
      <div class="sys-grid">
        <div class="sys-kv"><span class="k">{{ $t('home.w.hostname') }}</span><span class="v" :title="info.hostname">{{ info.hostname || '—' }}</span></div>
        <div class="sys-kv"><span class="k">CPU</span><span class="v" :title="info.cpuModel">{{ info.cpuModel || '—' }}</span></div>
        <div class="sys-kv"><span class="k">{{ $t('home.w.cores') }}</span><span class="v mono">{{ info.cores || '—' }}</span></div>
        <div class="sys-kv"><span class="k">{{ $t('home.w.mem') }}</span><span class="v mono">{{ memTotalText }}</span></div>
        <div class="sys-kv"><span class="k">{{ $t('home.w.os') }}</span><span class="v" :title="osText">{{ osText }}</span></div>
        <div class="sys-kv"><span class="k">App</span><span class="v mono">v{{ info.appVersion || '—' }}</span></div>
      </div>
    </section>

    <div class="metric-pair">
      <section class="card metric-card">
        <div class="sec-head">
          <span class="sec-name">CPU</span>
          <span class="sec-badge mono">{{ cpuText }}</span>
        </div>
        <div class="metric-flex">
          <div ref="cpuDonut" class="donut"></div>
          <div class="metric-legend">
            <div class="legend-item"><span class="dot" style="background: var(--accent)"></span><span class="lbl">{{ $t('home.w.load') }}</span><span class="val mono">{{ cpuText }}</span></div>
            <div class="legend-item"><span class="dot" style="background: var(--success)"></span><span class="lbl">{{ $t('home.w.cores') }}</span><span class="val mono">{{ info.cores || '—' }}</span></div>
          </div>
        </div>
        <div ref="cpuTrend" class="trend"></div>
      </section>

      <section class="card metric-card">
        <div class="sec-head">
          <span class="sec-name">{{ $t('home.w.mem') }}</span>
          <span class="sec-badge mono">{{ memPctText }}</span>
        </div>
        <div class="metric-flex">
          <div ref="memDonut" class="donut"></div>
          <div class="metric-legend">
            <div class="legend-item"><span class="dot" style="background: var(--danger)"></span><span class="lbl">{{ $t('home.w.used') }}</span><span class="val mono">{{ memUsedText }}</span></div>
            <div class="legend-item"><span class="dot" style="background: var(--success)"></span><span class="lbl">{{ $t('home.w.free') }}</span><span class="val mono">{{ memFreeText }}</span></div>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<script>
import * as echarts from 'echarts/core';
import { PieChart, LineChart } from 'echarts/charts';
import { GridComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { api, store, unwrap } from '../../store';

echarts.use([PieChart, LineChart, GridComponent, TooltipComponent, CanvasRenderer]);

const HISTORY = 45;

export default {
  name: 'HomeLocalInfoWidget',
  data() {
    return { info: {}, cpuPercent: 0, memPercent: 0, cpuHist: [], tick: 0 };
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
    memFreeText() {
      return (Number(this.info.freeMemGB) || 0).toFixed(1) + 'G';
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
      return (days ? days + '天 ' : '') + `${h}:${m}`;
    },
  },
  watch: {
    themeTick() {
      this.renderAll();
    },
  },
  created() {
    this._charts = {};
  },
  mounted() {
    this.poll();
    this._pollTimer = setInterval(this.poll, 2000);
    this._tickTimer = setInterval(() => {
      this.tick += 1;
    }, 1000);
    if (window.ResizeObserver) {
      this._ro = new ResizeObserver(() => this.resizeAll());
      this._ro.observe(this.$el);
    }
  },
  beforeUnmount() {
    clearInterval(this._pollTimer);
    clearInterval(this._tickTimer);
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
    async poll() {
      try {
        const r = unwrap(await api.homeLocalInfo());
        this.cpuPercent = Math.max(0, Math.min(100, Number(r.cpuPercent) || 0));
        this.memPercent = r.totalMemGB
          ? Math.max(0, Math.min(100, ((r.totalMemGB - r.freeMemGB) / r.totalMemGB) * 100))
          : 0;
        this.info = r;
        this.cpuHist.push(this.cpuPercent);
        while (this.cpuHist.length > HISTORY) this.cpuHist.shift();
        this.$nextTick(this.renderAll);
      } catch (_) {
        // 浏览器预览没有桥接：保留占位，不伪造数据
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
        danger: read('--danger'),
      };
    },
    ensureChart(name, el) {
      if (!el || !el.clientWidth) return null;
      const existing = this._charts[name];
      if (existing) {
        if (existing.getDom() === el) return existing;
        try {
          existing.dispose();
        } catch (_) {}
      }
      this._charts[name] = echarts.init(el);
      return this._charts[name];
    },
    renderDonut(name, pct, parts) {
      const chart = this.ensureChart(name, this.$refs[name]);
      if (!chart) return;
      const c = this.palette();
      const data = parts
        ? parts.map((p) => ({ value: Math.max(0.1, p.value), itemStyle: { color: p.color } }))
        : [
            { value: Math.max(0.1, pct), itemStyle: { color: c.accent } },
            { value: Math.max(0.1, 100 - pct), itemStyle: { color: c.border } },
          ];
      chart.setOption(
        {
          animation: false,
          series: [
            {
              type: 'pie',
              radius: ['64%', '84%'],
              center: ['50%', '50%'],
              label: { show: false },
              labelLine: { show: false },
              itemStyle: { borderColor: c.elevated, borderWidth: 2 },
              data,
            },
          ],
          graphic: [
            {
              type: 'text',
              left: 'center',
              top: 'center',
              style: { text: Math.round(pct) + '%', fill: c.text, fontSize: 14, fontWeight: 700, fontFamily: 'Consolas' },
            },
          ],
        },
        true
      );
      chart.resize();
    },
    renderTrend() {
      const chart = this.ensureChart('cpuTrend', this.$refs.cpuTrend);
      if (!chart) return;
      const c = this.palette();
      chart.setOption(
        {
          animation: false,
          grid: { left: 28, right: 6, top: 4, bottom: 12 },
          tooltip: {
            trigger: 'axis',
            confine: true,
            backgroundColor: c.elevated,
            borderColor: c.border,
            textStyle: { color: c.text, fontSize: 11 },
            axisPointer: { type: 'line', lineStyle: { color: c.text3, type: 'dashed' } },
            formatter: (params) => params.map((p) => p.marker + ' CPU&nbsp;&nbsp;' + Number(p.value).toFixed(0) + '%').join('<br>'),
          },
          xAxis: {
            type: 'category',
            boundaryGap: false,
            data: this.cpuHist.map((_, i) => i),
            axisLine: { lineStyle: { color: c.border } },
            axisTick: { show: false },
            axisLabel: { show: false },
          },
          yAxis: {
            type: 'value',
            min: 0,
            max: 100,
            splitLine: { lineStyle: { color: c.border, type: 'dashed' } },
            axisLabel: { color: c.text3, fontSize: 8, formatter: '{value}%' },
          },
          series: [
            {
              name: 'CPU',
              type: 'line',
              data: this.cpuHist.map((v) => +v.toFixed(1)),
              symbol: 'none',
              itemStyle: { color: c.accent },
              lineStyle: { color: c.accent, width: 1.4 },
              areaStyle: { color: c.accent, opacity: 0.14 },
            },
          ],
        },
        true
      );
      chart.resize();
    },
    renderAll() {
      const c = this.palette();
      this.renderDonut('cpuDonut', this.cpuPercent);
      const total = Number(this.info.totalMemGB) || 0;
      const free = Number(this.info.freeMemGB) || 0;
      const cache = Math.max(0, total - free - (total * this.memPercent) / 100);
      this.renderDonut('memDonut', this.memPercent, [
        { value: (total * this.memPercent) / 100, color: c.danger },
        { value: cache, color: c.success },
        { value: Math.max(0, total - (total * this.memPercent) / 100 - cache), color: c.border },
      ]);
      this.renderTrend();
    },
    resizeAll() {
      for (const chart of Object.values(this._charts)) {
        try {
          chart.resize();
        } catch (_) {}
      }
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
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-elevated);
  padding: 10px 12px;
}

.sys-line {
  display: flex;
  align-items: center;
  gap: 8px;
}

.os-badge {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--bg-hover);
  color: var(--accent);
}

.sys-main {
  flex: 1;
  min-width: 0;
  font-size: 10.5px;
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.uptime-hero {
  margin: 8px 0;
  font-size: 22px;
  font-weight: 700;
  line-height: 1.2;
  color: var(--text);
  letter-spacing: 0.5px;
}

.sys-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px 12px;
}

.sys-kv {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  font-size: 11px;
}

.sys-kv .k {
  flex-shrink: 0;
  color: var(--text-3);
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
}

.sec-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.sec-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
}

.sec-badge {
  margin-left: auto;
  font-size: 11px;
  color: var(--text-2);
}

.metric-flex {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.donut {
  width: 56px;
  height: 56px;
  flex-shrink: 0;
}

.metric-legend {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.legend-item {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 10px;
  min-width: 0;
}

.legend-item .dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}

.legend-item .lbl {
  color: var(--text-3);
}

.legend-item .val {
  margin-left: auto;
  color: var(--text);
}

.trend {
  flex: 1;
  min-height: 48px;
  width: 100%;
  margin-top: 4px;
}
</style>
