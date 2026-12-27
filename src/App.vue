<template>
  <el-config-provider :locale="epLocale">
  <div class="app-root" :class="{ 'is-sftp': isSftpRoute, 'is-window': isGroupRoute }">
    <title-bar v-if="isGroupRoute" />
    <sftp-page v-if="isSftpRoute" />
    <session-window v-else-if="isGroupRoute" :group-id="groupQuery.gid || ''" />
    <template v-else>
    <title-bar
      :mode="workspaceMode"
      :sidebar-width="sidebarWidth"
      :tree-hidden="treeHidden"
      :resizing-sidebar="resizing"
      @change-mode="workspaceMode = $event"
      @toggle-tree="treeHidden = !treeHidden"
    />
    <div class="mode-stage">
      <transition name="mode-view">
        <div v-show="workspaceMode === 'traditional'" class="body-row mode-surface" :inert="workspaceMode !== 'traditional'">
          <div
            class="asset-tree-slot"
            :class="{ 'is-collapsed': treeHidden, 'is-resizing': resizing }"
            :style="{ '--asset-tree-width': sidebarWidth + 'px' }"
            :inert="treeHidden"
          >
            <side-bar :style="sidebarStyle" />
          </div>
          <div
            class="sidebar-resizer workspace-resizer"
            :class="{ active: resizing }"
            @mousedown="startResize"
          ></div>
          <section class="main">
            <pane-layout
              v-if="mainLayout"
              :node="mainLayout"
              root
              titlebar-tabs
              :visible="workspaceMode === 'traditional'"
              :tree-hidden="treeHidden"
              @toggle-tree="treeHidden = !treeHidden"
            />
          </section>
        </div>
      </transition>
      <transition name="mode-view">
        <div
          v-if="aiWorkspace || workspaceMode === 'ai'"
          v-show="workspaceMode === 'ai'"
          v-loading="aiLoading"
          class="mode-surface ai-mode-surface"
          :aria-busy="aiLoading"
          :inert="workspaceMode !== 'ai'"
        >
          <component
            v-if="aiWorkspace"
            :is="aiWorkspace"
            :key="aiLibraryRevision"
            :default-side-width="sidebarWidth"
          />
        </div>
      </transition>
    </div>

    <settings-dialog />
    <credential-dialog />
    <backup-dialog />
    <log-dialog />
    <asset-dialog />
    <method-auth-dialog />
    <group-dialog />
    <method-advanced-dialog />
    <close-prompt-dialog />
    <update-dialog />
    </template>
    <!-- 连接时的凭证询问与服务器交互认证一样，必须每个宿主窗口都挂着：
         SFTP 面板窗口和拆分出去的会话窗口都要能回答，否则请求没人接、等到超时连接直接失败 -->
    <ssh-auth-dialog />
    <connect-auth-dialog />
  </div>
  </el-config-provider>
</template>

<script>
import { defineAsyncComponent, markRaw } from 'vue';
import SideBar from '@/src/components/panels/SideBar.vue';
import TitleBar from '@/src/components/panels/TitleBar.vue';
import PaneLayout from '@/src/components/session/PaneLayout.vue';
import SettingsDialog from '@/src/components/dialogs/SettingsDialog.vue';
import CredentialDialog from '@/src/components/dialogs/CredentialDialog.vue';
import BackupDialog from '@/src/components/dialogs/BackupDialog.vue';
import LogDialog from '@/src/components/dialogs/LogDialog.vue';
import AssetDialog from '@/src/components/dialogs/AssetDialog.vue';
import GroupDialog from '@/src/components/dialogs/GroupDialog.vue';
import MethodAdvancedDialog from '@/src/components/dialogs/MethodAdvancedDialog.vue';
import MethodAuthDialog from '@/src/components/dialogs/MethodAuthDialog.vue';
import ConnectAuthDialog from '@/src/components/dialogs/ConnectAuthDialog.vue';
import ClosePromptDialog from '@/src/components/dialogs/ClosePromptDialog.vue';
import UpdateDialog from '@/src/components/dialogs/UpdateDialog.vue';
import SshAuthDialog from '@/src/components/dialogs/SshAuthDialog.vue';
import { store, api, refresh, onStoreChanged, applyDetached, dropDetachedTab, applyTabState, openCopyForGroup, checkForUpdates, bindUpdateEvents, connectAsset, connectionErrorMessage, unwrap } from '@/src/store';
import { t, applySettings, elementLocale } from '@/src/i18n';
import { applyAppearance, reapplyAppearance, watchSystemTheme } from '@/src/lib/appearance';
import { installShortcuts } from '@/src/lib/shortcuts';

