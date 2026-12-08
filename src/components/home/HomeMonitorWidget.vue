<template>
  <div class="hw-monitor">
    <div v-if="!ids.length" class="empty-tip">{{ $t('home.w.noneSelected') }}</div>
    <div v-else class="mon-grid">
      <div v-for="id in ids" :key="id" class="dev-card" :class="cardClass(id)">
        <div class="d-head">
          <span class="d-name">{{ stateOf(id).name }}</span>
          <span class="d-host">{{ stateOf(id).host }}:{{ stateOf(id).port }}</span>
          <span class="d-uptime mono">{{ uptimeText(id) }}</span>
          <span v-if="stateOf(id).status === 'ok'" class="d-live">LIVE</span>
          <span v-else-if="stateOf(id).status === 'connecting'" class="d-wait">{{ $t('home.w.connecting') }}</span>
          <span v-else class="d-down">{{ $t('home.w.fail') }}</span>
        </div>

        <template v-if="stateOf(id).status === 'ok'">
          <div class="metrics">
            <div class="metric-row">
              <span class="mk">CPU</span>
              <div class="meter"><i :style="{ width: cpuPct(id) + '%', background: tone(cpuPct(id)) }"></i></div>
              <span class="mv mono">{{ fmtPct(cpuPct(id)) }}</span>
              <span class="mx mono">{{ coreText(id) }}</span>
            </div>
            <div class="metric-row">
              <span class="mk">{{ $t('home.w.mem') }}</span>
              <div class="meter"><i :style="{ width: memPct(id) + '%', background: tone(memPct(id)) }"></i></div>
              <span class="mv mono">{{ fmtPct(memPct(id)) }}</span>
              <span class="mx mono">{{ memText(id) }}</span>
            </div>
            <div class="metric-row">
              <span class="mk">{{ $t('home.w.disk') }}</span>
              <div class="meter"><i :style="{ width: diskPct(id) + '%', background: tone(diskPct(id)) }"></i></div>
              <span class="mv mono">{{ fmtPct(diskPct(id)) }}</span>
              <span class="mx mono">{{ diskText(id) }}</span>
            </div>
          </div>
          <div class="net-head">
            <span class="net-dev mono">{{ netDev(id) }}</span>
            <span class="net-rates mono">
              <span class="down">↓ {{ fmtRate(rxKBs(id)) }}</span>
              <span class="up">↑ {{ fmtRate(txKBs(id)) }}</span>
            </span>
          </div>
          <div :data-net-chart="id" class="net-chart"></div>
        </template>

        <div v-else-if="stateOf(id).status === 'connecting'" class="state-placeholder">
          <el-icon class="is-loading"><Loading /></el-icon>
          <span>{{ $t('home.w.waitChannel') }}</span>
        </div>
        <div v-else class="state-placeholder fail">
          <el-icon><WarningFilled /></el-icon>
          <span>{{ $t('home.w.fail') }}</span>
          <el-button size="small" @click="retry(id)">{{ $t('home.w.retry') }}</el-button>
        </div>
      </div>
    </div>
  </div>
</template>

