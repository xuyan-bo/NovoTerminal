<template>
  <div class="hw-search">
    <div class="search-bar">
      <el-input
        v-model="keyword"
        size="small"
        :placeholder="$t('home.w.searchPlaceholder')"
        clearable
        @keyup.enter="search"
        @clear="search"
      />
      <el-button size="small" type="primary" @click="search">{{ $t('home.w.searchBtn') }}</el-button>
    </div>
    <div v-if="rows.length" class="sr-list">
      <div v-for="row in rows" :key="row.key" class="sr-item" :title="row.message">
        <div class="sr-top">
          <span class="host-pill">{{ row.source }}</span>
          <span class="lv">{{ row.level }}</span>
          <span class="sr-time">{{ timeText(row.time) }}</span>
        </div>
        <div class="sr-line">
          <template v-for="(part, i) in row.parts" :key="i">
            <mark v-if="part.hit">{{ part.text }}</mark>
            <template v-else>{{ part.text }}</template>
          </template>
        </div>
      </div>
    </div>
    <div v-else-if="searched" class="empty-tip">{{ $t('home.w.noLogs') }}</div>
  </div>
</template>

<script>
import { api } from '../../store';
import { formatTime } from '../../i18n';

const SEARCH_LIMIT = 30;

/** 把命中片段拆成数组交给模板插值，避免用 v-html 渲染日志内容 */
function splitHits(message, keyword) {
  const text = String(message == null ? '' : message);
  const kw = String(keyword || '').trim();
  if (!kw) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  const needle = kw.toLowerCase();
  const out = [];
  let from = 0;
  while (from < text.length) {
    const at = lower.indexOf(needle, from);
    if (at < 0) {
      out.push({ text: text.slice(from), hit: false });
      break;
    }
    if (at > from) out.push({ text: text.slice(from, at), hit: false });
    out.push({ text: text.slice(at, at + needle.length), hit: true });
    from = at + needle.length;
  }
  return out;
}

export default {
  name: 'HomeLogSearchWidget',
  data() {
    return { keyword: '', rows: [], searched: false };
  },
  methods: {
    timeText(ts) {
      return formatTime(ts, Date.now());
    },
    async search() {
      const kw = this.keyword.trim();
      try {
        const r = await api.logList({ keyword: kw || undefined, limit: SEARCH_LIMIT });
        const entries = (r && r.entries) || [];
        this.rows = entries.map((e) => ({
          key: e.time + '-' + e.message,
          time: e.time,
          level: e.level,
          source: e.source,
          message: e.message,
          parts: splitHits(e.message, kw),
        }));
      } catch (_) {
        this.rows = [];
      }
      this.searched = true;
    },
  },
};
</script>

<style scoped>
.hw-search {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.search-bar {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

.search-bar :deep(.el-input) {
  flex: 1;
}

.sr-list {
  flex: 1;
  min-height: 0;
  margin-top: 10px;
  overflow-y: auto;
}

.sr-item {
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  margin-bottom: 6px;
  background: var(--bg-elevated);
}

.sr-top {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 10.5px;
  color: var(--text-3);
}

.host-pill {
  color: var(--text-2);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 0 5px;
}

.lv {
  text-transform: uppercase;
}

.sr-time {
  margin-left: auto;
  font-variant-numeric: tabular-nums;
}

.sr-line {
  margin-top: 3px;
  font-size: 11px;
  color: var(--text);
  line-height: 1.5;
  word-break: break-all;
}

.sr-line mark {
  background: rgba(245, 108, 108, 0.25);
  color: var(--text);
  border-radius: 2px;
}

.empty-tip {
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: center;
  color: var(--text-3);
  font-size: 12px;
}
</style>
