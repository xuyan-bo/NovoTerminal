<template>
  <div class="hw-recent">
    <div v-if="recentRows.length" class="recent-wrap">
      <el-scrollbar class="recent-scroll-wrap">
        <div class="recent-list">
          <div v-for="row in recentRows" :key="row.key" class="recent-item">
            <el-icon v-if="iconGlyph(row.icon)" class="os-icon"><component :is="iconGlyph(row.icon)" /></el-icon>
            <span v-else class="os-icon" :class="'os-' + row.icon" v-html="iconSvg(row.icon)"></span>
            <div class="ri-main">
              <div class="ri-name">{{ row.name }}</div>
              <div class="ri-sub">{{ row.host }}:{{ row.port }} · {{ row.protoText }}</div>
            </div>
            <span class="ri-time" :title="row.timeFull">{{ row.timeText }}</span>
            <el-tooltip :content="$t('detail.connect')" placement="top">
              <button
                type="button"
                class="recent-connect-btn"
                :disabled="busyKeys.has(row.key) || !row.method"
                @click="connectRecent(row)"
              >
                <svg-icon name="link" />
              </button>
            </el-tooltip>
            <el-tooltip :content="$t('home.removeRecent')" placement="top">
              <button type="button" class="recent-delete-btn" @click="removeRecentRecord(row)">
                <el-icon><Delete /></el-icon>
              </button>
            </el-tooltip>
          </div>
        </div>
        <div class="recent-foot">{{ $t('home.recentLimit', { n: recentLimit }) }}</div>
      </el-scrollbar>
    </div>
    <div v-else class="empty-tip">{{ $t('home.recentEmpty') }}</div>
  </div>
</template>

<script>
import { store, findAsset, enabledMethods, connectAsset, connectionErrorMessage, removeRecent } from '@/src/store';
import { protocolLabel } from '@/src/protocols';
import { assetIcon, assetIconGlyph, RECENT_LIMIT } from '@/src/constants';
import { formatTime } from '@/src/i18n';

export default {
  name: 'HomeRecentWidget',
  data() {
    return { nowMs: Date.now(), busyKeys: new Set() };
  },
  computed: {
    groups() {
      return store.snapshot.groups || [];
    },
    assetsById() {
      const index = new Map();
      this.groups.forEach((g) => g.nodes.forEach((n) => index.set(n.id, n)));
      return index;
    },
    recent() {
      return store.snapshot.recent || [];
    },
    recentLimit() {
      return RECENT_LIMIT;
    },
    /** 名称、主机、端口都取资产现值，连接当时存下的快照会随改名、改端口一起过期 */
    recentRows() {
      return this.recent.filter((r) => this.assetsById.has(r.id)).map((r) => {
        const asset = this.assetsById.get(r.id);
        const method = enabledMethods(asset).find((m) => m.id === r.method);
        return {
          key: r.id + '-' + (r.method || ''),
          id: r.id,
          methodId: r.method,
          method,
          name: asset.name || r.name,
          icon: asset.icon || r.icon,
          host: asset.host || r.host,
          port: (method && method.port) || r.port,
          protoText: protocolLabel(r.method),
          timeText: formatTime(r.time, this.nowMs),
          timeFull: r.time ? new Date(r.time).toLocaleString() : '',
        };
      });
    },
  },
  mounted() {
    // 相对时间只到分钟粒度，不自己走就会一直停在渲染那一刻
    this._timeTimer = setInterval(() => {
      this.nowMs = Date.now();
    }, 60000);
  },
  beforeUnmount() {
    clearInterval(this._timeTimer);
  },
  methods: {
    iconSvg(icon) {
      return assetIcon(icon);
    },
    iconGlyph(icon) {
      return assetIconGlyph(icon);
    },
    async connectRecent(row) {
      if (this.busyKeys.has(row.key)) return;
      const hit = findAsset(row.id);
      const method = hit && enabledMethods(hit.asset).find((item) => item.id === row.methodId);
      if (!method) return;
      this.busyKeys.add(row.key);
      try {
        await connectAsset(hit.asset, method);
      } catch (e) {
        this.$message.error(connectionErrorMessage(e));
      } finally {
        this.busyKeys.delete(row.key);
      }
    },
    async removeRecentRecord(row) {
      try {
        await removeRecent(row.id, row.methodId);
      } catch (e) {
        this.$message.error(connectionErrorMessage(e));
      }
    },
  },
};
</script>

<style scoped>
.hw-recent {
  height: 100%;
  min-height: 0;
}

.recent-wrap {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  flex: 1;
}

.recent-scroll-wrap {
  height: 100%;
  flex: 1;
  min-height: 0;
}

.recent-scroll-wrap :deep(.el-scrollbar__wrap) {
  overflow-x: hidden;
}
.recent-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-bottom: 4px;
}

.recent-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 6px;
  border-radius: var(--r-ctl);
  border: 1px solid var(--border);
  background: color-mix(in srgb, var(--bg-elevated) 25%, transparent);
  min-width: 0;
  transition: background var(--dur-1) var(--ease), border-color var(--dur-1) var(--ease);
}

.recent-item:is(:hover, :focus-within) {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}

.os-icon {
  display: inline-flex;
  width: 15px;
  height: 15px;
  flex-shrink: 0;
  color: var(--text-2);
}

.os-icon :deep(svg) {
  width: 100%;
  height: 100%;
  fill: currentColor;
}

.ri-main {
  flex: 1;
  min-width: 0;
}

.ri-name {
  font-size: calc(12px * var(--fs-scale));
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 550;
}

.ri-sub {
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
}

.ri-time {
  flex-shrink: 0;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
  margin-left: auto;
}

/* 连接与删除是带框的图标按钮：底板 + 描边才认得出可点，悬停才有主色/危险色反馈 */
.recent-connect-btn,
.recent-delete-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  flex-shrink: 0;
  padding: 0;
  margin: 0;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-ctl);
  background: var(--bg-panel);
  color: var(--text-2);
  cursor: pointer;
  transition: color var(--dur-1) var(--ease), border-color var(--dur-1) var(--ease),
    background var(--dur-1) var(--ease);
}

.recent-connect-btn:not(:disabled):is(:hover, :focus-visible) {
  color: color-mix(in srgb, var(--accent) 65%, var(--text));
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
  background: var(--accent-soft);
}

/* 资产已删或该访问方式停用时不可点：只压暗，不隐藏，行还在原位 */
.recent-connect-btn:disabled {
  color: var(--text-3);
  cursor: not-allowed;
  opacity: 0.5;
}

.recent-delete-btn:is(:hover, :focus-visible) {
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 55%, var(--border));
  background: color-mix(in srgb, var(--danger) 12%, transparent);
}

@media (prefers-reduced-motion: reduce) {
  .recent-item,
  .recent-connect-btn,
  .recent-delete-btn {
    transition: none;
  }
}

.recent-connect-btn :deep(svg),
.recent-delete-btn :deep(svg) {
  width: 14px;
  height: 14px;
}

.recent-delete-btn .el-icon {
  font-size: calc(14px * var(--fs-scale));
  line-height: 1;
}

.recent-foot {
  padding: 8px 0 2px;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
  text-align: center;
  opacity: 0.75;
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
