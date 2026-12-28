<template>
  <div class="dev-card" :class="cardClass()">
    <div class="dev-inner">
      <div class="d-head">
        <span class="d-name">{{ state.name }}</span>
        <span class="d-host">{{ state.host }}:{{ state.port }}</span>
        <span v-if="uptimeText" class="d-uptime mono"><span class="d-up-lbl">{{ $t('home.w.uptime') }}</span>{{ uptimeText }}</span>
        <span v-if="state.status === 'connecting'" class="d-wait">{{ $t('home.w.connecting') }}</span>
        <span v-else-if="state.status !== 'ok'" class="d-down">{{ $t('home.w.fail') }}</span>
      </div>

      <template v-if="state.status === 'ok'">
        <div class="metrics">
          <div class="metric-row">
            <span class="mk">CPU</span>
            <div class="meter"><i :style="{ width: cpuPct() + '%', background: tone(cpuPct(), 'cpu') }"></i></div>
            <span class="mv mono">{{ fmtPct(cpuPct()) }}</span>
            <span class="mx mono">{{ coreText() }}</span>
          </div>
          <div class="metric-row">
            <span class="mk">{{ $t('home.w.mem') }}</span>
            <div class="meter"><i :style="{ width: memPct() + '%', background: tone(memPct(), 'mem') }"></i></div>
            <span class="mv mono">{{ fmtPct(memPct()) }}</span>
            <span class="mx mono">{{ memText() }}</span>
          </div>
          <div class="metric-row">
            <span class="mk">{{ $t('home.w.disk') }}</span>
            <div class="meter"><i :style="{ width: diskPct() + '%', background: tone(diskPct(), 'disk') }"></i></div>
            <span class="mv mono">{{ fmtPct(diskPct()) }}</span>
            <span class="mx mono">{{ diskText() }}</span>
          </div>
        </div>
        <div class="net-head">
          <span class="net-dev mono">{{ netDev() }}</span>
          <span class="net-rates mono">
            <span class="down">↓ {{ fmtRate(rxKBs()) }}</span>
            <span class="up">↑ {{ fmtRate(txKBs()) }}</span>
          </span>
        </div>
        <div ref="chart" class="net-chart"></div>
      </template>

      <div v-else-if="state.status === 'connecting'" class="state-placeholder">
        <el-icon class="is-loading"><Loading /></el-icon>
        <span>{{ $t('home.w.waitChannel') }}</span>
      </div>
      <div v-else class="state-placeholder fail">
        <el-icon><WarningFilled /></el-icon>
        <span>{{ $t('home.w.fail') }}</span>
        <el-button size="small" @click="$emit('retry')">{{ $t('home.w.retry') }}</el-button>
      </div>
    </div>
  </div>
</template>

