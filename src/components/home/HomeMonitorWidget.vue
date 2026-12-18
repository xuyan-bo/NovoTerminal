<template>
  <div class="hw-monitor" @mouseenter="paused = true" @mouseleave="paused = false">
    <div v-if="!ids.length" class="empty-tip">{{ $t('home.w.noneSelected') }}</div>
    <template v-else>
      <div ref="viewport" class="mon-viewport">
        <div class="mon-track" :style="trackStyle">
          <div v-for="(page, pi) in pages" :key="pi" class="mon-page" :style="pageStyle">
            <div v-for="id in page" :key="id" class="dev-card" :class="cardClass(id)">
              <div class="dev-inner">
                <div class="d-head">
                  <span class="d-name">{{ stateOf(id).name }}</span>
                  <span class="d-host">{{ stateOf(id).host }}:{{ stateOf(id).port }}</span>
                  <span v-if="uptimeText(id)" class="d-uptime mono"><span class="d-up-lbl">{{ $t('home.w.uptime') }}</span>{{ uptimeText(id) }}</span>
                  <span v-if="stateOf(id).status === 'connecting'" class="d-wait">{{ $t('home.w.connecting') }}</span>
                  <span v-else-if="stateOf(id).status !== 'ok'" class="d-down">{{ $t('home.w.fail') }}</span>
                </div>

                <template v-if="stateOf(id).status === 'ok'">
                  <div class="metrics">
                    <div class="metric-row">
                      <span class="mk">CPU</span>
                      <div class="meter"><i :style="{ width: cpuPct(id) + '%', background: tone(cpuPct(id), 'cpu') }"></i></div>
                      <span class="mv mono">{{ fmtPct(cpuPct(id)) }}</span>
                      <span class="mx mono">{{ coreText(id) }}</span>
                    </div>
                    <div class="metric-row">
                      <span class="mk">{{ $t('home.w.mem') }}</span>
                      <div class="meter"><i :style="{ width: memPct(id) + '%', background: tone(memPct(id), 'mem') }"></i></div>
                      <span class="mv mono">{{ fmtPct(memPct(id)) }}</span>
                      <span class="mx mono">{{ memText(id) }}</span>
                    </div>
                    <div class="metric-row">
                      <span class="mk">{{ $t('home.w.disk') }}</span>
                      <div class="meter"><i :style="{ width: diskPct(id) + '%', background: tone(diskPct(id), 'disk') }"></i></div>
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
        </div>
      </div>

      <div v-if="pageCount > 1" class="mon-pager">
        <button type="button" class="pg-btn" @click="step(-1)"><el-icon><ArrowLeft /></el-icon></button>
        <span
          v-for="n in pageCount"
          :key="n"
          class="pg-dot"
          :class="{ on: page === n - 1 }"
          @click="goto(n - 1)"
        ></span>
        <button type="button" class="pg-btn" @click="step(1)"><el-icon><ArrowRight /></el-icon></button>
      </div>
    </template>
  </div>
</template>

