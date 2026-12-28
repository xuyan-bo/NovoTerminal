<template>
  <div
    ref="root"
    class="sftp-root"
    @click="closeCtx"
  >
    <div ref="panels" class="sftp-panels" :style="{ height: topPct + '%' }">
      <sftp-file-panel
        side="local"
        :style="{ width: leftPct + '%' }"
        :items="localItems"
        :directory="localPath"
        :path-input="localPathInput"
        :selected="localSel"
        :sort="localSort"
        :loading="localLoading"
        :drop-hi="dropHi"
        @path-input="localPathInput = $event"
        @select="onRowSelect"
        @marquee="onMarquee"
        @blank-click="onBlankClick"
        @sort-change="onSortChange"
        @navigate="goLocal($event)"
        @up="localUp"
        @home="goLocal(localHome)"
        @refresh="goLocal(localPath)"
        @item-dbl="onLocalDbl"
        @blank-context="onBlankCtx"
        @item-context="onItemCtx"
        @drag-start="onDragStart"
        @drag-end="onDragEnd"
        @drag-over="onZoneDragOver"
        @drag-leave="dropHi = ''"
        @zone-drop="onZoneDrop"
      />

      <div class="splitter splitter-v" @mousedown.prevent="startSplit('v', $event)"></div>

      <div class="sftp-right" :style="{ width: (100 - leftPct) + '%' }">
        <div class="sftp-tabbar-row">
          <button
            v-show="tabOverflow"
            ref="tabLeftArrow"
            type="button"
            class="tab-arrow"
            :disabled="!tabScrollLeft"
            :aria-label="$t('tab.scrollLeft')"
            :title="$t('tab.scrollLeft')"
            @click="scrollTabs(-1)"
          ><el-icon><ArrowLeft /></el-icon></button>
          <div ref="tabbar" class="sftp-tabbar tabbar-wrap" @scroll.passive="updateTabArrows">
            <div class="tabbar">
              <div
                v-for="s in sessions"
                :key="s.id"
                class="tab sftp-tab"
                :class="{
                  active: s.id === activeId,
                  dragging: tabDragId === s.id,
                  'drop-before': !!tabDragId && tabDropHint === s.id,
                  'drop-after': !!tabDragId && tabDropHint === 'END' && isLastTab(s),
                }"
                :data-tab-id="s.id"
                :title="s.host + ':' + s.port"
                draggable="true"
                @dragstart.stop="onSessionDragStart($event, s)"
                @dragend.stop="endSessionDrag($event)"
                @click="onTabClick(s)"
                @contextmenu.prevent="onTabContextmenu($event, s)"
              >
                <el-icon class="tab-glyph" aria-hidden="true"><Files /></el-icon>
                <span class="c-name">{{ s.label }}</span>
                <span class="conn-dot" :class="s.status"></span>
                <el-icon class="x"
                  @mousedown.stop.prevent
                  @dragstart.stop.prevent
                  @click.stop="closeTab(s)"><Close /></el-icon>
              </div>
            </div>
          </div>
          <button
            v-show="tabOverflow"
            ref="tabRightArrow"
            type="button"
            class="tab-arrow"
            :disabled="!tabScrollRight"
            :aria-label="$t('tab.scrollRight')"
            :title="$t('tab.scrollRight')"
            @click="scrollTabs(1)"
          ><el-icon><ArrowRight /></el-icon></button>
        </div>

        <div class="sftp-remote-area">
          <div
            v-for="s in sessions"
            :key="s.id"
            v-show="s.id === activeId"
            class="sftp-remote-slot"
          >
            <sftp-file-panel
              side="remote"
              :items="s.remoteItems"
              :directory="s.remotePath"
              :path-input="s.remotePathInput"
              :selected="s.remoteSel"
              :sort="s.remoteSort"
              :loading="s.remoteLoading"
              :drop-hi="dropHi"
              :refresh-disabled="!s.connId"
              @path-input="s.remotePathInput = $event"
              @select="onRowSelect"
              @marquee="onMarquee"
              @blank-click="onBlankClick"
              @sort-change="onSortChange"
              @navigate="goRemote(s, $event)"
              @up="remoteUp(s)"
              @home="goRemote(s, s.remoteHome || '/')"
              @refresh="refreshRemote(s)"
              @item-dbl="onRemoteDbl(s, $event)"
              @blank-context="onBlankCtx"
              @item-context="onItemCtx"
              @drag-start="onDragStart"
              @drag-end="onDragEnd"
              @drag-over="onZoneDragOver"
              @drag-leave="dropHi = ''"
              @zone-drop="onZoneDrop"
            >
              <template #connection>
                <span class="conn-meta">
                  <span class="conn-tag" :class="s.status">{{ statusText(s) }}</span>
                  <span class="conn-host">{{ s.host }}:{{ s.port }}</span>
                </span>
              </template>
            </sftp-file-panel>
            <div v-if="s.status === 'error'" class="sftp-session-error">
              <span class="err-text">{{ s.error || $t('conn.error') }}</span>
              <el-button @click="bootSession(s)">{{ $t('sftp.retry') }}</el-button>
            </div>
          </div>
          <div v-if="!sessions.length" class="sftp-empty">{{ $t('sftp.tabs.empty') }}</div>
        </div>
      </div>
    </div>

    <div class="splitter splitter-h" @mousedown.prevent="startSplit('h', $event)"></div>

    <!-- 队列是整个面板公用的：所有会话的任务合并成一张表，行上用所属会话列区分 -->
    <sftp-transfer-queue
      :style="{ height: (100 - topPct) + '%' }"
      :tasks="queueTasks"
      :expanded-keys="expandedKeys"
      @expand-change="onExpandChange"
      @toggle-pause="togglePause"
      @remove-task="removeTask"
    />

    <ctx-menu ref="tabCtxMenu" @select="onTabCtxSelect" />

    <div v-if="ctx.visible" class="sftp-ctx" :style="{ left: ctx.x + 'px', top: ctx.y + 'px' }" @click.stop>
      <div
        v-for="it in ctx.items"
        :key="it.act"
        class="sftp-ctx-item"
        :class="{ danger: it.danger, disabled: it.disabled }"
        @click="!it.disabled && runCtx(it)"
      ><el-icon v-if="it.icon" class="ctx-icon"><component :is="it.icon" /></el-icon>{{ it.label }}</div>
    </div>

    <sftp-name-dialog ref="nameDialog" />
  </div>
