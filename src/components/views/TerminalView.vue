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
import { defineAsyncComponent, markRaw } from 'vue';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import '@xterm/xterm/css/xterm.css';
import { api, unwrap, refresh, findAsset, store, takeSessionHandover, connectionErrorMessage } from '@/src/store';
import { t } from '@/src/i18n';
import { sshThemeToXterm, resolveTerminalTheme, ADVANCED_DEFAULTS } from '@/src/constants';
import { hexToRgba, UI_OPACITY_MIN } from '@/src/lib/appearance';
import CtxMenu from '@/src/components/common/CtxMenu.vue';
import AiSelectionPopover from '@/src/components/common/AiSelectionPopover.vue';
import createFullscreenMixin from '@/src/components/session/fullscreen';
import { setContentTarget, clearContentTarget } from '@/src/lib/shortcuts';

const FIT_DEBOUNCE_MS = 120;
const REMOTE_RESIZE_DEBOUNCE_MS = 220;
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
    /** 本资产当前访问方式的 advanced（SSH / Telnet 共用终端配色与回滚行数） */
    methodAdvanced() {
      const hit = findAsset(this.assetId);
      const methods = hit && hit.asset.methods;
      return (methods && methods[this.methodId] && methods[this.methodId].advanced) || {};
    },
    /** 终端配色已统一到设置里，所有会话共用一套（旧资产级配色不再读取） */
    getAssetTheme() {
      return resolveTerminalTheme((store.snapshot.settings || {}).terminalTheme);
    },
    /**
     * 终端实际使用的配色（不含透明度折算）。
     * 背景只由 .ssh-term 画一层（带设置里的不透明度），xterm 自身背景全透明：
     * 否则画布 / viewport / 外层容器会叠出多层半透明，顶部 fit 余量（画布之外）
     * 会比终端主体浅一截，看起来像终端上面空了一块。
     */
    surfaceTheme(colors) {
      const theme = sshThemeToXterm(colors || this.getAssetTheme());
      const rawOpacity = Number((store.snapshot.settings || {}).uiOpacity);
      const base = Math.min(1, Math.max(UI_OPACITY_MIN, Number.isFinite(rawOpacity) ? rawOpacity : 1));
      this._surfaceBg = hexToRgba(theme.background, base);
      return theme;
    },
    /** 交给 xterm 的主题：底色透明，避免和容器背景叠成两层 */
    xtermTheme(theme) {
      return { ...theme, background: 'rgba(0,0,0,0)' };
    },
    /** Sync CSS background + xterm theme so both render surfaces match */
    syncSurface(colors) {
      const theme = this.surfaceTheme(colors);
      this._xtermTheme = theme;
      const bg = this._surfaceBg || '#000000';
      const el = this.$refs.wrapEl;
      if (el) el.style.setProperty('--ssh-bg', bg);
      // 底色层直接写内联色值，不依赖 CSS 变量继承：全屏后变量在个别环境下取不到
      const tint = this.$refs.tintEl;
      if (tint) tint.style.backgroundColor = bg;
      if (this.term) {
        try {
          // xterm 6: assigning options.theme triggers a repaint; setOption('theme') does not
          const xt = this.xtermTheme(theme);
          // 全屏时底色由 xterm 画，这里不能又还原成透明
          if (this.isFullscreen) xt.background = bg;
          this.term.options.theme = xt;
        } catch (_) {}
      }
      if (this.isFullscreen) this.applyFsBackground();
      return theme;
    },
    /**
     * 全屏时把终端底色交给 xterm 自己画：全屏元素进入 top layer 后，
     * 靠外层/兄弟节点铺的底色层在部分环境下不渲染，xterm 一定在渲染树里。
     * 全屏同时让 xterm 铺满整个终端区域，这样 fit 余量与网格区是同一层底色。
     */
    applyTermSurface(on) {
      if (!this.term || !this._xtermTheme) return;
      const theme = this._xtermTheme;
      const bg = on ? (this._surfaceBg || theme.background) : 'rgba(0, 0, 0, 0)';
      try {
        this.term.options.theme = { ...theme, background: bg };
      } catch (_) {}
      if (on) this.applyFsBackground();
      // 进出全屏都会改 .xterm 的高度策略，下一帧重新 fit，否则行数与可见高度对不上
      this.$nextTick(() => {
        try { this.fit && this.fit.fit(); } catch (_) {}
      });
    },
    /**
     * 全屏底层按窗口内的实际叠加链重建：窗口内终端区域下面是
     * 「背景图 → 祖先链各层半透明底色 → 终端底色」，全屏元素脱离页面后这些祖先层都不在了，
     * 只铺一张背景图会少掉几层半透明，看起来比窗口内更透。
     * 这里把祖先链上带背景的层逐个拍成渐变层，按原顺序叠在背景图之上。
     */
    applyFsBackground() {
      const bgEl = this.$refs.fsBgEl;
      const termEl = this.$refs.termEl;
      if (!bgEl || !termEl) return;
      const layers = [];
      let el = termEl.parentElement;
      while (el) {
        const color = getComputedStyle(el).backgroundColor;
        if (color && color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent') layers.push(color);
        if (el === document.body) break;
        el = el.parentElement;
      }
      // 收集顺序是从内到外，background-image 的第一层在最上，正好保持原有的叠放次序
      const images = layers.map((c) => `linear-gradient(${c}, ${c})`);
      images.push('var(--app-bg-image, none)');
      const count = layers.length;
      bgEl.style.backgroundImage = images.join(', ');
      bgEl.style.backgroundSize = [...Array(count).fill('100% 100%'), 'cover'].join(', ');
      bgEl.style.backgroundPosition = [...Array(count).fill('center'), 'center'].join(', ');
      bgEl.style.backgroundRepeat = [...Array(count).fill('no-repeat'), 'no-repeat'].join(', ');
    },
    initTerm() {
      if (this.term) return;
      this._replayPending = 0;
      const term = new Terminal({
        fontSize: 13,
        fontFamily: 'Consolas, "Courier New", monospace',
        cursorBlink: true,
        convertEol: false,
        // 背景透明度由设置控制，xterm 需显式允许透明才肯按 rgba 绘制
        allowTransparency: true,
        // SearchAddon 的全量命中高亮走 registerDecoration，需要开放 proposed API
        allowProposedApi: true,
        // A big buffer makes every resize reflow expensive; the saved default stays modest on purpose
        scrollback: Number(this.methodAdvanced().scrollback) || (ADVANCED_DEFAULTS[this.methodId] || ADVANCED_DEFAULTS.ssh).scrollback,
        theme: this.xtermTheme(this.surfaceTheme()),
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      const search = new SearchAddon();
      term.loadAddon(search);
      this.search = search;
      this._offSearchResults = search.onDidChangeResults((ev) => {
        if (this._disposed) return;
        this.findCount = ev.resultCount;
        this.findIndex = ev.resultIndex;
      });
      term.open(this.$refs.termEl);
      // xterm 实例不能进响应式：Proxy 会把内部每次属性读写都过一遍陷阱，重输出时明显变慢，
      // 且与 initTerm 闭包里持有的原始对象不再全等（与 VNC/RDP 同一类问题）。
      this.term = markRaw(term);
      this.fit = markRaw(fit);
      // 远端 shell 自带集成时会用 OSC 7 报告当前目录，记下它供 SFTP 打开时定位
      this._offOsc7 = term.parser.registerOscHandler(7, (data) => this.onOscCwd(data));
      // sync CSS background variable with theme (canvas bg comes from options.theme)
      this.syncSurface(this.getAssetTheme());
      this._lastW = 0;
      this._lastH = 0;
      this.scheduleFit();
      // Grab focus so typing works immediately (open() does not focus)
      try {
        term.focus();
      } catch (_) {}

      this._inputSubscriptions.push(term.onData((data) => this.sendInput(data)));
      this._inputSubscriptions.push(term.onBinary((data) => this.sendInput(data, true)));

      // 终端拿到焦点时成为快捷键「内容操作」的目标视图；失焦即让位给别的视图
      this._contentTarget = this.buildContentTarget();
      this._onTaFocus = () => setContentTarget(this._contentTarget);
      this._onTaBlur = () => clearContentTarget(this._contentTarget);
      if (term.textarea) {
        term.textarea.addEventListener('focus', this._onTaFocus);
        term.textarea.addEventListener('blur', this._onTaBlur);
      }

      // 终端区右键弹操作面板（复制/粘贴/全选/清屏/查找）
      this._onTermCtx = (e) => this.onTermContextmenu(e);
      const termEl = this.$refs.termEl;
      if (termEl) {
        termEl.addEventListener('contextmenu', this._onTermCtx);
      }

      // Ctrl+F 打开查找条，F3/Shift+F3 在查找条打开时跳命中（终端有焦点时）
      term.attachCustomKeyEventHandler((e) => {
        if (e.type !== 'keydown') return true;
        if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) {
          this.openFind();
          return false;
        }
        if (e.key === 'F3' && !e.altKey) {
          if (this.findOpen) this.runFind(e.shiftKey);
          else this.openFind();
          return false;
        }
        return true;
      });

      // Observe the outer wrap (stable flex box), not the xterm DOM
      if (window.ResizeObserver) {
        this.ro = new ResizeObserver(() => this.scheduleFit());
        const target = this.$refs.wrapEl || this.$refs.termEl;
        if (target) this.ro.observe(target);
        // The monitor panel changes the terminal width without touching the wrap, so the
        // terminal element itself needs its own observer.
        this.roTerm = new ResizeObserver(() => this.scheduleFit());
        if (this.$refs.termEl) this.roTerm.observe(this.$refs.termEl);
      }
    },

    /**
     * 快捷键「内容操作」在终端上的实现。返回 false 表示这次没消费该按键，
     * 分发层就不会拦下它，按键继续走 xterm 自己的处理。
     */
    buildContentTarget() {
      return {
        copy: () => {
          const term = this.term;
          if (!term || !term.hasSelection || !term.hasSelection()) return false;
          this.copySelection(term.getSelection());
          return true;
        },
        paste: () => {
          this.pasteFromClipboard();
          return true;
        },
        selectAll: () => {
          if (!this.term) return false;
          this.term.selectAll();
          return true;
        },
        clear: () => {
          if (!this.term) return false;
          this.term.clear();
          return true;
        },
        find: () => {
          this.openFind();
          return true;
        },
        dismiss: () => {
          if (!this.findOpen) return false;
          this.closeFind();
          return true;
        },
      };
    },
    async sendInput(data, binary = false) {
      // 回放历史期间 xterm 会重新解析其中的设备查询（DA/DSR/OSC 颜色、DECRQM），
      // 应答经 onData 回流就成了「凭空输入」，必须在回放窗口内丢掉
      if (this._replayPending > 0) return;
      const sid = this.liveSessionId;
      if (!sid || this.status !== 'ready') return;
      try {
        const write = binary ? api.sshWriteBinary : api.sshWrite;
        unwrap(await write(sid, data));
        if (this.liveSessionId === sid) this.statusDetail = '';
      } catch (error) {
        if (this.liveSessionId === sid && !this._disposed) this.statusDetail = connectionErrorMessage(error);
      }
    },
    async onTermContextmenu(e) {
      e.preventDefault();
      e.stopPropagation();
      const term = this.term;
      if (!term) return;
      const hasSel = !!(term.hasSelection && term.hasSelection());
      this._ctxSel = hasSel ? term.getSelection() : '';
      this._ctxPoint = { x: e.clientX, y: e.clientY };
      const clip = await this.readClipboardText();
      if (this._disposed || !this.$refs.termCtx) return;
      const items = [
        { label: t('term.find'), icon: 'Search', action: 'find' },
        { sep: true },
        { label: t('term.copy'), icon: 'DocumentCopy', action: 'copy', disabled: !hasSel, hint: t('term.copyNoSel') },
        { label: t('term.paste'), icon: 'DocumentAdd', action: 'paste', disabled: clip === '', hint: t('clipboard.empty') },
        { label: t('term.selectAll'), icon: 'Finished', action: 'selectAll' },
        { label: t('term.clear'), icon: 'Delete', action: 'clear' },
      ];
      if (this.aiConfigured) {
        items.push({ sep: true });
        items.push({ label: t('term.aiTranslate'), icon: 'MagicStick', action: 'aiTranslate', ai: true, disabled: !hasSel, hint: t('term.aiNoSel') });
        items.push({ label: t('term.aiExplain'), icon: 'Reading', action: 'aiExplain', ai: true, disabled: !hasSel, hint: t('term.aiNoSel') });
      }
      this.$refs.termCtx.open(e, items);
    },
    onTermCtxSelect(item) {
      const term = this.term;
      if (!term || !item) return;
      if (item.action === 'copy') this.copySelection(term.getSelection());
      else if (item.action === 'paste') this.pasteFromClipboard();
      else if (item.action === 'selectAll') term.selectAll();
      else if (item.action === 'clear') this.clearScreen();
      else if (item.action === 'find') this.openFind();
      else if (item.action === 'aiTranslate' || item.action === 'aiExplain') {
        if (this.temporary) return;
        const text = this._ctxSel || '';
        if (!text.trim()) return;
        const point = this._ctxPoint || { x: 0, y: 0 };
        this.aiPopover = {
          key: Date.now(),
          mode: item.action === 'aiTranslate' ? 'translate' : 'explain',
          text,
          x: point.x,
          y: point.y,
        };
      }
    },
    /** 返回 '' 表示确认剪贴板为空（粘贴置灰）；null 表示读不了或无桥接，不置灰。 */
    async readClipboardText() {
      if (!api.clipboardReadText) return null;
      try {
        const text = await api.clipboardReadText();
        return typeof text === 'string' ? text : '';
      } catch (_) {
        return null;
      }
    },
    /** 只清本地显示（视口 + 回滚缓冲）并把光标拉回首行，不向 shell 发命令。 */
    clearScreen() {
      const term = this.term;
      if (!term) return;
      term.write('\x1b[2J\x1b[3J\x1b[H');
      if (this.findOpen && this.findText) this.runFind(false);
    },
    openFind() {
      this.findOpen = true;
      this.$nextTick(() => {
        const el = this.$refs.findInput;
        if (el) {
          el.focus();
          el.select();
        }
      });
    },
    closeFind() {
      this.findOpen = false;
      if (this._findDebounce) {
        clearTimeout(this._findDebounce);
        this._findDebounce = 0;
      }
      if (this.search) {
        try {
          this.search.clearDecorations();
        } catch (_) {}
      }
      this.findCount = 0;
      this.findIndex = -1;
      try {
        if (this.term) this.term.focus();
      } catch (_) {}
    },
    onFindInput() {
      if (this._findDebounce) clearTimeout(this._findDebounce);
      this._findDebounce = setTimeout(() => {
        this._findDebounce = 0;
        this.runFind(false);
      }, 120);
    },
    toggleFindCase() {
      this.findCase = !this.findCase;
      this.runFind(false);
    },
    toggleFindWord() {
      this.findWord = !this.findWord;
      this.runFind(false);
    },
    toggleFindRegex() {
      this.findRegex = !this.findRegex;
      this.runFind(false);
    },
    runFind(back) {
      const term = this.term;
      const search = this.search;
      if (!term || !search) return;
      const text = this.findText;
      if (!text) {
        this.findCount = 0;
        this.findIndex = -1;
        try {
          search.clearDecorations();
        } catch (_) {}
        return;
      }
      // addon 0.15 的 wholeWord 有缺陷（一行只查首个出现位置），全词改用零宽边界正则自实现，
      // 计数与跳转走同一条 regex 路径才一致；词边界按 \w（字母数字下划线）判定。
      const useRegex = this.findRegex || this.findWord;
      let pattern = text;
      if (useRegex) {
        pattern = this.findRegex ? text : this.escapeRegExp(text);
        if (this.findWord) pattern = '(?<![A-Za-z0-9_])' + pattern + '(?![A-Za-z0-9_])';
      }
      const opts = { caseSensitive: this.findCase, regex: useRegex, decorations: this.findDecorations() };
      let ok = false;
      try {
        ok = back ? search.findPrevious(pattern, opts) : search.findNext(pattern, opts);
      } catch (_) {
        ok = false;
      }
      if (!ok) {
        this.findCount = 0;
        this.findIndex = -1;
      }
    },
    escapeRegExp(value) {
      return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    },
    /** 高亮色按当前终端底色亮度分深浅两套；registerDecoration 只收 #RRGGBB。 */
    findDecorations() {
      const light = this.isLightColor((this._xtermTheme && this._xtermTheme.background) || '');
      return light
        ? {
          matchBackground: '#e8eef6',
          matchBorder: '#909399',
          matchOverviewRuler: '#409eff',
          activeMatchBackground: '#f3b33d',
          activeMatchBorder: '#e6a23c',
          activeMatchColorOverviewRuler: '#e6a23c',
        }
        : {
          matchBackground: '#243041',
          matchBorder: '#5c6b80',
          matchOverviewRuler: '#409eff',
          activeMatchBackground: '#e6a23c',
          activeMatchBorder: '#e6a23c',
          activeMatchColorOverviewRuler: '#e6a23c',
        };
    },
    isLightColor(hex) {
      const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || ''));
      if (!m) return false;
      let s = m[1];
      if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
      const r = parseInt(s.slice(0, 2), 16);
      const g = parseInt(s.slice(2, 4), 16);
      const b = parseInt(s.slice(4, 6), 16);
      return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.6;
    },
    async copySelection(text) {
      const value = String(text || '');
      if (!value) return;
      try {
        if (api.clipboardWriteText) {
          const ok = await api.clipboardWriteText(value);
          if (ok) {
            this.$message.success(this.$t('clipboard.copied'));
            return;
          }
        }
      } catch (_) {}
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(value);
          this.$message.success(this.$t('clipboard.copied'));
          return;
        }
      } catch (_) {}
      try {
        const ta = document.createElement('textarea');
        ta.value = value;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        this.$message.success(this.$t('clipboard.copied'));
      } catch (err) {
        this.$message.error(this.$t('clipboard.copyFail'));
      }
    },
    async pasteFromClipboard() {
      const { term, liveSessionId } = this;
      const version = this._connectVersion;
      const current = () => !this._disposed && this.term === term
        && this.liveSessionId === liveSessionId && this._connectVersion === version;
      if (!term || !liveSessionId) return;
      let text = '';
      try {
        if (api.clipboardReadText) {
          const raw = await api.clipboardReadText();
          // 主进程出错时回包是 { __error, message, code } 对象，真值但不是文本，直接粘贴会变成 "[object Object]"
          text = typeof raw === 'string' ? raw : '';
        }
      } catch (_) {
        text = '';
      }
      if (!current()) return;
      if (!text) {
        try {
          if (navigator.clipboard && navigator.clipboard.readText) {
            text = await navigator.clipboard.readText();
          }
        } catch (_) {
          text = '';
        }
      }
      if (!current()) return;
      if (!text) {
        this.$message.warning(this.$t('clipboard.empty'));
        return;
      }
      // Prefer term.paste (handles \n → CR for shell)
      try {
        if (typeof term.paste === 'function') {
          term.paste(text);
          // term.paste 会把粘贴内容留成选区高亮（原生 Ctrl+V 由 selectionchange 自动清，这里没有），粘贴完即清
          try {
            term.clearSelection();
          } catch (_) {}
        } else {
          await this.sendInput(text.replace(/\r?\n/g, '\r'));
        }
      } catch (err) {
        this.$message.error(this.$t('clipboard.pasteFail'));
      }
    },

    scheduleFit() {
      if (this._disposed) return;
      if (this._fitTimer) clearTimeout(this._fitTimer);
      this._fitTimer = setTimeout(() => this.doFit(), FIT_DEBOUNCE_MS);
    },

    /**
     * 布局在被激活后的头几帧里还可能微调（合屏少一条分屏缝、滚动条出现等），
     * 而尺寸缓存 `_lastW/_lastH` 会把后续重算压掉，结果就是「差一点点，手动切一次页签才好」。
     * 这里连着几帧强制对齐，等价于替用户切那一次。
     */
    settleFit(attempts = 3) {
      // 重排会改 scrollHeight，滚动条中途会被浏览器按旧值锚在半路；先记住收敛前是不是贴底
      const b = this.term && this.term.buffer && this.term.buffer.active;
      const wasAtBottom = !!b && b.viewportY >= b.baseY;
      const step = (left) => {
        if (this._disposed || !this.term || !this.term.element) return;
        this.doFit(true);
        if (left > 0) {
          requestAnimationFrame(() => step(left - 1));
          return;
        }
        // 收尾再钉一次底部：此时行列已定、scrollHeight 已是最终值，滚动条才会落到底
        requestAnimationFrame(() => {
          if (this._disposed || !this.term) return;
          if (wasAtBottom) {
            try {
              this.term.scrollToBottom();
            } catch (_) {}
          }
          this.resyncViewport();
        });
      };
      requestAnimationFrame(() => step(attempts));
    },

    /**
     * 隐藏期间 xterm 量不到视口高度（display:none 时 offsetHeight 为 0），会把滚动区域高度
     * 按 0 视口算小一截并缓存下来；切回来若行列恰好没变，它就不再有触发点重算，
     * 于是滚动条短一截、拖到底也只能看到中间的内容，直到又有输出把它刷一次才恢复。
     * 这里在布局收敛后强制它按当前尺寸重算一次，并把 DOM 的滚动位置钉回底部。
     */
    resyncViewport() {
      const term = this.term;
      if (!term) return;
      try {
        // Viewport 没进 xterm 的公开 API，但 syncScrollArea 是它唯一的重算入口
        const viewport = term.viewport;
        if (viewport && typeof viewport.syncScrollArea === 'function') viewport.syncScrollArea(true);
      } catch (_) {}
      const el = term.element;
      const buf = term.buffer.active;
      if (!el || !buf || buf.viewportY < buf.baseY) return;
      // display:none 回来浏览器会把 scrollTop 归零，贴底时把滚动位置也钉到底，滚动条才不会停在半路。
      // xterm 6 的滚动由内部 scrollable element 接管，直接写 DOM scrollTop 不再生效，改走公开 API。
      term.scrollToBottom();
    },

    doFit(force = false) {
      if (!this.term || !this.fit || this._fitting) return;
      const el = this.$refs.termEl;
      if (!el) return;
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w < 60 || h < 40) return;
      // Skip if container pixel size unchanged — prevents fit ↔ layout loops
      if (!force && w === this._lastW && h === this._lastH) return;
      this._lastW = w;
      this._lastH = h;

      const prevCols = this.term.cols;
      const prevRows = this.term.rows;
      const buf = this.term.buffer.active;
      const atBottom = buf.viewportY >= buf.baseY;
      this._fitting = true;
      try {
        this.fit.fit();
      } catch (_) {
        /* ignore */
      } finally {
        // 中途抛错也要放开，否则后面每次 doFit 都会被 _fitting 挡掉，终端永久停在小尺寸上
        this._fitting = false;
      }
      // 窗口尺寸变化后 xterm 视口的 scrollHeight 滞后一帧，原来到底的视图会被误判成滚到了中间；下一帧钉回底部
      if (atBottom) {
        requestAnimationFrame(() => {
          if (!this._disposed && this.term) this.term.scrollToBottom();
        });
      }

      const cols = this.term.cols;
      const rows = this.term.rows;
      if (cols !== prevCols || rows !== prevRows) {
        this.scheduleRemoteResize();
      }
    },

    /** Only push TIOCSWINSZ to remote when cols/rows actually changed */
    scheduleRemoteResize() {
      if (this._disposed) return;
      if (this._rsTimer) clearTimeout(this._rsTimer);
      this._rsTimer = setTimeout(async () => {
        const sid = this.liveSessionId;
        if (!sid || !this.term || this.status !== 'ready') return;
        const cols = this.term.cols;
        const rows = this.term.rows;
        if (!cols || !rows) return;
        if (this._sentCols === cols && this._sentRows === rows) return;
        try {
          const resized = unwrap(await api.sshResize(sid, cols, rows));
          if (resized && this.liveSessionId === sid && !this._disposed) {
            this._sentCols = cols;
            this._sentRows = rows;
          }
        } catch (error) {
          if (this.liveSessionId === sid && this.status === 'ready' && !this._disposed) {
            this.statusDetail = connectionErrorMessage(error);
          }
        }
      }, REMOTE_RESIZE_DEBOUNCE_MS);
    },

    teardownTerm() {
      for (const subscription of this._inputSubscriptions) subscription.dispose();
      this._inputSubscriptions = [];
      if (this.offData) {
        this.offData();
        this.offData = null;
      }
      if (this.offState) {
        this.offState();
        this.offState = null;
      }
      if (this.ro) {
        try {
          this.ro.disconnect();
        } catch (_) {}
        this.ro = null;
      }
      if (this.roTerm) {
        try {
          this.roTerm.disconnect();
        } catch (_) {}
        this.roTerm = null;
      }
      const termEl = this.$refs.termEl;
      if (termEl && this._onTermCtx) {
        try {
          termEl.removeEventListener('contextmenu', this._onTermCtx);
        } catch (_) {}
      }
      this._onTermCtx = null;
      if (this._contentTarget) {
        clearContentTarget(this._contentTarget);
        this._contentTarget = null;
      }
      const taEl = this.term && this.term.textarea;
      if (taEl) {
        if (this._onTaFocus) taEl.removeEventListener('focus', this._onTaFocus);
        if (this._onTaBlur) taEl.removeEventListener('blur', this._onTaBlur);
      }
      this._onTaFocus = null;
      this._onTaBlur = null;
      if (this._findDebounce) {
        clearTimeout(this._findDebounce);
        this._findDebounce = 0;
      }
      if (this._offSearchResults) {
        try {
          this._offSearchResults.dispose();
        } catch (_) {}
        this._offSearchResults = null;
      }
      this.search = null;
      this.findOpen = false;
      this.findText = '';
      this.findCount = 0;
      this.findIndex = -1;
      if (this._offOsc7) {
        try {
          this._offOsc7.dispose();
        } catch (_) {}
        this._offOsc7 = null;
      }
      this.oscCwd = '';
      if (this.term) {
        try {
          this.term.dispose();
        } catch (_) {}
        this.term = null;
        this.fit = null;
      }
    },

    writeOut(text) {
      if (!this.term) return;
      this.term.writeln(text);
    },

    /**
     * 换宿主时回放上一实例已渲染的 tail。tail 里带终端查询（DA/DSR/OSC 颜色、DECRQM），
     * 再让 xterm 解析一遍就会多答一遍，应答被 shell 当输入回显到提示符，拖动一次脏一段。
     * 回放期间用 write 的回调计数挡住 onData，等这些分片解析完再放行。
     */
    writeReplay(chunks) {
      const term = this.term;
      if (!term || !chunks || !chunks.length) return;
      const done = () => {
        this._replayPending = Math.max(0, (this._replayPending || 0) - 1);
      };
      this._replayPending = (this._replayPending || 0) + chunks.length;
      chunks.forEach((chunk) => term.write(chunk, done));
    },

    chunkToWrite(payload) {
      if (payload == null) return null;
      if (typeof payload === 'string') return payload;
      if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
      if (ArrayBuffer.isView(payload)) return payload;
      if (payload.type === 'Buffer' && Array.isArray(payload.data)) {
        return Uint8Array.from(payload.data);
      }
      return payload;
    },

    /**
     * 输出到达时如果页签没在显示（切到了别的页签、所在区域未激活），把页签状态点标成「有变动」。
     * 用户切回来、点它即清除；只改点的颜色，不加感叹号。
     */
    markTabActivity() {
      const tab = store.tabs.find((t) => t.id === this.sessionId);
      if (!tab || tab.activity || this.isWatched()) return;
      tab.activity = true;
    },

    /**
     * 判定「正在看」只看这条终端是否真的显示在屏幕上，不看窗口焦点：
     * 页签显示着的时候即使去点了别的软件，屏幕上照样能看到新输出，不该被算成「没看到的内容」。
     * 读 DOM 可见性会打断渲染，按 250ms 缓存结果。
     */
    isWatched() {
      const now = Date.now();
      if (this._watchAt && now - this._watchAt < 250) return this._watched;
      this._watchAt = now;
      const el = this.$el;
      // v-show 隐藏与所在区域未激活时都没有 client rect；fixed 定位的全屏根节点仍有，所以不用 offsetParent
      const shown = !!(el && el.getClientRects && el.getClientRects().length);
      this._watched = shown;
      return this._watched;
    },

    /**
     * 页签点亮只认「真的有新内容」，不认「有字节到达」：窗口尺寸一变，远端 shell 会把提示符
     * 原地重画一遍，字节到了但屏幕上并没有多出任何东西，这时不该点蓝。
     * 记下写入前光标所在行的绝对行号与那一行的文本，写完再比一次。
     */
    activityMark() {
      const buf = this.term && this.term.buffer.active;
      if (!buf) return null;
      const absY = buf.baseY + buf.cursorY;
      return { baseY: buf.baseY, absY, line: this.lineTextAt(absY) };
    },

    lineTextAt(absY) {
      const buf = this.term && this.term.buffer.active;
      const line = buf && buf.getLine(absY);
      return line ? line.translateToString(true) : '';
    },

    commitActivity(mark) {
      if (!mark || this._disposed || !this.term) return;
      const buf = this.term.buffer.active;
      const absY = buf.baseY + buf.cursorY;
      // 只有内容真的滚进回滚区（baseY 增长）或当前行被改写才算新输出；原地重绘两者都不变
      if (buf.baseY <= mark.baseY && absY === mark.absY && this.lineTextAt(absY) === mark.line) return;
      this.markTabActivity();
    },

    clearTabActivity() {
      this._watchAt = 0;
      const tab = store.tabs.find((t) => t.id === this.sessionId);
      if (tab && tab.activity) tab.activity = false;
    },

    /** 窗口重新聚焦时，正在看的这条页签不再算「有变动」。 */
    onWindowFocus() {
      this._watchAt = 0;
      if (this.isWatched()) this.clearTabActivity();
    },

    /** Subscribe before the shell starts so the first output cannot be lost. */
    bindSession(sid, isCurrent, replayId = null) {
      let awaitingReplay = replayId !== null;
      this.offData = api.onSshData(sid, (payload) => {
        if (!isCurrent() || !this.term) return;
        if (Array.isArray(payload?.chunks)) {
          if (awaitingReplay && payload.replayId === replayId) {
            awaitingReplay = false;
            this.writeReplay(payload.chunks);
            this.status = payload.ready ? 'ready' : 'connecting';
          }
          return;
        }
        if (awaitingReplay) return;
        const ack = Number.isSafeInteger(payload?.ack) ? payload.ack : null;
        const chunk = this.chunkToWrite(ack === null ? payload : payload.text);
        if (chunk == null) return;
        // 没在显示的终端才需要分辨「有没有新内容」：写之前记一份指纹，解析完再比
        const mark = this.isWatched() || store.tabs.find((tab) => tab.id === this.sessionId)?.activity ? null : this.activityMark();
        if (mark || ack !== null) this.term.write(chunk, () => {
          if (mark) this.commitActivity(mark);
          if (ack !== null && isCurrent()) api.sshAcknowledgeOutput(sid, ack).catch(() => {});
        });
        else this.term.write(chunk);
      });
      this.offState = api.onSshState((ev) => {
        if (!isCurrent() || !ev || ev.sessionId !== sid) return;
        if (ev.type === 'ready') {
          this.status = 'ready';
          this.statusDetail = '';
        } else if (ev.type === 'ended' || ev.type === 'error') {
          this.disconnectNow(true);
          this.status = ev.type === 'error' ? 'error' : 'ended';
          this.statusDetail = ev.type === 'error' ? connectionErrorMessage(ev) : '';
          this.writeOut(ev.type === 'error'
            ? (t('ssh.errorPrefix') + ' ' + this.statusDetail).trim()
            : t('ssh.endedHint'));
        }
      });
    },

    /**
     * Take over a session that stays open in the main process (tab ⇄ detached window).
     * The output stream starts with a replay of the recent terminal history.
     */
    async attachTo(sid) {
      if (this._disposed) return;
      if (!this.term) this.initTerm();
      this.disconnectNow(true);
      const version = this._connectVersion;
      this.status = 'connecting';
      this.statusDetail = '';
      this._sentCols = 0;
      this._sentRows = 0;
      this._lastW = 0;
      this._lastH = 0;
      this.scheduleFit();
      if (this.term) this.term.clear();
      this.liveSessionId = sid;
      this.$emit('session', sid);

      const isCurrent = () => !this._disposed && this._connectVersion === version && this.liveSessionId === sid;
      try {
        const replayId = crypto.randomUUID();
        this.bindSession(sid, isCurrent, replayId);
        this.doFit();
        const cols = (this.term && this.term.cols) || 120;
        const rows = (this.term && this.term.rows) || 32;
        const rehosted = unwrap(await api.sshAttach({ tabId: this.sessionId, sessionId: sid, cols, rows, replayId }));
        if (!isCurrent()) return;
        if (rehosted.ai && !this.temporary) {
          this.aiEver = true;
          if (rehosted.ai.pending) {
            this.aiOpen = true;
            this.scheduleFit();
          }
        }
        this._sentCols = cols;
        this._sentRows = rows;
        // 换宿主不换 runner：它的 client 还是同一个，广播目标 ownerId 已随 ssh:attach 转移
        await this.applyMonitorUi();
        if (!isCurrent()) return;
        // The previous host may have left a monitor runner polling for its now-dead window.
        if (!this.monitorOpen) this.stopMonitor();
        if (!this.temporary) refresh().catch(() => {});
        if (this.active && this.term) this.term.focus();
      } catch (e) {
        if (!isCurrent()) return;
        if (e.code === 'SSH_GONE') {
          // Nothing left to take over (e.g. it was reconnected in the other window), so start fresh.
          this.connect();
          return;
        }
        this.disconnectNow(true);
        this.status = 'error';
        this.statusDetail = connectionErrorMessage(e);
        this.writeOut((t('ssh.errorPrefix') + ' ' + this.statusDetail).trim());
      }
    },

    /** Drop this window's hooks but keep the main-process connection for the next host. */
    releaseHost() {
      this._connectVersion += 1;
      this._handedOff = true;
      this._replayPending = 0;
      if (this._rsTimer) clearTimeout(this._rsTimer);
      if (this.offData) {
        this.offData();
        this.offData = null;
      }
      if (this.offState) {
        this.offState();
        this.offState = null;
      }
      this.status = 'idle';
    },

    async connect() {
      if (this._disposed) return;
      if (!this.term) this.initTerm();
      this.disconnectNow(true);
      const version = this._connectVersion;
      this._handedOff = false;
      this.status = 'connecting';
      this.statusDetail = '';
      this._sentCols = 0;
      this._sentRows = 0;
      this._lastW = 0;
      this._lastH = 0;
      this.scheduleFit();
      if (this.term) this.term.clear();
      this.writeOut(t('ssh.connectingHint', { host: this.title || this.assetId }));

      if (!api.sshConnect) {
        this.status = 'error';
        this.writeOut(t('msg.needElectron'));
        return;
      }

      const sid = 'ssh-' + crypto.randomUUID();
      const isCurrent = () => !this._disposed && this._connectVersion === version && this.liveSessionId === sid;
      this.liveSessionId = sid;
      this.$emit('session', sid);
      try {
        this.bindSession(sid, isCurrent);
        this.doFit();
        const cols = (this.term && this.term.cols) || 120;
        const rows = (this.term && this.term.rows) || 32;
        const result = unwrap(await api.sshConnect({
          requestId: sid,
          assetId: this.assetId,
          methodId: this.methodId,
          cols,
          rows,
        }));
        if (!isCurrent()) {
          // Handover means another window re-hosted this very session id, so it stays open there.
          if (!this._handedOff) await api.sshDisconnect(result.sessionId);
          return;
        }
        this._sentCols = cols;
        this._sentRows = rows;
        this.status = 'ready';
        this.statusDetail = '';
        if (!this.temporary) refresh().catch(() => {});
        this.scheduleRemoteResize();
        // 视图实例被「刷新」重建时同样要复原面板：偏好按 tabId 存在主进程，不该因为换实例而丢失
        this.applyMonitorUi();
        if (this.active && this.term) this.term.focus();
      } catch (e) {
        if (!isCurrent()) return;
        this.disconnectNow(true);
        this.status = 'error';
        this.statusDetail = connectionErrorMessage(e);
        this.writeOut((t('ssh.errorPrefix') + ' ' + this.statusDetail).trim());
      }
    },

    reconnect() {
      this.connect();
    },

    /** Single toggle: disconnected → reconnect; otherwise disconnect */
    onConnToggle() {
      if (this.isDisconnected) {
        this.reconnect();
      } else {
        this.disconnectNow(false);
      }
    },
    /** 确认气泡弹出期间会话可能已被对端断开，确认时再判一次，避免误触重连。 */
    onDisconnectConfirm() {
      if (!this.isDisconnected) this.disconnectNow(false);
    },

    /**
     * 面板的开合、刷新间隔与宽度记在主进程按 tabId 的表里：拆分/合并只是换宿主窗口，视图实例会被重建，
     * 复原它才不用用户每次重开面板、重付一次探测与采集启动的代价。
     */
    async applyMonitorUi() {
      if (this.temporary) return;
      if (this._monitorUiRestored) return;
      if (!this._monitorUiPromise) {
        this._monitorUiPromise = api.monitorUiGet
          ? api.monitorUiGet(this.sessionId).catch(() => null)
          : Promise.resolve(null);
      }
      const ui = await this._monitorUiPromise;
      if (this._disposed || this._monitorUiRestored) return;
      this._monitorUiRestored = true;
      if (!ui || !ui.open) return;
      if (ui.intervalSec) this.monitorIntervalSec = ui.intervalSec;
      if (ui.width) this.monitorWidth = ui.width;
      this.monitorOpen = true;
      this.monitorEver = true;
      this.subscribeMonitor();
      if (this.status === 'ready' && this.monitorState !== 'live') this.startMonitor();
    },

    persistMonitorUi() {
      this._monitorUiRestored = true;
      if (!api.monitorUiSet) return;
      const payload = { open: this.monitorOpen, intervalSec: this.monitorIntervalSec, width: Math.round(this.monitorWidth) };
      try {
        const r = api.monitorUiSet(this.sessionId, payload);
        if (r && typeof r.then === 'function') r.catch(() => {});
      } catch (_) {}
    },

    toggleMonitor() {
      if (this.temporary) return;
      if (this.monitorOpen) {
        this.closeMonitor();
        return;
      }
      this.monitorOpen = true;
      this.monitorEver = true;
      this.subscribeMonitor();
      this.persistMonitorUi();
      if (this.status === 'ready') this.startMonitor();
      else this.monitorState = 'offline';
    },

    closeMonitor() {
      this._monitorGen += 1;
      this.monitorOpen = false;
      this.stopMonitor();
      this.persistMonitorUi();
    },

    toggleAi() {
      if (this.temporary) return;
      this.aiOpen = !this.aiOpen;
      // 面板一旦创建就常驻：回合在主进程里继续跑，收起只藏起来，重开时接上同一份历史
      this.aiEver = true;
      this.aiUnread = 0;
      if (this.aiOpen) this.scheduleFit();
    },

    closeAi() {
      this.aiOpen = false;
      this.aiUnread = 0;
      this.scheduleFit();
    },

    /** 审批/反问到达但面板收着：先亮角标，片刻后自动展开，让用户看见「有事发生」再看到问题。 */
    onAiNeedInput() {
      if (this.aiOpen) return;
      const sid = this.liveSessionId;
      this.aiUnread += 1;
      if (this._aiUnreadTimer) return;
      this._aiUnreadTimer = setTimeout(() => {
        this._aiUnreadTimer = null;
        this.aiUnread = 0;
        if (this._disposed || this.aiOpen || this.liveSessionId !== sid) return;
        this.aiOpen = true;
        this.aiEver = true;
        this.scheduleFit();
      }, 1200);
    },

    /** 交给 AI 面板取屏幕文本：xterm 的 buffer 已是去掉转义序列的纯文本，比剥 tail 的 ANSI 干净。 */
    readScreenText() {
      const term = this.term;
      if (!term) return '';
      const buf = term.buffer && term.buffer.active;
      if (!buf) return '';
      const lines = [];
      for (let i = 0; i < buf.length; i += 1) {
        const line = buf.getLine(i);
        if (line) lines.push(line.translateToString(true));
      }
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      return lines.join('\n');
    },

    onSideSplitStart(e) {
      e.preventDefault();
      if (this._sideMove) return;
      const onMove = (ev) => {
        const col = this.$refs.wrapEl && this.$refs.wrapEl.querySelector('.ssh-side-col');
        if (!col) return;
        const rect = col.getBoundingClientRect();
        const pct = ((ev.clientY - rect.top) / rect.height) * 100;
        this.sideSplit = Math.min(76, Math.max(24, pct));
      };
      const onUp = () => {
        this.sideDragging = false;
        document.body.style.userSelect = '';
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        this._sideMove = null;
        this._sideUp = null;
      };
      this.sideDragging = true;
      document.body.style.userSelect = 'none';
      this._sideMove = onMove;
      this._sideUp = onUp;
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },

    async onMonitorInterval(sec) {
      const value = Number(sec);
      if (!Number.isInteger(value) || value < 1 || value > 60) return;
      this._monitorIntervalRevision += 1;
      this.monitorIntervalSec = value;
      this.persistMonitorUi();
      const sid = this.liveSessionId;
      if (!sid || this.status !== 'ready' || !this.monitorOpen || !api.monitorStart) return;
      try {
        unwrap(await api.monitorStart(sid, value));
      } catch (_) {
        /* the running monitor keeps its old cadence */
      }
    },

    subscribeMonitor() {
      if (this._offMonitor || !api.onMonitorSnapshot) return;
      this._offMonitor = api.onMonitorSnapshot((ev) => {
        if (this._disposed || !ev || ev.sessionId !== this.liveSessionId) return;
        this.monitorSnapshot = ev.snapshot;
        this.monitorState = 'live';
      });
      if (api.onMonitorEnd) {
        this._offMonitorEnd = api.onMonitorEnd((ev) => {
          if (this._disposed || !ev || ev.sessionId !== this.liveSessionId) return;
          this.monitorState = 'error';
        });
      }
    },

    async startMonitor() {
      const sid = this.liveSessionId;
      if (!api.monitorStart || !sid) {
        this.monitorState = 'unsupported';
        return;
      }
      const gen = ++this._monitorGen;
      const intervalRevision = this._monitorIntervalRevision;
      this.monitorState = 'probing';
      if (this.$refs.monitorPanel) this.$refs.monitorPanel.resetHistory();
      try {
        const r = unwrap(await api.monitorStart(sid, this.monitorIntervalSec || undefined));
        // 代际不一致说明期间又关/开过面板，晚到的结果不能改写新一次的状态
        if (this._disposed || gen !== this._monitorGen || this.liveSessionId !== sid || !this.monitorOpen) return;
        if (!r || !r.supported) {
          this.monitorState = r && r.reason === 'not-ready' ? 'offline' : 'unsupported';
          return;
        }
        if (r.intervalSec && intervalRevision === this._monitorIntervalRevision) this.monitorIntervalSec = r.intervalSec;
        this.monitorMeta = r.meta || null;
        this.monitorSnapshot = r.snapshot || null;
        this.monitorState = r.snapshot ? 'live' : 'probing';
      } catch (e) {
        if (this._disposed || gen !== this._monitorGen || this.liveSessionId !== sid) return;
        this.monitorState = 'error';
      }
    },

    stopMonitor() {
      const sid = this.liveSessionId;
      if (sid && api.monitorStop) {
        try {
          const r = api.monitorStop(sid);
          if (r && typeof r.then === 'function') r.catch(() => {});
        } catch (_) {}
      }
    },

    onSplitStart(e) {
      e.preventDefault();
      if (this._splitMove) return;
      const onMove = (ev) => {
        const wrap = this.$refs.wrapEl;
        if (!wrap) return;
        const rect = wrap.getBoundingClientRect();
        const pct = ((rect.right - ev.clientX) / rect.width) * 100;
        this.monitorWidth = Math.min(60, Math.max(18, pct));
      };
      const onUp = () => {
        this.monitorDragging = false;
        document.body.style.userSelect = '';
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        this._splitMove = null;
        this._splitUp = null;
        this.persistMonitorUi();
        this.scheduleFit();
      };
      this.monitorDragging = true;
      document.body.style.userSelect = 'none';
      this._splitMove = onMove;
      this._splitUp = onUp;
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },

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

    disconnectNow(silent) {
      this._connectVersion += 1;
      // 断连时把回放闸门清零：分片回调可能再也不会来，留着会把后续输入全吞掉
      this._replayPending = 0;
      if (this._rsTimer) clearTimeout(this._rsTimer);
      const sid = this.liveSessionId;
      // 监控要先停：sid 置空后 status 监听与 beforeUnmount 都拿不到会话，runner 只能空转到下一轮
      if (this.monitorOpen) this.stopMonitor();
      this.liveSessionId = null;
      clearTimeout(this._aiUnreadTimer);
      this._aiUnreadTimer = null;
      this.aiUnread = 0;
      // 重连后旧目录已无意义，交给下次 OSC 7 或主进程探测重新确定
      this.oscCwd = '';
      if (this.offData) {
        this.offData();
        this.offData = null;
      }
      if (this.offState) {
        this.offState();
        this.offState = null;
      }
      if (sid && api.sshDisconnect) {
        try {
          const r = api.sshDisconnect(sid);
          if (r && typeof r.then === 'function') r.catch(() => {});
        } catch (_) {}
      }
      if (!silent) {
        this.status = 'ended';
        this.statusDetail = '';
        this.writeOut(t('ssh.endedHint'));
      }
    },
  },
};
</script>