<script>
import * as echarts from 'echarts/core';
import { LineChart } from 'echarts/charts';
import { GridComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { dashboard, store, unwrap, api, findAsset } from '../../store';
import { t } from '../../i18n';

echarts.use([LineChart, GridComponent, TooltipComponent, CanvasRenderer]);

const HISTORY = 45;

export default {
  name: 'HomeMonitorWidget',
  data() {
    return { states: {}, skipped: {}, snapshots: {}, hist: {} };
  },
  computed: {
    ids() {
      return dashboard.cfg.monitor;
    },
    configSignature() {
      return this.ids.join(',') + '|' + dashboard.monitorIntervalSec;
    },
    themeTick() {
      return store.themeTick;
    },
  },
  watch: {
    configSignature() {
      this.applyConfig();
    },
    ids(next) {
      for (const key of Object.keys(this._charts)) {
        if (next.includes(key)) continue;
        try {
          this._charts[key].dispose();
        } catch (_) {}
        delete this._charts[key];
      }
    },
    themeTick() {
      for (const id of this.ids) this.renderNetChart(id);
    },
  },
  created() {
    this._charts = {};
  },
  mounted() {
    this._offMonitor = api.onHomeMonitor(this.onMonitorEvent);
    this.applyConfig();
  },
  beforeUnmount() {
    if (this._offMonitor) this._offMonitor();
    this._offMonitor = null;
    api.homeMonitorSet({ assetIds: [] }).catch(() => {});
    for (const chart of Object.values(this._charts)) {
      try {
        chart.dispose();
      } catch (_) {}
    }
    this._charts = {};
  },
  methods: {
    async applyConfig() {
      try {
        const res = unwrap(await api.homeMonitorSet({ assetIds: this.ids.slice(), intervalSec: dashboard.monitorIntervalSec }));
        const skipped = {};
        for (const s of res.skipped || []) skipped[s.assetId] = true;
        this.skipped = skipped;
        const states = { ...this.states };
        for (const id of this.ids) {
          if (skipped[id]) {
            states[id] = {
              ...(states[id] || {}),
              status: 'fail',
              error: t('home.w.noAuth'),
              name: this.stateOf(id).name,
              host: this.stateOf(id).host,
              port: this.stateOf(id).port,
            };
          } else {
            const hit = (res.states || []).find((s) => s.assetId === id);
            if (hit) states[id] = hit;
          }
        }
        this.states = states;
      } catch (_) {
        // 无桥接预览：保持占位，不伪造连接成功
      }
    },
    onMonitorEvent(payload) {
      if (!payload || !payload.assetId) return;
      if (payload.type === 'state') {
        this.states = { ...this.states, [payload.assetId]: payload };
        if (payload.status !== 'ok') this.skipped = { ...this.skipped, [payload.assetId]: false };
        // 快照可能先于状态事件到达：那时 ok 分支还没渲染，图表容器不存在
        if (payload.status === 'ok' && this.snapshots[payload.assetId]) {
          this.$nextTick(() => this.renderNetChart(payload.assetId));
        }
        return;
      }
      if (payload.type === 'snapshot') {
        this.snapshots = { ...this.snapshots, [payload.assetId]: payload.snapshot };
        const h = this.hist[payload.assetId] || { rx: [], tx: [] };
        h.rx.push((payload.snapshot.net && payload.snapshot.net.rxKBs) || 0);
        h.tx.push((payload.snapshot.net && payload.snapshot.net.txKBs) || 0);
        while (h.rx.length > HISTORY) h.rx.shift();
        while (h.tx.length > HISTORY) h.tx.shift();
        this.hist = { ...this.hist, [payload.assetId]: h };
        this.$nextTick(() => this.renderNetChart(payload.assetId));
      }
    },
    async retry(id) {
      this.states = { ...this.states, [id]: { ...(this.states[id] || {}), status: 'connecting', error: '' } };
      try {
        const res = unwrap(await api.homeMonitorRetry(id));
        const states = { ...this.states };
        for (const s of res.states || []) states[s.assetId] = s;
        this.states = states;
      } catch (e) {
        this.states = { ...this.states, [id]: { ...(this.states[id] || {}), status: 'fail', error: e.message } };
      }
    },
    stateOf(id) {
      const st = this.states[id];
      const hit = findAsset(id);
      const name = (st && st.name) || (hit ? hit.asset.name || hit.asset.host || id : id);
      const host = (st && st.host) || (hit ? hit.asset.host : '');
      const port = (st && st.port) || (hit && hit.asset.methods && hit.asset.methods.ssh ? hit.asset.methods.ssh.port || 22 : '');
      if (this.skipped[id]) return { status: 'fail', error: t('home.w.noAuth'), name, host, port };
      return st || { status: 'connecting', error: '', name, host, port };
    },
    cardClass(id) {
      const status = this.stateOf(id).status;
      return { ok: status === 'ok', fail: status === 'fail', connecting: status === 'connecting' };
    },
    snapOf(id) {
      return this.snapshots[id] || null;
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
        warning: read('--warning'),
      };
    },
    tone(pct) {
      const c = this.palette();
      return pct > 85 ? c.danger : pct > 70 ? c.warning : c.accent;
    },
    cpuPct(id) {
      const s = this.snapOf(id);
      const v = s && s.cpu ? s.cpu.overall : null;
      return v == null ? 0 : Math.min(100, v);
    },
    memPct(id) {
      const s = this.snapOf(id);
      const m = s && s.mem;
      if (!m || !m.totalGB) return 0;
      return Math.min(100, ((m.usedGB || 0) / m.totalGB) * 100);
    },
    diskPct(id) {
      const d = this.diskOf(id);
      if (!d || !d.totalGB) return 0;
      return Math.min(100, ((d.usedGB || 0) / d.totalGB) * 100);
    },
    diskOf(id) {
      const s = this.snapOf(id);
      return (s && Array.isArray(s.disks) && s.disks.find((d) => d.totalGB)) || null;
    },
    coreText(id) {
      const s = this.snapOf(id);
      const cores = s && s.cpu && s.cpu.cores;
      return cores ? `${cores}C` : '';
    },
    fmtGB(gb) {
      const n = Number(gb) || 0;
      return n >= 1024 ? (n / 1024).toFixed(1) + 'T' : n.toFixed(1) + 'G';
    },
    memText(id) {
      const s = this.snapOf(id);
      const m = s && s.mem;
      return m && m.totalGB ? `${this.fmtGB(m.usedGB)}/${this.fmtGB(m.totalGB)}` : '';
    },
    diskText(id) {
      const d = this.diskOf(id);
      return d ? `${d.mount || ''} ${this.fmtGB(d.usedGB)}/${this.fmtGB(d.totalGB)}`.trim() : '';
    },
    uptimeText(id) {
      const s = this.snapOf(id);
      const sec = Number(s && s.uptimeSec) || 0;
      if (!sec) return '';
      const d = Math.floor(sec / 86400);
      const h = String(Math.floor((sec % 86400) / 3600)).padStart(2, '0');
      const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
      return (d ? d + '天 ' : '') + `${h}:${m}`;
    },
    rxKBs(id) {
      const s = this.snapOf(id);
      return s && s.net ? s.net.rxKBs : null;
    },
    txKBs(id) {
      const s = this.snapOf(id);
      return s && s.net ? s.net.txKBs : null;
    },
    netDev(id) {
      const s = this.snapOf(id);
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
    renderNetChart(id) {
      const el = this.$el && this.$el.querySelector('[data-net-chart="' + id + '"]');
      const h = this.hist[id];
      if (!el || !el.clientWidth || !h || !h.rx.length) return;
      let chart = this._charts[id];
      if (chart && chart.getDom() !== el) {
        try {
          chart.dispose();
        } catch (_) {}
        chart = null;
      }
      if (!chart) {
        chart = echarts.init(el);
        this._charts[id] = chart;
      }
      const c = this.palette();
      chart.setOption(
        {
          animation: false,
          grid: { left: 36, right: 6, top: 8, bottom: 16 },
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
            data: h.rx.map((_, i) => i),
            axisLine: { lineStyle: { color: c.border } },
            axisTick: { show: false },
            axisLabel: { show: false },
          },
          yAxis: {
            type: 'value',
            splitLine: { lineStyle: { color: c.border, type: 'dashed' } },
            axisLabel: {
              color: c.text3,
              fontSize: 8,
              formatter: (v) => (v >= 1024 ? (v / 1024).toFixed(0) + 'M' : v + 'K'),
            },
          },
          series: [
            {
              name: t('home.w.down'),
              type: 'line',
              data: h.rx.map((v) => +v.toFixed(1)),
              symbol: 'none',
              itemStyle: { color: c.accent },
              lineStyle: { color: c.accent, width: 1.4 },
              areaStyle: { color: c.accent, opacity: 0.14 },
            },
            {
              name: t('home.w.up'),
              type: 'line',
              data: h.tx.map((v) => +v.toFixed(1)),
              symbol: 'none',
              itemStyle: { color: c.success },
              lineStyle: { color: c.success, width: 1.4 },
              areaStyle: { color: c.success, opacity: 0.1 },
            },
          ],
        },
        true
      );
      chart.resize();
    },
  },
};
</script>

