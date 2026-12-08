<template>
  <div
    class="hd-scroll"
    @contextmenu.prevent
    @mousedown="onPressStart"
    @mouseup="cancelPress"
    @mouseleave="cancelPress"
  >
    <div v-if="editing" class="dash-toolbar">
      <span class="sp"></span>
      <el-button size="small" type="primary" :icon="Check" @click="editing = false">{{ $t('home.dash.editDone') }}</el-button>
      <el-button size="small" :icon="Plus" @click="drawer = true">{{ $t('home.dash.add') }}</el-button>
    </div>

    <div class="hd-grid" :class="{ editing }">
      <section
        v-for="(w, i) in dashboard.layout"
        :key="w.id"
        class="hd-card"
        :style="{
          '--span': w.span,
          '--min-h': (w.height || WIDGETS[w.id].h[0]) + 'px',
          '--max-h': (w.height || WIDGETS[w.id].h[1]) + 'px',
        }"
        :draggable="editing"
        @dragstart="onDragStart($event, i)"
        @dragover="onDragOver($event, i)"
        @drop="onDrop($event, i)"
        @dragend="onDragEnd"
      >
        <div class="card-head">
          <el-icon v-if="editing" class="grip"><Rank /></el-icon>
          <h3>
            {{ $t(WIDGETS[w.id].titleKey) }}
            <span v-if="WIDGETS[w.id].ssh" class="tag">SSH</span>
          </h3>
          <span class="sp"></span>
          <el-tooltip v-if="WIDGETS[w.id].ssh" :content="$t('home.w.configure')" placement="top">
            <button type="button" class="hd-gear" @click="openCfg(w.id)">
              <el-icon><Setting /></el-icon>
            </button>
          </el-tooltip>
          <button v-if="editing" type="button" class="del-btn" :title="$t('home.dash.remove')" @click="removeWidget(i)">
            <el-icon><Close /></el-icon>
          </button>
        </div>
        <div class="card-body"><component :is="WIDGETS[w.id].comp" /></div>
        <div v-if="editing" class="resize-handle" :title="$t('home.dash.resize')" @mousedown="onResizeStart($event, i)">
          <el-icon><BottomRight /></el-icon>
        </div>
      </section>
      <div v-if="!dashboard.layout.length" class="w-empty">{{ $t('home.dash.empty') }}</div>
    </div>

    <div v-if="pressing" class="press-ring" :style="{ left: pressPos.x + 'px', top: pressPos.y + 'px' }">
      <svg viewBox="0 0 80 80">
        <circle class="pr-bg" cx="40" cy="40" :r="RING_R" />
        <circle
          class="pr-fg"
          cx="40"
          cy="40"
          :r="RING_R"
          :stroke-dasharray="RING_CIRCUM"
          :stroke-dashoffset="RING_CIRCUM * (1 - pressProgress)"
        />
      </svg>
    </div>

    <el-drawer v-model="drawer" :title="$t('home.dash.add')" size="340px" append-to-body>
      <template v-for="group in catalogGroups" :key="group.key">
        <div class="cat-group">{{ $t(group.key) }}</div>
        <div
          v-for="def in group.items"
          :key="def.id"
          class="cat-item"
          :class="{ placed: placedIds.includes(def.id) }"
          @click="addWidget(def.id)"
        >
          <div class="cat-main">
            <div class="cat-name">
              {{ $t(def.titleKey) }}
              <span v-if="def.ssh" class="cat-badge">{{ $t('home.dash.needSsh') }}</span>
            </div>
            <div class="cat-desc">{{ $t(def.descKey) }}</div>
          </div>
          <el-icon class="cat-add"><Plus /></el-icon>
        </div>
      </template>
    </el-drawer>

    <HomeAssetPickerDialog
      v-model:visible="cfgVisible"
      :title="cfgTitle"
      :selected="cfgSelected"
      :show-interval="cfgWidget === 'monitor'"
      :interval-sec="dashboard.monitorIntervalSec"
      @save="onCfgSave"
    />
  </div>
</template>

<script>
import { defineAsyncComponent } from 'vue';
import { Check, Plus, Setting, Close, Rank, BottomRight } from '@element-plus/icons-vue';
import { dashboard, saveDashboard } from '../../store';
import HomeAssetPickerDialog from '../home/HomeAssetPickerDialog.vue';

