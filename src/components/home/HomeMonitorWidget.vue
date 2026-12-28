<template>
  <div class="hw-monitor" @mouseenter="paused = true" @mouseleave="paused = false">
    <div v-if="!ids.length" class="empty-tip">{{ $t('home.w.noneSelected') }}</div>
    <template v-else>
      <div :ref="setViewport" class="mon-viewport">
        <div class="mon-track" :style="trackStyle">
          <div v-for="(pageIds, pi) in pages" :key="pi" class="mon-page" :style="pageStyle">
            <HomeMonitorCard
              v-for="id in pageIds" :key="id"
              :state="stateOf(id)" :snapshot="snapshots[id]" :history="hist[id]"
              :chart-visible="visible && pi === page"
              :theme-tick="themeTick" @retry="retry(id)"
            />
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
import { toRaw } from 'vue';
import HomeMonitorCard from '@/src/components/home/HomeMonitorCard.vue';
import { dashboard, store, unwrap, api, findAsset, monitoredAssets } from '@/src/store';
import { t } from '@/src/i18n';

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
  components: { HomeMonitorCard },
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
    idSet() {
      return new Set(this.ids);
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
      if (!v) return;
      this.flushPending();
      this.$nextTick(this.measure);
    },
    ids(next, previous) {
      if (next.length === previous.length && next.every((id, index) => id === previous[index])) return;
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
  },
  created() {
    this._viewport = null;
    this._ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.measure());
    this._pending = null;
    this._configRequest = 0;
  },
  mounted() {
    this._offMonitor = api.onHomeMonitor(this.onMonitorEvent);
    this.applyConfig();
    this.startFeed();
  },
  beforeUnmount() {
    this._configRequest += 1;
    if (this._offMonitor) this._offMonitor();
    this._offMonitor = null;
    this.stopFeed();
    this._ro?.disconnect();
    this._ro = null;
    api.homeMonitorSet({ assetIds: [] }).catch(() => {});
  },
  methods: {
    setViewport(el) {
      if (el === this._viewport) return;
      if (this._viewport) this._ro?.disconnect();
      this._viewport = el;
      if (!el) return;
      this._ro?.observe(el);
      this.measure();
    },
    measure() {
      if (!this.visible) return;
      const el = this._viewport;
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
      const previous = { ...(this._pending || this).states };
      try {
        const res = unwrap(await api.homeMonitorSet({
          assetIds: this.ids.slice(), intervalSec: dashboard.monitorIntervalSec, refresh,
        }));
        if (request !== this._configRequest) return;
        if (!res.ok) throw new Error(res.message || res.code);
        const target = this._pending || this;
        target.skipped = Object.fromEntries((res.skipped || []).map(({ assetId }) => [assetId, true]));
        const states = Object.fromEntries((res.states || []).filter(({ assetId }) => this.ids.includes(assetId)).map((state) => [state.assetId, state]));
        for (const id of Object.keys(states)) {
          const current = target.states[id];
          if (current && toRaw(current) !== toRaw(previous[id])) states[id] = current;
        }
        target.states = states;
        for (const id of Object.keys(target.hist)) {
          if (!target.states[id]) this.clearSamples(target, id);
        }
      } catch (e) {
        if (refresh && request === this._configRequest) this.$message.error(e.message);
      }
    },
    onMonitorEvent(payload) {
      if (!payload || !this.idSet.has(payload.assetId)) return;
      if (!this.visible) {
        this.bufferEvent(payload);
        return;
      }
      if (payload.type === 'state') {
        if (payload.resetSamples) this.clearSamples(this, payload.assetId);
        this.states[payload.assetId] = payload;
        if (payload.status !== 'ok') this.skipped[payload.assetId] = false;
        return;
      }
      if (payload.type === 'snapshot') {
        this.snapshots[payload.assetId] = payload.snapshot;
        const h = this.hist[payload.assetId] || { rx: [], tx: [] };
        h.rx.push((payload.snapshot.net && payload.snapshot.net.rxKBs) || 0);
        h.tx.push((payload.snapshot.net && payload.snapshot.net.txKBs) || 0);
        while (h.rx.length > HISTORY) h.rx.shift();
        while (h.tx.length > HISTORY) h.tx.shift();
        this.hist[payload.assetId] = h;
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
        p.states[payload.assetId] = payload;
        if (payload.status !== 'ok') p.skipped[payload.assetId] = false;
        return;
      }
      if (payload.type !== 'snapshot') return;
      p.snapshots[payload.assetId] = payload.snapshot;
      const src = p.hist[payload.assetId] || { rx: [], tx: [] };
      // slice 出新数组再追加，避免把响应式 hist 里的数组原地改出渲染
      const h = { rx: src.rx.slice(), tx: src.tx.slice() };
      h.rx.push((payload.snapshot.net && payload.snapshot.net.rxKBs) || 0);
      h.tx.push((payload.snapshot.net && payload.snapshot.net.txKBs) || 0);
      while (h.rx.length > HISTORY) h.rx.shift();
      while (h.tx.length > HISTORY) h.tx.shift();
      p.hist[payload.assetId] = h;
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
    },
    async retry(id) {
      const target = this._pending || this;
      const waiting = { ...target.states[id], status: 'connecting', error: '' };
      target.states[id] = waiting;
      let next;
      try {
        const res = unwrap(await api.homeMonitorRetry(id));
        next = res.states?.find(state => state.assetId === id);
      } catch (e) {
        next = { ...waiting, status: 'fail', error: e.message };
      }
      // 状态事件、配置刷新或再次重试都可能先于 IPC 返回。
      const { states } = this._pending || this;
      if (next && this._offMonitor && this.idSet.has(id) && toRaw(states[id]) === waiting) states[id] = next;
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
