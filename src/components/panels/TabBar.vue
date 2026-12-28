<template>
  <div
    class="tabbar-row"
    :class="{ 'is-titlebar': titlebar, 'is-docking': docking }"
    @dragenter="onTabDragOver"
    @dragover="onTabDragOver"
    @dragleave="onRowDragLeave"
    @drop="onTabDrop"
  >
    <button
      v-if="showToggle"
      class="tab-arrow tab-toggle"
      :aria-expanded="!treeHidden"
      :aria-label="$t('tab.toggleTree')"
      :title="$t('tab.toggleTree')"
      @click="$emit('toggle-tree')"
    ><svg-icon name="sidebar" size="1em" /></button>
    <button
      v-show="tabOverflow"
      ref="tabLeftArrow"
      class="tab-arrow"
      :disabled="!tabScrollLeft"
      :aria-label="$t('tab.scrollLeft')"
      @click="scrollTabs(-1)"
    ><el-icon><ArrowLeft /></el-icon></button>
    <div
      ref="tabbarWrap"
      class="tabbar-wrap"
      @scroll.passive="updateTabArrows"
    >
      <div class="tabbar">
        <template v-for="(t, index) in tabs" :key="t.id">
          <div v-if="dockGhostIndex === index" class="tab tab-dock-ghost"></div>
          <div
            class="tab"
            :class="{
              active: node.active === t.id,
              dragging: drag.tabId === t.id,
              'drop-before': tabDragOver && dropBeforeTabId === t.id,
              'drop-after': tabDragOver && dropBeforeTabId === null && index === tabs.length - 1,
            }"
            :data-tab-id="t.id"
            :draggable="!!t.closable"
            @dragstart.stop="onTabDragStart($event, t)"
            @dragend.stop="endTabDrag"
            @click="onTabClick(t)"
            @contextmenu.prevent="onTabContextmenu($event, t)"
          >
            <el-icon v-if="isEpIcon(t.icon)" class="tab-glyph"><component :is="t.icon" /></el-icon>
            <svg-icon v-else class="tab-glyph" :name="t.icon" />
            <span>{{ tabTitle(t) }}</span>
            <span
              v-if="t.connState"
              class="conn-dot"
              :class="[t.connState, { activity: t.activity }]"
              :title="dotTitle(t)"
            ></span>
            <el-icon v-if="t.closable"
              class="x"
              @mousedown.stop.prevent
              @dragstart.stop.prevent
              @click.stop="closeTabById(t.id)"><Close /></el-icon>
          </div>
        </template>
        <div v-if="!titlebar && dockGhostIndex === tabs.length" class="tab tab-dock-ghost"></div>
      </div>
    </div>
    <button
      v-show="tabOverflow"
      ref="tabRightArrow"
      class="tab-arrow"
      :disabled="!tabScrollRight"
      :aria-label="$t('tab.scrollRight')"
      @click="scrollTabs(1)"
    ><el-icon><ArrowRight /></el-icon></button>
    <div v-if="titlebar" class="tabbar-tail" aria-hidden="true">
      <div v-if="dockGhostIndex === tabs.length" class="tab tab-dock-ghost"></div>
    </div>
    <ctx-menu ref="tabCtxMenu" @select="onTabCtxSelect" />
  </div>
</template>

<script>
import CtxMenu from '@/src/components/common/CtxMenu.vue';
import {
  store,
  tabDrag,
  closeTab,
  isLiveTab,
  refreshSessionTab,
  api,
  detachTab,
  moveTabToWindow,
  copySessionToGroup,
  openSshSession,
  setDockTarget,
  setPendingRegionDrop,
  layoutMoveTab,
  reportRegionOrder,
  hostedInGroup,
  tabPayload,
  findAsset,
  findTab,
  enabledMethods,
} from '@/src/store';
import { t } from '@/src/i18n';
import { TAB_DRAG_TYPE } from '@/src/constants';
import { getProtocol } from '@/src/protocols';
import { isElementIcon } from '@/src/lib/icons';

