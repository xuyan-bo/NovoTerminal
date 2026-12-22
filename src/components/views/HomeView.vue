<template>
  <div
    class="hd-scroll"
    @contextmenu.prevent
    @mousedown="onPressStart"
    @mouseup="cancelPress"
    @mouseleave="cancelPress"
  >
    <div v-if="editing" class="dash-toolbar">
      <el-icon class="tb-tip"><InfoFilled /></el-icon>
      <span class="dash-hint">{{ $t('home.dash.editHint') }}</span>
      <span class="sp"></span>
      <el-button class="tb-add" size="small" :icon="Plus" @click="drawer = true">{{ $t('home.dash.add') }}</el-button>
      <span class="tb-sep"></span>
      <el-button class="tb-cancel" size="small" :icon="Close" :disabled="saving" @click="cancelEdit">{{ $t('msg.cancel') }}</el-button>
      <el-button size="small" type="primary" :icon="Check" :loading="saving" @click="finishEdit">{{ $t('home.dash.editDone') }}</el-button>
    </div>

    <div ref="gridEl" class="hd-grid" :class="{ editing }" :style="gridStyle">
      <div v-if="drag" class="hd-ph" :style="phStyle"></div>
      <section
        v-for="w in layout"
        :key="w.id"
        class="hd-card"
        :class="{ 'is-held': drag && drag.id === w.id }"
        :style="cardStyle(w)"
      >
        <div class="card-head" @mousedown="onMoveDown($event, w)">
          <el-icon v-if="editing" class="grip"><Rank /></el-icon>
          <el-icon class="card-ico"><component :is="WIDGETS[w.id].icon" /></el-icon>
          <h3>{{ $t(WIDGETS[w.id].titleKey) }}</h3>
          <span class="sp"></span>
          <el-tooltip v-if="w.id === 'monitor'" :content="$t('home.w.refreshAll')" placement="top">
            <button
              type="button"
              class="hd-card-action"
              :aria-label="$t('home.w.refreshAll')"
              :disabled="!hasMonitorAssets"
              @click="$refs.monitorWidgets?.[0]?.applyConfig(true)"
            >
              <el-icon><Refresh /></el-icon>
            </button>
          </el-tooltip>
          <el-tooltip v-if="WIDGETS[w.id].ssh" :content="$t('home.w.configure')" placement="top">
            <button type="button" class="hd-card-action" @click="openCfg(w.id)">
              <el-icon><Setting /></el-icon>
            </button>
          </el-tooltip>
          <button v-if="editing" type="button" class="del-btn" :title="$t('home.dash.remove')" @click="removeWidget(w.id)">
            <el-icon><Close /></el-icon>
          </button>
        </div>
        <div class="card-body">
          <component :is="WIDGETS[w.id].comp" :ref="w.id === 'monitor' ? 'monitorWidgets' : undefined" v-bind="widgetAttrs(w)" />
        </div>
        <div v-if="editing" class="resize-handle" :title="$t('home.dash.resize')" @mousedown="onResizeDown($event, w)">
          <el-icon><BottomRight /></el-icon>
        </div>
      </section>
      <div v-if="!layout.length" class="w-empty">{{ $t('home.dash.empty') }}</div>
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

    <el-drawer v-model="drawer" size="340px" append-to-body>
      <template #header>
        <div class="dlg-head">
          <el-icon class="dlg-icon"><Plus /></el-icon>
          <span>{{ $t('home.dash.add') }}</span>
        </div>
      </template>
      <template v-for="group in catalogGroups" :key="group.key">
        <div class="cat-group">{{ $t(group.key) }}</div>
        <div
          v-for="def in group.items"
          :key="def.id"
          class="cat-item"
          :class="{ placed: placedIds.includes(def.id) }"
          @click="addWidget(def.id)"
        >
          <div class="cat-icon"><el-icon><component :is="def.icon" /></el-icon></div>
          <div class="cat-main">
            <div class="cat-name">{{ $t(def.titleKey) }}</div>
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
      :interval-sec="cfgSource.monitorIntervalSec"
      :carousel-sec="cfgSource.carouselSec"
      @save="onCfgSave"
    />
  </div>
</template>

