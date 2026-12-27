<template>
  <div ref="wrapEl" class="rdp-wrap">
    <div class="rdp-toolbar">
      <span class="pill rd">RDP</span>
      <span class="rdp-status" :class="status">{{ statusText }}</span>
      <span class="rdp-meta">{{ title }}</span>
      <el-tooltip :content="$t('rdp.fullscreenTip')" placement="top">
        <button
          type="button"
          class="gear-icon-btn"
          @click="onToggleFullscreen"
        >
          <svg-icon :name="isFullscreen ? 'fullscreen-out' : 'fullscreen-in'" />
        </button>
      </el-tooltip>
      <el-tooltip v-if="sftpAvailable" :content="$t('sftp.openTip')" placement="top">
        <button
          type="button"
          class="gear-icon-btn"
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
    <div ref="screenEl" class="rdp-screen">
      <canvas ref="canvas" v-show="showCanvas" class="rdp-canvas" tabindex="0"></canvas>
    </div>
    <transition name="fs-hint">
      <div v-if="fsHint" class="fs-hint">
        <kbd>Esc</kbd><span>{{ $t('rdp.fullscreenExitHint') }}</span>
      </div>
    </transition>
  </div>
</template>

<script>
import { connectionErrorMessage, api, unwrap, findAsset, enabledMethods, store } from '@/src/store';
import { t } from '@/src/i18n';
import createFullscreenMixin from '@/src/components/session/fullscreen';
import connectionMethods from '@/src/components/session/rdp/connection';
import inputMethods from '@/src/components/session/rdp/input';
import clipboardMethods from '@/src/components/session/rdp/clipboard';

/** 页签状态点：内嵌 RDP 的 connected 归到共用的 ready，ended 与 idle 是不连接的灰色。 */
const DOT_STATE = { connecting: 'connecting', connected: 'ready', error: 'error' };

