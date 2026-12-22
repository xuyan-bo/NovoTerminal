<template>
  <!-- split 节点：左右或上下两格，中间是可拖的比例分隔条；toggle-tree 沿递归链冒泡到根 -->
  <div v-if="isSplit" class="pane-split" :class="node.dir === 'row' ? 'is-row' : 'is-col'">
    <div class="pane-cell" :style="cellStyle(node.ratio)">
      <pane-layout
        ref="paneA"
        :node="node.a"
        :visible="visible"
        :titlebar-tabs="titlebarTabs"
        :tree-hidden="treeHidden"
        :top-band="topBand"
        @toggle-tree="onToggleTree"
      />
    </div>
    <div class="pane-divider" @mousedown="startDivider"></div>
    <div class="pane-cell" style="flex: 1 1 0">
      <pane-layout
        ref="paneB"
        :node="node.b"
        :visible="visible"
        :titlebar-tabs="titlebarTabs"
        :tree-hidden="treeHidden"
        :top-band="topBand && node.dir === 'row'"
        @toggle-tree="onToggleTree"
      />
    </div>
  </div>

  <!-- 叶子区域：顶边紧贴标题栏的区域由标题栏渲染它的页签条，其余（上下分屏的下格）页签条留在格内 -->
  <div v-else class="pane-region" :data-region-id="node.id">
    <tab-bar
      v-if="!titlebarTabs || !topBand"
      :node="node"
      :main="isMain"
      :tree-hidden="treeHidden"
      :visible="visible"
      @toggle-tree="onToggleTree"
    />
    <div
      class="region-body"
      :data-region-id="node.id"
      @dragover="onBodyDragOver"
      @dragleave="onBodyDragLeave"
      @drop="onBodyDrop"
    >
      <div
        v-for="tid in node.tabs"
        :key="tid + ':' + refreshKey(tid)"
        class="view"
        :class="[kindClass(tid), { show: node.active === tid }]"
      >
        <component
          v-if="compOf(tid)"
          :is="compOf(tid)"
          v-show="node.active === tid"
          :session-id="tid"
          :asset-id="tabField(tid, 'assetId')"
          :temporary="!!tabField(tid, 'temporary')"
          :method-id="tabField(tid, 'methodId')"
          :title="viewTitle(tid)"
          :active="visible && store.activeTab === tid"
          :shown="tid === 'home' ? visible && node.active === tid : undefined"
          :attach-session-id="attachId(tid)"
          @session="onViewSession(tid, $event)"
        />
      </div>
      <div class="dz-overlay" :class="{ show: dropZone !== '' }">
        <div v-for="z in ZONES" :key="z" class="dz" :class="[z, { hot: dropZone === z }]"></div>
      </div>
    </div>

    <!-- 拖出窗口的幽灵预览，只有根实例渲染；拖出判定与坐标由根实例的文档级 dragover 维护 -->
    <div
      v-if="root && drag.show"
      class="tab-ghost-window"
      :style="{ left: drag.left + 'px', top: drag.top + 'px' }"
    >
      <div class="ghost-bar"><span>{{ drag.title }}</span></div>
      <div class="ghost-body"></div>
    </div>
  </div>
</template>

<script>
import { defineAsyncComponent } from 'vue';
import TabBar from '@/src/components/panels/TabBar.vue';
import {
  store,
  tabDrag,
  api,
  moveTabToWindow,
  detachTab,
  setDockTarget,
  clearDockTarget,
  setPendingRegionDrop,
  clearPendingRegionDrop,
  layoutMoveTab,
  layoutSplitTab,
  layoutMainRegionId,
  layoutRegionOfTab,
  layoutRegionTabs,
  layoutSetSplitRatio,
  reportRegionOrder,
  hostedInGroup,
} from '@/src/store';
import { t } from '@/src/i18n';
import { TAB_DRAG_TYPE } from '@/src/constants';
import { getProtocol } from '@/src/protocols';

