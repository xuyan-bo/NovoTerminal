<template>
  <!--
    AI 会话列表：历史弹窗与工作台左侧栏共用的唯一实现。
    rows 由父组件计算（liveRow + 归档记录 + 搜索/排序/分组），这里只管渲染与交互，
    加载/重命名/删除都回抛给父组件——两个壳的行为由同一份方法驱动，后续功能只需改一处。
  -->
  <div v-loading="loading" class="ai-sess-list" :class="{ 'is-compact': compact }">
    <div v-if="!groups.length && !loading" class="hist-empty">{{ emptyText }}</div>
    <template v-for="group in groups" :key="group.key">
      <div class="hist-group" :class="{ 'is-pin': group.key === 'Pinned' }">
        <el-icon v-if="group.key === 'Pinned'" class="hist-group-pin"><Top /></el-icon>
        {{ group.label }}
      </div>
      <div
        v-for="s in group.items"
        :key="s.id"
        class="hist-row"
        :class="{ 'is-cur': !!s.isCur, 'is-edit': s.id === editingId, 'is-pinned': !!s.pinned }"
        :title="compact ? (s.title || $t('ai.untitled')) : ''"
        @click="compact && s.id !== editingId && $emit('load', s)"
        @contextmenu.prevent="compact && !s.isLive && $emit('menu', s, $event)"
      >
        <el-icon
          class="hist-ico"
          :class="{ 'is-running': s.running && !s.waiting, 'is-waiting': s.waiting, 'is-failed': !s.waiting && !s.running && s.failed }"
          :title="s.waiting ? $t('ai.waitingTip') : (s.running ? $t('ai.runningTip') : (!s.waiting && s.failed ? $t('ai.failedTip') : ''))"
        >
          <Loading v-if="s.running && !s.waiting" />
          <Bell v-else-if="s.waiting" />
          <CircleCloseFilled v-else-if="s.failed" />
          <Top v-else-if="s.pinned" class="hist-pin-solid" />
          <ChatLineRound v-else />
        </el-icon>
        <div class="hist-main">
          <div class="hist-line">
            <span v-if="s.id !== editingId" class="hist-name">{{ s.title || $t('ai.untitled') }}</span>
            <template v-if="!compact && s.isCur">
              <span class="hist-chip is-cur">{{ $t('ai.histCurrent') }}</span>
            </template>
            <template v-if="!compact && s.isLive">
              <span class="hist-chip is-open">{{ $t('ai.histUnarchived') }}</span>
            </template>
            <span v-if="s.id === editingId" class="hist-edit">
              <el-input
                ref="renameEl"
                v-model="editingTitleProxy"
                @keyup.enter="$emit('save-rename', s)"
                @keyup.esc="$emit('cancel-rename')"
              />
              <button type="button" class="hist-yes" :title="$t('ai.histRename')" @click="$emit('save-rename', s)">
                <el-icon><Check /></el-icon>
              </button>
              <button type="button" class="hist-no" :title="$t('msg.cancel')" @click="$emit('cancel-rename')">
                <el-icon><Close /></el-icon>
              </button>
            </span>
          </div>
          <div class="hist-meta">
            <span class="hist-time">{{ fmtTime(s.updatedAt) }}</span>
            <span v-if="!compact">{{ $t('ai.histMsgs', { n: s.messages }) }}</span>
            <span v-if="!compact && s.steps">{{ $t('ai.histSteps', { n: s.steps }) }}</span>
            <span v-if="!compact" class="hist-preview">{{ s.preview }}</span>
          </div>
        </div>
        <!-- 侧栏窄幅：时间收到行尾，与标题同一行 -->
        <span v-if="compact && s.id !== editingId" class="hist-right">{{ fmtTime(s.updatedAt) }}</span>
        <span v-if="s.unread && !s.isLive && !s.running" class="hist-unread" :title="$t('ai.unreadTip')"></span>
        <div v-if="!compact" class="hist-acts">
          <el-button type="primary" plain @click="$emit('load', s)">
            {{ s.isCur ? $t('ai.histBack') : $t('ai.histLoad') }}
          </el-button>
          <el-button icon="EditPen" :title="$t('ai.histRename')" @click="$emit('rename', s)" />
          <el-popconfirm
            v-if="!s.isLive"
            placement="top-end"
            :title="$t('ai.histDeleteWarn', { name: s.title || $t('ai.untitled') })"
            :confirm-button-text="$t('ai.histDelete')"
            :cancel-button-text="$t('msg.cancel')"
            @confirm="$emit('delete', s)"
          >
            <template #reference>
              <el-button icon="Delete" class="hist-del" :title="$t('ai.histDelete')" />
            </template>
          </el-popconfirm>
        </div>
        <!-- 侧栏窄幅：动作收进右键菜单（父组件渲染），行点击即加载 -->
      </div>
    </template>
  </div>