</template>

<script>
import { api, unwrap, connectionErrorMessage, refresh } from '@/src/store';
import CtxMenu from '@/src/components/common/CtxMenu.vue';
import SftpNameDialog from '@/src/components/dialogs/SftpNameDialog.vue';
import SftpFilePanel from '@/src/components/sftp/browser/SftpFilePanel.vue';
import SftpTransferQueue from '@/src/components/sftp/transfer/SftpTransferQueue.vue';
import taskMethods from '@/src/components/sftp/transfer/taskMethods';
import transferMethods from '@/src/components/sftp/transfer/transferMethods';
import dragDropMethods from '@/src/components/sftp/transfer/dragDropMethods';
import selectionMethods from '@/src/components/sftp/browser/selectionMethods';
import lifecycleMethods from '@/src/components/sftp/sessions/lifecycle';
import tabsMethods from '@/src/components/sftp/sessions/tabs';
import navigationMethods from '@/src/components/sftp/browser/navigation';
import contextMenuMethods from '@/src/components/sftp/browser/contextMenu';

export default {
  name: 'SftpPage',
  components: { CtxMenu, SftpNameDialog, SftpFilePanel, SftpTransferQueue },
  data() {
    return {
      sessions: [],
      activeId: '',
      // 本机面板由所有会话页签共享
      localPath: '',
      localPathInput: '',
      localHome: '',
      localComputer: false,
      localItems: [],
      localSel: [],
      localAnchor: '',
      localSort: { key: 'name', dir: 'asc' },
      localLoading: false,
      activeSide: 'local',
      dropHi: '',
      dragPayload: null,
      clipHasFiles: false,
      ctx: { visible: false, x: 0, y: 0, items: [], side: '', item: null, targets: [] },
      leftPct: 50,
      topPct: 58,
      tabDragId: '',
      tabDropHint: '',
      tabOverflow: false,
      tabScrollLeft: false,
      tabScrollRight: false,
      expandedKeys: [],
    };
  },
  computed: {
    /** 拖放、选择与列头排序只可能作用在可见页签上，因此统一走这个当前会话。 */
    s() {
      return this.sessionById(this.activeId);
    },
    connId() {
      return this.s ? this.s.connId : null;
    },
    remotePath() {
      return this.s ? this.s.remotePath : '/';
    },
    remoteItems: {
      get() { return this.s ? this.s.remoteItems : []; },
      set(v) { if (this.s) this.s.remoteItems = v; },
    },
    remoteSel: {
      get() { return this.s ? this.s.remoteSel : []; },
      set(v) { if (this.s) this.s.remoteSel = v; },
    },
    remoteAnchor: {
      get() { return this.s ? this.s.remoteAnchor : ''; },
      set(v) { if (this.s) this.s.remoteAnchor = v; },
    },
    remoteSort: {
      get() { return this.s ? this.s.remoteSort : { key: 'name', dir: 'asc' }; },
      set(v) { if (this.s) this.s.remoteSort = v; },
    },
    /** 公用队列：各会话的任务合并后按提交时间倒序，行上的 sessionName 标明归属。 */
    queueTasks() {
      const rows = [];
      for (let i = 0; i < this.sessions.length; i += 1) {
        const list = this.sessions[i].tasks;
        for (let j = 0; j < list.length; j += 1) rows.push(list[j]);
      }
      return rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    },
  },
  created() {
    // Vue does not proxy data keys beginning with an underscore.
    this._dropLock = {};
    this._pasting = false;
    this._clipFilesRequest = null;
    this._clipFilesFailed = false;
    this._localListRequest = null;
    this._marqueeBase = null;
    this._split = null;
    this._pollTimer = null;
    this._doneNames = [];
    this._doneToastTimer = null;
    this._seq = 0;
    this._destroyed = false;
    this._tabDragging = false;
    this._tabClickBlockedUntil = 0;
    this._tabScrollFrame = 0;
    this._tabResizeObs = null;
    this._tabDragX = 0;
    this._tabOverBar = false;
  },
  async mounted() {
    this._offProgress =
      api.onSftpProgress &&
      api.onSftpProgress((payload) => {
        // 进度事件带 connId：后台页签的传输也要继续更新自己的任务行
        const sessions = new Map(this.sessions.map((s) => [s.connId, s]));
        for (const progress of Array.isArray(payload) ? payload : [payload]) {
          if (!progress?.taskId || !progress.connId) continue;
          const session = sessions.get(progress.connId);
          if (session) this.queueProgress(session, progress);
        }
      });
    // 连接被服务端或网络断开：主进程只报这一条，页签状态由这里改
    this._offState =
      api.onSftpState &&
      api.onSftpState((ev) => {
        if (!ev || ev.type !== 'disconnected') return;
        const s = this.sessions.find((x) => x.connId === ev.connId);
        if (!s || !s.alive) return;
        if (s === this.s && this.ctx.side === 'remote') this.closeCtx();
        s.connId = null;
        s.opening = null;
        s.directoryReady = false;
        s.remoteListRequest = null;
        s.remoteLoading = false;
        s.status = 'error';
        s.error = connectionErrorMessage({ code: ev.code });
        // 重连后回到断开前真正在看的那个目录
        s.initialPath = s.remotePath;
        // 连接没了就不会再有进度事件，未完成的行就地判掉，别一直挂着「传输中」
        this.markTasksCanceled(s);
        this.$message.error(`${s.label}: ${s.error}`);
      });
    // 先订阅再报到：主进程把就绪前到达的会话一次性交出来，之后都走事件
    this._offAddSession =
      api.onSftpAddSession &&
      api.onSftpAddSession((meta) => this.addSession(meta));
    // 关窗询问：主进程只负责拦截 close，有没有活动会话由面板回答。
    this._offWinConfirm =
      api.onSftpConfirmClose &&
      api.onSftpConfirmClose(() => this.confirmWindowClose());
    // 覆盖策略按资产的高级参数取，主窗口改了要跟着刷新，否则本窗口一直用开窗那一刻的值
    this._offStoreChanged =
      api.onStoreChanged &&
      api.onStoreChanged(() => {
        refresh().catch(() => {});
      });

    // document capture 一对监听同时覆盖 OS 拖入和面板外的落点，面板自己的 drop 优先
    this._docOver = (e) => {
      if (!e.dataTransfer) return;
      const types = Array.from(e.dataTransfer.types || []);
      if (types.indexOf('Files') >= 0 || this.dragPayload) {
        e.preventDefault();
        try {
          e.dataTransfer.dropEffect = 'copy';
        } catch (_) {}
      }
    };
    this._docDrop = (e) => {
      const el = e.target;
      const inZone =
        el && el.closest && el.closest('.sftp-panel, .file-list, .file-row');
      e.preventDefault();
      // Panels handle their own drops; document only covers leftover areas
      if (inZone) return;
      this.runDrop(e, null);
    };
    document.addEventListener('dragover', this._docOver, true);
    document.addEventListener('drop', this._docDrop, true);
    document.addEventListener('keydown', this.onGlobalKey);
    window.addEventListener('focus', this.refreshClipFiles);
    window.addEventListener('resize', this.updateTabArrows);

    this.$nextTick(() => {
      if (this._destroyed) return;
      this.observeTabBar();
      this.updateTabArrows();
    });

    this.bootLocal();
    this._pollTimer = setInterval(() => {
      this.sessions.forEach((s) => {
        if (s.connId && (this.hasActiveTransfer(s) || s.tasks.some((task) => task.status === 'done'))) this.syncTasks(s);
      });
    }, 1000);
    window.addEventListener('beforeunload', this.onUnload);
    if (api.sftpSessionsReady) {
      try {
        const r = unwrap(await api.sftpSessionsReady());
        if (this._destroyed) return;
        if (!this.localHome && r?.localHome) this.localHome = r.localHome;
        (r?.sessions || []).forEach((meta) => this.addSession(meta));
      } catch (error) {
        api.logWrite?.({ level: 'warn', source: 'sftp', message: 'panel readiness failed', meta: { code: error.code } })?.catch(() => {});
      }
    }
  },
  beforeUnmount() {
    this._destroyed = true;
    this.endSessionDrag();
    window.removeEventListener('beforeunload', this.onUnload);
    document.removeEventListener('dragover', this._docOver, true);
    document.removeEventListener('drop', this._docDrop, true);
    document.removeEventListener('keydown', this.onGlobalKey);
    window.removeEventListener('focus', this.refreshClipFiles);
    document.removeEventListener('mousemove', this.onSplitMove);
    document.removeEventListener('mouseup', this.onSplitUp);
    window.removeEventListener('resize', this.updateTabArrows);
    if (this._tabResizeObs) this._tabResizeObs.disconnect();
    this._tabResizeObs = null;
    cancelAnimationFrame(this._tabScrollFrame);
    this._tabScrollFrame = 0;
    if (this._pollTimer) clearInterval(this._pollTimer);
    this._pollTimer = null;
    if (this._doneToastTimer) clearTimeout(this._doneToastTimer);
    this._doneToastTimer = null;
    this.sessions.forEach((s) => this.releaseSession(s));
    if (this._offProgress) this._offProgress();
    if (this._offState) this._offState();
    if (this._offAddSession) this._offAddSession();
    if (this._offWinConfirm) this._offWinConfirm();
    if (this._offStoreChanged) this._offStoreChanged();
  },
  methods: {
    ...lifecycleMethods,
    ...tabsMethods,
    ...navigationMethods,
    ...contextMenuMethods,
    ...selectionMethods,
    ...taskMethods,
    ...transferMethods,
    ...dragDropMethods,

    startSplit(type) {
      this._split = type;
      document.addEventListener('mousemove', this.onSplitMove);
      document.addEventListener('mouseup', this.onSplitUp);
    },
    onSplitMove(e) {
      const root = this.$refs.root;
      if (!root || !this._split) return;
      if (this._split === 'h') {
        const rect = root.getBoundingClientRect();
        const pct = ((e.clientY - rect.top) / rect.height) * 100;
        this.topPct = Math.min(78, Math.max(28, pct));
        return;
      }
      const panels = this.$refs.panels;
      const rect = panels ? panels.getBoundingClientRect() : root.getBoundingClientRect();
      const pct = ((e.clientX - rect.left) / rect.width) * 100;
      this.leftPct = Math.min(72, Math.max(28, pct));
    },
    onSplitUp() {
      this._split = null;
      document.removeEventListener('mousemove', this.onSplitMove);
      document.removeEventListener('mouseup', this.onSplitUp);
    },
    closeCtx() {
      this.ctx.visible = false;
      this.ctx.targets = [];
    },
  },
};
</script>

