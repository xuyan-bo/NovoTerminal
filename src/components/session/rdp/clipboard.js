import { api, unwrap } from '@/src/store';
import { ClipboardData } from 'ironrdp-wasm';

export default {
  /** 与 VncView 同一条政策：只有正被看着、页面拿到焦点的会话才允许读写本机剪贴板。 */
  _canClipboard() {
    const el = this.$refs.screenEl;
    return this.status === 'connected' && this.active && document.hasFocus() &&
      !!el && el.contains(document.activeElement);
  },

  // Remote → local clipboard.
  async _onRemoteClipboard(cbData) {
    const session = this.session;
    if (!session || !this._clipboardEnabled || !this._canClipboard()) return;
    try {
      if (!cbData || cbData.isEmpty()) return;
      let text;
      for (const item of cbData.items() || []) {
        try {
          if (item?.mimeType() !== 'text/plain') continue;
          const value = item.value();
          if (typeof value === 'string') text = (text ?? '') + value;
        } catch (_) {}
      }
      if (text !== undefined) {
        const normalized = text.replace(/\r\n/g, '\n');
        const written = unwrap(await api.clipboardWriteText(normalized));
        if (written && this.session === session) this._lastClipText = normalized;
      }
    } catch (_) {}
  },

  // Local → remote clipboard (CLIPRDR init/update).
  async _syncLocalToRemote(force = true) {
    const session = this.session;
    const version = this._connectVersion;
    const active = () => this.session === session && this._connectVersion === version
      && this._clipboardEnabled && this._canClipboard();
    if (!session || !active()) return;
    if (this._clipSync) {
      if (force) {
        await this._clipSync;
        if (active()) return this._syncLocalToRemote(true);
      }
      return;
    }
    const pending = (async () => {
      const text = unwrap(await api.clipboardReadText());
      if (!active() || typeof text !== 'string' || (!force && text === this._lastClipText)) return;
      const data = new ClipboardData();
      data.addText('text/plain', text);
      await session.onClipboardPaste(data);
      if (active()) this._lastClipText = text;
    })();
    this._clipSync = pending.catch(() => {});
    const sync = this._clipSync;
    await sync;
    if (this._clipSync === sync) this._clipSync = null;
  },

  // Poll the local clipboard and push changes into the remote session.
  // required for "copy on host → paste inside" to work, since IronRDP only
  // calls forceClipboardUpdateCallback opportunistically on its own terms.
  _startClipPoll() {
    this._stopClipPoll();
    // Reset baseline so the first host change after connect is always pushed.
    this._lastClipText = '';
    const screen = this.$refs.screenEl;
    const stop = () => {
      clearInterval(this._clipPollTimer);
      this._clipPollTimer = null;
    };
    const refresh = () => {
      if (!this._clipboardEnabled || !this._canClipboard()) {
        stop();
        return;
      }
      if (!this._clipPollTimer) this._clipPollTimer = setInterval(() => this._syncLocalToRemote(false), 900);
    };
    this._refreshClipPoll = refresh;
    screen.addEventListener('focusin', refresh);
    screen.addEventListener('focusout', stop);
    window.addEventListener('focus', refresh);
    window.addEventListener('blur', stop);
    this._disposeClipPoll = () => {
      stop();
      screen.removeEventListener('focusin', refresh);
      screen.removeEventListener('focusout', stop);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('blur', stop);
    };
    refresh();
  },

  _stopClipPoll() {
    this._clipSync = null;
    this._disposeClipPoll?.();
    this._disposeClipPoll = null;
    this._refreshClipPoll = null;
  },
};
