<template>
  <div ref="root" class="hw-audit" @scroll="onScroll">
    <div v-if="rows.length" class="audit-list">
      <div v-for="row in rows" :key="row.key" class="audit-item">
        <span class="a-time">{{ row.timeText }}</span>
        <span class="a-dot" :style="{ background: row.color }"></span>
        <div class="a-body">
          <div class="a-text">{{ row.text }}</div>
          <div v-if="row.detail" class="a-sub">{{ row.detail }}</div>
        </div>
        <span class="a-act" :style="{ background: row.actBg }">{{ row.act }}</span>
      </div>
      <div v-if="loadingMore" class="loading-more">{{ $t('home.w.auditLoading') }}</div>
    </div>
    <div v-else-if="!loaded" class="audit-skeleton">
      <div v-for="n in 5" :key="n" class="sk-row">
        <span class="sk-time"></span>
        <span class="sk-dot"></span>
        <span class="sk-body"></span>
        <span class="sk-act"></span>
      </div>
    </div>
    <div v-else class="empty-tip">{{ $t('home.w.auditEmpty') }}</div>
  </div>
</template>

<script>
import { api, store, unwrap } from '@/src/store';
import { formatTime } from '@/src/i18n';

/** 只消费日志里已经持久化的技术事件，不新增采集 */
const SOURCES = new Set(['ssh', 'telnet', 'sftp', 'session', 'rdp', 'vnc']);
/** 看板自身组件的后台连接（资产性能监控轮询）不算用户会话，按日志来源标记排除 */
const IGNORED_ORIGINS = new Set(['home-monitor']);
const PAGE_SIZE = 500;
/** 每批展示的条数：首屏与每次滚动触底后各加载一批 */
const BATCH = 20;
/** 首次加载最多向后翻的总条数（跳过被轮询日志占满的尾巴） */
const MAX_SCAN = 4000;
/** 距底部多少像素内视为触底 */
const LOAD_AHEAD = 48;

function classify(entry, tr) {
  const msg = String(entry.message || '').toLowerCase();
  if (entry.source === 'sftp') return { act: tr('home.w.aXfer'), actBg: 'var(--accent)', color: 'var(--accent)' };
  if (msg.includes('failed') || msg.includes('error')) return { act: tr('home.w.aFail'), actBg: 'var(--warning)', color: 'var(--warning)' };
  if (msg.includes('disconnected') || msg.includes('closed') || msg.includes('stopped')) {
    return { act: tr('home.w.aClose'), actBg: 'var(--text-3)', color: 'var(--text-3)' };
  }
  if (msg.includes('connected')) return { act: tr('home.w.aConn'), actBg: 'var(--success)', color: 'var(--success)' };
  return null;
}

function entryKey(entry) {
  return entry.id || JSON.stringify([entry.time, entry.level, entry.source, entry.message, entry.meta]);
}

