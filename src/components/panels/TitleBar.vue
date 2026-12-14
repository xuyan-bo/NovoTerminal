<template>
  <header
    class="titlebar"
    :class="[`is-${platform}`, { 'is-fullscreen': fullscreen, 'is-blurred': !focused }]"
  >
    <div class="titlebar-brand">
      <img class="titlebar-logo" :src="logo" alt="" draggable="false" />
      <span class="titlebar-name">NovoTerminal</span>
    </div>
    <!-- 中间整段是纯拖拽区：双击最大化与贴边吸附由系统在标题区域上处理 -->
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
        <el-icon class="titlebar-icon">
          <ScaleToOriginal v-if="maximized" />
          <FullScreen v-else />
        </el-icon>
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
import logoUrl from '../../assets/logo.svg';
import { api } from '../../store';

/** 只认 Electron 的三个桌面平台；浏览器预览按 Windows 那套画按钮，方便核对样式 */
const KNOWN_PLATFORMS = ['win32', 'darwin', 'linux'];

/**
 * 主窗口的标题栏。独立会话窗口与 SFTP 窗口保留原生标题栏，不渲染本组件。
 *
 * 三平台差异都在这里收口：
 * - Windows / Linux：整条无边框（主进程 titleBarStyle: hidden），右上角自绘最小化/最大化/关闭。
 * - macOS：主进程 titleBarStyle: hiddenInset 保留系统红绿灯，这里只把左侧让位给它，
 *   进全屏后红绿灯隐藏，让位宽度收回，避免左侧空一大块。
 */
export default {
  name: 'TitleBar',
  data() {
    return {
      logo: logoUrl,
      platform: KNOWN_PLATFORMS.includes(api.platform) ? api.platform : 'win32',
      maximized: false,
      fullscreen: false,
      focused: true,
    };
  },
  computed: {
    /** macOS 的窗口按钮由系统画，自绘按钮组只在另外两个平台出现 */
    showControls() {
      return this.platform !== 'darwin';
    },
  },
  created() {
    // 取消订阅函数不是响应式数据，按仓库约定在 created 里显式占位
    this._offState = null;
  },
  mounted() {
    this._offState = api.onWindowState && api.onWindowState((state) => this.applyState(state));
    // 子窗口没有自绘栏，但主窗口可能在最大化状态下重启恢复：先取一次当前状态再渲染图标
    if (api.windowState) {
      api.windowState().then((state) => this.applyState(state)).catch(() => {});
    }
  },
  beforeUnmount() {
    if (this._offState) this._offState();
  },
  methods: {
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
