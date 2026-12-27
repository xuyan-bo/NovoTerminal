<template>
  <div ref="wrapEl" class="ssh-term-wrap">
    <!-- 全屏时的底层：应用底色 + 背景图。原生全屏后元素脱离页面上下文，
         靠真实 DOM 层铺底比依赖 :fullscreen 伪类稳定 -->
    <div v-show="isFullscreen" ref="fsBgEl" class="fs-bg" aria-hidden="true"></div>
    <!-- 终端底色层：窗口内叠在页面背景上；全屏时改由 xterm 自己画，避免依赖层是否渲染 -->
    <div v-show="!isFullscreen" ref="tintEl" class="fs-tint" aria-hidden="true"></div>
    <div v-show="solePanel" class="ssh-toolbar">
      <span class="pill" :class="methodId === 'telnet' ? 'telnet' : 'ssh'">{{ shortLabel }}</span>
      <span class="ssh-status" :class="status">{{ statusText }}</span>
      <span class="ssh-meta">{{ title }}</span>
      <el-tooltip :content="$t('ssh.fullscreenTip')" placement="top">
        <button
          type="button"
          class="gear-icon-btn"
          @click="onToggleFullscreen"
        >
          <svg-icon :name="isFullscreen ? 'fullscreen-out' : 'fullscreen-in'" />
        </button>
      </el-tooltip>
      <el-tooltip v-if="methodId === 'ssh' && !temporary" :content="$t('sftp.openTip')" placement="top">
        <button
          type="button"
          class="gear-icon-btn"
          :disabled="!assetId"
          @click="openSftp"
        >
          <svg-icon name="folder-download" />
        </button>
      </el-tooltip>
      <el-popconfirm
        v-if="!isDisconnected"
        :title="$t('msg.confirmDisconnect')"
        :confirm-button-text="$t('msg.confirm')"
        :cancel-button-text="$t('msg.cancel')"
        :width="240"
        placement="top"
        @confirm="onDisconnectConfirm"
      >
        <template #reference>
          <button type="button" class="gear-icon-btn is-danger">
            <svg-icon name="link-broken" />
          </button>
        </template>
      </el-popconfirm>
      <el-tooltip v-else :content="connToggleTip" placement="top">
        <button type="button" class="gear-icon-btn" @click="onConnToggle">
          <svg-icon name="link" />
        </button>
      </el-tooltip>
    </div>
    <div class="ssh-body">
      <div class="ssh-term-main">
        <button
          v-if="solePanel && methodId === 'ssh' && !temporary"
          type="button"
          class="monitor-toggle"
          :class="{ active: monitorOpen }"
          :title="$t('monitor.toggleTip')"
          @click="toggleMonitor"
        >
          <svg-icon name="monitor-pulse" :size="15" />
        </button>
        <button
          v-if="solePanel && aiEnabled && methodId === 'ssh'"
          type="button"
          class="monitor-toggle ai-toggle"
          :class="{ active: aiOpen, busy: aiRunning }"
          :title="$t('ai.toggleTip')"
          @click="toggleAi"
        >
          <svg-icon name="ai" :size="15" />
          <span v-if="aiUnread" class="ai-unread">{{ aiUnread > 9 ? '9+' : aiUnread }}</span>
        </button>
        <div ref="termEl" class="ssh-term" :class="{ 'fs-fill': isFullscreen }"></div>
        <div v-show="findOpen" class="find-bar">
          <input
            ref="findInput"
            v-model="findText"
            class="find-input"
            type="text"
            spellcheck="false"
            :class="{ 'no-match': findMiss }"
            :placeholder="$t('term.find')"
            @input="onFindInput"
            @keydown.enter.prevent="runFind($event.shiftKey)"
            @keydown.esc.prevent="closeFind"
          />
          <span class="find-count" :class="{ 'no-match': findMiss }">{{ findCountText }}</span>
          <button type="button" class="find-btn" :title="$t('term.findPrevTip')" @click="runFind(true)"><el-icon aria-hidden="true"><ArrowUp /></el-icon></button>
          <button type="button" class="find-btn" :title="$t('term.findNextTip')" @click="runFind(false)"><el-icon aria-hidden="true"><ArrowDown /></el-icon></button>
          <span class="find-sep"></span>
          <button type="button" class="find-btn" :class="{ active: findCase }" :title="$t('term.findCaseTip')" @click="toggleFindCase">Cc</button>
          <button type="button" class="find-btn" :class="{ active: findWord }" :title="$t('term.findWordTip')" @click="toggleFindWord">W</button>
          <button type="button" class="find-btn" :class="{ active: findRegex }" :title="$t('term.findRegexTip')" @click="toggleFindRegex">.*</button>
          <span class="find-sep"></span>
          <button type="button" class="find-btn" :title="$t('term.findCloseTip')" @click="closeFind"><el-icon aria-hidden="true"><Close /></el-icon></button>
        </div>
      </div>
      <div v-show="solePanel" class="ssh-monitor-host" :class="{ open: sideOpen, dragging: monitorDragging || sideDragging }" :style="monitorHostStyle">
        <div
          v-show="sideOpen"
          ref="monitorSplitter"
          class="monitor-splitter"
          @mousedown="onSplitStart"
        >
          <span class="grip"></span>
        </div>
        <div class="ssh-side-col">
          <div v-show="monitorOpen" class="ssh-side-pane" :style="monitorPaneStyle">
            <ssh-monitor-panel
              v-if="monitorEver"
              ref="monitorPanel"
              :state="monitorState"
              :meta="monitorMeta"
              :snapshot="monitorSnapshot"
              :interval-sec="monitorIntervalSec"
              @close="closeMonitor"
              @interval-change="onMonitorInterval"
            />
          </div>
          <div v-if="monitorOpen && aiOpen" class="side-hsplit" @mousedown="onSideSplitStart"><i></i></div>
          <div v-show="aiOpen" class="ssh-side-pane" :style="aiPaneStyle">
            <ai-assistant-panel
              v-if="aiEver"
              :key="aiLibraryRevision"
              ref="aiPanel"
              :session-id="liveSessionId || ''"
              :tab-id="sessionId"
              :connected="status === 'ready'"
              :host-text="title"
              :cwd="oscCwd"
              :read-screen="readScreenText"
              :open="aiOpen"
              @close="closeAi"
              @need-input="onAiNeedInput"
              @running-change="aiRunning = $event"
            />
          </div>
        </div>
      </div>
    </div>
    <transition name="fs-hint">
      <div v-if="fsHint" class="fs-hint">
        <kbd>Esc</kbd><span>{{ $t('ssh.fullscreenExitHint') }}</span>
      </div>
    </transition>
    <ctx-menu ref="termCtx" @select="onTermCtxSelect" />
    <ai-selection-popover
      v-if="aiPopover"
      :key="aiPopover.key"
      :mode="aiPopover.mode"
      :text="aiPopover.text"
      :x="aiPopover.x"
      :y="aiPopover.y"
      @close="aiPopover = null"
    />
  </div>
