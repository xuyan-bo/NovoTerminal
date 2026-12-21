<template>
  <header
    class="titlebar"
    :class="[`is-${platform}`, { 'is-fullscreen': fullscreen, 'is-blurred': !focused, 'is-resizing-sidebar': resizingSidebar, 'is-secondary': !mode }]"
  >
    <div v-if="mode" ref="leadingEl" class="titlebar-leading" :class="{ 'is-aligned': alignSidebar }"
      :style="{ '--asset-tree-width': sidebarWidth + 'px' }">
      <div class="titlebar-mode" :class="{ 'is-ai': mode === 'ai' }" role="group" :aria-label="$t('nav.workMode')">
        <button type="button" :aria-pressed="mode === 'traditional'" :aria-label="$t('nav.terminalMode')"
          :title="$t('nav.terminalMode')" @click="$emit('change-mode', 'traditional')">
          <svg-icon name="terminal" :size="16" />
        </button>
        <button type="button" :aria-pressed="mode === 'ai'" :aria-label="$t('nav.aiMode')"
          :title="$t('nav.aiMode')" @click="$emit('change-mode', 'ai')">
          <svg-icon name="sparkles" :size="16" />
        </button>
      </div>
    </div>
    <transition name="titlebar-tabs">
      <div v-show="mode !== 'ai'" id="main-titlebar-tabs" class="titlebar-tabs" :inert="mode === 'ai'">
        <div
          v-for="seg in titleSegments"
          :key="seg.id"
          class="titlebar-seg"
          :style="seg.style"
        >
          <tab-bar
            :node="seg.node"
            :main="seg.main"
            titlebar
            :tree-hidden="treeHidden"
            :visible="mode !== 'ai'"
            @toggle-tree="$emit('toggle-tree')"
          />
        </div>
      </div>
    </transition>
    <div v-if="mode" v-show="mode === 'ai'" id="workspace-mode-context" class="titlebar-context"></div>
    <div class="titlebar-drag"></div>
    <div v-if="showControls" class="titlebar-controls">
      <button
        type="button"
        class="titlebar-btn"
        :title="$t('win.minimize')"
        :aria-label="$t('win.minimize')"
        @click="minimize"
      >
        <el-icon class="titlebar-icon"><Minus /></el-icon>
      </button>
      <button
        type="button"
        class="titlebar-btn"
        :title="maximized ? $t('win.restore') : $t('win.maximize')"
        :aria-label="maximized ? $t('win.restore') : $t('win.maximize')"
        @click="toggleMaximize"
      >
        <span class="titlebar-size-icon" aria-hidden="true">
          <el-icon class="titlebar-icon" :class="{ 'is-current': !maximized }"><FullScreen /></el-icon>
          <el-icon class="titlebar-icon" :class="{ 'is-current': maximized }"><ScaleToOriginal /></el-icon>
        </span>
      </button>
      <button
        type="button"
        class="titlebar-btn is-close"
        :title="$t('win.close')"
        :aria-label="$t('win.close')"
        @click="close"
      >
        <el-icon class="titlebar-icon"><Close /></el-icon>
      </button>
    </div>
  </header>
</template>

<script>
import TabBar from '@/src/components/panels/TabBar.vue';
import { api, store, layoutMainRegionId } from '@/src/store';

/** 只认 Electron 的三个桌面平台；浏览器预览按 Windows 那套画按钮，方便核对样式 */
const KNOWN_PLATFORMS = ['win32', 'darwin', 'linux'];

/**
 * 主窗口和独立会话窗口共用标题栏，并承载唯一的顶栏页签栏（TabBar）。
 *
 * 三平台差异都在这里收口：
 * - Windows / Linux：整条无边框（主进程 titleBarStyle: hidden），右上角自绘最小化/最大化/关闭。
 * - macOS：主进程 titleBarStyle: hiddenInset 保留系统红绿灯，这里只把左侧让位给它，
 *   进全屏后红绿灯隐藏，让位宽度收回，避免左侧空一大块。
 */