export default {
  name: 'HomeAuditWidget',
  props: {
    /** 首页隐藏时日志刷新只记脏标记，回首页统一补一次，避免传输突发日志在后台反复扫描 */
    visible: { type: Boolean, default: true },
  },
  data() {
    return { nowMs: Date.now(), rows: [], loaded: false, loadingMore: false, exhausted: false };
  },
  watch: {
    visible(v) {
      if (!v) return;
      // 隐藏期间相对时间停更了，先补齐再刷增量
      this.nowMs = Date.now();
      this.rows = this.rows.map((r) => ({ ...r, timeText: formatTime(r.time, this.nowMs) }));
      if (this._dirty) {
        this._dirty = false;
        this.refreshTop();
      }
      this.$nextTick(this.onScroll);
    },
  },
  created() {
    this._refreshing = false;
    this._disposed = false;
  },
  mounted() {
    this.load();
    this._offLog = api.onLog(() => this.scheduleRefresh());
    this._timeTimer = setInterval(() => {
      if (!this.visible) return;
      this.nowMs = Date.now();
      this.rows = this.rows.map((r) => ({ ...r, timeText: formatTime(r.time, this.nowMs) }));
    }, 60000);
  },
  beforeUnmount() {
    this._disposed = true;
    if (this._offLog) this._offLog();
    clearInterval(this._timeTimer);
    if (this._refreshTimer) clearTimeout(this._refreshTimer);
  },
  methods: {
    onScroll() {
      const el = this.$refs.root;
      if (!this.visible || !el?.clientHeight || this.exhausted || this._disposed) return;
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - LOAD_AHEAD) {
        return this.loadMore();
      }
    },
    scheduleRefresh() {
      // 首页隐藏时不扫日志：只置脏标记，回首页由 visible watch 统一补刷
      if (!this.visible) {
        this._dirty = true;
        return;
      }
      // 传输进度等高频日志会连发事件：合并在下一帧统一刷一次
      if (this._refreshTimer) return;
      this._refreshTimer = setTimeout(() => {
        this._refreshTimer = null;
        this.refreshTop();
      }, 400);
    },
    auditRow(entry, key) {
      if (!SOURCES.has(entry.source) || IGNORED_ORIGINS.has(entry.meta?.origin)) return null;
      const kind = classify(entry, (k) => this.$t(k));
      if (!kind) return null;
      const { host, port } = entry.meta || {};
      return {
        key,
        time: entry.time,
        timeText: formatTime(entry.time, this.nowMs),
        text: entry.message,
        detail: host ? (port ? `${host}:${port}` : host) : '',
        ...kind,
      };
    },
    async load() {
      if (this._loading) return;
      this._loading = true;
      this.rows = [];
      this.seen = new Set();
      this.offset = 0;
      this.total = Infinity;
      this.exhausted = false;
      try {
        await this.scan(BATCH, MAX_SCAN);
        if (!this.rows.length) this.rows = this.recentRows();
      } catch (_) {
        if (!this.rows.length) this.rows = this.recentRows();
      } finally {
        this._loading = false;
        this.loaded = true;
        if (!this.exhausted && !this._disposed) this.$nextTick(() => this.onScroll());
        if (this._dirty && this.visible && !this._disposed) this.scheduleRefresh();
      }
    },
    /** 从 offset 起向后翻页筛选，直到攒够 want 行；cap 限制本次最多扫过的日志条数 */
    async scan(want, cap) {
      const limit = cap == null ? Infinity : cap;
      const gained = [];
      let scanned = 0;
      while (gained.length < want && !this.exhausted && scanned < limit) {
        const r = unwrap(await api.logList({ limit: Math.min(PAGE_SIZE, limit - scanned), offset: this.offset }));
        if (this._disposed) return [];
        const entries = (r && r.entries) || [];
        this.total = Number(r && r.total) || 0;
        if (!entries.length) {
          this.exhausted = true;
          break;
        }
        this.offset += entries.length;
        scanned += entries.length;
        if (this.offset >= this.total) this.exhausted = true;
        for (const entry of entries) {
          const key = entryKey(entry);
          if (this.seen.has(key)) continue;
          // 过滤掉的条目也要记入 seen，作为新日志增量扫描时的边界
          this.seen.add(key);
          const row = this.auditRow(entry, key);
          if (row) gained.push(row);
        }
      }
      if (gained.length) this.rows = this.rows.concat(gained);
      return gained;
    },
    async loadMore() {
      if (this._loading || this._loadingMore || this._refreshing || this.exhausted || !this.loaded) return;
      this._loadingMore = true;
      this.loadingMore = true;
      let advanced = false;
      try {
        const isFallback = !!this.rows.length && String(this.rows[0].key).indexOf('recent-') === 0;
        const offset = this.offset;
        const gained = await this.scan(BATCH);
        advanced = this.offset > offset;
        if (gained.length && isFallback) this.rows = gained;
      } catch (_) {
        // 翻页失败保持现状，下次触底重试
      } finally {
        this._loadingMore = false;
        this.loadingMore = false;
        // 新追加的行还不足以撑出滚动条时继续补一批，直到能滚或扫完
        if (this._dirty && this.visible && !this._disposed) this.scheduleRefresh();
        if (advanced && !this.exhausted && !this._disposed) this.$nextTick(() => this.onScroll());
      }
    },
    /** 新日志只会插在头部：扫到已见过的条目即停，前置插入并顺延翻页偏移 */
    async refreshTop() {
      if (this._disposed) return;
      if (!this.loaded || this._loading || this._loadingMore || this._refreshing) {
        this._dirty = true;
        return;
      }
      this._refreshing = true;
      this._dirty = false;
      try {
        const fresh = [];
        const keys = new Set();
        let offset = 0;
        let total = Infinity;
        let found = false;
        while (!found && offset < total) {
          const r = unwrap(await api.logList({ limit: PAGE_SIZE, offset }));
          if (this._disposed) return;
          const entries = r.entries || [];
          total = Number(r.total) || 0;
          if (!entries.length) break;
          offset += entries.length;
          for (const entry of entries) {
            const key = entryKey(entry);
            if (this.seen.has(key)) {
              found = true;
              break;
            }
            if (keys.has(key)) continue;
            keys.add(key);
            const row = this.auditRow(entry, key);
            if (row) fresh.push(row);
          }
        }
        this.total = total;
        if (!found) {
          this.seen = keys;
          this.offset = Math.min(offset, total);
          this.rows = fresh.length ? fresh : this.recentRows();
        } else {
          keys.forEach((key) => this.seen.add(key));
          this.offset = Math.min(this.offset + keys.size, total);
          if (fresh.length) {
            const isFallback = String(this.rows[0]?.key || '').startsWith('recent-');
            this.rows = isFallback ? fresh : fresh.concat(this.rows);
          }
        }
        this.exhausted = this.offset >= total;
      } catch (_) {
        // 出错时保留原分页和已见标记，下一次刷新还能补齐整段。
      } finally {
        this._refreshing = false;
        if (!this.exhausted && this.visible && !this._disposed) this.$nextTick(this.onScroll);
        if (this._dirty && this.visible && !this._disposed) this.scheduleRefresh();
      }
    },
    recentRows() {
      const recent = (store.snapshot && store.snapshot.recent) || [];
      return recent.slice(0, BATCH).map((r) => ({
        key: 'recent-' + r.id + '-' + r.method + '-' + r.time,
        time: r.time,
        timeText: formatTime(r.time, this.nowMs),
        text: r.name || r.host || r.id,
        detail: [r.host, r.port].filter(Boolean).join(':'),
        act: this.$t('home.w.aConn'),
        actBg: 'var(--success)',
        color: 'var(--success)',
      }));
    },
  },
};
</script>

