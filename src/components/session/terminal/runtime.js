import { markRaw } from 'vue';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { ADVANCED_DEFAULTS } from '@/src/constants';
import { setContentTarget, clearContentTarget } from '@/src/lib/shortcuts';

export default {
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
    this.focusTerminal({ onlyIfIdle: true });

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

  focusTerminal({ onlyIfIdle = false } = {}) {
    if (this._disposed || !this.active || !this.term) return;
    // 加载视图或等待握手期间，用户可能已经把焦点移到其他控件。
    if (onlyIfIdle && document.activeElement !== document.body) return;
    this.term.focus();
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
    const version = this._connectVersion;
    const done = () => {
      if (this._connectVersion !== version || this.term !== term) return;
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
};
