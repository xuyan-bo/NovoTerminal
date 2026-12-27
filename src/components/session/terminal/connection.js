import { api, unwrap, refresh, store, connectionErrorMessage } from '@/src/store';
import { t } from '@/src/i18n';

export default {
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
        if (!isCurrent()) return;
        if (mark) this.commitActivity(mark);
        if (ack !== null) api.sshAcknowledgeOutput(sid, ack).catch(() => {});
      });
      else this.term.write(chunk);
    });
    this.offState = api.onSshState((ev) => {
      if (!isCurrent() || !ev || ev.sessionId !== sid) return;
      if (ev.type === 'ready') {
        this.status = 'ready';
        this.statusDetail = '';
        this.scheduleRemoteResize();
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
      this._sentCols = rehosted.resized === false ? 0 : cols;
      this._sentRows = rehosted.resized === false ? 0 : rows;
      this.scheduleRemoteResize();
      // 换宿主不换 runner：它的 client 还是同一个，广播目标 ownerId 已随 ssh:attach 转移
      await this.applyMonitorUi();
      if (!isCurrent()) return;
      // The previous host may have left a monitor runner polling for its now-dead window.
      if (!this.monitorOpen) this.stopMonitor();
      if (!this.temporary) refresh().catch(() => {});
      this.focusTerminal({ onlyIfIdle: true });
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
    this._pendingRemoteResize = null;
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
      this.focusTerminal({ onlyIfIdle: true });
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
    this.focusTerminal();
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

  disconnectNow(silent) {
    this._connectVersion += 1;
    // 断连时把回放闸门清零：分片回调可能再也不会来，留着会把后续输入全吞掉
    this._replayPending = 0;
    this._pendingRemoteResize = null;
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
};