</template>

<script>
import { pad2 } from '@/src/lib/ai/aiSession';

export default {
  name: 'AiSessionList',
  props: {
    /** 分好组的会话行（父组件的 historyGroups）；「当前会话」由行上的 isCur 标记，不在子组件里推导 */
    groups: { type: Array, default: () => [] },
    loading: { type: Boolean, default: false },
    editingId: { type: String, default: '' },
    editingTitle: { type: String, default: '' },
    /** 空态文案由父组件给（区分「没有会话」和「搜索无结果」） */
    emptyText: { type: String, default: '' },
    /** 侧栏窄幅模式：行可点击加载、动作收成小图标、隐藏摘要 */
    compact: { type: Boolean, default: false },
  },
  emits: ['load', 'rename', 'save-rename', 'cancel-rename', 'delete', 'update:editingTitle', 'menu'],
  computed: {
    editingTitleProxy: {
      get() { return this.editingTitle; },
      set(v) { this.$emit('update:editingTitle', v); },
    },
  },
  watch: {
    /** 重命名框出现后自动聚焦：refs 在子组件内，父组件不用再操心 */
    editingId(v) {
      if (!v) return;
      this.$nextTick(() => {
        const refs = this.$refs.renameEl;
        const el = Array.isArray(refs) ? refs[0] : refs;
        if (el) el.focus();
      });
    },
  },
  methods: {
    dayKey(ts) {
      const a = new Date(ts);
      const b = new Date();
      const da = new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime();
      const db = new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime();
      const diff = Math.round((db - da) / 86400000);
      return diff <= 0 ? 'Today' : diff === 1 ? 'Yesterday' : 'Earlier';
    },
    fmtTime(ts) {
      const d = new Date(ts);
      const hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      return this.dayKey(ts) === 'Earlier'
        ? pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + hm
        : hm;
    },
  },
};
</script>