<style scoped>
.sftp-root {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--bg-app, #0f1419);
  color: var(--text, #e6edf3);
  overflow: hidden;
  position: relative;
}
.sftp-panels {
  flex: 0 0 auto;
  min-height: 0;
  display: flex;
  padding: 8px 8px 0 8px;
  box-sizing: border-box;
}
.sftp-right {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}
/* 页签栏作为远端面板的头部：同色背景、方角相接，共用一条分隔线而不是叠成两条 */
.sftp-tabbar-row {
  flex: 0 0 auto;
  display: flex;
  align-items: stretch;
  background: var(--bg-panel);
  border-bottom: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
  border-radius: var(--r-panel) var(--r-panel) 0 0;
}
.sftp-tabbar {
  flex: 1 1 auto;
  min-width: 0;
}
.sftp-tab .c-name {
  max-width: 180px;
}
.sftp-remote-area {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  position: relative;
  margin-top: -1px;
}
.sftp-remote-slot {
  flex: 1 1 auto;
  min-width: 0;
  position: relative;
  display: flex;
}
.sftp-remote-slot .sftp-panel {
  flex: 1 1 auto;
  min-width: 0;
  border-top-left-radius: 0;
  border-top-right-radius: 0;
}
.sftp-empty {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: calc(12px * var(--fs-scale));
  color: var(--text-3);
}
.sftp-session-error {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  border-radius: var(--r-panel);
  background: color-mix(in srgb, var(--bg-panel) 92%, transparent);
}
.sftp-session-error .err-text {
  font-size: calc(12px * var(--fs-scale));
  color: var(--danger);
  max-width: 70%;
  text-align: center;
}
.splitter {
  flex: 0 0 auto;
  background: transparent;
  position: relative;
  z-index: 5;
}
.splitter-v {
  width: 8px;
  cursor: col-resize;
  margin: 0 2px;
  align-self: stretch;
}
.splitter-h {
  height: 8px;
  cursor: row-resize;
  margin: 2px 0;
}
.splitter-v::after {
  content: '';
  position: absolute;
  left: 3px;
  top: 12px;
  bottom: 12px;
  width: 2px;
  border-radius: var(--r-pill);
  background: color-mix(in srgb, var(--border) 85%, transparent);
}
.splitter-h::after {
  content: '';
  position: absolute;
  left: 12px;
  right: 12px;
  top: 3px;
  height: 2px;
  border-radius: var(--r-pill);
  background: color-mix(in srgb, var(--border) 85%, transparent);
}
.splitter:hover::after {
  background: var(--accent);
}
.conn-meta {
  margin-left: 8px;
  white-space: nowrap;
}
.conn-meta .conn-tag {
  margin-left: 0;
}
.conn-host {
  margin-left: 6px;
  font-weight: 400;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
}
.conn-tag {
  margin-left: 8px;
  font-weight: 400;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
}
.conn-tag.ready {
  color: var(--success);
}
.conn-tag.connecting {
  color: var(--warning);
}
.conn-tag.error {
  color: var(--danger);
}
.sftp-ctx {
  position: fixed;
  z-index: 3000;
  min-width: 120px;
  background: var(--bg-elevated-solid, #1c2430);
  border: 1px solid var(--border-strong);
  border-radius: var(--r-panel);
  padding: 4px 0;
  box-shadow: var(--shadow-3);
}
.sftp-ctx-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 14px;
  font-size: calc(12px * var(--fs-scale));
  color: var(--text-2);
  cursor: pointer;
}
/* 图标颜色跟随菜单项文字（hover/危险/置灰态一起变），覆盖全局 ctx-icon 的固定色 */
.sftp-ctx-item .ctx-icon {
  color: inherit;
}
.sftp-ctx-item:hover {
  background: var(--accent-soft);
  color: var(--accent);
}
.sftp-ctx-item.danger:hover {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 12%, transparent);
}
.sftp-ctx-item.disabled {
  color: var(--text-3);
  opacity: 0.55;
  cursor: not-allowed;
}
.sftp-ctx-item.disabled:hover {
  color: var(--text-3);
  background: transparent;
}
</style>