const HOME_VIEW = defineAsyncComponent(() => import('@/src/components/views/HomeView.vue'));

/** Preview size of the detached-window outline shown while a tab is dragged out. */
const GHOST_W = 320;
const GHOST_H = 190;
const ZONES = ['top', 'bottom', 'left', 'right', 'center'];

/**
 * 布局树渲染：split 节点递归自己，叶子区域 = 页签条 + 内容区。
 * 贴顶的叶子把页签条交给 TitleBar 排进标题栏（按各列实测几何对齐），下方叶子仍在格内自带页签条；
 * 主窗口与独立会话窗口共用这一个组件，首页作为主栏里的一枚页签渲染。
 */
export default {
  name: 'PaneLayout',
  emits: ['toggle-tree'],
  components: { TabBar },
  props: {
    node: { type: Object, required: true },
    /** 根实例负责拖出窗口的幽灵预览、文档级 dragover 与区域几何测量；递归子实例只渲染自己的区域。 */
    root: { type: Boolean, default: false },
    treeHidden: { type: Boolean, default: false },
    titlebarTabs: { type: Boolean, default: false },
    visible: { type: Boolean, default: true },
    /** 是否处在分屏的顶边（没有上下分屏压在上方）；贴顶叶子的页签条由标题栏渲染。 */
    topBand: { type: Boolean, default: true },
  },
  data() {
    return {
      // 模板里 `store.activeTab` 需要实例上有 store：放进来同时保持响应式追踪。
      store,
      drag: tabDrag,
      dropZone: '',
      ZONES,
    };
  },
  computed: {
    isSplit() {
      return this.node.type === 'split';
    },
    isMain() {
      return !this.isSplit && layoutMainRegionId() === this.node.id;
    },
    layoutTree() {
      return this.root ? store.layout : null;
    },
  },
  watch: {
    node() {
      this.stopDivider();
    },
    layoutTree: {
      handler() {
        this.schedulePaneMeasure();
      },
      deep: true,
    },
    visible() {
      this.schedulePaneMeasure();
    },
  },
  created() {
    this._dividerCleanup = null;
    this._paneDisposed = false;
    this._paneMeasureQueued = false;
  },
  mounted() {
    if (api.onSessionDockClear) {
      // 源窗口取消拖放或渲染进程死掉时不会给本窗口发 dragleave，落点提示由主进程统一收回。
      this._offDockClear = api.onSessionDockClear(() => {
        this.dropZone = '';
      });
    }
    if (this.root) {
      document.addEventListener('dragover', this.onDocDragOver, true);
      document.addEventListener('drop', this.onDocDrop, true);
      window.addEventListener('resize', this.schedulePaneMeasure);
      if (window.ResizeObserver) {
        this._paneResizeObs = new ResizeObserver(() => this.schedulePaneMeasure());
        this._paneResizeObs.observe(this.$el);
      }
      this.$nextTick(this.measurePanes);
    }
  },
  beforeUnmount() {
    this._paneDisposed = true;
    this.stopDivider();
    if (this._offDockClear) this._offDockClear();
    if (this.root) {
      document.removeEventListener('dragover', this.onDocDragOver, true);
      document.removeEventListener('drop', this.onDocDrop, true);
      window.removeEventListener('resize', this.schedulePaneMeasure);
      if (this._paneResizeObs) this._paneResizeObs.disconnect();
    }
  },
  methods: {
    /** 布局树变化（分屏、比例、区域增删）后量一次各区域格在视口里的位置宽高，供标题栏对齐页签条。 */
    schedulePaneMeasure() {
      if (this._paneDisposed || !this.root || this._paneMeasureQueued) return;
      this._paneMeasureQueued = true;
      this.$nextTick(() => {
        this._paneMeasureQueued = false;
        this.measurePanes();
      });
    },
    measurePanes() {
      if (this._paneDisposed || !this.root) return;
      const rootEl = this.$el;
      if (!rootEl || !rootEl.getBoundingClientRect) return;
      const rootRect = rootEl.getBoundingClientRect();
      const els = [];
      if (rootEl.matches && rootEl.matches('.pane-region')) els.push(rootEl);
      if (rootEl.querySelectorAll) rootEl.querySelectorAll('.pane-region').forEach((el) => els.push(el));
      const leaves = els.map((el) => {
        const r = el.getBoundingClientRect();
        return { id: el.dataset.regionId || '', left: r.left, top: r.top, width: r.width, height: r.height };
      });
      const prev = store.paneLayout;
      const same = prev
        && prev.leaves.length === leaves.length
        && Math.abs(prev.left - rootRect.left) < 0.5
        && Math.abs(prev.top - rootRect.top) < 0.5
        && Math.abs(prev.width - rootRect.width) < 0.5
        && Math.abs(prev.height - rootRect.height) < 0.5
        && leaves.every((leaf, i) => {
          const p = prev.leaves[i];
          return p && p.id === leaf.id
            && Math.abs(p.left - leaf.left) < 0.5
            && Math.abs(p.top - leaf.top) < 0.5
            && Math.abs(p.width - leaf.width) < 0.5
            && Math.abs(p.height - leaf.height) < 0.5;
        });
      if (same) return;
      store.paneLayout = {
        left: rootRect.left,
        top: rootRect.top,
        width: rootRect.width,
        height: rootRect.height,
        leaves,
      };
    },
    /* ---- 树与页签的只读辅助 ---- */
    findTab(id) {
      return store.tabs.find((tab) => tab.id === id) || null;
    },
    kindOf(tid) {
      const tab = this.findTab(tid);
      return tab && tab.kind ? tab.kind : '';
    },
    kindClass(tid) {
      return (this.kindOf(tid) || 'home') + '-view';
    },
    refreshKey(tid) {
      return store.tabRefreshKeys[tid] || 0;
    },
    tabField(tid, field) {
      const tab = this.findTab(tid);
      return tab ? tab[field] || '' : '';
    },
    viewTitle(tid) {
      const tab = this.findTab(tid);
      if (!tab) return '';
      return (tab.host || '') + (tab.port ? ':' + tab.port : '');
    },
    compOf(tid) {
      if (tid === 'home') return HOME_VIEW;
      const protocol = getProtocol(this.kindOf(tid));
      return protocol && protocol.component ? protocol.component : null;
    },
    /** SSH 与 Telnet 字符终端会把活连接跨区域带走，其余视图总是重新连。 */
    attachId(tid) {
      const tab = this.findTab(tid);
      if (!tab) return undefined;
      return tab.kind === 'ssh' || tab.kind === 'telnet' ? tab.liveSessionId || undefined : undefined;
    },
    onViewSession(tid, sessionId) {
      const tab = this.findTab(tid);
      if (tab) tab.liveSessionId = sessionId || null;
    },
    cellStyle(ratio) {
      return { flex: '0 0 ' + (ratio * 100) + '%' };
    },

    /* ---- 分隔条 ---- */
    stopDivider() {
      this._dividerCleanup?.();
      this._dividerCleanup = null;
    },
    startDivider(e) {
      if (this._paneDisposed || e.button !== 0) return;
      this.stopDivider();
      e.preventDefault();
      const wrap = this.$el;
      const rect = wrap.getBoundingClientRect();
      const dir = this.node.dir;
      const node = this.node;
      if ((dir === 'row' ? rect.width : rect.height) <= 0) return;
      const { cursor, userSelect } = document.body.style;
      const move = (ev) => {
        const r = dir === 'row'
          ? (ev.clientX - rect.left) / rect.width
          : (ev.clientY - rect.top) / rect.height;
        if (!layoutSetSplitRatio(node, r)) this.stopDivider();
      };
      const up = () => {
        if (this._dividerCleanup !== up) return;
        this._dividerCleanup = null;
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        document.body.style.cursor = cursor;
        document.body.style.userSelect = userSelect;
      };
      this._dividerCleanup = up;
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
      document.body.style.cursor = dir === 'row' ? 'col-resize' : 'row-resize';
      document.body.style.userSelect = 'none';
    },

    /* ---- 内容区落点：中心＝移入该区域栏，四边＝按方向分屏并带走页签 ---- */
    onBodyDragOver(event) {
      if (!this.isDragEvent(event)) return;
      const body = event.currentTarget;
      const zone = this.zoneFor(event, body.getBoundingClientRect());
      if (!this.canDropInBody(body, zone)) {
        this.dropZone = '';
        event.dataTransfer.dropEffect = 'none';
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      this.dropZone = zone;
    },
    onBodyDragLeave(event) {
      if (event.currentTarget.contains(event.relatedTarget)) return;
      this.dropZone = '';
    },
    onBodyDrop(event) {
      if (!this.isDragEvent(event)) return;
      const body = event.currentTarget;
      const zone = this.zoneFor(event, body.getBoundingClientRect());
      this.dropZone = '';
      if (!this.canDropInBody(body, zone)) return;
      const tabId = this.resolveDropTab(event);
      if (!tabId) return;
      event.preventDefault();
      if (!tabDrag.tabId) {
        this.acceptForeignTab(tabId, zone);
        return;
      }
      tabDrag.handled = true;
      if (zone === 'center') layoutMoveTab(tabId, this.node.id, null);
      else layoutSplitTab(tabId, this.node.id, zone);
      reportRegionOrder();
    },
    isDragEvent(event) {
      return !!event.dataTransfer && Array.from(event.dataTransfer.types).includes(TAB_DRAG_TYPE);
    },
    resolveDropTab(event) {
      if (tabDrag.tabId) return tabDrag.tabId;
      return event.dataTransfer.getData(TAB_DRAG_TYPE) || '';
    },
    async acceptForeignTab(tabId, zone) {
      if (hostedInGroup()) {
        setPendingRegionDrop(tabId, this.node.id, null, zone);
        try {
          await moveTabToWindow(tabId, null, false);
        } catch (e) {
          clearPendingRegionDrop(tabId);
          this.$message.error(e.code === 'DOCK_TAB' ? t('tab.dockFail') : e.message || t('tab.dockFail'));
        }
        return;
      }
      const parked = store.tabs.find((t) => t.id === tabId && t.detached);
      if (!parked) return;
      setDockTarget(tabId, null, this.node.id, zone);
      try {
        await moveTabToWindow(tabId, null, true);
      } catch (e) {
        clearDockTarget(tabId);
        this.$message.error(e.code === 'DOCK_TAB' ? t('tab.dockFail') : e.message || t('tab.dockFail'));
      }
    },
    zoneFor(event, rect) {
      const x = (event.clientX - rect.left) / rect.width;
      const y = (event.clientY - rect.top) / rect.height;
      if (y < 0.27) return 'top';
      if (y > 0.73) return 'bottom';
      if (x < 0.27) return 'left';
      if (x > 0.73) return 'right';
      return 'center';
    },
    canDropInBody(body, zone) {
      const tabId = tabDrag.tabId;
      if (!tabId || layoutRegionOfTab(tabId) !== body.dataset.regionId) return true;
      // 回到自己的内容区中间时没有合并目标，让源窗口继续执行拖出。
      return zone !== 'center' && layoutRegionTabs(tabId).length > 1;
    },

    isDetachSurface(event) {
      if (!tabDrag.tabId || !tabDrag.detachable || !this.isDragEvent(event)) return false;
      const target = event.target;
      if (target?.closest?.('.tabbar-row')) return false;
      const body = target?.closest?.('.region-body');
      return !body || !this.canDropInBody(body, this.zoneFor(event, body.getBoundingClientRect()));
    },
    /** 清掉整棵分屏树的落点高亮：拖出独立窗口时捕获阶段会拦下 dragover，子区域收不到离开/悬停事件。 */
    clearDropZones() {
      this.dropZone = '';
      if (this.$refs.paneA) this.$refs.paneA.clearDropZones();
      if (this.$refs.paneB) this.$refs.paneB.clearDropZones();
    },
    onDocDragOver(event) {
      // 每次 dragover 先清掉整棵树的旧落点，真正可落的内容区会在冒泡阶段重新点亮自己的区域。
      this.clearDropZones();
      tabDrag.show = this.isDetachSurface(event);
      if (!tabDrag.show) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      tabDrag.left = Math.max(8, Math.min(event.clientX - GHOST_W / 2, window.innerWidth - GHOST_W - 8));
      tabDrag.top = Math.max(8, Math.min(event.clientY - GHOST_H / 2, window.innerHeight - GHOST_H - 8));
    },
    async onDocDrop(event) {
      if (!this.isDetachSurface(event)) return;
      event.preventDefault();
      event.stopPropagation();
      tabDrag.handled = true;
      tabDrag.show = false;
      try {
        await detachTab(tabDrag.tabId, true, true);
      } catch (e) {
        this.$message.error(e.code === 'DETACH_KIND' ? t('tab.detachBadKind') : e.message || t('tab.detachFail'));
      }
    },

    /* ---- 折叠树按钮：贴顶页签条在标题栏，下方区域的页签条仍在格内，统一冒泡给根转 App ---- */
    onToggleTree() {
      this.$emit('toggle-tree');
    },
  },
};
</script>

<style scoped>
.pane-split {
  display: flex;
  width: 100%;
  height: 100%;
  min-height: 0;
}
.pane-split.is-row {
  flex-direction: row;
}
.pane-split.is-col {
  flex-direction: column;
}
.pane-cell {
  min-width: 0;
  min-height: 0;
  display: flex;
}
.pane-divider {
  flex: 0 0 7px;
  position: relative;
  z-index: 5;
}
.is-row > .pane-divider {
  cursor: col-resize;
  margin: 0 -3px;
}
.is-col > .pane-divider {
  cursor: row-resize;
  margin: -3px 0;
}
.pane-divider::after {
  content: '';
  position: absolute;
  background: var(--border);
  border-radius: 2px;
}
.is-row > .pane-divider::after {
  left: 3px;
  top: 6px;
  bottom: 6px;
  width: 1px;
}
.is-col > .pane-divider::after {
  top: 3px;
  left: 6px;
  right: 6px;
  height: 1px;
}
.pane-divider:hover::after {
  background: var(--text-3);
}

.pane-region {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--bg-app);
}

.region-body {
  flex: 1;
  min-height: 0;
  position: relative;
  background: var(--bg-app);
}

.dz-overlay {
  position: absolute;
  inset: 0;
  display: none;
  z-index: 10;
  pointer-events: none;
}
.dz-overlay.show {
  display: block;
}
.dz {
  position: absolute;
  border: 1px dashed var(--accent, #5b8cff);
  background: var(--accent, #5b8cff);
  border-radius: var(--r-ctl, 4px);
  opacity: 0.18;
}
.dz.hot {
  opacity: 0.45;
  border-style: solid;
}
.dz.top {
  left: 4px;
  right: 4px;
  top: 4px;
  height: calc(27% - 8px);
}
.dz.bottom {
  left: 4px;
  right: 4px;
  bottom: 4px;
  height: calc(27% - 8px);
}
.dz.left {
  top: 27%;
  bottom: 27%;
  left: 4px;
  width: calc(27% - 8px);
}
.dz.right {
  top: 27%;
  bottom: 27%;
  right: 4px;
  width: calc(27% - 8px);
}
.dz.center {
  inset: 27%;
}
</style>
