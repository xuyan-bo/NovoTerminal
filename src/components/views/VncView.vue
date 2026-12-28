<template>
  <div ref="wrapEl" class="vnc-wrap">
    <div class="vnc-toolbar">
      <span class="pill vnc">VNC</span>
      <span class="vnc-status" :class="status">{{ statusText }}</span>
      <span class="vnc-meta">{{ title }}</span>
      <el-tooltip :content="$t('vnc.fullscreenTip')" placement="top">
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
    <div ref="screenEl" class="vnc-screen"></div>
    <transition name="fs-hint">
      <div v-if="fsHint" class="fs-hint">
        <kbd>Esc</kbd><span>{{ $t('vnc.fullscreenExitHint') }}</span>
      </div>
    </transition>
  </div>
</template>

<script>
import { api, unwrap, findAsset, enabledMethods, store, connectionErrorMessage } from '@/src/store';
import { t } from '@/src/i18n';
import RFB from '@novnc/novnc';
import createFullscreenMixin from '@/src/components/session/fullscreen';

/** 页签状态点：ended 与 idle 同样归为未连接的灰色。 */
const DOT_STATE = { connecting: 'connecting', ready: 'ready', error: 'error' };

/** 认证失败后当场自动重问几次（与主进程 SSH_AUTH_RETRY 同值） */
const VNC_AUTH_RETRY = 2;

