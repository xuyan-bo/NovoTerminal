import { t } from '@/src/i18n';

const TAB_DRAG_TYPE = 'application/x-novoterminal-sftp-tab';

export default {
  /* ---- 页签栏内拖动排序（不拆分为独立窗口） ---- *
   * dragover 挂在 document 捕获阶段：面板根节点和本机/远端的拖放兜底监听会消费元素级事件。
   * 落位在 dragend 应用而不是 drop——drop 要求整条链上的 dragover 都保留 preventDefault，任何一层
   * 文件拖放逻辑抢先处理就不会到达，而 dragend 始终在源页签上触发。
   */
  isTabDrag(e) {
    const dt = e && e.dataTransfer;
    return !!(dt && Array.from(dt.types || []).indexOf(TAB_DRAG_TYPE) >= 0);
  },
  inTabBar(e) {
    const bar = this.$refs.tabbar;
    if (!bar || !bar.getBoundingClientRect) return false;
    const rect = bar.getBoundingClientRect();
    return (
      e.clientX >= rect.left &&
      e.clientX <= rect.right &&
      e.clientY >= rect.top &&
      e.clientY <= rect.bottom
    );
  },
  onSessionDragStart(e, s) {
    if (!e.dataTransfer) return;
    e.dataTransfer.effectAllowed = 'move';
    try {
      e.dataTransfer.setData(TAB_DRAG_TYPE, s.id);
    } catch (_) {}
    this.tabDragId = s.id;
    this._tabDragging = true;
    this._tabDragX = e.clientX;
    this._tabOverBar = true;
    document.addEventListener('dragover', this.onTabDragOverDoc, true);
  },
  onTabDragOverDoc(e) {
    if (!this.tabDragId || !this.isTabDrag(e)) return;
    this._tabDragX = e.clientX;
    this._tabOverBar = this.inTabBar(e);
    if (!this._tabOverBar) {
      this.tabDropHint = '';
      return;
    }
    e.preventDefault();
    try {
      e.dataTransfer.dropEffect = 'move';
    } catch (_) {}
    this.tabDropHint = this.tabDropTargetAt(e.clientX);
    if (!this._tabScrollFrame) this._tabScrollFrame = requestAnimationFrame(this.scrollTabsForDrag);
  },
  tabEl(id) {
    const bar = this.$refs.tabbar;
    if (!bar) return null;
    return Array.from(bar.querySelectorAll('.sftp-tab')).find((el) => el.dataset.tabId === id) || null;
  },
  /** 交出落点：拖拽页签插到它前面的页签 id；光标在目标页签右半区即插到它后面，越过栏尾为 END。 */
  tabDropTargetAt(clientX) {
    const others = this.sessions.filter((x) => x.id !== this.tabDragId);
    for (let i = 0; i < others.length; i += 1) {
      const el = this.tabEl(others[i].id);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (clientX > rect.right) continue;
      if (clientX < rect.left + rect.width / 2) return others[i].id;
      return others[i + 1] ? others[i + 1].id : 'END';
    }
    return 'END';
  },
  isLastTab(s) {
    return this.sessions.length > 0 && this.sessions[this.sessions.length - 1].id === s.id;
  },
  moveTabTo(id, before) {
    const dragged = this.sessionById(id);
    if (!dragged) return;
    const next = this.sessions.filter((x) => x.id !== dragged.id);
    const at = before === 'END' || !before ? next.length : next.findIndex((x) => x.id === before);
    if (at < 0) return;
    next.splice(at, 0, dragged);
    this.sessions = next;
  },
  endSessionDrag(e) {
    document.removeEventListener('dragover', this.onTabDragOverDoc, true);
    if (this.tabDragId && e && this.inTabBar(e)) {
      this.moveTabTo(this.tabDragId, this.tabDropTargetAt(e.clientX));
    }
    this.tabDragId = '';
    this.tabDropHint = '';
    this._tabDragging = false;
    this._tabOverBar = false;
    cancelAnimationFrame(this._tabScrollFrame);
    this._tabScrollFrame = 0;
    this._tabClickBlockedUntil = Date.now() + 150;
  },
  onTabClick(s) {
    if (Date.now() < this._tabClickBlockedUntil) return;
    this.activateTab(s.id);
  },

  /* ---- 页签栏溢出时的左右翻页与拖拽自动滚动 ---- */
  observeTabBar() {
    if (this._tabResizeObs) this._tabResizeObs.disconnect();
    this._tabResizeObs = null;
    const wrap = this.$refs.tabbar;
    if (!wrap || !window.ResizeObserver) return;
    this._tabResizeObs = new ResizeObserver(() => this.updateTabArrows());
    this._tabResizeObs.observe(wrap);
    if (wrap.firstElementChild) this._tabResizeObs.observe(wrap.firstElementChild);
  },
  updateTabArrows() {
    const wrap = this.$refs.tabbar;
    if (!wrap) return;
    const max = wrap.scrollWidth - wrap.clientWidth;
    const arrowsWidth = this.$refs.tabLeftArrow.offsetWidth + this.$refs.tabRightArrow.offsetWidth;
    this.tabOverflow = max - arrowsWidth > 1;
    this.tabScrollLeft = wrap.scrollLeft > 0;
    this.tabScrollRight = wrap.scrollLeft < max - 1;
  },
  scrollTabs(dir) {
    const wrap = this.$refs.tabbar;
    if (!wrap) return;
    const max = wrap.scrollWidth - wrap.clientWidth;
    const step = Math.max(120, Math.round(wrap.clientWidth * 0.6));
    const target = Math.max(0, Math.min(max, wrap.scrollLeft + dir * step));
    wrap.scrollTo({ left: target, behavior: 'smooth' });
  },
  scrollTabsForDrag() {
    this._tabScrollFrame = 0;
    const wrap = this.$refs.tabbar;
    if (!wrap || !this.tabDragId || !this._tabOverBar) return;
    const rect = wrap.getBoundingClientRect();
    const dir = this._tabDragX < rect.left + 40 ? -1 : this._tabDragX > rect.right - 40 ? 1 : 0;
    if (!dir) return;
    const previous = wrap.scrollLeft;
    wrap.scrollLeft += dir * 12;
    if (wrap.scrollLeft === previous) return;
    this.tabDropHint = this.tabDropTargetAt(this._tabDragX);
    this._tabScrollFrame = requestAnimationFrame(this.scrollTabsForDrag);
  },
  async scrollTabIntoView(id) {
    this.updateTabArrows();
    await this.$nextTick();
    if (this.activeId !== id) return;
    const wrap = this.$refs.tabbar;
    const el = wrap && this.tabEl(id);
    if (!wrap || !el) return;
    const wr = wrap.getBoundingClientRect();
    const tr = el.getBoundingClientRect();
    if (tr.left < wr.left) wrap.scrollLeft -= Math.ceil(wr.left - tr.left);
    else if (tr.right > wr.right) wrap.scrollLeft += Math.ceil(tr.right - wr.right);
    this.updateTabArrows();
  },

  /* ---- 页签右键菜单：与主标签栏同一套操作 ---- */
  onTabContextmenu(e, s) {
    const items = [
      { label: t('tab.refresh'), icon: 'Refresh', act: 'refresh', id: s.id },
      { label: t('tab.copySession'), icon: 'DocumentCopy', act: 'copy', id: s.id },
      { sep: true },
      { label: t('tab.closeCurrent'), icon: 'Close', act: 'closeCurrent', id: s.id },
      { label: t('tab.closeOthers'), icon: 'CircleClose', act: 'closeOthers', id: s.id },
      { label: t('tab.closeLeft'), icon: 'Back', act: 'closeLeft', id: s.id },
      { label: t('tab.closeRight'), icon: 'Right', act: 'closeRight', id: s.id },
      { label: t('tab.closeAll'), icon: 'CircleCloseFilled', act: 'closeAll', id: s.id },
    ];
    this.$refs.tabCtxMenu.open(e, items);
  },
  onTabCtxSelect(item) {
    if (!item) return;
    const index = this.sessions.findIndex((x) => x.id === item.id);
    const s = index >= 0 ? this.sessions[index] : null;
    if (!s) return;
    if (item.act === 'refresh') this.goRemote(s, s.remotePath);
    else if (item.act === 'copy') this.copySession(s);
    else if (item.act === 'closeCurrent') this.closeTab(s);
    else if (item.act === 'closeOthers') this.closeTabsBulk(this.sessions.filter((x) => x.id !== s.id));
    else if (item.act === 'closeLeft') this.closeTabsBulk(this.sessions.slice(0, index));
    else if (item.act === 'closeRight') this.closeTabsBulk(this.sessions.slice(index + 1));
    else if (item.act === 'closeAll') this.closeTabsBulk(this.sessions.slice());
  },
  closeTabsBulk(targets) {
    const list = (targets || []).filter((x) => x && x.alive);
    if (!list.length) return;
    const active = list.filter(
      (x) => x.connId || x.tasks.some((k) => k.status === 'running' || k.status === 'paused' || k.status === 'queued')
    ).length;
    const run = () => list.slice().forEach((x) => this.closeSession(x));
    if (!active) {
      run();
      return;
    }
    this.$confirm(
      t('tab.closeBulkConfirmMsg', { count: active }),
      t('tab.closeConfirmTitle'),
      { confirmButtonText: t('msg.confirm'), cancelButtonText: t('msg.cancel'), type: 'warning' }
    ).then(run).catch(() => {});
  },
  /** 不做二次确认的关闭：批量操作已经确认过整个集合。 */
  closeSession(s) {
    const index = this.sessions.findIndex((x) => x.id === s.id);
    if (index < 0) return;
    const next = this.sessions[index + 1] || this.sessions[index - 1];
    this.releaseSession(s);
    this.sessions.splice(index, 1);
    if (this.activeId === s.id) this.activateTab(next ? next.id : '');
  },
};