<script>
import * as echarts from 'echarts/core';
import { LineChart } from 'echarts/charts';
import { GridComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { dashboard, store, unwrap, api, findAsset, monitoredAssets } from '@/src/store';
import { t } from '@/src/i18n';

echarts.use([LineChart, GridComponent, TooltipComponent, CanvasRenderer]);

const HISTORY = 45;
/** 卡片按最小宽度铺列，最多四列；行数最多两行，再多就翻页 */
const GAP = 12;
const MIN_CARD_W = 260;
const MAX_COLS = 4;
/** 一行卡片至少要有这么高：够高就排两行，不够两行才退回一行 */
const MIN_CARD_H = 84;
/** 轮播兜底间隔：正常取 dashboard.carouselSec（弹窗里可改，默认 20s） */
const FEED_FALLBACK_MS = 20000;

export default {
  name: 'HomeMonitorWidget',
  props: {
    /** 首页隐藏时事件只进非响应式缓冲，回首页一次性落地渲染；主进程采样不中断 */
    visible: { type: Boolean, default: true },
  },
  data() {
    return { states: {}, skipped: {}, snapshots: {}, hist: {}, viewW: 0, viewH: 0, page: 0, paused: false };
  },
  computed: {
    assets() {
      return monitoredAssets();
    },
    ids() {
      return this.assets.map((asset) => asset.id);
    },
    monitorConfig() {
      const credentials = this.assets.length ? (store.snapshot.credentials || []) : [];
      return {
        assets: this.assets,
        credentialVersions: JSON.stringify(credentials.map(({ id, updatedAt }) => [id, updatedAt])),
        intervalSec: dashboard.monitorIntervalSec,
      };
    },
    /** 轮播间隔跟着设置走，改完立刻按新间隔重新计时 */
    feedMs() {
      const sec = Number(dashboard.carouselSec);
      return sec >= 3 ? sec * 1000 : FEED_FALLBACK_MS;
    },
    themeTick() {
      return store.themeTick;
    },
    cols() {
      if (!this.viewW || !this.ids.length) return 1;
      const fit = Math.floor((this.viewW + GAP) / (MIN_CARD_W + GAP));
      return Math.max(1, Math.min(MAX_COLS, fit, this.ids.length));
    },
    rows() {
      const need = Math.min(2, Math.ceil((this.ids.length || 1) / this.cols));
      if (need < 2) return 1;
      return this.viewH >= MIN_CARD_H * 2 + GAP ? 2 : 1;
    },
    gridSignature() {
      return this.cols + 'x' + this.rows;
    },
    perPage() {
      return this.cols * this.rows;
    },
    pages() {
      const out = [];
      for (let i = 0; i < this.ids.length; i += this.perPage) out.push(this.ids.slice(i, i + this.perPage));
      return out;
    },
    pageCount() {
      return this.pages.length || 1;
    },
    trackStyle() {
      return {
        width: this.pageCount * 100 + '%',
        transform: 'translateX(' + (-(this.page * 100) / this.pageCount) + '%)',
      };
    },
    pageStyle() {
      return {
        width: 100 / this.pageCount + '%',
        gridTemplateColumns: 'repeat(' + this.cols + ', minmax(0, 1fr))',
        gridTemplateRows: 'repeat(' + this.rows + ', minmax(0, 1fr))',
      };
    },
  },
  watch: {
    monitorConfig(next, previous) {
      if (next.intervalSec === previous.intervalSec && next.credentialVersions === previous.credentialVersions &&
          next.assets.length === previous.assets.length && next.assets.every((asset, index) => asset === previous.assets[index])) return;
      this.applyConfig();
    },
    visible(v) {
      if (v) this.flushPending();
    },
    ids(next, previous) {
      if (next.length === previous.length && next.every((id, index) => id === previous[index])) return;
      for (const key of Object.keys(this._charts)) {
        if (next.includes(key)) continue;
        try {
          this._charts[key].dispose();
        } catch (_) {}
        delete this._charts[key];
      }
      for (const target of [this, this._pending].filter(Boolean)) {
        for (const key of Object.keys(target.hist)) {
          if (!next.includes(key)) this.clearSamples(target, key);
        }
      }
      this.page = 0;
    },
    pageCount(next) {
      if (this.page >= next) this.page = Math.max(0, next - 1);
      this.startFeed();
    },
    feedMs() {
      this.startFeed();
    },
    gridSignature() {
      // 列数/行数变化会重排卡片尺寸，图表要按新尺寸重画
      this.$nextTick(() => this.renderAllCharts());
    },
    themeTick() {
      this.renderAllCharts();
    },
  },
  created() {
    this._charts = {};
    this._pending = null;
    this._configRequest = 0;
  },
  mounted() {
    this._offMonitor = api.onHomeMonitor(this.onMonitorEvent);
    this.applyConfig();
    this.measure();
    if (window.ResizeObserver) {
      this._ro = new ResizeObserver(() => this.measure());
      if (this.$refs.viewport) this._ro.observe(this.$refs.viewport);
    }
    this.startFeed();
  },
  beforeUnmount() {
    this._configRequest += 1;
    if (this._offMonitor) this._offMonitor();
    this._offMonitor = null;
    this.stopFeed();
    if (this._ro) {
      try {
        this._ro.disconnect();
      } catch (_) {}
      this._ro = null;
    }
    api.homeMonitorSet({ assetIds: [] }).catch(() => {});
    for (const chart of Object.values(this._charts)) {
      try {
        chart.dispose();
      } catch (_) {}
    }
    this._charts = {};
  },
  methods: {
    measure() {
      // 隐藏时视口尺寸归零，不能让列数计算跟着抖；回首页 ResizeObserver 会再触发
      if (!this.visible) return;
      const el = this.$refs.viewport;
      if (!el) return;
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w === this.viewW && h === this.viewH) return;
      this.viewW = w;
      this.viewH = h;
    },
    startFeed() {
      this.stopFeed();
      if (this.pageCount <= 1) return;
      this._feedTimer = setInterval(() => {
        if (this.paused || !this.visible || this.pageCount <= 1) return;
        this.page = (this.page + 1) % this.pageCount;
      }, this.feedMs);
    },
    stopFeed() {
      if (this._feedTimer) clearInterval(this._feedTimer);
      this._feedTimer = null;
    },
    goto(n) {
      this.page = Math.max(0, Math.min(this.pageCount - 1, n));
      this.startFeed();
    },
    step(delta) {
      this.goto((this.page + delta + this.pageCount) % this.pageCount);
    },
    async applyConfig(refresh = false) {
      const request = ++this._configRequest;
      try {
        const res = unwrap(await api.homeMonitorSet({
          assetIds: this.ids.slice(), intervalSec: dashboard.monitorIntervalSec, refresh,
        }));
        if (request !== this._configRequest) return;
        if (!res.ok) throw new Error(res.message || res.code);
        const target = this._pending || this;
        target.skipped = Object.fromEntries((res.skipped || []).map(({ assetId }) => [assetId, true]));
        target.states = Object.fromEntries((res.states || []).filter(({ assetId }) => this.ids.includes(assetId)).map((s) => [s.assetId, s]));
        for (const id of Object.keys(target.hist)) {
          if (!target.states[id]) this.clearSamples(target, id);
        }
      } catch (e) {
        if (refresh && request === this._configRequest) this.$message.error(e.message);
      }
    },
    onMonitorEvent(payload) {
      if (!payload || !this.ids.includes(payload.assetId)) return;
      if (!this.visible) {
        this.bufferEvent(payload);
        return;
      }
      if (payload.type === 'state') {
        if (payload.resetSamples) this.clearSamples(this, payload.assetId);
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
    /** 隐藏期间的事件累积在普通对象里：不碰响应式数据，回首页 flushPending 一次落地 */
    bufferEvent(payload) {
      if (!this._pending) {
        this._pending = {
          states: { ...this.states },
          skipped: { ...this.skipped },
          snapshots: { ...this.snapshots },
          hist: { ...this.hist },
        };
      }
      const p = this._pending;
      if (payload.type === 'state') {
        if (payload.resetSamples) this.clearSamples(p, payload.assetId);
        p.states = { ...p.states, [payload.assetId]: payload };
        if (payload.status !== 'ok') p.skipped = { ...p.skipped, [payload.assetId]: false };
        return;
      }
      if (payload.type !== 'snapshot') return;
      p.snapshots = { ...p.snapshots, [payload.assetId]: payload.snapshot };
      const src = p.hist[payload.assetId] || { rx: [], tx: [] };
      // slice 出新数组再追加，避免把响应式 hist 里的数组原地改出渲染
      const h = { rx: src.rx.slice(), tx: src.tx.slice() };
      h.rx.push((payload.snapshot.net && payload.snapshot.net.rxKBs) || 0);
      h.tx.push((payload.snapshot.net && payload.snapshot.net.txKBs) || 0);
      while (h.rx.length > HISTORY) h.rx.shift();
      while (h.tx.length > HISTORY) h.tx.shift();
      p.hist = { ...p.hist, [payload.assetId]: h };
    },
    clearSamples(target, id) {
      delete target.snapshots[id];
      delete target.hist[id];
    },
    flushPending() {
      const p = this._pending;
      if (!p) return;
      this._pending = null;
      this.states = p.states;
      this.skipped = p.skipped;
      this.snapshots = p.snapshots;
      this.hist = p.hist;
      this.$nextTick(() => this.renderAllCharts());
    },
    async retry(id) {
      this.states = { ...this.states, [id]: { ...(this.states[id] || {}), status: 'connecting', error: '' } };
      try {
        const res = unwrap(await api.homeMonitorRetry(id));
        if (!this._offMonitor || !this.ids.includes(id)) return;
        const states = { ...this.states };
        for (const s of res.states || []) if (this.ids.includes(s.assetId)) states[s.assetId] = s;
        this.states = states;
      } catch (e) {
        if (!this._offMonitor || !this.ids.includes(id)) return;
        this.states = { ...this.states, [id]: { ...(this.states[id] || {}), status: 'fail', error: e.message } };
      }
    },
    renderAllCharts() {
      for (const id of this.ids) this.renderNetChart(id);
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
    /** 低负载按指标区分（CPU 蓝、内存/磁盘绿），中负载橙、高负载红 */
    tone(pct, kind) {
      const c = this.palette();
      if (pct > 85) return c.danger;
      if (pct > 70) return c.warning;
      return kind === 'cpu' ? c.accent : c.success;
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
      // 卡片被压得太矮时网络图隐藏（见容器查询），此时容器没有尺寸，跳过
      if (!el || !el.clientWidth || !el.clientHeight || !h || !h.rx.length) return;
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
      // 卡片矮时网络图只剩几十像素：按迷你图渲染，省掉坐标刻度留出曲线空间
      const compact = el.clientHeight < 80;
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
            data: h.rx.map((_, i) => i),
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
  min-height: 0;
  display: flex;
  flex-direction: column;
}

/* 视口按可用宽高决定列数与行数，翻页靠平移轨道实现 */
.mon-viewport {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.mon-track {
  display: flex;
  height: 100%;
  transition: transform 0.45s cubic-bezier(0.22, 0.61, 0.36, 1);
}

.mon-page {
  flex: 0 0 auto;
  height: 100%;
  display: grid;
  gap: 12px;
  padding: 1px;
  box-sizing: border-box;
}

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

.mon-pager {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding-top: 8px;
}

.pg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 50%;
  background: var(--bg-panel);
  color: var(--text-3);
  cursor: pointer;
  transition: color 0.15s, border-color 0.15s;
}

.pg-btn:hover {
  color: var(--accent);
  border-color: var(--accent);
}

.pg-btn .el-icon {
  font-size: calc(11px * var(--fs-scale));
}

.pg-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--border);
  cursor: pointer;
  transition: width 0.2s, background 0.2s;
}

.pg-dot.on {
  width: 14px;
  border-radius: 3px;
  background: var(--accent);
}

.empty-tip {
  display: flex;
  height: 100%;
  align-items: center;
  justify-content: center;
  color: var(--text-3);
  font-size: calc(12px * var(--fs-scale));
}
</style>