<style scoped>
.hw-monitor {
  height: 100%;
}

.mon-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 12px;
}

.dev-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-elevated);
  padding: 10px 12px;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.dev-card.fail {
  border-color: rgba(245, 108, 108, 0.4);
}

.d-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  min-width: 0;
}

.d-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.d-host {
  flex: 1;
  min-width: 0;
  font-size: 10px;
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.d-uptime {
  flex-shrink: 0;
  font-size: 14px;
  font-weight: 700;
  color: var(--text);
  letter-spacing: 0.3px;
}

.d-live {
  flex-shrink: 0;
  font-size: 9px;
  letter-spacing: 0.5px;
  color: #34d399;
  border: 1px solid rgba(52, 211, 153, 0.5);
  border-radius: 4px;
  padding: 0 4px;
}

.d-wait {
  flex-shrink: 0;
  font-size: 10px;
  color: var(--text-3);
}

.d-down {
  flex-shrink: 0;
  font-size: 10px;
  color: #f56c6c;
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
  font-size: 11px;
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
  background: #409eff;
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
  font-size: 9.5px;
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
  font-size: 10px;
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
  color: #34d399;
}

.net-rates .up {
  color: #409eff;
}

.net-chart {
  width: 100%;
  height: 92px;
  margin-top: 4px;
}

.state-placeholder {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--text-3);
  font-size: 12px;
  border: 1px dashed var(--border);
  border-radius: 8px;
  margin-top: 2px;
}

.state-placeholder .el-icon {
  font-size: 20px;
}

.state-placeholder.fail {
  color: var(--text-2);
}

.state-placeholder.fail .el-icon {
  color: var(--danger);
}

.empty-tip {
  display: flex;
  height: 100%;
  align-items: center;
  justify-content: center;
  color: var(--text-3);
  font-size: 12px;
}
</style>