const LONG_PRESS_MS = 2000;
const RING_R = 34;
const RING_CIRCUM = 2 * Math.PI * RING_R;

/** id 与 store.js 的 DASH_WIDGET_IDS 对应；h 为 [最小高度, 最大高度]（px） */
const WIDGETS = {
  monitor: {
    titleKey: 'home.w.monitor',
    descKey: 'home.w.monitorDesc',
    group: 'home.w.gMonitor',
    span: 100,
    ssh: true,
    h: [240, 640],
    comp: defineAsyncComponent(() => import('../home/HomeMonitorWidget.vue')),
  },
  assets: {
    titleKey: 'home.w.assetsTitle',
    descKey: 'home.w.assetsDesc',
    group: 'home.w.gBase',
    span: 33,
    h: [280, 440],
    comp: defineAsyncComponent(() => import('../home/HomeAssetsWidget.vue')),
  },
  recent: {
    titleKey: 'home.recent',
    descKey: 'home.w.recentDesc',
    group: 'home.w.gBase',
    span: 33,
    h: [280, 440],
    comp: defineAsyncComponent(() => import('../home/HomeRecentWidget.vue')),
  },
  localinfo: {
    titleKey: 'home.w.local',
    descKey: 'home.w.localDesc',
    group: 'home.w.gMonitor',
    span: 34,
    h: [320, 520],
    comp: defineAsyncComponent(() => import('../home/HomeLocalInfoWidget.vue')),
  },
  aiSummary: {
    titleKey: 'home.w.ai',
    descKey: 'home.w.aiDesc',
    group: 'home.w.gAi',
    span: 50,
    h: [280, 460],
    comp: defineAsyncComponent(() => import('../home/HomeAiSummaryWidget.vue')),
  },
  audit: {
    titleKey: 'home.w.audit',
    descKey: 'home.w.auditDesc',
    group: 'home.w.gLog',
    span: 50,
    h: [280, 460],
    comp: defineAsyncComponent(() => import('../home/HomeAuditWidget.vue')),
  },
  logSearch: {
    titleKey: 'home.w.search',
    descKey: 'home.w.searchDesc',
    group: 'home.w.gLog',
    span: 100,
    h: [260, 420],
    comp: defineAsyncComponent(() => import('../home/HomeLogSearchWidget.vue')),
  },
};

const GROUP_ORDER = ['home.w.gBase', 'home.w.gMonitor', 'home.w.gAi', 'home.w.gLog'];