<script>
import * as echarts from 'echarts/core';
import { LineChart } from 'echarts/charts';
import { GridComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { t } from '@/src/i18n';

echarts.use([LineChart, GridComponent, TooltipComponent, CanvasRenderer]);

export default {
  name: 'HomeMonitorCard',
  props: {
    state: { type: Object, required: true },
    snapshot: Object,
    history: Object,
    chartVisible: { type: Boolean, default: true },
    themeTick: Number,
  },
  emits: ['retry'],
  computed: {
    uptimeText() {
      const sec = Number(this.snapshot?.uptimeSec) || 0;
      if (!sec) return '';
      const d = Math.floor(sec / 86400);
      const h = String(Math.floor((sec % 86400) / 3600)).padStart(2, '0');
      const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
      return (d ? t('monitor.uptimeDays', { n: d }) + ' ' : '') + `${h}:${m}`;
    },
  },
  created() {
    this._chart = null;
    this._chartWidth = 0;
    this._chartHeight = 0;
    this._observer = null;
  },
  mounted() {
    this._observer = new ResizeObserver(() => this.renderNetChart());
    this._observer.observe(this.$el);
    this.renderNetChart();
  },
  updated() {
    this.renderNetChart();
  },
  beforeUnmount() {
    this._observer?.disconnect();
    this._chart?.dispose();
    this._chart = null;
  },
  methods: {
    cardClass() {
      const status = this.state.status;
      return { ok: status === 'ok', fail: status === 'fail', connecting: status === 'connecting' };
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
      };
    },
    /** 低负载按指标区分（CPU 蓝、内存/磁盘绿），中负载橙、高负载红 */
    tone(pct, kind) {
      if (pct > 85) return 'var(--danger)';
      if (pct > 70) return 'var(--warning)';
      return kind === 'cpu' ? 'var(--accent)' : 'var(--success)';
    },
    cpuPct() {
      const s = this.snapshot;
      const v = s && s.cpu ? s.cpu.overall : null;
      return v == null ? 0 : Math.min(100, v);
    },
    memPct() {
      const s = this.snapshot;
      const m = s && s.mem;
      if (!m || !m.totalGB) return 0;
      return Math.min(100, ((m.usedGB || 0) / m.totalGB) * 100);
    },
    diskPct() {
      const d = this.diskOf();
      if (!d || !d.totalGB) return 0;
      return Math.min(100, ((d.usedGB || 0) / d.totalGB) * 100);
    },
    diskOf() {
      const s = this.snapshot;
      return (s && Array.isArray(s.disks) && s.disks.find((d) => d.totalGB)) || null;
    },
    coreText() {
      const s = this.snapshot;
      const cores = s && s.cpu && s.cpu.cores;
      return cores ? `${cores}C` : '';
    },
    fmtGB(gb) {
      const n = Number(gb) || 0;
      return n >= 1024 ? (n / 1024).toFixed(1) + 'T' : n.toFixed(1) + 'G';
    },
    memText() {
      const s = this.snapshot;
      const m = s && s.mem;
      return m && m.totalGB ? `${this.fmtGB(m.usedGB)}/${this.fmtGB(m.totalGB)}` : '';
    },
    diskText() {
      const d = this.diskOf();
      return d ? `${d.mount || ''} ${this.fmtGB(d.usedGB)}/${this.fmtGB(d.totalGB)}`.trim() : '';
    },
    rxKBs() {
      const s = this.snapshot;
      return s && s.net ? s.net.rxKBs : null;
    },
    txKBs() {
      const s = this.snapshot;
      return s && s.net ? s.net.txKBs : null;
    },
    netDev() {
      const s = this.snapshot;
      return (s && s.net && s.net.dev) || '';
    },
    fmtPct(v) {
      return (v == null ? 0 : v).toFixed(0) + '%';
    },
    fmtRate(kbs) {
      if (kbs == null) return '—';
      if (kbs >= 1024) return (kbs / 1024).toFixed(1) + ' M/s';
      return kbs.toFixed(1) + ' K/s';
    },
    renderNetChart() {
      const el = this.$refs.chart;
      const h = this.history;
      if (!el || !h?.rx.length) {
        this._chart?.dispose();
        this._chart = null;
        return;
      }
      if (!this.chartVisible) return;
      const width = el.clientWidth;
      const height = el.clientHeight;
      if (!width || !height) return;
      if (!this._chart) this._chart = echarts.init(el);
      else if (width !== this._chartWidth || height !== this._chartHeight) this._chart.resize();
      this._chartWidth = width;
      this._chartHeight = height;
      const chart = this._chart;
      const c = this.palette();
      // 卡片矮时网络图只剩几十像素：按迷你图渲染，省掉坐标刻度留出曲线空间
      const compact = height < 80;
      const rx = h.rx.map((v) => +v.toFixed(1));
      const tx = h.tx.map((v) => +v.toFixed(1));
      // 首帧用同一读数画水平线，补点仅用于显示。
      if (rx.length === 1) {
        rx.push(rx[0]);
        tx.push(tx[0]);
      }
      chart.setOption(
        {
          animation: false,
          grid: compact ? { left: 4, right: 4, top: 4, bottom: 4 } : { left: 36, right: 6, top: 8, bottom: 16 },
          tooltip: {
            trigger: 'axis',
            confine: true,
            backgroundColor: c.elevated,
            borderColor: c.border,
            textStyle: { color: c.text, fontSize: 11 },
            axisPointer: { type: 'line', lineStyle: { color: c.text3, type: 'dashed' } },
            formatter: (params) =>
              params.map((p) => p.marker + ' ' + p.seriesName + '&nbsp;&nbsp;' + this.fmtRate(p.value)).join('<br>'),
          },
          xAxis: {
            type: 'category',
            boundaryGap: false,
            data: rx.map((_, i) => i),
            axisLine: { show: !compact, lineStyle: { color: c.border } },
            axisTick: { show: false },
            axisLabel: { show: false },
          },
          yAxis: {
            type: 'value',
            splitLine: { show: !compact, lineStyle: { color: c.border, type: 'dashed' } },
            axisLabel: {
              show: !compact,
              color: c.text3,
              fontSize: 8,
              formatter: (v) => (v >= 1024 ? (v / 1024).toFixed(0) + 'M' : v + 'K'),
            },
          },
          series: [
            {
              name: t('home.w.down'),
              type: 'line',
              data: rx,
              symbol: 'none',
              itemStyle: { color: c.accent },
              lineStyle: { color: c.accent, width: 1.4 },
              areaStyle: { color: c.accent, opacity: 0.14 },
            },
            {
              name: t('home.w.up'),
              type: 'line',
              data: tx,
              symbol: 'none',
              itemStyle: { color: c.success },
              lineStyle: { color: c.success, width: 1.4 },
              areaStyle: { color: c.success, opacity: 0.1 },
            },
          ],
        },
        true
      );
    },
  },
};
</script>

