<template>
  <div class="hw-audit">
    <div v-if="rows.length" class="audit-list">
      <div v-for="row in rows" :key="row.key" class="audit-item">
        <span class="a-time">{{ row.timeText }}</span>
        <span class="a-dot" :style="{ background: row.color }"></span>
        <div class="a-body">
          <div class="a-text">{{ row.text }}</div>
          <div class="a-sub">{{ row.detail }}</div>
        </div>
        <span class="a-act" :style="{ background: row.actBg }">{{ row.act }}</span>
      </div>
    </div>
    <div v-else class="empty-tip">{{ $t('home.w.auditEmpty') }}</div>
  </div>
</template>

<script>
import { api } from '../../store';
import { formatTime } from '../../i18n';

/** 只消费日志里已经持久化的技术事件，不新增采集 */
const SOURCES = new Set(['ssh', 'telnet', 'sftp', 'session', 'rdp', 'vnc']);
const AUDIT_LIMIT = 60;

function classify(entry, tr) {
  const msg = String(entry.message || '').toLowerCase();
  if (entry.source === 'sftp') return { act: tr('home.w.aXfer'), actBg: '#409eff', color: '#409eff' };
  if (msg.includes('failed') || msg.includes('error')) return { act: tr('home.w.aFail'), actBg: '#f59e0b', color: '#f59e0b' };
  if (msg.includes('connected')) return { act: tr('home.w.aConn'), actBg: '#34d399', color: '#34d399' };
  if (msg.includes('disconnected') || msg.includes('closed') || msg.includes('stopped')) {
    return { act: tr('home.w.aClose'), actBg: '#909399', color: '#909399' };
  }
  return null;
}

export default {
  name: 'HomeAuditWidget',
  data() {
    return { nowMs: Date.now(), rows: [] };
  },
  mounted() {
    this.load();
    this._offLog = api.onLog(() => this.scheduleLoad());
    this._timeTimer = setInterval(() => {
      this.nowMs = Date.now();
    }, 60000);
  },
  beforeUnmount() {
    if (this._offLog) this._offLog();
    clearInterval(this._timeTimer);
    if (this._loadTimer) clearTimeout(this._loadTimer);
  },
  methods: {
    scheduleLoad() {
      // 传输进度等高频日志会连发事件：合并在下一帧统一刷一次
      if (this._loadTimer) return;
      this._loadTimer = setTimeout(() => {
        this._loadTimer = null;
        this.load();
      }, 400);
    },
    async load() {
      try {
        const r = await api.logList({ limit: AUDIT_LIMIT });
        const entries = (r && r.entries) || [];
        const rows = [];
        for (const entry of entries) {
          if (!SOURCES.has(entry.source)) continue;
          const kind = classify(entry, (key) => this.$t(key));
          if (!kind) continue;
          const host = (entry.meta && entry.meta.host) || '';
          const port = entry.meta && entry.meta.port;
          rows.push({
            key: entry.time + '-' + entry.source + '-' + entry.message,
            timeText: formatTime(entry.time, this.nowMs),
            text: entry.message,
            detail: host ? (port ? `${host}:${port}` : host) : '',
            ...kind,
          });
          if (rows.length >= 12) break;
        }
        this.rows = rows;
      } catch (_) {
        // 无桥接预览：保持空态
      }
    },
  },
};
</script>

<style scoped>
.hw-audit {
  height: 100%;
}

.audit-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.audit-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 2px;
  border-bottom: 1px solid var(--border);
  min-width: 0;
}

.audit-item:last-child {
  border-bottom: none;
}

.a-time {
  flex-shrink: 0;
  width: 52px;
  font-size: 10.5px;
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
}

.a-text {
  font-size: 11.5px;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.a-sub {
  margin-top: 1px;
  font-size: 10.5px;
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.a-act {
  flex-shrink: 0;
  font-size: 10px;
  color: #fff;
  border-radius: 4px;
  padding: 1px 6px;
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