const MIN_SIDEBAR_W = 180;
const MAX_SIDEBAR_W = 640;
const SIDEBAR_W_KEY = 'novoterminal.sidebarWidth';
const DEFAULT_SIDEBAR_RATIO = 0.18;
const DEFAULT_SIDEBAR_MIN = 220;
const DEFAULT_SIDEBAR_MAX = 400;

function defaultSidebarWidth() {
  const w = Math.round(window.innerWidth * DEFAULT_SIDEBAR_RATIO);
  return Math.min(DEFAULT_SIDEBAR_MAX, Math.max(DEFAULT_SIDEBAR_MIN, w));
}
// 适配器 id → 客户端可执行文件名，用于会话结束提示；专有名词，不翻译
const RDP_CLIENT_NAMES = {
  'rdp-windows-mstsc': 'mstsc',
  'rdp-xfreerdp': 'xfreerdp',
  'rdp-wfreerdp': 'wfreerdp',
};

function parseHashRoute(prefix) {
  const h = String((typeof location !== 'undefined' && location.hash) || '').replace(/^#\/?/, '');
  if (!h.startsWith(prefix)) return null;
  const qIdx = h.indexOf('?');
  const qs = qIdx >= 0 ? h.slice(qIdx + 1) : '';
  const out = {};
  qs.split('&').forEach((pair) => {
    if (!pair) return;
    const [k, v] = pair.split('=');
    out[decodeURIComponent(k || '')] = decodeURIComponent(v || '');
  });
  return out;
}

export default {
  name: 'App',
  components: {
    SideBar,
    TitleBar,
    PaneLayout,
    SettingsDialog,
    CredentialDialog,
    BackupDialog,
    LogDialog,
    AssetDialog,
    GroupDialog,
    MethodAdvancedDialog,
    MethodAuthDialog,
    ConnectAuthDialog,
    ClosePromptDialog,
    UpdateDialog,
    SshAuthDialog,
    SftpPage: defineAsyncComponent(() => import('@/src/components/views/SftpPage.vue')),
    SessionWindow: defineAsyncComponent(() => import('@/src/components/views/SessionWindow.vue')),
  },
  data() {
    const defaultSideWidth = defaultSidebarWidth();
    return {
      aiWorkspace: null,
      aiLoading: false,
      defaultSideWidth,
      sidebarWidth: defaultSideWidth,
      resizing: false,
      isSftpRoute: !!parseHashRoute('sftp'),
      groupQuery: parseHashRoute('window') || {},
      isGroupRoute: !!parseHashRoute('window'),
    };
  },
  computed: {
    aiLibraryRevision() {
      return store.aiLibraryRevision;
    },
    workspaceMode: {
      get() {
        return store.workspaceMode;
      },
      set(mode) {
        store.workspaceMode = mode;
      },
    },
    /** 资产树的显隐放在 store 里，侧栏按钮与快捷键共用同一状态 */
    treeHidden: {
      get() {
        return store.treeHidden;
      },
      set(value) {
        store.treeHidden = value;
      },
    },
    sidebarStyle() {
      return {
        width: this.sidebarWidth + 'px',
        flex: '0 0 ' + this.sidebarWidth + 'px',
      };
    },
    epLocale() {
      // localeTick 是语言切换的唯一响应来源，这里读一下才会重新求值
      void store.localeTick;
      return elementLocale();
    },
    mainLayout() {
      return store.layout;
    },
  },
  watch: {
    workspaceMode(mode) {
      if (mode === 'ai') this.loadAiWorkspace();
    },
  },
  created() {
    this._externalReading = false;
    this._externalDirty = false;
    this._disposed = false;
    if (this.workspaceMode === 'ai') this.loadAiWorkspace();
    this._onHash = () => {
      const q = parseHashRoute('sftp');
      this.isSftpRoute = !!q;
      const g = parseHashRoute('window');
      this.groupQuery = g || {};
      this.isGroupRoute = !!g;
    };
    window.addEventListener('hashchange', this._onHash);
    this._offAiLibrary = api.onAiEvent?.((event) => {
      if (event?.type === 'library-changed') store.aiLibraryRevision += 1;
    });
    // 快捷键分发挂在这个根组件上：主窗口、独立会话窗口、SFTP 面板窗口都渲染 App
    this._offShortcuts = installShortcuts(this.toggleWorkspaceMode, {
      isMainWindow: () => !this.isSftpRoute && !this.isGroupRoute,
    });
    try {
      const saved = Number(localStorage.getItem(SIDEBAR_W_KEY));
      if (saved >= MIN_SIDEBAR_W && saved <= MAX_SIDEBAR_W) this.sidebarWidth = saved;
    } catch (_) {}
    if (!this.isSftpRoute && !this.isGroupRoute) {
      this._offExternalSsh = api.onExternalSshPending?.(() => this.consumeExternalSsh());
      this.$nextTick(this.consumeExternalSsh);
      if (store.snapshot.settings) applySettings(store.snapshot.settings);
      this._off = api.onSessionState && api.onSessionState((payload) => this.onSession(payload));
      this._offDetached =
        api.onSessionDetached &&
        api.onSessionDetached((payload) => {
          if (!payload) return;
          applyDetached(payload.tabId, !!payload.detached);
        });
      this._offClosedWindow =
        api.onSessionClosed &&
        api.onSessionClosed((payload) => {
          if (payload && payload.tabId) dropDetachedTab(payload.tabId);
        });
      // 独立窗口才是页签的连接宿主；这里同步它回灌的状态，收回后小圆点与关闭确认才是新的。
      this._offTabState =
        api.onSessionTabState &&
        api.onSessionTabState((payload) => applyTabState(payload));
      // 独立窗口的"复制会话"由本窗口分配页签 id，建好立刻交回那个窗口，连接由它自己发起。
      this._offTabCopy =
        api.onSessionTabCopyRequest &&
        api.onSessionTabCopyRequest((payload) => {
          if (payload && payload.tab) openCopyForGroup(payload.tab, payload.groupId, payload.requestId);
        });
      this._offStore =
        api.onStoreChanged &&
        api.onStoreChanged(onStoreChanged);
      // 错开首屏渲染再出网；检查失败、没有新版、或用户已忽略该版本都不打扰
      this._updateTimer = setTimeout(() => {
        if ((store.snapshot.settings || {}).autoUpdateCheck === false) return;
        checkForUpdates(true).catch(() => {});
      }, 3000);
    }
    // 每个窗口都要应用主题广播，标题栏和面板共用对应窗口的主题变量。
    this._offTheme =
      api.onThemeChanged &&
      api.onThemeChanged((payload) => {
        if (!payload || (!payload.theme && !payload.appearance)) return;
        // 保存后的广播携带整组外观字段；老负载只带 theme 时也要能退回纯主题切换
        applyAppearance(payload.appearance || { theme: payload.theme });
        // 终端配色与不透明度也走外观广播落到本地快照，终端页据此重贴主题（其它窗口不会重新拉设置）。
        // 预览广播是临时效果：写进快照会让设置页取消时"回滚"到预览值，未保存的效果就留下了。
        if (payload.appearance && !payload.preview && store.snapshot.settings) {
          Object.assign(store.snapshot.settings, payload.appearance);
        }
        store.themeTick++;
      });
    // 更新进度由主进程广播，三个窗口都收：弹窗可能开在任一个窗口里
    this._offUpdate = bindUpdateEvents();
    // 系统明暗翻转：从「深色」切到「跟随系统」时，要等主进程改完 nativeTheme.themeSource
    // 这一刻才真正跟随系统，所以外观必须在这里按新明暗重贴一遍（未保存的预览也保持）。
    this._offSystemTheme = watchSystemTheme(() => {
      reapplyAppearance();
      // 主题类写在 DOM 上，跟随系统换肤不经过 store 刷新，界面靠这个 tick 重取颜色
      store.themeTick++;
    });
  },
  beforeUnmount() {
    this._disposed = true;
    if (this._offExternalSsh) this._offExternalSsh();
    if (this._onHash) window.removeEventListener('hashchange', this._onHash);
    if (this._offShortcuts) this._offShortcuts();
    if (this._updateTimer) clearTimeout(this._updateTimer);
    if (this._off) this._off();
    if (this._offDetached) this._offDetached();
    if (this._offClosedWindow) this._offClosedWindow();
    if (this._offTabState) this._offTabState();
    if (this._offTabCopy) this._offTabCopy();
    if (this._offStore) this._offStore();
    if (this._offAiLibrary) this._offAiLibrary();
    if (this._offTheme) this._offTheme();
    if (this._offUpdate) this._offUpdate();
    if (this._offSystemTheme) this._offSystemTheme();
  },
  methods: {
    async loadAiWorkspace() {
      if (this.aiWorkspace || this.aiLoading) return;
      this.aiLoading = true;
      try {
        const { default: view } = await import('@/src/components/views/AiWorkspaceView.vue');
        if (!this._disposed && this.workspaceMode === 'ai') this.aiWorkspace = markRaw(view);
      } catch (error) {
        if (this._disposed) return;
        api.logWrite?.({
          level: 'error',
          source: 'renderer',
          message: 'AI workspace load failed',
          meta: { message: error.message },
        }).catch(() => {});
        if (this.workspaceMode === 'ai') {
          this.workspaceMode = 'traditional';
          this.$message.error(t('nav.aiLoadFailed'));
        }
      } finally {
        if (!this._disposed) this.aiLoading = false;
      }
    },
    async consumeExternalSsh() {
      if (this._disposed) return;
      this._externalDirty = true;
      if (this._externalReading) return;
      this._externalReading = true;
      try {
        while (this._externalDirty) {
          this._externalDirty = false;
          const result = unwrap(await api.externalSshTake());
          if (this._disposed) return;
          for (const code of result.errors) this.$message.error(connectionErrorMessage({ code }));
          for (const asset of result.assets) {
            store.workspaceMode = 'traditional';
            await connectAsset(asset, { ...asset.methods.ssh, id: 'ssh' });
          }
        }
      } catch (error) {
        if (!this._disposed) this.$message.error(connectionErrorMessage(error));
      } finally {
        this._externalReading = false;
      }
    },
    toggleWorkspaceMode(repeat) {
      if (this.isSftpRoute || this.isGroupRoute) return false;
      if (!repeat) this.workspaceMode = this.workspaceMode === 'ai' ? 'traditional' : 'ai';
      return true;
    },
    /** Drag the divider between the asset tree and the right pane */
    startResize(e) {
      if (e.button !== 0) return;
      e.preventDefault();
      this.resizing = true;
      const startX = e.clientX;
      const startW = this.sidebarWidth;
      const onMove = (ev) => {
        const w = startW + (ev.clientX - startX);
        this.sidebarWidth = Math.max(MIN_SIDEBAR_W, Math.min(MAX_SIDEBAR_W, w));
      };
      const onUp = () => {
        this.resizing = false;
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        try {
          localStorage.setItem(SIDEBAR_W_KEY, String(this.sidebarWidth));
        } catch (_) {}
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    },
    async onSession(payload) {
      if (payload && payload.type === 'ended') {
        await refresh().catch(() => {});
        const client = RDP_CLIENT_NAMES[payload.client] || 'RDP';
        this.$message.info(t('msg.sessionEnded', { client }));
      }
      if (payload && payload.type === 'error') {
        this.$message.error(payload.message || payload.code || t('err.connect'));
      }
    },
  },
};
</script>