export default {
  name: 'VncView',
  emits: ['connection'],
  mixins: [createFullscreenMixin({
    fallbackClass: 'is-vnc-fullscreen',
    onResize() { this._applyVncScale(); },
    resizeOnNextTick: true,
  })],
  props: {
    sessionId: { type: String, required: true },
    assetId: { type: String, required: true },
    methodId: { type: String, default: 'vnc' },
    title: { type: String, default: '' },
    active: { type: Boolean, default: true },
  },
  data() {
    return {
      status: 'idle',
      statusDetail: '',
      liveSessionId: null,
      offState: null,
      desktopName: '',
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
        idle: t('vnc.status.idle'),
        connecting: t('vnc.status.connecting'),
        ready: t('vnc.status.ready'),
        ended: t('vnc.status.ended'),
        error: t('vnc.status.error'),
      };
      const base = map[this.status] || this.status;
      const detail = this.statusDetail ? ' · ' + this.statusDetail : '';
      const name = this.desktopName ? ' · ' + this.desktopName : '';
      return base + detail + name;
    },
    isDisconnected() {
      return this.status === 'ended' || this.status === 'error' || this.status === 'idle';
    },
    connToggleTip() {
      void this.localeTick;
      return this.isDisconnected ? t('vnc.reconnect') : t('vnc.disconnect');
    },
    /** 与侧栏/详情页同一条件：资产启用了 SFTP 方式才给入口。 */
    sftpAvailable() {
      const hit = findAsset(this.assetId);
      return !!(hit && enabledMethods(hit.asset).some((m) => m.id === 'sftp'));
    },
  },
  watch: {
    status(val) {
      const connected = val === 'connecting' || val === 'ready';
      const tab = store.tabs.find((t) => t.id === this.sessionId);
      if (tab) tab.connState = DOT_STATE[val] || 'idle';
      this.$emit('connection', connected);
    },
    active(v) {
      this._refreshClipboardPoll?.();
      const rfb = this._rfb;
      if (v && rfb) {
        this.$nextTick(() => {
          if (this.active && this._rfb === rfb) rfb.focus();
        });
      }
    },
  },
  mounted() {
    this._resizeObserver = null;
    this._disposed = false;
    this._connectVersion = 0;
    this._reask = false;
    this._authTries = 0;
    // RFB 实例不能进 data：Vue 3 深响应式会包成 Proxy，事件回调里的原始引用比对会永远失败
    this._rfb = null;
    this.connect();
  },
  beforeUnmount() {
    this._disposed = true;
    this.disconnectNow(true);
  },
  methods: {
    async connect() {
      this.disconnectNow(true);
      const version = this._connectVersion;
      this.status = 'connecting';
      this.statusDetail = '';
      this.desktopName = '';

      if (!api.vncConnect) {
        this.status = 'error';
        this.statusDetail = t('msg.needElectron');
        return;
      }

      try {
        // noVNC 在渲染端做 RFB 握手，口令由主进程按凭证配置解析后只回给这个窗口
        const auth = unwrap(
          await api.sessionAuth({ assetId: this.assetId, methodId: this.methodId, reask: this._reask })
        );
        if (this._disposed || version !== this._connectVersion) return;
        const password = auth.password || '';
        // RA2ne/ARD/MSLogonII 这几类安全类型必须带用户名，标准 VNC 认证会忽略它
        const username = auth.username || '';

        const r = unwrap(
          await api.vncConnect({
            assetId: this.assetId,
            methodId: this.methodId,
          })
        );

        if (this._disposed || version !== this._connectVersion) {
          await api.vncDisconnect(r.sessionId);
          return;
        }
        this.liveSessionId = r.sessionId;

        this.offState = api.onVncState((ev) => {
          if (!ev || ev.sessionId !== this.liveSessionId) return;
          // 代理的 ready 只代表本机通道通了；服务器不回 RFB 版本时不能把页签点成已连接
          if (ev.type === 'ended') {
            // 代理在报错后紧接着也会结束，不能让随后的 ended 把失败原因抹成「已断开」。
            if (this.status === 'error') return;
            this.status = 'ended';
            this.statusDetail = '';
          } else if (ev.type === 'error') {
            this.status = 'error';
            this.statusDetail = connectionErrorMessage(ev);
          }
        });

        const screenEl = this.$refs.screenEl;
        if (!screenEl) {
          this.disconnectNow(true);
          this.status = 'error';
          return;
        }

        const isFit = !r.scale || r.scale === 'fit';
        const rfb = new RFB(screenEl, r.wsUrl, {
          credentials: { username, password },
          wsProtocols: ['binary'],
          shared: r.shared !== false,
        });
        this._rfb = rfb;
        rfb.scaleViewport = isFit;
        rfb.clipViewport = !isFit;
        rfb.viewOnly = !!r.viewOnly;

        this._vncScale = r.scale;

        // Apply quality/compression settings
        // noVNC 对越界值是 Log.Error 后静默忽略，脏数据要让界面显示旧值却不生效，这里先夹回 0-9
        if (r.jpegQuality != null) {
          rfb.qualityLevel = Math.min(9, Math.max(0, Math.round(Number(r.jpegQuality))));
        }
        if (r.compressLevel != null) {
          rfb.compressionLevel = Math.min(9, Math.max(0, Math.round(Number(r.compressLevel))));
        }

        rfb.addEventListener('connect', () => {
          if (this._rfb !== rfb) return;
          this.status = 'ready';
          this.statusDetail = '';
          this._reask = false;
          this._authTries = 0;
          if (api.vncHandshake) api.vncHandshake(this.liveSessionId).catch(() => {});
          this._applyVncScale();
          if (r.clipboard !== false && !rfb.viewOnly) {
            this._cleanupClipboard = this._setupClipboard(rfb);
          }
        });

        /**
         * RFB 握手阶段被服务器拒绝：noVNC 会先派 securityfailure（带服务器给的 Reason），
         * 紧接着 _fail 关链再派 disconnect。不接住它就会被下面的 disconnect 归成「已断开」，
         * 用户只能看到下一次重连时的 ECONNREFUSED（服务器多半已经退出或把本机拉黑），猜不到是口令错。
         */
        rfb.addEventListener('securityfailure', (e) => {
          if (this._rfb !== rfb) return;
          const reason = (e.detail && e.detail.reason) || '';
          this.status = 'error';
          this.statusDetail = reason ? `${t('vnc.authFailed')} — ${reason}` : t('vnc.authFailed');
          this._reask = true;
          /**
           * 认证失败当场重新要一次凭证（与 SSH 的重问一致），而不是等用户去点重连。
           * RFB 失败即断链，只能重新建连；上限比 SSH 的三次更紧，防撞 TigerVNC 的失败黑名单。
           */
          if (this._authTries < VNC_AUTH_RETRY) {
            this._authTries += 1;
            this.connect();
          }
        });

        rfb.addEventListener('disconnect', () => {
          if (this._rfb !== rfb) return;
          this._rfb = null;
          this.disconnectNow(this.status === 'error');
        });

        rfb.addEventListener('desktopname', (e) => {
          if (this._rfb === rfb) this.desktopName = e.detail?.name || '';
        });

        rfb.addEventListener('credentialsrequired', () => {
          if (this._rfb === rfb) rfb.sendCredentials({ username, password });
        });

        if (typeof ResizeObserver !== 'undefined' && screenEl) {
          this._resizeObserver = new ResizeObserver(() => {
            this._applyVncScale();
          });
          this._resizeObserver.observe(screenEl);
        }
      } catch (e) {
        if (this._disposed || version !== this._connectVersion) return;
        // 代理已建立或订阅已挂上时失败要就地释放，不能留到组件销毁才清
        this.disconnectNow(true);
        this.status = 'error';
        this.statusDetail = connectionErrorMessage(e);
      }
    },

    _setupClipboard(rfb) {
      const screenEl = this.$refs.screenEl;
      const keyboard = rfb._keyboard;
      const forwardKey = keyboard.onkeyevent;
      const heldKeys = new Set();
      let disposed = false;
      let lastText;
      let revision = 0;
      let focusRevision = 0;
      let pendingRead = null;
      let pendingWrite = Promise.resolve();
      let keyQueue = null;
      const normalize = (text) => text.replace(/\r\n/g, '\n');
      const canSync = () => !disposed && this._rfb === rfb && this.active && !rfb.viewOnly &&
        document.hasFocus() && screenEl.contains(document.activeElement);

      const syncLocal = (force = false) => {
        const atFocus = focusRevision;
        const current = () => canSync() && atFocus === focusRevision;
        if (pendingRead) return force ? pendingRead.then(() => current() && syncLocal(true)) : pendingRead;
        pendingRead = (async () => {
          while (current()) {
            const readRevision = revision;
            await pendingWrite;
            if (!current()) return false;
            if (revision !== readRevision) continue;
            const text = await api.clipboardReadText();
            if (!current() || typeof text !== 'string') return false;
            if (revision !== readRevision) continue;
            const normalized = normalize(text);
            // noVNC can clear its offered text on receipt of a remote clipboard, even an echo.
            if (force || normalized !== lastText) {
              rfb.clipboardPasteFrom(text);
              lastText = normalized;
            }
            return true;
          }
          return false;
        })().catch(() => {
          console.warn('[VNC] Clipboard read failed');
          return false;
        }).finally(() => {
          pendingRead = null;
        });
        return pendingRead;
      };

      const onRemoteClipboard = (e) => {
        const text = e.detail && e.detail.text;
        if (!canSync() || typeof text !== 'string') return;
        revision++;
        const atFocus = focusRevision;
        const normalized = normalize(text);
        pendingWrite = pendingWrite.then(async () => {
          if (!canSync() || atFocus !== focusRevision || normalized === lastText) return;
          if (!unwrap(await api.clipboardWriteText(text))) throw new Error('Clipboard write rejected');
          if (canSync() && atFocus === focusRevision) lastText = normalized;
        }).catch(() => {
          api.logWrite?.({
            level: 'warn', source: 'vnc', message: 'vnc clipboard write failed',
            meta: { sessionId: this.liveSessionId },
          })?.catch(() => {});
        });
      };

      const flushKeys = async () => {
        while (!disposed && keyQueue.length) {
          const { args, paste, keyFocus } = keyQueue.shift();
          if (paste && keyFocus === focusRevision) await syncLocal(true);
          if (!disposed && (!args[2] || (keyFocus === focusRevision && canSync()))) {
            forwardKey(...args);
          }
        }
        keyQueue = null;
      };

      // Keep translated key presses and releases ordered across clipboard IPC.
      keyboard.onkeyevent = (...args) => {
        const [, code, down] = args;
        down ? heldKeys.add(code) : heldKeys.delete(code);
        const control = heldKeys.has('ControlLeft') || heldKeys.has('ControlRight');
        const meta = heldKeys.has('MetaLeft') || heldKeys.has('MetaRight');
        const shift = heldKeys.has('ShiftLeft') || heldKeys.has('ShiftRight');
        const alt = heldKeys.has('AltLeft') || heldKeys.has('AltRight');
        const paste = down && !alt && ((code === 'KeyV' && (control || meta)) ||
          (code === 'Insert' && shift));
        if (keyQueue) {
          keyQueue.push({ args, paste, keyFocus: focusRevision });
        } else if (paste && canSync()) {
          keyQueue = [{ args, paste, keyFocus: focusRevision }];
          flushKeys();
        } else {
          forwardKey(...args);
        }
      };

      let timer = null;
      const stopPoll = () => {
        clearInterval(timer);
        timer = null;
      };
      const onFocus = () => {
        if (!canSync()) {
          stopPoll();
          return;
        }
        if (!timer) timer = setInterval(onFocus, 250);
        syncLocal();
      };
      const onBlur = () => {
        stopPoll();
        focusRevision++;
        keyboard._allKeysUp();
      };
      this._refreshClipboardPoll = onFocus;
      screenEl.addEventListener('focusin', onFocus);
      screenEl.addEventListener('focusout', onBlur);
      window.addEventListener('focus', onFocus);
      window.addEventListener('blur', onBlur);
      rfb.addEventListener('clipboard', onRemoteClipboard);
      onFocus();

      return () => {
        disposed = true;
        stopPoll();
        this._refreshClipboardPoll = null;
        screenEl.removeEventListener('focusin', onFocus);
        screenEl.removeEventListener('focusout', onBlur);
        window.removeEventListener('focus', onFocus);
        window.removeEventListener('blur', onBlur);
        rfb.removeEventListener('clipboard', onRemoteClipboard);
        keyboard.onkeyevent = forwardKey;
        // Releases may already have left noVNC's key state but still be queued here.
        if (keyQueue) {
          for (const { args } of keyQueue) {
            if (!args[2]) forwardKey(...args);
          }
        }
        heldKeys.clear();
      };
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

    _applyVncScale() {
      const rfb = this._rfb;
      if (!rfb) return;
      const s = this._vncScale;
      if (!s || s === 'fit') {
        rfb.scaleViewport = true;
        return;
      }
      rfb.scaleViewport = false;
      const factor = Number(s) / 100;
      if (factor > 0 && rfb._display) {
        rfb._display.scale = factor;
      }
    },

    disconnectNow(silent) {
      this._connectVersion++;
      const sid = this.liveSessionId;
      this.liveSessionId = null;
      this.desktopName = '';
      if (this.offState) {
        this.offState();
        this.offState = null;
      }
      if (this._cleanupClipboard) {
        this._cleanupClipboard();
        this._cleanupClipboard = null;
      }
      if (this._resizeObserver) {
        this._resizeObserver.disconnect();
        this._resizeObserver = null;
      }
      const rfb = this._rfb;
      this._rfb = null;
      if (rfb) {
        try { rfb.disconnect(); } catch (_) {}
      }
      if (sid && api.vncDisconnect) {
        try {
          const r = api.vncDisconnect(sid);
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
.vnc-wrap {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  min-height: 0;
  overflow: hidden;
  background: #1a1a2e;
}
.vnc-wrap.is-vnc-fullscreen {
  position: fixed;
  inset: 0;
  z-index: 9999;
  width: 100vw;
  height: 100vh;
}
.vnc-toolbar {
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
.vnc-meta {
  font-family: var(--font-mono);
  font-size: calc(12px * var(--fs-scale));
  color: var(--text-2, #9aa7b8);
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.vnc-status {
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3, #6b7789);
  white-space: nowrap;
}
.vnc-status.ready {
  color: var(--success);
}
.vnc-status.connecting {
  color: var(--warning);
}
.vnc-status.error,
.vnc-status.ended {
  color: var(--danger);
}
.vnc-screen {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background: #1a1a2e;
  position: relative;
  cursor: default;
}
.vnc-screen :deep(canvas) {
  display: block;
  margin: 0 auto;
  cursor: default !important;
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
