import { clip } from '@/src/lib/ai/aiSession';

const CAP_RATIO = 0.42;
const CAP_MIN = 140;
const TICK_MS = 200;
/** 打字机节拍：流式分片整块追加会一顿一顿，这里把积压按拍匀速放出。 */
const TYPE_TICK_MS = 16;

export const streaming = {
  /** 打字机平滑层：流式分片先进积压，按拍匀速放出——积压越多吐得越快，尾段保持逐字节奏。 */
  type(node, text) {
    if (!text) return;
    this._typeDrain = false;
    this._typeBufs.set(node, (this._typeBufs.get(node) || '') + text);
    if (!this._typeTimer) this._typeTimer = setInterval(() => this.typeTick(), TYPE_TICK_MS);
  },

  typeTick() {
    const draining = this._typeDrain;
    for (const [node, pending] of this._typeBufs) {
      if (!pending) { this._typeBufs.delete(node); continue; }
      // 短分片沿用逐字节奏，大量积压按比例追赶，避免收尾后还要等待整段打字。
      const cap = draining ? Math.max(20, Math.ceil(pending.length / 12)) : Math.max(8, Math.ceil(pending.length / 24));
      const ratio = draining ? 10 : 14;
      const step = pending.length > 12 ? Math.min(cap, Math.max(2, Math.ceil(pending.length / ratio))) : 1;
      node.text += pending.slice(0, step);
      this._typeBufs.set(node, pending.slice(step));
      if (node.nk === 'think' && node.running) this.scrollThink();
      else if (node.k === 'think' && node.running) this.$refs?.agentDialog?.scrollAgentThink();
    }
    this.stick();
    // 子代理弹窗里的文字也在走这台打字机，跟着一起贴底
    if (this.agentOpen) this.$refs?.agentDialog?.followOutput();
    if (![...this._typeBufs.values()].some(Boolean)) this.stopTypewriter();
  },

  stopTypewriter() {
    if (this._typeTimer) {
      clearInterval(this._typeTimer);
      this._typeTimer = null;
    }
    this._typeBufs.clear();
    this._typeDrain = false;
  },

  /** 用户主动停止/切走时把积压文字一次吐完再停表：否则「已终止」之后还会继续慢慢冒字，像没停住。 */
  flushTypewriter() {
    for (const [node, pending] of this._typeBufs) {
      if (pending) node.text += pending;
    }
    this.stopTypewriter();
  },

  /** 正常结束不立刻贴完：剩余积压留给打字机平滑追完，避免快速回复在收尾瞬间整段蹦出来。 */
  drainTypewriter() {
    if (![...this._typeBufs.values()].some(Boolean)) {
      this.stopTypewriter();
      return;
    }
    this._typeDrain = true;
    if (!this._typeTimer) this._typeTimer = setInterval(() => this.typeTick(), TYPE_TICK_MS);
  },

  /** 距底部还有余量就算「不在末尾」，留 24px 容忍滚动回整与亚像素。 */
  atBottom() {
    const el = this.$refs.logEl;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  },

  onLogScroll() {
    // 收起时容器 display:none，布局塌缩引发的滚动不算用户上翻，否则收起前的位置就丢了
    if (!this.open || !this.$refs.logEl?.clientHeight) return;
    this.follow = this.atBottom();
    if (this.workspace) this.queueRailActive();
  },

  goBottom() {
    this.follow = true;
    this.scrollToEnd();
  },

  /** 悬停刻度：定位预览卡片，靠近上下边缘时收拢在对话区内。 */
  onRailEnter(i, ev) {
    this.railHover = i;
    const main = this.$refs.mainEl;
    const tick = ev && ev.currentTarget;
    if (!main || !tick) return;
    const mr = main.getBoundingClientRect();
    const tr = tick.getBoundingClientRect();
    const half = 86;
    const y = tr.top + tr.height / 2 - mr.top;
    this.railTipTop = Math.max(half, Math.min(Math.max(half, mr.height - half), y));
  },

  /** 点击刻度时先停止贴底，避免流式输出将视图拉回末尾。 */
  jumpAnchor(a, i) {
    const log = this.$refs.logEl;
    if (!log || !a) return;
    const el = [...log.querySelectorAll('[data-row-key]')].find((x) => x.getAttribute('data-row-key') === a.key);
    if (!el) return;
    this.follow = false;
    this.railActive = i;
    const offset = el.getBoundingClientRect().top - log.getBoundingClientRect().top;
    if (this.workspace && Math.abs(offset) > log.clientHeight) {
      // 跳过多屏时，中间离屏行的占位高度会在平滑滚动过程中变化，直接定位到目标行。
      el.scrollIntoView({ block: 'start', behavior: 'instant', container: 'nearest' });
      return;
    }
    const top = log.scrollTop + offset - 8;
    log.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  },

  queueRailActive() {
    if (this._railRaf) return;
    const run = () => {
      this._railRaf = 0;
      this.updateRailActive();
    };
    this._railRaf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : setTimeout(run, 16);
  },

  /** 滚动态标出当前阅读到的提问：贴在末尾时直接认最后一问，不用逐行量高度。 */
  updateRailActive() {
    const anchors = this.railAnchors;
    const log = this.$refs.logEl;
    if (!log || anchors.length < 2) { this.railActive = 0; return; }
    if (this.atBottom()) { this.railActive = anchors.length - 1; return; }
    const els = new Map();
    for (const el of log.querySelectorAll('[data-row-key]')) els.set(el.getAttribute('data-row-key'), el);
    const edge = log.getBoundingClientRect().top + log.clientHeight * 0.32;
    let active = 0;
    for (let i = 0; i < anchors.length; i += 1) {
      const el = els.get(anchors[i].key);
      if (!el) continue;
      if (el.getBoundingClientRect().top <= edge) active = i;
      else break;
    }
    this.railActive = active;
  },

  /** 流式增量只在用户没有往上翻时才把会话区拽到底部。 */
  stick() {
    this.scrollBodies();
    if (this.follow) this.scrollToEnd();
  },

  /** 过程段有最大高度，新步骤到达后把展开中的段滚到最末尾，否则最新一条会顶出可视区；命令输出块同理。 */
  scrollBodies() {
    if (this._bodyPending) return;
    this._bodyPending = true;
    this.$nextTick(() => {
      this._bodyPending = false;
      // 组件是 Vue3 多根组件（根级还有 el-image-viewer），$el 是占位锚点不是元素，
      // 必须从 logEl 起查，否则这里会静默失效
      const root = this.$refs.logEl;
      if (!root || !root.querySelectorAll) return;
      root.querySelectorAll('.turn-body[data-live="1"]').forEach((el) => {
        el.scrollTop = el.scrollHeight;
        // 命令输出在完成时一次性灌入且同样有上限：不贴底就只能看到开头，而结果和错误都在结尾
        el.querySelectorAll('.cmd-out').forEach((o) => { o.scrollTop = o.scrollHeight; });
      });
    });
  },

  scrollToEnd() {
    this.$nextTick(() => {
      const el = this.$refs.logEl;
      if (el) el.scrollTop = el.scrollHeight;
    });
  },

  /** 思考块有最大高度，流式输出超出后自动滚到最末尾看到最新内容；最大高度不变。 */
  scrollThink() {
    if (this._thinkPending) return;
    this._thinkPending = true;
    this.$nextTick(() => {
      this._thinkPending = false;
      // 多根组件下 $el 是占位锚点，从 logEl 起查
      const root = this.$refs.logEl;
      if (!root || !root.querySelector) return;
      const el = root.querySelector('.think-text.typing');
      if (el) el.scrollTop = el.scrollHeight;
    });
  },

  /** 会话区高度随侧栏拖动/拆分窗口变化，细节上限只能实测，不能按视口估。 */
  observeLog() {
    if (typeof ResizeObserver !== 'function') return;
    if (this._ro) this._ro.disconnect();
    this._ro = new ResizeObserver(() => this.syncCap());
    if (this.$refs.logEl) this._ro.observe(this.$refs.logEl);
    this.syncCap();
  },

  syncCap() {
    const el = this.$refs.logEl;
    if (!el || !el.clientHeight) return;
    this.actCap = Math.max(CAP_MIN, Math.round(el.clientHeight * CAP_RATIO));
    // 全屏切换、拖分隔条、缩放窗口都会让会话区重排、离底一截；仍停在底部时重新贴回去
    this.stick();
  },

  /** 心跳只在有东西在跳动时开启：进行中的回合、等审批/等选择的秒数。 */
  setTicker(on) {
    if (this._tick) {
      clearInterval(this._tick);
      this._tick = null;
    }
    if (!on) return;
    this._tick = setInterval(() => { this.tickNow = Date.now(); }, TICK_MS);
  },
};