export default {
  name: 'TitleBar',
  emits: ['change-mode', 'toggle-tree'],
  components: { TabBar },
  props: {
    mode: { type: String, default: '' },
    sidebarWidth: { type: Number, default: 0 },
    treeHidden: { type: Boolean, default: false },
    resizingSidebar: { type: Boolean, default: false },
  },
  data() {
    return {
      platform: KNOWN_PLATFORMS.includes(api.platform) ? api.platform : 'win32',
      maximized: false,
      fullscreen: false,
      focused: true,
      leadingRight: 0,
    };
  },
  computed: {
    alignSidebar() {
      return this.mode === 'traditional' && !this.treeHidden;
    },
    /** macOS 的窗口按钮由系统画，自绘按钮组只在另外两个平台出现 */
    showControls() {
      return this.platform !== 'darwin';
    },
    /**
     * 贴着内容区顶边的各区域页签条，按 PaneLayout 实测的各列像素位置铺在标题栏里：
     * 左右分屏时右栏页签条正对其他区域上方；上下分屏时只有上排进标题栏，下排在格内自带。
     */
    titleSegments() {
      const geo = store.paneLayout;
      const layout = store.layout;
      if (!geo || !layout || !Array.isArray(geo.leaves)) return [];
      const groups = new Map();
      (function walk(node) {
        if (!node) return;
        if (node.type === 'group') groups.set(node.id, node);
        else {
          walk(node.a);
          walk(node.b);
        }
      })(layout);
      const mainId = layoutMainRegionId();
      const contentRight = geo.left + geo.width;
      const controlsW = this.showControls ? 138 : 0;
      const leadRight = Math.ceil(this.leadingRight);
      return geo.leaves
        .filter((leaf) => groups.has(leaf.id) && leaf.width > 0 && Math.abs(leaf.top - geo.top) < 1.5)
        .sort((a, b) => a.left - b.left)
        .map((leaf) => {
          const leafLeft = Math.round(leaf.left);
          // Electron 的拖窗区域包含 padding，页签段本身也必须避开模式开关。
          const left = Math.max(leafLeft, leadRight);
          const style = { left: left + 'px', width: Math.max(0, leaf.width - (left - leafLeft)) + 'px' };
          if (controlsW && leaf.left + leaf.width >= contentRight - 1) style.paddingRight = controlsW + 'px';
          return { id: leaf.id, node: groups.get(leaf.id), main: leaf.id === mainId, style };
        });
    },
  },
  created() {
    // 取消订阅函数不是响应式数据，按仓库约定在 created 里显式占位
    this._offState = null;
  },
  mounted() {
    this._offState = api.onWindowState && api.onWindowState((state) => this.applyState(state));
    if (api.windowState) {
      api.windowState().then((state) => this.applyState(state)).catch(() => {});
    }
    this._leadingObsEl = null;
    this._leadingResizeObs = null;
    this.measureLeading();
    this.syncLeadingObserver();
  },
  updated() {
    this.syncLeadingObserver();
    this.measureLeading();
  },
  beforeUnmount() {
    if (this._offState) this._offState();
    if (this._leadingResizeObs) this._leadingResizeObs.disconnect();
  },
  methods: {
    /** 标题栏左侧让位（侧栏/模式开关）的真实右边界，分段页签内容要让过它；实测而非按 props 猜，侧栏收起时它仍可能占位。 */
    measureLeading() {
      const el = this.$refs.leadingEl;
      const right = el && el.getBoundingClientRect ? el.getBoundingClientRect().right : 0;
      if (Math.abs(right - this.leadingRight) > 0.5) this.leadingRight = right;
    },
    syncLeadingObserver() {
      const el = this.$refs.leadingEl || null;
      if (el === this._leadingObsEl) return;
      if (this._leadingResizeObs) this._leadingResizeObs.disconnect();
      this._leadingObsEl = el;
      this._leadingResizeObs = null;
      if (el && window.ResizeObserver) {
        this._leadingResizeObs = new ResizeObserver(() => this.measureLeading());
        this._leadingResizeObs.observe(el);
      }
    },
    applyState(state) {
      if (!state) return;
      if (typeof state.maximized === 'boolean') this.maximized = state.maximized;
      if (typeof state.fullscreen === 'boolean') this.fullscreen = state.fullscreen;
      if (typeof state.focused === 'boolean') this.focused = state.focused;
    },
    minimize() {
      if (api.appMinimize) api.appMinimize().catch(() => {});
    },
    toggleMaximize() {
      if (!api.toggleMaximize) return;
      api.toggleMaximize()
        .then((res) => {
          // 主进程返回的点按结果比事件更早到，先就地更新，图标不会等广播
          if (res && typeof res.maximized === 'boolean') this.maximized = res.maximized;
        })
        .catch(() => {});
    },
    close() {
      // 走主进程的 win.close()：页签关闭确认与「最小化到托盘」偏好都在那条链路上
      if (api.closeWindow) api.closeWindow().catch(() => {});
    },
  },
};
</script>