<script>
import { defineAsyncComponent, markRaw } from 'vue';
import { Check, Plus, Setting, Close, Rank, BottomRight } from '@element-plus/icons-vue';
import { api, dashboard, monitoredAssets, saveDashboard } from '@/src/store';
import HomeAssetPickerDialog from '@/src/components/home/HomeAssetPickerDialog.vue';
import { DASH_WIDGETS, DASH_GROUP_ORDER } from '@/src/lib/dashWidgets.js';
import {
  DASH_COLS, appendItem, boardHeight, compact, metrics as gridMetrics, placeItem, rectOf,
} from '@/src/lib/dashGrid.js';

const LONG_PRESS_MS = 667;
const RING_R = 30;
const RING_CIRCUM = 2 * Math.PI * RING_R;

/** 组件实现与目录数据分开：尺寸、默认值、i18n 键都在 lib/dashWidgets.js，新增组件两边各补一处 */
const WIDGET_COMPONENTS = {
  monitor: defineAsyncComponent(() => import('@/src/components/home/HomeMonitorWidget.vue')),
  assets: defineAsyncComponent(() => import('@/src/components/home/HomeAssetsWidget.vue')),
  recent: defineAsyncComponent(() => import('@/src/components/home/HomeRecentWidget.vue')),
  localinfo: defineAsyncComponent(() => import('@/src/components/home/HomeLocalInfoWidget.vue')),
  aiSummary: defineAsyncComponent(() => import('@/src/components/home/HomeAiUsageWidget.vue')),
  audit: defineAsyncComponent(() => import('@/src/components/home/HomeAuditWidget.vue')),
};

// 无原型的对象：备份还原进来的布局 id 可能是 constructor 之类，取 WIDGETS[id] 不该拿到 Object 本身
const WIDGETS = Object.assign(Object.create(null), Object.fromEntries(
  Object.entries(DASH_WIDGETS).map(([id, def]) => [id, { ...def, comp: markRaw(WIDGET_COMPONENTS[id]) }])
));