<style scoped>
.hw-audit {
  height: 100%;
  min-height: 0;
  overflow-y: auto;
}

/* 滑块默认透明，悬停卡片才出现，与最近连接的 el-scrollbar 观感一致 */
.hw-audit::-webkit-scrollbar-thumb {
  background: transparent;
}

.hw-audit:hover::-webkit-scrollbar-thumb {
  background: var(--border);
}

.hw-audit:hover::-webkit-scrollbar-thumb:hover {
  background: var(--text-3);
}

.audit-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

/* 固定行高：有/无详情行的条目等高，时间线视觉对齐 */
.audit-item {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 44px;
  padding: 0 2px;
  border-bottom: 1px solid var(--border);
  min-width: 0;
}

.audit-item:last-child {
  border-bottom: none;
}

.a-time {
  flex-shrink: 0;
  width: 52px;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}

.a-dot {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

.a-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
}

.a-text {
  font-size: calc(12px * var(--fs-scale));
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.a-sub {
  margin-top: 1px;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.a-act {
  flex-shrink: 0;
  font-size: calc(11px * var(--fs-scale));
  color: var(--on-solid);
  border-radius: var(--r-ctl);
  padding: 1px 6px;
}

.loading-more {
  text-align: center;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
  padding: 4px 0 2px;
}

/* 首屏读日志前先占位，避免卡片先闪一下空态再出现数据 */
.audit-skeleton {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sk-row {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 44px;
  padding: 0 2px;
  border-bottom: 1px solid var(--border);
}

.sk-row:last-child {
  border-bottom: none;
}

.sk-time,
.sk-dot,
.sk-body,
.sk-act {
  background: var(--bg-hover);
  border-radius: 3px;
  animation: sk-pulse 1.2s ease-in-out infinite;
}

.sk-time {
  width: 52px;
  height: 10px;
  flex-shrink: 0;
}

.sk-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}

.sk-body {
  flex: 1;
  height: 22px;
}

.sk-act {
  width: 30px;
  height: 14px;
  flex-shrink: 0;
}

@keyframes sk-pulse {
  0%,
  100% {
    opacity: 0.55;
  }

  50% {
    opacity: 1;
  }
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