export const streamingComputed = {
  /** 进度条刻度：每条用户提问一个锚点；只读行身份与提问文字，不碰流式正文，避免每拍跟着重算。 */
  railAnchors() {
    const out = [];
    for (const row of this.items) {
      if (row.kind !== 'user' && row.kind !== 'steer') continue;
      const text = String(row.text || '').trim();
      const files = (row.attachments || []).map((a) => a.name).filter(Boolean).join('、');
      if (!text && !files) continue;
      out.push({ key: row.key, q: text || files });
    }
    return out;
  },

  /** 悬停刻度的预览卡片：提问原文 + 该轮第一段正文摘要，遇到下一条提问即止。 */
  railTip() {
    const a = this.railAnchors[this.railHover];
    if (!a) return null;
    const at = this.items.findIndex((r) => r.key === a.key);
    if (at < 0) return null;
    const parts = [];
    for (let i = at + 1; i < this.items.length; i += 1) {
      const r = this.items[i];
      if (r.kind === 'user' || r.kind === 'steer') break;
      if (r.kind !== 'turn') continue;
      for (const n of r.nodes || []) {
        if (n.nk === 'say' && String(n.text || '').trim()) parts.push(String(n.text).trim());
      }
      if (parts.length) break;
    }
    return { q: clip(a.q, 80), a: clip(parts.join('\n\n'), 260) };
  },
};