export default {
  name: 'HomeView',
  components: { HomeAssetPickerDialog },
  data() {
    return {
      WIDGETS,
      RING_R,
      RING_CIRCUM,
      editing: false,
      drawer: false,
      cfgVisible: false,
      cfgWidget: '',
      dragIndex: -1,
      pressing: false,
      pressProgress: 0,
      pressPos: { x: 0, y: 0 },
    };
  },
  computed: {
    dashboard() {
      return dashboard;
    },
    placedIds() {
      return dashboard.layout.map((w) => w.id);
    },
    catalogGroups() {
      return GROUP_ORDER.map((key) => ({
        key,
        items: Object.entries(WIDGETS)
          .filter(([, def]) => def.group === key)
          .map(([id, def]) => ({ id, ...def })),
      })).filter((g) => g.items.length);
    },
    cfgTitle() {
      const def = WIDGETS[this.cfgWidget];
      return def ? this.$t('home.w.pickTitle', { name: this.$t(def.titleKey) }) : '';
    },
    cfgSelected() {
      return (dashboard.cfg && dashboard.cfg[this.cfgWidget]) || [];
    },
  },
  created() {
    this.Check = Check;
    this.Plus = Plus;
  },
  beforeUnmount() {
    this.cancelPress();
    if (this._resizing) {
      document.removeEventListener('mousemove', this.onResizeMove);
      document.removeEventListener('mouseup', this.onResizeEnd);
      this._resizing = null;
    }
  },
  methods: {
    onPressStart(event) {
      if (event.button !== 2 || this.editing || this.pressing) return;
      this.pressPos = { x: event.clientX, y: event.clientY };
      this.pressing = true;
      this.pressProgress = 0;
      this._pressSince = performance.now();
      const tick = () => {
        if (!this.pressing) return;
        this.pressProgress = Math.min(1, (performance.now() - this._pressSince) / LONG_PRESS_MS);
        this._pressRaf = requestAnimationFrame(tick);
      };
      this._pressRaf = requestAnimationFrame(tick);
      // 定时器负责触发，rAF 只画进度，避免掉帧把触发时间拖长
      this._pressTimer = setTimeout(this.enterEditing, LONG_PRESS_MS);
    },
    cancelPress() {
      this.pressing = false;
      this.pressProgress = 0;
      if (this._pressRaf) cancelAnimationFrame(this._pressRaf);
      this._pressRaf = null;
      if (this._pressTimer) clearTimeout(this._pressTimer);
      this._pressTimer = null;
    },
    enterEditing() {
      this.cancelPress();
      this.editing = true;
    },
    onResizeStart(event, index) {
      event.preventDefault();
      event.stopPropagation();
      const card = event.currentTarget.closest('.hd-card');
      const grid = card && card.parentElement;
      if (!card || !grid) return;
      const item = dashboard.layout[index];
      this._resizing = {
        index,
        startX: event.clientX,
        startY: event.clientY,
        startSpan: item.span,
        startHeight: card.getBoundingClientRect().height,
        // 以拖动开始时的首页网格宽度为基准，不是屏幕宽度
        gridWidth: grid.clientWidth,
        minH: WIDGETS[item.id].h[0],
        maxH: WIDGETS[item.id].h[1],
      };
      document.addEventListener('mousemove', this.onResizeMove);
      document.addEventListener('mouseup', this.onResizeEnd);
    },
    onResizeMove(event) {
      const r = this._resizing;
      if (!r) return;
      if (r.gridWidth) {
        const span = Math.round(r.startSpan + ((event.clientX - r.startX) / r.gridWidth) * 100);
        dashboard.layout[r.index].span = Math.max(15, Math.min(100, span));
      }
      const height = Math.round(r.startHeight + (event.clientY - r.startY));
      dashboard.layout[r.index].height = Math.max(r.minH, Math.min(r.maxH, height));
    },
    onResizeEnd() {
      if (!this._resizing) return;
      this._resizing = null;
      document.removeEventListener('mousemove', this.onResizeMove);
      document.removeEventListener('mouseup', this.onResizeEnd);
      this.persist();
    },
    removeWidget(index) {
      const [removed] = dashboard.layout.splice(index, 1);
      if (removed && WIDGETS[removed.id] && WIDGETS[removed.id].ssh && dashboard.cfg[removed.id]) {
        dashboard.cfg[removed.id] = [];
      }
      this.persist();
    },
    addWidget(id) {
      if (this.placedIds.includes(id)) return;
      dashboard.layout.push({ id, span: WIDGETS[id].span });
      this.persist();
      if (WIDGETS[id].ssh && !(dashboard.cfg[id] || []).length) {
        this.drawer = false;
        this.openCfg(id);
      }
    },
    openCfg(widgetId) {
      this.cfgWidget = widgetId;
      this.cfgVisible = true;
    },
    async onCfgSave({ ids, intervalSec }) {
      if (!dashboard.cfg[this.cfgWidget]) return;
      dashboard.cfg[this.cfgWidget] = ids;
      if (intervalSec) dashboard.monitorIntervalSec = intervalSec;
      await this.persist();
    },
    async persist() {
      try {
        await saveDashboard();
      } catch (e) {
        this.$message.error(e.message);
      }
    },
    onDragStart(event, index) {
      if (this._resizing) {
        event.preventDefault();
        return;
      }
      this.dragIndex = index;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', String(index));
    },
    onDragOver(event, index) {
      event.preventDefault();
      if (this.dragIndex < 0 || this.dragIndex === index) return;
      const card = event.currentTarget;
      const before = event.clientY < card.getBoundingClientRect().top + card.offsetHeight / 2;
      const from = this.dragIndex;
      const [moved] = dashboard.layout.splice(from, 1);
      let to = index > from ? index - 1 : index;
      if (!before) to += 1;
      dashboard.layout.splice(to, 0, moved);
      this.dragIndex = to;
    },
    onDrop(event) {
      event.preventDefault();
    },
    onDragEnd() {
      if (this.dragIndex < 0) return;
      this.dragIndex = -1;
      this.persist();
    },
  },
};
</script>