</template>

<script>
import { defineAsyncComponent } from 'vue';
import { api, unwrap, store, takeSessionHandover, connectionErrorMessage } from '@/src/store';
import { t } from '@/src/i18n';
import CtxMenu from '@/src/components/common/CtxMenu.vue';
import AiSelectionPopover from '@/src/components/common/AiSelectionPopover.vue';
import createFullscreenMixin from '@/src/components/session/fullscreen';
import appearanceMethods from '@/src/components/session/terminal/appearance';
import runtimeMethods from '@/src/components/session/terminal/runtime';
import clipboardMethods from '@/src/components/session/terminal/clipboard';
import searchMethods from '@/src/components/session/terminal/search';
import resizeMethods from '@/src/components/session/terminal/resize';
import activityMethods from '@/src/components/session/terminal/activity';
import connectionMethods from '@/src/components/session/terminal/connection';
import sidePaneMethods from '@/src/components/session/terminal/sidePane';

import '@xterm/xterm/css/xterm.css';

/** 页签状态点：ended 与 idle 同样归为未连接的灰色。 */
const DOT_STATE = { connecting: 'connecting', ready: 'ready', error: 'error' };

export default {
  name: 'TerminalView',
  emits: ['connection', 'session'],
  components: {
    CtxMenu,
    AiSelectionPopover,
    SshMonitorPanel: defineAsyncComponent(() => import('@/src/components/panels/SshMonitorPanel.vue')),
    AiAssistantPanel: defineAsyncComponent(() => import('@/src/components/panels/AiAssistantPanel.vue')),
  },
  mixins: [createFullscreenMixin({
    fallbackClass: 'is-terminal-fullscreen',
    onResize() { this.scheduleFit(); },
  })],
  props: {
    sessionId: { type: String, required: true },
    assetId: { type: String, required: true },
    temporary: { type: Boolean, default: false },
    methodId: { type: String, default: 'ssh' },
    /** Set when this instance should re-host an already open session instead of connecting. */
    attachSessionId: { type: String, default: '' },
    title: { type: String, default: '' },
    /** true when this terminal tab is the active view — keep session, only refit */
    active: { type: Boolean, default: true },
  },
  data() {
    return {
      status: 'idle',
      statusDetail: '',
      liveSessionId: null,
      term: null,
      fit: null,
      offData: null,
      offState: null,
      ro: null,
      roTerm: null,
      monitorOpen: false,
      monitorEver: false,
      monitorState: 'probing',
      monitorMeta: null,
      monitorSnapshot: null,
      monitorWidth: 36,
      monitorDragging: false,
      monitorIntervalSec: null,
      oscCwd: '',
      aiOpen: false,
      aiEver: false,
      /** 面板在跑回合时半圆亮提示点；回合归属主进程，收起面板也不会停。 */
      aiRunning: false,
      /** 面板收起时到达的审批/反问数，角标亮一下随后随自动展开清零。 */
      aiUnread: 0,
      /** 两个面板同时打开时的高度分配（监控占比 %），拖拽中间横条调整。 */
      sideSplit: 52,
      sideDragging: false,
      findOpen: false,
      findText: '',
      findCase: false,
      findWord: false,
      findRegex: false,
      findIndex: -1,
      findCount: 0,
      aiPopover: null,
    };
  },
  computed: {
    aiLibraryRevision() {
      return store.aiLibraryRevision;
    },
    /** 页签独占整个面板（布局是单一区域、未分屏）才展示按钮栏/状态与监控、AI；分屏阵列里隐藏为纯终端。 */
    solePanel() {
      const layout = store.layout;
      return !layout || layout.type === 'group';
    },
    /** 「启用助手」开关已取消：助手恒可用，旧配置里存过 enabled:false 的也按开启处理。 */
    aiEnabled() {
      return !this.temporary;
    },
    /** 全局终端配色：设置保存或其它窗口广播回来后，靠它触发终端重贴主题 */
    terminalTheme() {
      return (store.snapshot.settings || {}).terminalTheme || null;
    },
    /** 全局不透明度：变化时终端背景的 alpha 也要跟着改 */
    uiOpacity() {
      const raw = Number((store.snapshot.settings || {}).uiOpacity);
      return Number.isFinite(raw) ? raw : 1;
    },
    /** 右键菜单里的 AI 项只在配置了模型服务时出现。 */
    aiConfigured() {
      if (this.temporary) return false;
      const ai = (store.snapshot.settings || {}).ai;
      if (!ai || !Array.isArray(ai.services)) return false;
      return ai.services.some((s) => s && Array.isArray(s.models) && s.models.length > 0);
    },
    /** 监控与 AI 共用右侧这一列，任一打开就占宽，避免把终端挤两次。 */
    sideOpen() {
      return this.monitorOpen || this.aiOpen;
    },
    monitorHostStyle() {
      const pct = this.sideOpen ? this.monitorWidth : 0;
      return { width: pct + '%', flexBasis: pct + '%' };
    },
    monitorPaneStyle() {
      return this.monitorOpen && this.aiOpen ? { flex: '0 0 ' + this.sideSplit + '%' } : {};
    },
    aiPaneStyle() {
      return this.monitorOpen && this.aiOpen ? { flex: '1 1 0%' } : {};
    },
    localeTick() {
      return store.localeTick;
    },
    shortLabel() {
      return this.methodId === 'ssh' ? 'SSH' : String(this.methodId || '').toUpperCase();
    },
    statusText() {
      // 状态没变、只换语言时这个 computed 不会重算，必须显式依赖 localeTick
      void this.localeTick;
      const map = {
        idle: t('ssh.status.idle'),
        connecting: t('ssh.status.connecting'),
        ready: t('ssh.status.ready'),
        ended: t('ssh.status.ended'),
        error: t('ssh.status.error'),
      };
      return (map[this.status] || this.status) + (this.statusDetail ? ' · ' + this.statusDetail : '');
    },
    /** ended/error → show reconnect; connecting/ready/idle → show disconnect */
    isDisconnected() {
      return this.status === 'ended' || this.status === 'error';
    },
    connToggleTip() {
      void this.localeTick;
      return this.isDisconnected ? t('ssh.reconnect') : t('ssh.disconnect');
    },
    /** 有输入却零命中：输入框与计数一起标红（含正则非法）。 */
    findMiss() {
      return !!this.findText && this.findCount === 0;
    },
    findCountText() {
      void this.localeTick;
      if (!this.findText) return '';
      if (this.findCount === 0) return t('term.findNoMatch');
      if (this.findIndex < 0) return this.findCount + '+';
      return (this.findIndex + 1) + '/' + this.findCount;
    },
  },
  watch: {
    terminalTheme: {
      deep: true,
      handler() {
        if (this.term) this.syncSurface(this.getAssetTheme());
      },
    },
    uiOpacity() {
      if (this.term) this.syncSurface(this.getAssetTheme());
    },
    isFullscreen(val) {
      this.applyTermSurface(val);
    },
    status(val) {
      const connected = val === 'connecting' || val === 'ready';
      const tab = store.tabs.find((t) => t.id === this.sessionId);
      if (tab) tab.connState = DOT_STATE[val] || 'idle';
      this.$emit('connection', connected);
      if (val === 'ready') {
        if (this.monitorOpen && this.monitorState !== 'live') this.startMonitor();
      } else if (val === 'ended' || val === 'error') {
        if (this.monitorOpen) {
          this.stopMonitor();
          this.monitorState = 'offline';
        }
      }
    },
    // Tab switched back → layout is visible again; refit only, do NOT reconnect
    active(v) {
      if (v) {
        this.clearTabActivity();
        this._lastW = 0;
        this._lastH = 0;
        this.$nextTick(() => {
          // 隐藏期间容器是 display:none，尺寸为 0，doFit 一律跳过，终端还停在旧列宽上。
          // 切回来这一帧必须先按真实尺寸对齐再交给浏览器绘制：走 scheduleFit 的防抖会晚一拍，
          // 用户看到的就是先按旧尺寸画一帧、随后整体跳一下。
          this.doFit();
          // 合屏/分屏回收要过一两帧才把尺寸定稳，差几个像素就会让行数取整多出一行；
          // 尺寸缓存又会压住后续重算，于是只能靠手动再切一次页签修好。这里自己收敛几帧。
          this.settleFit();
          this.scheduleFit();
          // xterm only receives keystrokes while focused; tab switches can steal it
          if (this.term) {
            try {
              this.term.focus();
            } catch (_) {}
          }
        });
      }
    },
  },
  created() {
    this._disposed = false;
    this._connectVersion = 0;
    this._monitorGen = 0;
    this._monitorUiPromise = null;
    this._monitorUiRestored = false;
    this._monitorIntervalRevision = 0;
    this._handedOff = false;
    this._aiUnreadTimer = null;
    this._inputSubscriptions = [];
    this._offMonitor = null;
    this._offMonitorEnd = null;
    this._splitMove = null;
    this._ctxSel = '';
    this._ctxPoint = null;
    this._splitUp = null;
    this._sideMove = null;
    this._sideUp = null;
    this._offOsc7 = null;
    this.search = null;
    this._offSearchResults = null;
    this._findDebounce = 0;
    this._xtermTheme = null;
    this._watched = false;
    this._watchAt = 0;
  },
  mounted() {
    this._fitTimer = null;
    this._rsTimer = null;
    this._replayPending = 0;
    this._lastW = 0;
    this._lastH = 0;
    this._sentCols = 0;
    this._sentRows = 0;
    this._fitting = false;
    this.initTerm();
    if (this.attachSessionId && api.sshAttach) this.attachTo(this.attachSessionId);
    else this.connect();
    window.addEventListener('resize', this.scheduleFit);
    window.addEventListener('focus', this.onWindowFocus);
  },
  beforeUnmount() {
    this._disposed = true;
    window.removeEventListener('resize', this.scheduleFit);
    window.removeEventListener('focus', this.onWindowFocus);
    if (this._fitTimer) clearTimeout(this._fitTimer);
    if (this._rsTimer) clearTimeout(this._rsTimer);
    if (this._aiUnreadTimer) clearTimeout(this._aiUnreadTimer);
    if (this._offMonitor) {
      this._offMonitor();
      this._offMonitor = null;
    }
    if (this._offMonitorEnd) {
      this._offMonitorEnd();
      this._offMonitorEnd = null;
    }
    if (this._splitMove) {
      window.removeEventListener('mousemove', this._splitMove);
      this._splitMove = null;
    }
    if (this._splitUp) {
      window.removeEventListener('mouseup', this._splitUp);
      this._splitUp = null;
    }
    if (this._sideMove) {
      window.removeEventListener('mousemove', this._sideMove);
      this._sideMove = null;
    }
    if (this._sideUp) {
      window.removeEventListener('mouseup', this._sideUp);
      this._sideUp = null;
    }
    document.body.style.userSelect = '';
    // A handover means another window is about to re-host this very connection.
    // 交接时监控 runner 也留给新宿主：它用的还是同一个 client，拆掉就得重新探测并启动一次。
    // 真正结束会话才连监控一起停，由 disconnectNow 在 liveSessionId 置空前调用。
    if (this.liveSessionId && takeSessionHandover(this.sessionId)) this.releaseHost();
    else this.disconnectNow(true);
    this.teardownTerm();
  },
  methods: {
    ...appearanceMethods,
    ...runtimeMethods,
    ...clipboardMethods,
    ...searchMethods,
    ...resizeMethods,
    ...activityMethods,
    ...connectionMethods,
    ...sidePaneMethods,

    /** OSC 7 载荷形如 file://host/percent/encoded/path，可能再跟 ; 附加参数。 */
    onOscCwd(data) {
      const raw = String(data == null ? '' : data);
      const at = raw.indexOf('file://');
      if (at < 0) return false;
      const rest = raw.slice(at + 7).split(';')[0];
      const slash = rest.indexOf('/');
      if (slash < 0) return false;
      let p = null;
      try {
        p = decodeURIComponent(rest.slice(slash));
      } catch (_) {
        return false;
      }
      if (p && p.charAt(0) === '/' && p.length <= 4096) this.oscCwd = p;
      return true;
    },

    async openSftp() {
      if (this.temporary) return;
      if (!api.sftpOpenWindow) {
        this.$message.error(t('msg.needElectron'));
        return;
      }
      const req = { assetId: this.assetId };
      // 终端当前目录：shell 自己报过就用它，否则把会话 ID 交给主进程去反查
      if (this.oscCwd) req.remotePath = this.oscCwd;
      else if (this.status === 'ready' && this.liveSessionId) req.sshSessionId = this.liveSessionId;
      try {
        unwrap(await api.sftpOpenWindow(req));
      } catch (e) {
        this.$message.error(connectionErrorMessage(e));
      }
    },
  },
};
</script>

<style scoped src="@/src/components/session/terminal/terminal.css"></style>