export default {
  name: 'HomeView',
  props: {
    /** 区域级可见性（与 v-show 同源的 node.active）：首页被会话页签盖住时各组件暂停后台工作 */
    shown: { type: Boolean, default: true },
  },
  components: { HomeAssetPickerDialog },
  data() {
    return {
      WIDGETS,
      RING_R,
      RING_CIRCUM,
      editing: false,
      saving: false,
      /** 编辑期的布局草稿：「完成」才写回 dashboard 并落盘，「取消」直接丢弃 */
      draft: null,
      draftConfig: null,
      drag: null,
      resize: null,
      gridWidth: 1200,
      drawer: false,
      cfgVisible: false,
      cfgWidget: '',
      pressing: false,
      pressProgress: 0,
      pressPos: { x: 0, y: 0 },
    };
  },
  computed: {
    hasMonitorAssets() {
      return monitoredAssets().length > 0;
    },
    /** 渲染源：编辑期看草稿，平时看已保存布局 */
    layout() {
      return this.draft || dashboard.layout;
    },
    metrics() {
      return gridMetrics(this.gridWidth);
    },
    boardH() {
      return boardHeight(this.layout, this.metrics);
    },
    gridStyle() {
      return this.layout.length ? { height: this.boardH + 'px' } : null;
    },
    phStyle() {
      if (!this.drag) return null;
      const box = rectOf(this.drag, this.metrics);
      return { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` };
    },
    placedIds() {
      return this.layout.map((w) => w.id);
    },
    catalogGroups() {
      return DASH_GROUP_ORDER.map((key) => ({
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
    cfgSource() {
      return this.draftConfig || dashboard;
    },
    cfgSelected() {
      return this.cfgSource.cfg[this.cfgWidget] || [];
    },
  },
  created() {
    // 模板里的按钮图标走实例属性（组件标签用全局注册的图标，图标对象要显式挂上）
    this.Check = Check;
    this.Plus = Plus;
    this.Close = Close;
  },
  mounted() {
    this.measureGrid();
    if (window.ResizeObserver) {
      this._ro = new ResizeObserver(() => this.measureGrid());
      this._ro.observe(this.$refs.gridEl);
    }
  },
  beforeUnmount() {
    this.cancelPress();
    this.stopDrag();
    this.stopResize();
    if (this._ro) {
      try {
        this._ro.disconnect();
      } catch (_) {}
      this._ro = null;
    }
  },
  methods: {
    /** 只有带后台任务的组件才收 visible，纯 computed 卡片不落多余 DOM 属性 */
    widgetAttrs(item) {
      return WIDGETS[item.id].pausable ? { visible: this.shown } : {};
    },
    measureGrid() {
      const el = this.$refs.gridEl;
      if (el && el.clientWidth) this.gridWidth = el.clientWidth;
    },
    cardStyle(item) {
      const box = rectOf(item, this.metrics);
      // 正在拖的这张跟随指针走像素，其余卡片靠 CSS 过渡平滑让位
      if (this.drag && this.drag.id === item.id) {
        return {
          left: `${this.drag.px}px`,
          top: `${this.drag.py}px`,
          width: `${box.width}px`,
          height: `${box.height}px`,
          transition: 'none',
          zIndex: 20,
        };
      }
      return {
        left: `${box.left}px`,
        top: `${box.top}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
        // 缩放中的这张不做补间，否则尺寸会滞后于指针
        transition: this.resize && this.resize.id === item.id ? 'none' : undefined,
      };
    },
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
      if (this.saving) return;
      this.draft = dashboard.layout.map((w) => ({ ...w }));
      this.editing = true;
    },
    /** 编辑期改动只落在草稿里：完成才写回并落盘，取消直接丢掉草稿 */
    applyLayout(next) {
      if (this.saving) return;
      if (this.editing) this.draft = next;
      else dashboard.layout = next;
    },
    async finishEdit() {
      if (!this.editing || this.saving) return;
      const layout = (this.draft || dashboard.layout).map(({ id, x, y, w, h }) => ({ id, x, y, w, h }));
      if (await this.persist({ ...dashboard, ...this.draftConfig, layout })) this.cancelEdit();
    },
    cancelEdit() {
      if (this.saving) return;
      this.draft = null;
      this.draftConfig = null;
      this.editing = false;
    },
    onMoveDown(event, item) {
      if (!this.editing || event.button !== 0) return;
      // 标题栏里的齿轮/删除是按钮，点它们不该起拖
      if (event.target.closest('button')) return;
      const grid = this.$refs.gridEl;
      if (!grid) return;
      event.preventDefault();
      const box = rectOf(item, this.metrics);
      const g = grid.getBoundingClientRect();
      this.drag = {
        id: item.id,
        x: item.x,
        y: item.y,
        // 指针算出来的原始落点；压缩后可能被顶回更靠上的位置，占位框以压缩后的为准
        tx: item.x,
        ty: item.y,
        w: item.w,
        h: item.h,
        px: box.left,
        py: box.top,
        grabX: event.clientX - g.left - box.left,
        grabY: event.clientY - g.top - box.top,
      };
      document.addEventListener('mousemove', this.onMoveMove);
      document.addEventListener('mouseup', this.stopDrag);
    },
    onMoveMove(event) {
      const d = this.drag;
      const grid = this.$refs.gridEl;
      if (!d || !grid) return;
      const m = this.metrics;
      const g = grid.getBoundingClientRect();
      const box = rectOf(d, m);
      // 卡片跟手：像素位置夹在容器内，落点再由它换算成格子
      d.px = Math.min(Math.max(0, g.width - box.width), Math.max(0, event.clientX - g.left - d.grabX));
      d.py = Math.max(0, event.clientY - g.top - d.grabY);
      const x = Math.min(DASH_COLS - d.w, Math.max(0, Math.round(d.px / m.colStep)));
      const y = Math.max(0, Math.round(d.py / m.rowStep));
      if (x !== d.tx || y !== d.ty) {
        // 方向取指针这一格的位移：卡片实际落点可能被别的卡片顶开，用落点判方向会来回抖
        const dir = { x: Math.sign(x - d.tx), y: Math.sign(y - d.ty) };
        d.tx = x;
        d.ty = y;
        const next = placeItem(this.layout, d.id, { x, y }, { dir });
        const hit = next.find((it) => it.id === d.id);
        // 压缩会把落点往上顶：占位框跟着最终位置，别和卡片实际落点错开一格
        if (hit) {
          d.x = hit.x;
          d.y = hit.y;
        }
        if (next !== this.layout) this.applyLayout(next);
      }
      this.autoScroll(event);
    },
    stopDrag() {
      document.removeEventListener('mousemove', this.onMoveMove);
      document.removeEventListener('mouseup', this.stopDrag);
      this.drag = null;
    },
    onResizeDown(event, item) {
      if (!this.editing) return;
      event.preventDefault();
      event.stopPropagation();
      this.resize = { id: item.id, startX: event.clientX, startY: event.clientY, w: item.w, h: item.h };
      document.addEventListener('mousemove', this.onResizeMove);
      document.addEventListener('mouseup', this.stopResize);
    },
    onResizeMove(event) {
      const r = this.resize;
      if (!r) return;
      const m = this.metrics;
      const w = r.w + Math.round((event.clientX - r.startX) / m.colStep);
      const h = r.h + Math.round((event.clientY - r.startY) / m.rowStep);
      const before = this.layout.find((it) => it.id === r.id);
      const next = placeItem(this.layout, r.id, { w, h });
      const after = next.find((it) => it.id === r.id);
      // 夹紧后没变就不刷新，避免原地反复重建数组
      if (before && after && before.w === after.w && before.h === after.h && before.x === after.x) return;
      this.applyLayout(next);
      this.autoScroll(event);
    },
    stopResize() {
      document.removeEventListener('mousemove', this.onResizeMove);
      document.removeEventListener('mouseup', this.stopResize);
      this.resize = null;
    },
    /** 拖到上下边缘时滚一屏，卡片很高时也能移到看不见的位置 */
    autoScroll(event) {
      const scroller = this.$el;
      if (!scroller || !scroller.getBoundingClientRect) return;
      const box = scroller.getBoundingClientRect();
      if (event.clientY < box.top + 36) scroller.scrollTop -= 18;
      else if (event.clientY > box.bottom - 36) scroller.scrollTop += 18;
    },
    removeWidget(id) {
      this.applyLayout(compact(this.layout.filter((w) => w.id !== id)));
    },
    addWidget(id) {
      if (this.placedIds.includes(id)) return;
      this.applyLayout(appendItem(this.layout, id));
      if (WIDGETS[id].ssh && !(this.cfgSource.cfg[id] || []).length) {
        this.drawer = false;
        this.openCfg(id);
      }
      this.$nextTick(() => {
        if (this.$el) this.$el.scrollTop = this.$el.scrollHeight;
      });
    },
    openCfg(widgetId) {
      this.cfgWidget = widgetId;
      this.cfgVisible = true;
    },
    async onCfgSave({ ids, intervalSec, carouselSec }) {
      if (this.saving || !this.cfgSource.cfg[this.cfgWidget]) return;
      const { cfg, monitorIntervalSec, carouselSec: currentCarouselSec } = this.cfgSource;
      const config = {
        cfg: { ...cfg, [this.cfgWidget]: ids },
        monitorIntervalSec: intervalSec || monitorIntervalSec,
        carouselSec: carouselSec || currentCarouselSec,
      };
      if (this.editing) this.draftConfig = config;
      else await this.persist({ ...config, layout: dashboard.layout });
    },
    async persist(config) {
      this.saving = true;
      try {
        await saveDashboard(config);
        Object.assign(dashboard, config);
        return true;
      } catch (e) {
        this.$message.error(e.message);
        api.logWrite?.({ level: 'error', source: 'home', message: 'dashboard save failed', meta: { code: e.code, message: e.message } }).catch(() => {});
        return false;
      } finally {
        this.saving = false;
      }
    },
  },
};
</script>

