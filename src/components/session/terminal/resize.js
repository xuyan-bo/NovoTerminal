import { api, unwrap, connectionErrorMessage } from '@/src/store';

const FIT_DEBOUNCE_MS = 120;
const REMOTE_RESIZE_DEBOUNCE_MS = 220;

export default {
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
      const previous = this._pendingRemoteResize;
      if (previous ? previous.cols === cols && previous.rows === rows : this._sentCols === cols && this._sentRows === rows) return;
      const pending = { cols, rows };
      this._pendingRemoteResize = pending;
      const current = () => this._pendingRemoteResize === pending && this.liveSessionId === sid && !this._disposed;
      try {
        const resized = unwrap(await api.sshResize(sid, cols, rows));
        if (current()) {
          this._sentCols = resized ? cols : 0;
          this._sentRows = resized ? rows : 0;
        }
      } catch (error) {
        if (current() && this.status === 'ready') {
          this._sentCols = 0;
          this._sentRows = 0;
          this.statusDetail = connectionErrorMessage(error);
        }
      } finally {
        if (current()) this._pendingRemoteResize = null;
      }
    }, REMOTE_RESIZE_DEBOUNCE_MS);
  },
};