<style scoped>
/* 卡片尺寸由网格决定：同一页的行高一致，连接失败/连接中的卡片不会被内容压矮。
   容器查询不能给容器自身换样式，所以内边距与排布放在 .dev-inner 上。 */
.dev-card {
  container-type: size;
  height: 100%;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-panel);
  background: var(--bg-elevated);
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.dev-inner {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 10px 12px;
}

.dev-card.fail {
  border-color: color-mix(in srgb, var(--danger) 40%, transparent);
}

.d-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  min-width: 0;
}

.d-name {
  font-size: calc(12px * var(--fs-scale));
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.d-host {
  flex: 1;
  min-width: 0;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.d-uptime {
  flex-shrink: 0;
  font-size: calc(14px * var(--fs-scale));
  font-weight: 700;
  color: var(--text);
  letter-spacing: 0.3px;
}

.d-up-lbl {
  margin-right: 4px;
  font-size: calc(11px * var(--fs-scale));
  font-weight: 500;
  color: var(--text-3);
  letter-spacing: 0;
}

.d-wait {
  flex-shrink: 0;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
}

.d-down {
  flex-shrink: 0;
  font-size: calc(11px * var(--fs-scale));
  color: var(--danger);
}

.metrics {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.metric-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: calc(11px * var(--fs-scale));
}

.mk {
  color: var(--text-3);
  width: 34px;
  flex-shrink: 0;
}

.meter {
  flex: 1;
  min-width: 0;
  height: 6px;
  border-radius: 3px;
  background: var(--bg-hover);
  overflow: hidden;
}

.meter i {
  display: block;
  height: 100%;
  border-radius: 3px;
  background: var(--accent);
  transition: width 0.3s;
}

.mv {
  color: var(--text);
  width: 34px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.mx {
  color: var(--text-3);
  font-size: calc(11px * var(--fs-scale));
  max-width: 110px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.net-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
  font-size: calc(11px * var(--fs-scale));
}

.net-dev {
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.net-rates {
  margin-left: auto;
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

.net-rates .down {
  color: var(--accent);
}

.net-rates .up {
  color: var(--success);
}

/* 网络图吃掉卡片剩余高度：卡片变高时曲线跟着长 */
.net-chart {
  flex: 1;
  width: 100%;
  min-height: 24px;
  margin-top: 4px;
}

.state-placeholder {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--text-3);
  font-size: calc(12px * var(--fs-scale));
  border: 1px dashed var(--border);
  border-radius: 8px;
  margin-top: 2px;
}

.state-placeholder .el-icon {
  font-size: calc(20px * var(--fs-scale));
}

.state-placeholder.fail {
  color: var(--text-2);
}

.state-placeholder.fail .el-icon {
  color: var(--danger);
}

/* 卡片矮时先把行距和抬头收紧，网络图让出高度但仍保留一条迷你曲线 */
@container (max-height: 190px) {
  .d-head {
    margin-bottom: 4px;
  }

  .d-uptime {
    font-size: calc(11px * var(--fs-scale));
  }

  .d-up-lbl {
    display: none;
  }

  .metrics {
    gap: 4px;
  }

  .net-head {
    margin-top: 6px;
  }

  .state-placeholder .el-icon {
    font-size: calc(16px * var(--fs-scale));
  }
}

/* 两行排布下卡片只有一百多像素：收紧内边距，三行指标保持完整 */
@container (max-height: 150px) {
  .dev-inner {
    padding: 8px 10px;
  }

  .metrics {
    gap: 3px;
  }
}

/* 再矮就只剩指标了：网络图整块收掉，不再露出半截曲线 */
@container (max-height: 112px) {
  .net-head,
  .net-chart {
    display: none;
  }
}

/* 卡片窄到放不下「百分比 + 容量」时先舍容量，百分比和进度条保留 */
@container (max-width: 296px) {
  .mx {
    display: none;
  }
}
</style>