<style scoped>
.hd-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 20px 24px;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.dash-toolbar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}

.dash-toolbar .sp {
  flex: 1;
}

.hd-grid {
  flex: 0 0 auto;
  display: grid;
  grid-template-columns: repeat(100, minmax(0, 1fr));
  /* 100 列不能用 gap：99 条 14px 间隙会把列宽挤成负数，间距改由卡片 margin 提供 */
  gap: 0;
  margin: -7px;
  align-items: stretch;
}

.hd-card {
  position: relative;
  grid-column: span var(--span, 50);
  margin: 7px;
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 10px;
  min-width: 0;
  min-height: var(--min-h, 240px);
  max-height: var(--max-h, 460px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  transition: box-shadow 0.15s;
}

.hd-card:hover {
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.18);
}

:global(html.theme-light) .hd-card:hover {
  box-shadow: 0 2px 10px rgba(31, 41, 55, 0.1);
}

.hd-grid.editing .hd-card {
  border-style: dashed;
  border-color: var(--accent);
}

.hd-grid.editing .card-head {
  cursor: grab;
}

.hd-grid.editing .card-head:active {
  cursor: grabbing;
}

.card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px 8px;
  border-bottom: 1px solid var(--bg-elevated);
  flex: 0 0 auto;
}

.card-head h3 {
  font-size: 12px;
  color: var(--text);
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
}

.card-head h3 .tag {
  font-size: 10px;
  padding: 1px 7px;
  border-radius: 8px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  color: var(--text-3);
  font-weight: 400;
}

.card-head .sp {
  flex: 1;
}

.hd-gear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-panel);
  color: var(--text-3);
  cursor: pointer;
  flex-shrink: 0;
  transition: color 0.15s, border-color 0.15s;
}

.hd-gear:hover {
  color: var(--accent);
  border-color: var(--accent);
}

.del-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-panel);
  color: var(--text-3);
  cursor: pointer;
}

.del-btn:hover {
  color: var(--danger);
  border-color: var(--danger);
}

.grip {
  color: var(--text-3);
  flex-shrink: 0;
}

.resize-handle {
  position: absolute;
  right: 3px;
  bottom: 3px;
  width: 20px;
  height: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-3);
  cursor: nwse-resize;
  z-index: 2;
}

.resize-handle:hover {
  color: var(--accent);
}

.card-body {
  padding: 12px 14px 14px;
  flex: 1;
  min-height: 0;
  overflow: auto;
}

.w-empty {
  grid-column: 1 / -1;
  margin: 7px;
  padding: 22px 0;
  text-align: center;
  color: var(--text-3);
  font-size: 12px;
}

.press-ring {
  position: fixed;
  width: 80px;
  height: 80px;
  z-index: 3000;
  pointer-events: none;
  transform: translate(-50%, -50%);
}

.press-ring svg {
  width: 100%;
  height: 100%;
  transform: rotate(-90deg);
}

.pr-bg {
  fill: none;
  stroke: var(--border);
  stroke-width: 5;
}

.pr-fg {
  fill: none;
  stroke: var(--accent);
  stroke-width: 5;
  stroke-linecap: round;
}

.cat-group {
  font-size: 11px;
  color: var(--text-3);
  font-weight: 600;
  margin: 14px 0 8px;
  letter-spacing: 0.5px;
}

.cat-item {
  display: flex;
  align-items: center;
  gap: 10px;
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 11px 13px;
  margin-bottom: 9px;
  cursor: pointer;
  transition: border-color 0.15s;
}

.cat-item:hover {
  border-color: var(--accent);
}

.cat-item.placed {
  opacity: 0.45;
  cursor: default;
}

.cat-main {
  flex: 1;
  min-width: 0;
}

.cat-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  display: flex;
  align-items: center;
  gap: 6px;
}

.cat-badge {
  font-size: 9.5px;
  color: var(--text-3);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 0 5px;
  font-weight: 400;
}

.cat-desc {
  font-size: 11px;
  color: var(--text-3);
}

.cat-add {
  color: var(--text-3);
  flex-shrink: 0;
}

.cat-item:hover .cat-add {
  color: var(--accent);
}
</style>