<style scoped>
.hd-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 24px 28px;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

/* 编辑态工具条：说明在左，操作在右（加组件 ｜ 取消 · 完成）；跟着内容走，不吸附到窗口顶上 */
.dash-toolbar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 12px;
  padding: 6px 10px 6px 12px;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-panel);
  background: var(--bg-panel);
  box-shadow: var(--shadow-1);
}

.dash-toolbar .sp {
  flex: 1;
  min-width: 0;
}

.tb-tip {
  flex-shrink: 0;
  font-size: calc(13px * var(--fs-scale));
  color: var(--text-3);
}

.dash-hint {
  min-width: 0;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 竖分隔：把「加组件」和「取消/完成」分成两组，避免三个按钮平铺没有主次 */
.tb-sep {
  flex-shrink: 0;
  width: 1px;
  height: 16px;
  margin: 0 2px;
  background: var(--border);
}

/* 次要动作用描边按钮：两个都描边，只有「完成」是实心，视线落点唯一 */
.dash-toolbar .tb-add,
.dash-toolbar .tb-cancel {
  flex-shrink: 0;
  border-color: var(--border);
  background: transparent;
  color: var(--text-2);
}

.dash-toolbar .tb-add {
  color: var(--text);
}

.dash-toolbar .tb-add:hover,
.dash-toolbar .tb-cancel:hover {
  border-color: var(--accent);
  color: var(--accent);
  background: var(--accent-soft);
}

.dash-toolbar .el-button + .el-button {
  margin-left: 0;
}

/* 网格是绝对定位的容器：卡片位置由 left/top 决定，高度跟随最后一行 */
.hd-grid {
  position: relative;
  flex: 0 0 auto;
  transition: height 0.18s cubic-bezier(0.22, 0.61, 0.36, 1);
}

.hd-card {
  position: absolute;
  background: var(--bg-panel);
  border: none;
  border-radius: var(--r-panel);
  box-shadow: inset 0 0 0 1px var(--border);
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  transition: box-shadow var(--dur-2) var(--ease);
}

.hd-card:focus-within {
  box-shadow: inset 0 0 0 1px var(--border-strong);
}

/* 编辑态才给位置做过渡：非编辑时窗口缩放不该让卡片追着跑 */
.hd-grid.editing .hd-card {
  outline: 1px dashed var(--accent);
  outline-offset: -1px;
  transition: left 0.16s cubic-bezier(0.22, 0.61, 0.36, 1), top 0.16s cubic-bezier(0.22, 0.61, 0.36, 1),
    width 0.16s cubic-bezier(0.22, 0.61, 0.36, 1), height 0.16s cubic-bezier(0.22, 0.61, 0.36, 1),
    box-shadow var(--dur-2) var(--ease);
}

.hd-card.is-held {
  box-shadow: var(--shadow-3), inset 0 0 0 1px var(--accent);
}

/* 落点占位：拖动时卡片跟手，真正的位置由这块虚线框表示 */
.hd-ph {
  position: absolute;
  z-index: 1;
  border: 1px dashed var(--accent);
  border-radius: var(--r-panel);
  background: var(--accent-soft);
  pointer-events: none;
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
  height: 44px;
  padding: 0 16px;
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--bg-elevated) 42%, transparent);
  flex: 0 0 auto;
}

