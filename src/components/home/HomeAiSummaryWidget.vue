<template>
  <div class="hw-ai">
    <div v-if="rows.length" class="ai-list">
      <div v-for="row in rows" :key="row.id" class="ai-item" :title="row.title">
        <div class="a-top">
          <span class="host-pill">{{ row.assetName || '—' }}</span>
          <span class="a-title">{{ row.title || $t('home.w.aiUntitled') }}</span>
          <span class="a-time">{{ timeText(row.updatedAt) }}</span>
        </div>
        <div class="a-sum">{{ row.preview || '—' }}</div>
      </div>
    </div>
    <div v-else class="empty-tip">{{ $t('home.w.aiEmpty') }}</div>
  </div>
</template>

<script>
import { api, unwrap } from '../../store';
import { formatTime } from '../../i18n';

export default {
  name: 'HomeAiSummaryWidget',
  data() {
    return { nowMs: Date.now(), rows: [] };
  },
  mounted() {
    this.load();
    this._timer = setInterval(this.load, 60000);
    this._timeTimer = setInterval(() => {
      this.nowMs = Date.now();
    }, 60000);
  },
  beforeUnmount() {
    clearInterval(this._timer);
    clearInterval(this._timeTimer);
  },
  methods: {
    async load() {
      try {
        const r = unwrap(await api.homeAiSummary());
        this.rows = Array.isArray(r.sessions) ? r.sessions : [];
      } catch (_) {
        // 无桥接预览：保持空态
      }
    },
    timeText(ts) {
      return ts ? formatTime(ts, this.nowMs) : '';
    },
  },
};
</script>

<style scoped>
.hw-ai {
  height: 100%;
}

.ai-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ai-item {
  padding: 7px 9px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-elevated);
}

.a-top {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.host-pill {
  flex-shrink: 0;
  font-size: 10px;
  color: var(--text-2);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 1px 6px;
  max-width: 110px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.a-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--text);
}

.a-time {
  flex-shrink: 0;
  font-size: 10.5px;
  color: var(--text-3);
}

.a-sum {
  margin-top: 4px;
  font-size: 11px;
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