<style scoped>
.ssh-term-wrap {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  min-height: 0;
  overflow: hidden;
  background: transparent;
}
/* 全屏底层：背景图 + 应用底色（见模板里的 .fs-bg）。
   应用底色必须和窗口内一样带透明度并压在背景图之上：窗口内终端区域是
   「背景图 → --bg-app 半透明 → 终端底色」两层叠加，全屏若只铺不透明底色，
   就少了一层半透明，看起来比窗口内更透。 */
.fs-bg {
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  background-color: var(--bg-app-solid, #0f1419);
  background-image:
    linear-gradient(var(--bg-app, transparent), var(--bg-app, transparent)),
    var(--app-bg-image, none);
  background-size: 100% 100%, cover;
  background-position: center, center;
  background-repeat: no-repeat, no-repeat;
}
/* 终端底色层：带设置里的透明度，压在背景图之上、内容之下 */
.fs-tint {
  position: absolute;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  background: var(--ssh-bg, #000000);
}
.ssh-toolbar,
.ssh-body {
  position: relative;
  z-index: 1;
}
/* Fallback fullscreen when the Fullscreen API is unavailable:
   cover the whole app root and hide sidebar/statusbar chrome. */
.ssh-term-wrap.is-terminal-fullscreen {
  position: fixed;
  inset: 0;
  z-index: 9999;
}
.fs-hint {
  position: absolute;
  top: 14px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 10;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 14px;
  border-radius: var(--r-pill);
  background: color-mix(in srgb, var(--bg-elevated-solid, var(--bg-elevated)) 92%, transparent);
  border: 1px solid var(--border-strong);
  color: var(--text-2);
  font-size: calc(12px * var(--fs-scale));
  pointer-events: none;
  box-shadow: var(--shadow-2);
}
.fs-hint kbd {
  padding: 1px 7px;
  border-radius: var(--r-ctl);
  background: var(--bg-hover);
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: calc(11px * var(--fs-scale));
}
.fs-hint-enter-active,
.fs-hint-leave-active {
  transition: opacity 0.25s ease, transform 0.25s ease;
}
.fs-hint-enter,
.fs-hint-leave-to {
  opacity: 0;
  transform: translateX(-50%) translateY(-6px);
}
.ssh-toolbar {
  display: flex;
  align-items: center;
  gap: 7.5px;
  padding: 8px 12px;
  border-bottom: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
  background: var(--bg-panel, #151b24);
  flex: 0 0 auto;
  overflow: hidden;
}
/* Element Plus adds margin-left between sibling buttons; keep only flex gap */
.ssh-toolbar .el-button + .el-button {
  margin-left: 0;
}
.gear-icon-btn.is-danger {
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 55%, var(--border));
}
.gear-icon-btn.is-danger:hover:not(:disabled) {
  color: var(--danger);
  border-color: var(--danger);
  background: color-mix(in srgb, var(--danger) 12%, transparent);
}
.ssh-meta {
  font-family: var(--font-mono);
  font-size: calc(12px * var(--fs-scale));
  color: var(--text-2, #9aa7b8);
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ssh-status {
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3, #6b7789);
  white-space: nowrap;
}
.ssh-status.ready {
  color: var(--success);
}
.ssh-status.connecting {
  color: var(--warning);
}
.ssh-status.error,
.ssh-status.ended {
  color: var(--danger);
}
.ssh-term {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  /* 终端网格贴底对齐：fit 取整的余量移到顶部黑区，底部空隙恒为 .xterm 的 6px 下内边距 */
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  /* 底色由 .fs-tint 统一画一层，这里透明才不会叠出深浅不一致的色块 */
  background: transparent;
}
.ssh-body {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
}
.ssh-term-main {
  flex: 1;
  min-width: 0;
  position: relative;
  display: flex;
  flex-direction: column;
}
.ssh-monitor-host {
  flex: 0 0 0%;
  width: 0;
  display: flex;
  overflow: hidden;
}
/* 展开后按比例可能窄到装不下 AI 输入条，兜最小宽度让终端侧让步而不是裁掉按钮 */
.ssh-monitor-host.open {
  min-width: 322px;
}
.monitor-splitter {
  flex: 0 0 6px;
  cursor: col-resize;
  background: var(--bg-panel, #151b23);
  border-right: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
  display: flex;
  align-items: center;
  justify-content: center;
}
.monitor-splitter:hover .grip,
.ssh-monitor-host.dragging .grip {
  background: var(--accent, #409eff);
}
.monitor-splitter .grip {
  width: 2px;
  height: 26px;
  border-radius: var(--r-pill);
  background: color-mix(in srgb, var(--border) 85%, transparent);
  transition: background var(--dur-1) var(--ease);
}
/* Semicircular monitor toggle: flat edge flush with the terminal's right side, bulges left */
.monitor-toggle {
  position: absolute;
  top: 0;
  right: 0;
  z-index: 10;
  width: 27px;
  height: 44px;
  /* 左侧圆弧吃掉视觉空间，图标略向右偏才在 D 形里显居中 */
  padding: 0 0 0 5px;
  border: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
  border-right: none;
  border-radius: 22px 0 0 22px;
  background: color-mix(in srgb, var(--bg-elevated) 85%, transparent);
  backdrop-filter: blur(2px);
  color: var(--accent, #409eff);
  font-size: calc(15px * var(--fs-scale));
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  opacity: 0.55;
  transition: opacity var(--dur-2) var(--ease), background var(--dur-2) var(--ease);
}
.monitor-toggle:focus {
  outline: none;
}
.monitor-toggle:hover {
  opacity: 1;
  background: var(--bg-elevated-solid, var(--bg-elevated));
}
.monitor-toggle.active {
  opacity: 1;
  background: var(--bg-elevated-solid, var(--bg-elevated));
  color: var(--text, #e6edf3);
}
/* AI 半圆沿用监控半圆的尺寸与悬停语义，只是贴在它下面 */
.ai-toggle {
  top: 52px;
}
.ai-toggle.busy::after {
  content: '';
  position: absolute;
  top: -3px;
  left: -3px;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: var(--warning, #e6a23c);
  border: 1px solid var(--bg-app, #0f1419);
  animation: ai-dot-pulse 1s ease-in-out infinite;
}
@keyframes ai-dot-pulse {
  50% {
    opacity: 0.35;
  }
}
/* 未读角标收在按钮左下角内部，避开右上角进行中的提示点，也不会被侧栏裁掉 */
.ai-unread {
  position: absolute;
  bottom: 2px;
  left: 2px;
  min-width: 13px;
  height: 13px;
  padding: 0 3px;
  border-radius: var(--r-pill);
  background: var(--danger, #f56c6c);
  color: var(--on-solid);
  font-size: calc(9px * var(--fs-scale));
  line-height: 13px;
  text-align: center;
  pointer-events: none;
}
.ssh-side-col {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.ssh-side-pane {
  flex: 1 1 0%;
  min-height: 0;
  display: flex;
  /* 子树异常丢失时露出的是终端黑底；面板底色兜底，避免整块「黑屏」 */
  background: var(--bg-panel);
}
.side-hsplit {
  flex: 0 0 5px;
  cursor: row-resize;
  background: var(--bg-panel, #151b23);
  border-top: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
  border-bottom: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
  display: flex;
  align-items: center;
  justify-content: center;
}
.side-hsplit i {
  width: 26px;
  height: 2px;
  border-radius: var(--r-pill);
  background: color-mix(in srgb, var(--border) 85%, transparent);
  transition: background var(--dur-1) var(--ease);
}
.side-hsplit:hover i {
  background: var(--accent, #409eff);
}
.ssh-term :deep(.xterm) {
  /* 高度交给内容（rows*行高 + 内边距），再由 .ssh-term 的 flex-end 贴底；
     以前是 height:100% + JS 写行内高度，xterm 视口高度和画布高度对不上，滚动条会错位 */
  height: auto;
  width: 100%;
  box-sizing: border-box;
  /* FitAddon 只从父元素尺寸里扣 .xterm 自身的 padding，父级带 padding 会被算进可用高度导致多排一行、贴底裁切，故内边距放这里 */
  padding: 4px 6px 6px;
  background: transparent;
}
.ssh-term :deep(.xterm .xterm-viewport) {
  overflow-y: auto !important;
  overflow-x: hidden !important;
  /* xterm 自带一条 .xterm .xterm-viewport 的黑底，权重与本组件同级时会被它压回去，
     这里抬高选择器权重并加 !important，保证终端半透明底色不被黑底盖掉 */
  background-color: transparent !important;
}
/* xterm 6 把滚动条换成 VS Code 风格的覆盖式元素（不再是原生滚动条）：
   宽度按仓库统一的细滚动条约定收敛，并强制常显——原来的原生滚动条一直是可见的，
   默认的「悬停才出现 + pointer-events:none」会让用户以为滚动条丢了、也拖不动 */
.ssh-term :deep(.xterm-scrollable-element > .scrollbar) {
  width: 6px !important;
  opacity: 1 !important;
  pointer-events: auto !important;
}
.ssh-term :deep(.xterm-scrollable-element > .scrollbar > .slider) {
  width: 6px !important;
  border-radius: 3px;
}
/* 全屏时 xterm 铺满整个终端区域：底色由 xterm 的 viewport 按主题画一层，
   fit 取整的余量与网格区同属这一层，不会再出现"终端上面空一块"的色差 */
.ssh-term.fs-fill :deep(.xterm) {
  height: 100%;
}
/* 全屏时 .fs-tint 已隐藏，xterm 只给自身内容盒铺底色，.xterm 的 4/6px 内边距
   （padding: 4px 6px 6px）会透出下层 .fs-bg 的窗口底色，浅色主题下就是一圈白边。
   给终端容器补上同一份终端底色，让内边距环与终端网格同色。 */
.ssh-term.fs-fill {
  background: var(--ssh-bg, #000000);
}
.ssh-term :deep(.xterm-screen) {
  background: transparent;
}
.ssh-term :deep(.xterm-screen canvas) {
  background: transparent;
}
/* 查找条：悬浮在终端右上角，right 让开右侧半圆监控/AI 按钮（27px 宽贴右缘） */
.find-bar {
  position: absolute;
  top: 8px;
  right: 34px;
  z-index: 11;
  display: flex;
  align-items: center;
  gap: 4px;
  height: 30px;
  padding: 0 6px;
  background: var(--bg-elevated-solid, var(--bg-elevated));
  border: 1px solid var(--border-strong);
  border-radius: var(--r-ctl);
  box-shadow: var(--shadow-2);
}
.find-input {
  box-sizing: border-box;
  width: 180px;
  height: 22px;
  padding: 0 6px;
  background: transparent;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-ctl);
  color: var(--text, #e6edf3);
  font-size: calc(12px * var(--fs-scale));
  outline: none;
}
.find-input:focus {
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
}
.find-input.no-match {
  border-color: color-mix(in srgb, var(--danger) 65%, var(--border));
}
.find-count {
  min-width: 52px;
  text-align: center;
  font-family: var(--font-mono);
  font-size: calc(12px * var(--fs-scale));
  font-variant-numeric: tabular-nums;
  color: var(--text-3, #5c6b80);
  user-select: none;
}
.find-count.no-match {
  color: var(--danger, #f56c6c);
}
.find-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  background: transparent;
  border: 1px solid transparent;
  border-radius: var(--r-ctl);
  color: var(--text-2, #8b9bb0);
  font-size: calc(12px * var(--fs-scale));
  cursor: pointer;
  user-select: none;
}
.find-btn:hover {
  background: var(--bg-hover, #243041);
  color: var(--text, #e6edf3);
}
.find-btn.active {
  color: var(--accent, #409eff);
  background: var(--accent-soft, rgba(64, 158, 255, 0.15));
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
}
.find-sep {
  width: 1px;
  height: 16px;
  background: color-mix(in srgb, var(--border) 85%, transparent);
  margin: 0 2px;
}
</style>