/**
 * 分屏区域的页签条：主窗口与独立窗口的每个区域各有一条，样式与交互沿用原顶栏。
 * node 是布局树叶子（区域），页签成员与活动页签都来自它；main 标记主栏（左上角第一个
 * 区域），只有主栏向主进程上报栏矩形并承载主窗口的折叠树按钮。
 */
export default {
  name: 'TabBar',
  emits: ['toggle-tree'],
  components: { CtxMenu },
  props: {
    node: { type: Object, required: true },
    main: { type: Boolean, default: false },
    titlebar: { type: Boolean, default: false },
    treeHidden: { type: Boolean, default: false },
    visible: { type: Boolean, default: true },
  },
  data() {
    return {
      drag: tabDrag,
      dropBeforeTabId: null,
      tabDragOver: false,
      tabOverflow: false,
      tabScrollLeft: false,
      tabScrollRight: false,
      dockGhostIndex: -1,
      docking: false,
    };
  },
  computed: {
    tabs() {
      return this.node.tabs.map(findTab).filter(Boolean);
    },
    showToggle() {
      return this.main && !hostedInGroup();
    },
    detachedHost() {
      return hostedInGroup();
    },
    localeTick() {
      return store.localeTick;
    },
  },
  watch: {
    'node.active'() {
      this.$nextTick(this.scrollActiveTabIntoView);
    },
    treeHidden() {
      this.scheduleReportBounds();
    },
    visible() {
      this.$nextTick(async () => {
        if (this.visible) await this.scrollActiveTabIntoView();
        else this.updateTabArrows();
        this.reportTabbarBounds();
      });
    },
  },
  created() {
    this._tabScrollFrame = 0;
    this._tabDragX = 0;
    this._tabClickBlockedUntil = 0;
    this._tabResizeObs = null;
    this._boundsTimer = 0;
    this._offDockClear = null;
    this._offDockStart = null;
    this._offDockHover = null;
    this._dockHovering = false;
  },
  mounted() {
    this.observeTabbar();
    this.$nextTick(this.updateTabArrows);
    if (this.main) this.reportTabbarBounds();
    if (this.main) window.addEventListener('resize', this.scheduleReportBounds);
    // 源窗口取消拖放或渲染进程中途死掉时不会给本窗口发 dragleave，落点提示只能由主进程统一收回。
    if (api.onSessionDockClear) {
      this._offDockClear = api.onSessionDockClear(() => {
        this.docking = false;
        this._dockHovering = false;
        this.clearDockGhost();
      });
    }
    if (this.titlebar && api.onSessionDockStart) {
      this._offDockStart = api.onSessionDockStart(() => { this.docking = true; });
    }
    if (this.titlebar && api.onSessionDockHover) {
      this._offDockHover = api.onSessionDockHover(this.onDockHover);
    }
  },
  beforeUnmount() {
    if (this._tabResizeObs) this._tabResizeObs.disconnect();
    if (this._offDockClear) this._offDockClear();
    if (this._offDockStart) this._offDockStart();
    if (this._offDockHover) this._offDockHover();
    if (this._boundsTimer) clearTimeout(this._boundsTimer);
    if (this.main) window.removeEventListener('resize', this.scheduleReportBounds);
  },
  methods: {
    isEpIcon(icon) {
      return isElementIcon(icon);
    },
    tabTitle(tab) {
      // touch localeTick so the home tab label follows language switches
      void this.localeTick;
      if (tab.id === 'home') return this.$t('nav.home');
      return tab.title;
    },
    /** 状态点提示：没在看的页签有新输出时点转蓝，文案补一句说明，不加图标 */
    dotTitle(tab) {
      void this.localeTick;
      const base = this.$t('conn.' + tab.connState);
      return tab.activity ? base + ' · ' + this.$t('conn.activity') : base;
    },
    /* ---- 拖拽：区域内重排 / 跨区落进别的区域栏 / 拖出建窗 / 接收外来页签 ---- */
    onTabDragStart(event, tab) {
      if (!tab.closable || !event.dataTransfer) {
        event.preventDefault();
        return;
      }
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData(TAB_DRAG_TYPE, tab.id);
      tabDrag.tabId = tab.id;
      tabDrag.handled = false;
      tabDrag.title = this.tabTitle(tab);
      tabDrag.show = false;
      const protocol = getProtocol(tab.kind);
      tabDrag.detachable = !!(protocol && protocol.component);
      if (tabDrag.detachable) {
        // 继续拖着原页签走，将系统缩略图放在鼠标下方，给目标页签栏留出位置。
        const tabEl = event.currentTarget;
        const tabRect = tabEl.getBoundingClientRect();
        const barHeight = this.$el.getBoundingClientRect().height;
        event.dataTransfer.setDragImage(tabEl, Math.round(event.clientX - tabRect.left), -Math.ceil(barHeight));
      }
      // Chromium 只把拖放交给光标下最上层的窗口：先交描述符给主进程并抬起其他宿主窗口，
      // 别的窗口才可能收到这次 drop；落在本窗口区域内由 TabBar/PaneLayout 的 drop 处理。
      if (tabDrag.detachable && api.sessionDockPrepare) {
        tabDrag.prepared = true;
        api.sessionDockPrepare({ tab: tabPayload(tab) }).catch(() => {});
      }
    },
    onTabDragOver(event) {
      // 跨窗刚进入时 Chromium 可能尚未暴露 MIME。准备事件已确认这是应用内的页签拖放。
      if (!event.dataTransfer || (!this.docking && !Array.from(event.dataTransfer.types).includes(TAB_DRAG_TYPE))) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      if (!tabDrag.tabId) {
        this.updateDockGhost(event.clientX);
        return;
      }
      this.tabDragOver = true;
      this._tabDragX = event.clientX;
      this.updateTabDropTarget();
      if (!this._tabScrollFrame) this._tabScrollFrame = requestAnimationFrame(this.scrollTabsForDrag);
    },
    onTabDrop(event) {
      if (!event.dataTransfer || !Array.from(event.dataTransfer.types).includes(TAB_DRAG_TYPE)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!tabDrag.tabId) {
        this.acceptForeignTab(event.dataTransfer.getData(TAB_DRAG_TYPE), event.clientX);
        return;
      }
      this._tabDragX = event.clientX;
      tabDrag.handled = true;
      this.updateTabDropTarget();
      layoutMoveTab(tabDrag.tabId, this.node.id, this.dropBeforeTabId);
      reportRegionOrder();
      this.endTabDrag();
    },
    onRowDragLeave(event) {
      if (this._dockHovering) return;
      if (event.relatedTarget && event.currentTarget.contains(event.relatedTarget)) return;
      if (!event.relatedTarget) {
        // Chromium 跨子元素时可能不给 relatedTarget，仍在整条栏内就保留落点。
        if (this.isInTabbar(event.clientX, event.clientY)) return;
      }
      this.tabDragOver = false;
      if (this._tabScrollFrame) cancelAnimationFrame(this._tabScrollFrame);
      this._tabScrollFrame = 0;
      this.clearDockGhost();
    },
    isInTabbar(clientX, clientY) {
      const { left, right, top, bottom } = this.$el.getBoundingClientRect();
      return clientX >= left && clientX < right && clientY >= top && clientY < bottom;
    },
    onDockHover(point) {
      const hovering = this.docking && this.visible && point && this.isInTabbar(point.clientX, point.clientY);
      if (hovering) this.updateDockGhost(point.clientX);
      else if (this._dockHovering) this.clearDockGhost();
      this._dockHovering = Boolean(hovering);
    },
    updateTabDropTarget() {
      const tabs = this.$refs.tabbarWrap.querySelectorAll('.tab[draggable="true"]');
      const before = Array.from(tabs).find((tab) => {
        const rect = tab.getBoundingClientRect();
        return this._tabDragX < rect.left + rect.width / 2;
      });
      this.dropBeforeTabId = before ? before.dataset.tabId : null;
    },
    scrollTabsForDrag() {
      this._tabScrollFrame = 0;
      const wrap = this.$refs.tabbarWrap;
      if (!wrap || !tabDrag.tabId || !this.tabDragOver) return;
      const rect = wrap.getBoundingClientRect();
      const direction = this._tabDragX < rect.left + 40 ? -1 : (this._tabDragX > rect.right - 40 ? 1 : 0);
      const previous = wrap.scrollLeft;
      wrap.scrollLeft += direction * 12;
      if (wrap.scrollLeft !== previous) {
        this.updateTabDropTarget();
        this._tabScrollFrame = requestAnimationFrame(this.scrollTabsForDrag);
      }
    },
    endTabDrag(event) {
      const dragged = tabDrag.tabId;
      // 松手不在任何落点上＝拖出窗口，按拆分独立窗口处理；跨窗口投放时主进程会在
      // session:detach 里按"页签已在别的窗口"兜底取消，不会重复建窗。
      const detach = dragged && !tabDrag.handled && tabDrag.detachable && event?.dataTransfer?.dropEffect !== 'move';
      if (tabDrag.prepared) {
        tabDrag.prepared = false;
        if (api.sessionDockAbort) api.sessionDockAbort({}).catch(() => {});
      }
      if (dragged) this._tabClickBlockedUntil = Date.now() + 150;
      tabDrag.tabId = '';
      tabDrag.handled = false;
      tabDrag.detachable = false;
      tabDrag.show = false;
      tabDrag.title = '';
      this.dropBeforeTabId = null;
      this.tabDragOver = false;
      this.clearDockGhost();
      cancelAnimationFrame(this._tabScrollFrame);
      this._tabScrollFrame = 0;
      if (detach) this.detachSessionTab(dragged, true);
    },
    /**
     * Landing slot for a tab dragged in from another window: highlight it and return the tab to
     * insert before. Only the visual index is known while hovering, since dataTransfer values stay
     * unreadable until the drop. 它只由事件清除（离开这条栏、落位、源窗口 dragend 的广播）。
     */
    updateDockGhost(clientX) {
      const wrap = this.$refs.tabbarWrap;
      if (!wrap || !Number.isFinite(clientX)) {
        this.clearDockGhost();
        return null;
      }
      // 标题栏右侧空白是末尾落点，即使滚动区还藏着未显示的页签。
      if (this.titlebar && clientX >= wrap.getBoundingClientRect().right) {
        this.dockGhostIndex = this.tabs.length;
        return null;
      }
      // 占位会推开真实页签。光标落在占位上时沿用当前插入位置，避免反复换位。
      const ghost = this.dockGhostIndex >= 0 && wrap.querySelector('.tab-dock-ghost');
      if (ghost) {
        const { left, right } = ghost.getBoundingClientRect();
        if (clientX >= left && clientX < right) return this.tabs[this.dockGhostIndex]?.id ?? null;
      }
      const slots = wrap.querySelectorAll('.tab[data-tab-id]');
      let index = this.tabs.length;
      for (let i = 0; i < slots.length; i += 1) {
        const rect = slots[i].getBoundingClientRect();
        if (clientX < rect.left + rect.width / 2) {
          index = i;
          break;
        }
      }
      // 外来页签只能落在栏首的固定页签之后。
      let floor = 0;
      while (floor < this.tabs.length && !this.tabs[floor].closable) floor += 1;
      this.dockGhostIndex = Math.max(floor, Math.min(index, this.tabs.length));
      return this.dockGhostIndex < this.tabs.length ? this.tabs[this.dockGhostIndex].id : null;
    },
    clearDockGhost() {
      this.dockGhostIndex = -1;
    },
    async acceptForeignTab(tabId, clientX) {
      const beforeId = this.updateDockGhost(clientX);
      this.docking = false;
      this._dockHovering = false;
      this.clearDockGhost();
      if (!tabId) return;
      if (this.detachedHost) {
        // 快照回推先落主栏，落点由 pendingRegionDrop 在下一帧快照消费一次。
        setPendingRegionDrop(tabId, this.node.id, beforeId);
        try {
          await moveTabToWindow(tabId, beforeId, false);
        } catch (e) {
          this.$message.error(e.code === 'DOCK_TAB' ? t('tab.dockFail') : e.message || t('tab.dockFail'));
        }
        return;
      }
      // 主窗口靠收回广播落位，dockTarget 必须等广播消费一次；只对本窗口确实托管的页签才登记，
      // 否则主进程会当成"本来就在这儿"直接原样返回，留下一个没人消费的落点。
      const parked = findTab(tabId);
      if (!parked?.detached) return;
      setDockTarget(tabId, beforeId, this.node.id);
      try {
        await moveTabToWindow(tabId, null, true);
      } catch (e) {
        this.$message.error(e.code === 'DOCK_TAB' ? t('tab.dockFail') : e.message || t('tab.dockFail'));
      }
    },
    async detachSessionTab(tabId, fromDrag) {
      try {
        await detachTab(tabId, fromDrag);
      } catch (e) {
        this.$message.error(e.code === 'DETACH_KIND' ? t('tab.detachBadKind') : e.message || t('tab.detachFail'));
      }
    },
    /** 独立窗口里的"收回主窗口"没有落点，按原相对位置回去：不预存 dockTarget。 */
    async dockTabToHost(tabId) {
      try {
        await moveTabToWindow(tabId, null, true);
      } catch (e) {
        this.$message.error(e.code === 'DOCK_TAB' ? t('tab.dockFail') : e.message || t('tab.dockFail'));
      }
    },
    async copySessionInWindow(tabId) {
      try {
        await copySessionToGroup(tabId);
      } catch (e) {
        // 失败原因都是主进程内部判定（页签刚被接走之类），只给一句本地化结论，不抛英文原文。
        this.$message.error(t('tab.copyFail'));
      }
    },
    /* ---- 主栏矩形上报：跨窗口拖放的命中判定用 ---- */
    scheduleReportBounds() {
      if (this._boundsTimer) return;
      this._boundsTimer = setTimeout(() => {
        this._boundsTimer = 0;
        this.reportTabbarBounds();
      }, 150);
    },
    reportTabbarBounds() {
      // 只有主栏的矩形参与跨窗口拖放命中判定；分屏时顶栏多条区域页签条合成整条顶栏范围上报。
      if (!this.main || !api.sessionTabbarBounds || !this.$el || !this.$el.getBoundingClientRect) return;
      let rect = this.visible ? this.$el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
      const segs = this.visible && this.titlebar ? this.$el.closest('.titlebar')?.querySelectorAll('.titlebar-seg') : null;
      if (segs && segs.length > 1) {
        let left = Infinity;
        let top = Infinity;
        let right = -Infinity;
        let bottom = -Infinity;
        segs.forEach((el) => {
          const r = el.getBoundingClientRect();
          left = Math.min(left, r.left);
          top = Math.min(top, r.top);
          right = Math.max(right, r.right);
          bottom = Math.max(bottom, r.bottom);
        });
        rect = { left, top, width: right - left, height: bottom - top };
      }
      api
        .sessionTabbarBounds({ x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) })
        .catch(() => {});
    },
    onTabClick(tab) {
      if (tabDrag.tabId || Date.now() < this._tabClickBlockedUntil) return;
      this.node.active = tab.id;
      store.activeTab = tab.id;
      if (tab.activity) tab.activity = false;
    },
    observeTabbar() {
      if (this._tabResizeObs) this._tabResizeObs.disconnect();
      this._tabResizeObs = null;
      const wrap = this.$refs.tabbarWrap;
      if (!wrap || !window.ResizeObserver) return;
      this._tabResizeObs = new ResizeObserver(() => {
        this.updateTabArrows();
        if (this.main) this.scheduleReportBounds();
      });
      this._tabResizeObs.observe(wrap);
      if (wrap.firstElementChild) this._tabResizeObs.observe(wrap.firstElementChild);
      const leading = this.$el.closest('.titlebar')?.querySelector('.titlebar-leading');
      if (leading) this._tabResizeObs.observe(leading);
    },
    updateTabArrows() {
      const wrap = this.$refs.tabbarWrap;
      if (!wrap) {
        this.tabOverflow = false;
        this.tabScrollLeft = false;
        this.tabScrollRight = false;
        return;
      }
      const max = wrap.scrollWidth - wrap.clientWidth;
      // 箭头本身占用的宽度不能算作页签溢出，否则扩宽后会多保留一段距离。
      const arrowsWidth = this.$refs.tabLeftArrow.offsetWidth + this.$refs.tabRightArrow.offsetWidth;
      this.tabOverflow = max - arrowsWidth > 1;
      this.tabScrollLeft = wrap.scrollLeft > 0;
      this.tabScrollRight = wrap.scrollLeft < max - 1;
    },
    scrollTabs(dir) {
      const wrap = this.$refs.tabbarWrap;
      if (!wrap) return;
      const step = Math.max(120, Math.round(wrap.clientWidth * 0.6));
      const max = wrap.scrollWidth - wrap.clientWidth;
      const target = Math.max(0, Math.min(max, wrap.scrollLeft + dir * step));
      wrap.scrollTo({ left: target, behavior: 'smooth' });
    },
    async scrollActiveTabIntoView() {
      this.updateTabArrows();
      // 首次溢出时，左右箭头渲染后才是页签实际可用的宽度。
      await this.$nextTick();
      const wrap = this.$refs.tabbarWrap;
      if (!this.visible || !wrap?.clientWidth) return;
      const target = Array.from(wrap.querySelectorAll('.tab')).find(
        (el) => el.dataset.tabId === this.node.active
      );
      if (!target) return;
      const wr = wrap.getBoundingClientRect();
      const tr = target.getBoundingClientRect();
      if (tr.left < wr.left) wrap.scrollLeft -= Math.ceil(wr.left - tr.left);
      else if (tr.right > wr.right) wrap.scrollLeft += Math.ceil(tr.right - wr.right);
      this.updateTabArrows();
    },
    closeTabById(id) {
      if (tabDrag.tabId || Date.now() < this._tabClickBlockedUntil) return;
      const tab = findTab(id);
      if (!tab) return;
      if (isLiveTab(tab)) {
        this.$confirm(
          t('tab.closeConfirmMsg', { name: tab.title }),
          t('tab.closeConfirmTitle'),
          { confirmButtonText: t('msg.confirm'), cancelButtonText: t('msg.cancel'), type: 'warning' }
        ).then(() => {
          closeTab(id, tab);
        }).catch(() => {});
      } else {
        closeTab(id);
      }
    },
    /** The asset's current SSH method, so a duplicated tab opens with today's settings, not the tab's stale copy. */
    sshSessionTarget(tab) {
      if (!tab) return null;
      const hit = findAsset(tab.assetId);
      if (!hit) return null;
      const method = enabledMethods(hit.asset).find((m) => m.id === (tab.methodId || 'ssh'));
      return method ? { asset: hit.asset, method } : null;
    },
    onTabContextmenu(event, tab) {
      const protocol = getProtocol(tab.kind);
      const isSession = !!(protocol && protocol.component);
      const index = this.tabs.findIndex((tb) => tb.id === tab.id);
      const items = [];
      if (isSession) {
        items.push({ label: t('tab.refresh'), icon: 'Refresh', action: 'refresh', tabId: tab.id });
        if (tab.kind === 'ssh' && this.sshSessionTarget(tab)) {
          items.push({ label: t('tab.copySession'), icon: 'DocumentCopy', action: 'copySession', tabId: tab.id });
        }
        if (this.detachedHost) {
          items.push({ label: t('tab.dockToHost'), icon: 'Position', action: 'dock', tabId: tab.id });
        }
        items.push(
          { label: t('tab.detachToWindow'), icon: 'Rank', action: 'detach', tabId: tab.id },
          { sep: true }
        );
      }
      // 固定页签（首页、AI 工作台）关不掉，也就不该给「关闭当前」
      if (tab.closable) {
        items.push({ label: t('tab.closeCurrent'), icon: 'Close', action: 'closeCurrent', tabId: tab.id });
      }
      items.push({ label: t('tab.closeOthers'), icon: 'CircleClose', action: 'closeOthers', tabId: tab.id });
      // 左侧没有能关的页签时不给「关闭左侧」：固定页签恒在栏首，这条点下去什么也不会发生
      if (this.tabs.slice(0, Math.max(0, index)).some((tb) => tb.closable)) {
        items.push({ label: t('tab.closeLeft'), icon: 'Back', action: 'closeLeft', tabId: tab.id });
      }
      items.push(
        { label: t('tab.closeRight'), icon: 'Right', action: 'closeRight', tabId: tab.id },
        { label: t('tab.closeAll'), icon: 'CircleCloseFilled', action: 'closeAll', tabId: tab.id }
      );
      this.$refs.tabCtxMenu.open(event, items);
    },
    onTabCtxSelect(item) {
      if (!item) return;
      // Bulk operations only reach the tabs this region shows; a detached session owns its own
      // window and ends only when that window closes.
      const visible = this.tabs;
      const index = visible.findIndex((tb) => tb.id === item.tabId);
      if (index < 0) return;
      if (item.action === 'refresh') refreshSessionTab(item.tabId);
      else if (item.action === 'copySession') {
        // 独立窗口不能自己分配页签 id：交给主窗口建好再搬回来。
        if (this.detachedHost) this.copySessionInWindow(item.tabId);
        else {
          const target = this.sshSessionTarget(findTab(item.tabId));
          // 传源页签作锚点：复制出来的页签落进本页签所在区域，紧跟其后。
          if (target) openSshSession(target.asset, target.method, item.tabId);
        }
      }
      else if (item.action === 'dock') this.dockTabToHost(item.tabId);
      else if (item.action === 'detach') this.detachSessionTab(item.tabId);
      else if (item.action === 'closeCurrent') this.closeTabById(item.tabId);
      else if (item.action === 'closeOthers') {
        this.closeTabsBulk(visible.filter((tb) => tb.id !== item.tabId));
      } else if (item.action === 'closeLeft') this.closeTabsBulk(visible.slice(0, index));
      else if (item.action === 'closeRight') this.closeTabsBulk(visible.slice(index + 1));
      else if (item.action === 'closeAll') this.closeTabsBulk(visible);
    },
    closeTabsBulk(targets) {
      const closable = targets.filter((tb) => tb.closable);
      if (!closable.length) return;
      const connected = closable.filter(isLiveTab).length;
      const run = () => closable.forEach((tb) => closeTab(tb.id, tb));
      if (!connected) {
        run();
        return;
      }
      this.$confirm(
        t('tab.closeBulkConfirmMsg', { count: connected }),
        t('tab.closeConfirmTitle'),
        { confirmButtonText: t('msg.confirm'), cancelButtonText: t('msg.cancel'), type: 'warning' }
      ).then(run).catch(() => {});
    },
  },
};
</script>
