import { api, unwrap } from '@/src/store';

export default {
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
};