<style scoped>
/* 行级样式从历史弹窗搬进来：弹窗与侧栏共用同一套视觉 */
.hist-empty { padding: 44px 0; text-align: center; font-size: calc(12px * var(--fs-scale)); color: var(--text-3); }
/* 分组标签走系统小字，只做位置提示，不做装饰；置顶组带主色图钉 */
.hist-group { padding: 13px 8px 5px; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); }
.hist-group.is-pin { display: flex; align-items: center; gap: 4px; color: var(--accent); }
.hist-group-pin { font-size: calc(11px * var(--fs-scale)); }
/* 会话行去框：常态透明，悬停浅底，选中用左 2px 主色脊线 */
.hist-row {
  display: flex; align-items: center; gap: 10px; padding: 7px 8px;
  border: none; border-radius: var(--r-ctl); margin-bottom: 2px;
  background: transparent; cursor: pointer;
  transition: background var(--dur-1) var(--ease);
}
.hist-row:hover { background: var(--bg-hover); }
/* 置顶行常驻极淡主色底 + 主色实心图钉；选中态在下面覆盖，两者叠加时以选中为准 */
.hist-row.is-pinned { background: color-mix(in srgb, var(--accent) 7%, transparent); }
.hist-row.is-pinned .hist-ico { color: var(--accent); }
.hist-pin-solid { fill: var(--accent); stroke: var(--accent); }
.hist-row.is-cur { background: var(--accent-soft); box-shadow: inset 2px 0 0 var(--accent); }
.hist-ico {
  width: 24px; height: 24px; flex: none; border-radius: var(--r-ctl); background: transparent; color: var(--text-3);
  display: flex; align-items: center; justify-content: center; font-size: calc(12px * var(--fs-scale));
}
.hist-row.is-cur .hist-ico:not(.is-waiting):not(.is-failed) { color: var(--accent); }
/* 运行中：图标本身转圈，配色跟随主色；选中行不再刷主色底，图标保持主色 */
.hist-ico.is-running { color: var(--accent); }
.hist-ico.is-running svg { animation: hist-spin 0.9s linear infinite; }
/* 等用户回话：提醒色 + 铃铛，不转圈；上一轮失败：异常色，一眼能区分「在跑/等你/挂了」 */
.hist-ico.is-waiting { color: var(--warning); }
.hist-ico.is-failed { color: var(--danger); }
.hist-main { flex: 1; min-width: 0; }
.hist-line { display: flex; align-items: center; gap: 7px; }
.hist-name { font-size: calc(13px * var(--fs-scale)); color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hist-chip { font-size: calc(11px * var(--fs-scale)); padding: 1px 6px; border-radius: var(--r-pill); background: var(--bg-hover); color: var(--text-2); flex: none; }
.hist-chip.is-cur { background: var(--accent); color: var(--on-solid); }
.hist-chip.is-open { background: color-mix(in srgb, var(--warning) 16%, transparent); color: var(--warning); }
.hist-unread { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--accent); }
@keyframes hist-spin { to { transform: rotate(360deg); } }
.hist-edit { flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px; }
.hist-yes,
.hist-no {
  flex: none; width: 24px; height: 24px; display: flex; align-items: center; justify-content: center;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent); border-radius: var(--r-ctl); background: var(--bg-panel); color: var(--text-2); cursor: pointer;
}
.hist-yes:hover { background: var(--accent); border-color: var(--accent); color: var(--on-solid); }
.hist-no:hover { background: var(--bg-hover); border-color: var(--text-3); color: var(--danger); }
.hist-meta { display: flex; align-items: center; gap: 8px; margin-top: 3px; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); }
.hist-time, .hist-right { font-variant-numeric: tabular-nums; }
.hist-preview { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hist-acts { flex: none; display: flex; align-items: center; gap: 6px; opacity: 0; transition: opacity 0.12s ease; }
.hist-row:hover .hist-acts,
.hist-row.is-edit .hist-acts { opacity: 1; }
.hist-acts .el-button + .el-button { margin-left: 0; }
.hist-del:hover { color: var(--danger); border-color: var(--danger); }
/* 侧栏窄幅专用：行收成单行 30px，标题靠左、时间靠右，摘要与状态图标降为最小标记。
   .hist-line 必须放开 min-width，否则它作为弹性项按内容撑开，标题会压到时间上 */
.is-compact .hist-group { padding: 10px 8px 4px; }
.is-compact .hist-row { height: 30px; padding: 0 8px; gap: 8px; margin-bottom: 1px; }
.is-compact .hist-line { min-width: 0; }
.is-compact .hist-meta { display: none; }
.is-compact .hist-ico {
  width: 14px; height: 14px;
  font-size: calc(12px * var(--fs-scale));
  justify-content: flex-start;
}
.is-compact .hist-name { font-size: calc(12.5px * var(--fs-scale)); color: var(--text-2); }
.is-compact .hist-row.is-cur .hist-name { color: var(--text); }
.is-compact .hist-right { flex: none; font-size: calc(10.5px * var(--fs-scale)); color: var(--text-3); }
.is-compact .hist-empty { padding: 28px 0; }
</style>