.card-head h3 {
  font-size: calc(13px * var(--fs-scale));
  color: var(--text);
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  min-width: 0;
}

.card-head .sp {
  flex: 1;
}

.hd-card-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  border-radius: var(--r-ctl);
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
  flex-shrink: 0;
  transition: color var(--dur-1) var(--ease), background var(--dur-1) var(--ease);
}

.hd-card-action:enabled:is(:hover, :focus-visible) {
  color: color-mix(in srgb, var(--accent) 65%, var(--text));
  background: var(--accent-soft);
}

.hd-card-action:disabled {
  color: var(--el-disabled-text-color);
  cursor: not-allowed;
}

.del-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  border-radius: var(--r-ctl);
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
  transition: color var(--dur-1) var(--ease), background var(--dur-1) var(--ease);
}

.del-btn:is(:hover, :focus-visible) {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 12%, transparent);
}

.grip {
  color: var(--text-3);
  flex-shrink: 0;
}

.card-ico {
  color: color-mix(in srgb, var(--accent) 65%, var(--text));
  font-size: calc(14px * var(--fs-scale));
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
  padding: 14px 16px 16px;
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
  font-size: calc(12px * var(--fs-scale));
}

.press-ring {
  position: fixed;
  width: 72px;
  height: 72px;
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
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
  font-weight: 600;
  margin: 14px 0 8px;
  letter-spacing: 0.5px;
}

.cat-item {
  display: flex;
  align-items: center;
  gap: 10px;
  border: none;
  background: var(--bg-elevated);
  border-radius: var(--r-panel);
  padding: 11px 13px;
  margin-bottom: 9px;
  cursor: pointer;
  transition: background var(--dur-1) var(--ease);
}

.cat-item:hover {
  background: var(--accent-soft);
}

.cat-item.placed {
  opacity: 0.45;
  cursor: default;
}

.cat-icon {
  flex-shrink: 0;
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--r-ctl);
  background: var(--bg-panel);
  color: var(--text-2);
  font-size: calc(15px * var(--fs-scale));
}

.cat-item:hover .cat-icon {
  color: var(--accent);
}

.cat-main {
  flex: 1;
  min-width: 0;
}

.cat-name {
  font-size: calc(13px * var(--fs-scale));
  font-weight: 600;
  color: var(--text);
  display: flex;
  align-items: center;
  gap: 6px;
}

.cat-desc {
  font-size: calc(11px * var(--fs-scale));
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