export default {
  name: 'RdpView',
  emits: ['connection'],
  mixins: [
    createFullscreenMixin({
      fallbackClass: 'is-rdp-fullscreen',
      onResize() {
        this._applyScale();
      },
      resizeOnNextTick: true,
    }),
  ],
  props: {
    sessionId: { type: String, required: true },
    assetId: { type: String, required: true },
    methodId: { type: String, default: 'rdp' },
    title: { type: String, default: '' },
    active: { type: Boolean, default: true },
  },
  data() {
    return {
      status: 'idle',
      statusDetail: '',
      liveSessionId: null,
      session: null,
      offState: null,
      showCanvas: false,
    };
  },
  computed: {
    localeTick() {
      return store.localeTick;
    },
    statusText() {
      // 状态没变、只换语言时这个 computed 不会重算，必须显式依赖 localeTick
      void this.localeTick;
      const map = {
        idle: t('rdp.status.idle'),
        connecting: t('rdp.status.connecting'),
        connected: t('rdp.status.connected'),
        ended: t('rdp.status.ended'),
        error: t('rdp.status.error'),
      };
      const base = map[this.status] || this.status;
      const detail = this.statusDetail ? ' · ' + this.statusDetail : '';
      return base + detail;
    },
    isDisconnected() {
      return this.status === 'ended' || this.status === 'error' || this.status === 'idle';
    },
    connToggleTip() {
      void this.localeTick;
      return this.isDisconnected ? t('rdp.reconnect') : t('rdp.disconnect');
    },
    /** 与侧栏/详情页同一条件：资产启用了 SFTP 方式才给入口。 */
    sftpAvailable() {
      const hit = findAsset(this.assetId);
      return !!(hit && enabledMethods(hit.asset).some((m) => m.id === 'sftp'));
    },
  },
  watch: {
    status(val) {
      const connected = val === 'connecting' || val === 'connected';
      const tab = store.tabs.find((t) => t.id === this.sessionId);
      if (tab) tab.connState = DOT_STATE[val] || 'idle';
      this.$emit('connection', connected);
    },
    active(v) {
      this._refreshClipPoll?.();
      if (v && this.session) {
        this.$nextTick(() => {
          // 隐藏时容器是 0 尺寸，缩放只能等 ResizeObserver 回调，切回来会晚一帧对齐；
          // 这里先按当前尺寸算一次，画面直接以最终大小出现
          this._applyScale();
          const c = this.$refs.canvas;
          c && c.focus();
        });
      }
    },
  },
  mounted() {
    this._resizeObserver = null;
    this._clipboardEnabled = true;
    this._disposed = false;
    this._connectVersion = 0;
    this._reask = false;
    this._authTries = 0;
    this._lastAuthError = false;
    this.connect();
  },
  beforeUnmount() {
    this._disposed = true;
    this.disconnectNow(true);
  },
  methods: {
    ...connectionMethods,
    ...inputMethods,
    ...clipboardMethods,

    _applyScale() {
      const canvas = this.$refs.canvas;
      const wrap = this.$refs.screenEl;
      if (!canvas || !wrap || !canvas.width || !canvas.height) return;
      const cw = wrap.clientWidth;
      const ch = wrap.clientHeight;
      if (!cw || !ch) return;
      const scale = Math.min(cw / canvas.width, ch / canvas.height);
      canvas.style.width = Math.floor(canvas.width * scale) + 'px';
      canvas.style.height = Math.floor(canvas.height * scale) + 'px';
    },

    cleanupSession(session) {
      if (this.session === session) {
        this.session = null;
        this.disconnectNow(true);
        // 代理的 ended 可能晚一步到，先按真实结束把状态翻过来
        if (this.status === 'connected') {
          this.status = 'ended';
          this.statusDetail = '';
        }
      }
    },

    async openSftp() {
      if (!api.sftpOpenWindow) {
        this.$message.error(t('msg.needElectron'));
        return;
      }
      try {
        unwrap(await api.sftpOpenWindow({ assetId: this.assetId }));
      } catch (e) {
        this.$message.error(connectionErrorMessage(e));
      }
    },

    reconnect() {
      // 手动重连给一次新的重问预算
      this._authTries = 0;
      this.connect();
    },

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

    // wasm 不会自己擦屏：图像不收掉，状态写着「已断开」而画面看着还活着
    _clearScreen() {
      const canvasEl = this.$refs.canvas;
      if (canvasEl) {
        const ctx = canvasEl.getContext && canvasEl.getContext('2d');
        if (ctx) ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);
      }
      this.showCanvas = false;
    },

    disconnectNow(silent) {
      this._connectVersion++;
      this._closing = true;
      const sid = this.liveSessionId;
      this.liveSessionId = null;
      if (this.offState) {
        this.offState();
        this.offState = null;
      }
      if (this.session) {
        const s = this.session;
        this.session = null;
        try {
          s.shutdown();
        } catch (_) {}
      }
      if (this._disposeInput) this._disposeInput();
      if (this._resizeObserver) {
        this._resizeObserver.disconnect();
        this._resizeObserver = null;
      }
      this._stopClipPoll();
      this._clearScreen();
      if (sid && api.rdpDisconnect) {
        try {
          const r = api.rdpDisconnect(sid);
          if (r && typeof r.then === 'function') r.catch(() => {});
        } catch (_) {}
      }
      if (!silent) {
        this.status = 'ended';
        this.statusDetail = '';
      }
    },
  },
};
</script>

<style scoped>
.rdp-wrap {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  min-height: 0;
  overflow: hidden;
  background: #141414;
}
.rdp-wrap.is-rdp-fullscreen {
  position: fixed;
  inset: 0;
  z-index: 9999;
  width: 100vw;
  height: 100vh;
}
.rdp-toolbar {
  display: flex;
  align-items: center;
  gap: 7.5px;
  padding: 8px 12px;
  border-bottom: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
  background: var(--bg-panel, #151b24);
  flex: 0 0 auto;
  overflow: hidden;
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
.rdp-meta {
  font-family: var(--font-mono);
  font-size: calc(12px * var(--fs-scale));
  color: var(--text-2, #9aa7b8);
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rdp-status {
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3, #6b7789);
  white-space: nowrap;
}
.rdp-status.connected {
  color: var(--success);
}
.rdp-status.connecting {
  color: var(--warning);
}
.rdp-status.error,
.rdp-status.ended {
  color: var(--danger);
}
.rdp-screen {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background: #141414;
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: default;
}
.rdp-canvas {
  display: block;
  background: var(--bg, #1b232e);
  cursor: default;
  outline: none;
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
  color: var(--text-2, #9aa7b8);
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
</style>
