import { ElMessageBox } from 'element-plus';
import { api, unwrap, releaseAiTargets } from '@/src/store';
import { t } from '@/src/i18n';
import { clip, EMPTY_CTX } from '@/src/lib/ai/aiSession';

export const conversations = {
  /** 回合占用是"停下来再点一次"就能重来的动作冲突，用 toast 说一次，不钉在面板顶部。 */
  reportHistoryActionError(e) {
    if (e && e.code === 'AI_BUSY') {
      this.$message.warning(t('err.AI_BUSY'));
      return;
    }
    this.error = { code: e.code || 'AI_REQUEST', message: e.message };
  },

  /** 新建会话：把当前对话落成会话记录（工作台并行：跑着的直接切后台，不必等它结束） */
  async newSession() {
    if (this.archiveBusy) return;
    if (this.workspace) {
      // 有未发送的草稿时，「+」不新建空白，而是回到那份草稿——
      // 否则用户切走再点新建，刚填的内容就再也找不到了（草稿会话本身不在侧栏占位）。
      const slot = this.draftSlotKey;
      const d = slot && this.drafts[slot];
      if (slot && d && (String(d.input || '').trim() || (d.attachments || []).length)) {
        this.loadSession({ isLive: true, convKey: slot, title: '', running: false });
        return;
      }
      this.parkCurrent();
      this.clearLocal(true);
      this.draftSlotKey = '';
      await this.persistDraft('');
      return;
    }
    if (!this.items.length) { this.clearLocal(); return; }
    // 当前对话还在跑：不归档不阻塞，让它后台继续（done 会自动落盘），直接开新的
    if (this.running) {
      this.parkCurrent();
      this.clearLocal(true);
      this.refreshHistory();
      return;
    }
    // 已落盘的记录不再归档一次：write 会把 updatedAt 刷成 now，列表又会乱跳
    if (this.recordId) { this.parkCurrent(); this.clearLocal(true); this.refreshHistory(); return; }
    if (!api.aiArchiveSession) { this.error = { code: 'NO_BRIDGE', message: t('msg.needElectron') }; return; }
    this.archiveBusy = true;
    const { sessionId, convKey, _loadSeq, _terminalRevision } = this;
    const current = () => !this._disposed && this.sessionId === sessionId && this.convKey === convKey
      && this._loadSeq === _loadSeq && this._terminalRevision === _terminalRevision;
    try {
      const r = unwrap(await api.aiArchiveSession({ sessionId, convId: convKey, title: this.sessionTitle }));
      if (!current()) return;
      this.clearLocal();
      if (r && r.archived) {
        this.$message.success(t('ai.archived', { name: r.archived.title || t('ai.untitled') }));
        // 工作台侧栏常驻：归档出的新会话要立刻出现在列表里
        this.refreshHistory();
      }
    } catch (e) {
      if (current()) this.reportHistoryActionError(e);
    } finally {
      this.archiveBusy = false;
    }
  },

  /** 换一个本地范围键种子：新建/清空会话时调用，让每条工作台会话的范围互不共享 */
  newLiveScope() {
    if (this.workspace) this.convKey = 'ws:ais-' + crypto.randomUUID();
  },

  /** keepLive=true 用于「正在跑的会话切到后台」：现场已由 parkCurrent 存进 liveRows，
   *  侧栏那条 live 行也要留着供切回；只有真正结束（归档成功/删除）才清掉它自己的那份。 */
  clearLocal(keepLive) {
    this._histSeq = (this._histSeq || 0) + 1;
    this.workspaceLoading = false;
    this.sessionLoading = false;
    this.targetDlg.visible = false;
    const departing = this.convKey;
    // 离开前的编辑区属于这场会话：先落草稿，再松开当前引用。
    // 工作台里附件是草稿的一部分，不能在这里删临时文件，否则切回来图就没了
    this.saveDraft(departing);
    this.items = [];
    // 旧会话的打字机积压还挂在 timer 上：不清掉会继续往已移除的节点里写字
    this.stopTypewriter();
    if (this.workspace) {
      this.input = '';
      this.attachments = [];
    } else {
      this.clearAttachments();
    }
    this.error = null;
    this.follow = true;
    this.railHover = -1;
    this.railActive = 0;
    this.sessionTitle = '';
    this.recordId = '';
    this.editingId = '';
    // 新建的会话按默认设置起步：会话级模型与审批覆盖不能沿用上一场
    this.sessionPermission = '';
    this.sessionModel = null;
    this.pickDefaultModel();
    // 清的是「离开的这场」会话自己的快照，别把别的并行会话一起抹掉
    if (!keepLive && departing && this.liveRows[departing]) delete this.liveRows[departing];
    // 新会话换新本地范围键：旧键的范围留给旧会话（切回时仍在），互不干扰
    this.newLiveScope();
    this.queued = [];
    this.ctx = { ...EMPTY_CTX };
    // 新会话自己没在跑：不清掉会把上一场会话的忙状态带过来，发送时被误排进队列
    this.running = false;
    this.compacting = false;
    this.stopping = false;
    this.agentOpen = false;
    this.agentView = null;
    this.refreshContext();
  },

  async openHistory() {
    this.historyOpen = true;
    this.editingId = '';
    await this.refreshHistory();
  },

  /** silent=true 用于提问即刷新（时间/排序当场更新）：不亮侧栏 loading，避免每次提问都闪一下 */
  async refreshHistory(silent) {
    if (!this.available || !api.aiSessionList) return;
    // 同一场会话可能被多处同时刷新（done、审批事件、切会话）：只接受最后一次回包，
    // 否则先发后到的旧列表会把刚标记上的运行/未读状态又抹回去
    const seq = (this._listSeq = (this._listSeq || 0) + 1);
    if (!silent) this.historyLoading = true;
    try {
      const r = unwrap(await api.aiSessionList({ sessionId: this.sessionId }));
      if (this._disposed || seq !== this._listSeq) return;
      const nextSeen = { ...this.seenRecords };
      for (const s of (r.sessions || [])) {
        // 首次见到这条会话时按当前 updatedAt 记作已读：历史不该一进来就全是绿点；
        // 之后它在后台完成新一轮、updatedAt 变大且没被打开，才算未读。
        if (nextSeen[s.id] == null) nextSeen[s.id] = Number(s.updatedAt) || 0;
        // 正在看的这一条永远算已读：它的每一轮都在用户眼前写完，
        // 不跟着刷已读就会出现「刚看完回答，切走反而冒出未读点」。
        if (s.id && s.id === this.recordId) {
          nextSeen[s.id] = Math.max(Number(nextSeen[s.id]) || 0, Number(s.updatedAt) || 0);
        }
      }
      this.seenRecords = nextSeen;
      const incomingIds = Array.isArray(r.runningIds) ? r.runningIds : [];
      // 只有配置、没有内容的记录不占侧栏；草稿必须保留入口，重启后才能打开。
      const rawSessions = r.sessions || [];
      const runningSet = new Set(incomingIds);
      this.historyRows = this.workspace
        ? rawSessions.filter((s) => s.hasDraft || (s.messages || 0) > 0 || (s.steps || 0) > 0 || runningSet.has(s.id))
        : rawSessions;
      // 刚发出提问、主进程还没标 running 的那一小段，列表回包是空集：
      // 取并集，避免图标闪回空闲、切回时又找不到真实运行槽位
      const pendingConvs = Object.fromEntries(Object.entries(this.runningConvs)
        .filter(([key]) => this._pendingSends[key]));
      this.runningSessionIds = [...new Set([...incomingIds, ...Object.values(pendingConvs)])];
      this.waitingSessionIds = Array.isArray(r.waitingIds) ? r.waitingIds : [];
      const incomingConvs = r.runningConvs && typeof r.runningConvs === 'object' ? r.runningConvs : {};
      this.runningConvs = { ...pendingConvs, ...incomingConvs };
      this.historyAsset = r.asset || null;
      // 工作台并行会话没有「唯一当前记录」的概念，recordId 由 loadHistory/done/applySession 管理
      if (r.current && !this.workspace) this.recordId = r.current;
    } catch (e) {
      if (this._disposed || seq !== this._listSeq) return;
      this.error = { code: e.code || 'AI_REQUEST', message: e.message };
    } finally {
      if (seq === this._listSeq) this.historyLoading = false;
    }
  },

  /** 回合结束：把对应会话从「运行中」摘掉，侧栏图标即刻回到空闲态。 */
  markConvIdle(rid, ck) {
    if (!this.workspace || !rid) return;
    if (this.waitingSessionIds.includes(rid)) {
      this.waitingSessionIds = this.waitingSessionIds.filter((id) => id !== rid);
    }
    if (this.runningSessionIds.includes(rid)) {
      this.runningSessionIds = this.runningSessionIds.filter((id) => id !== rid);
    }
    const key = ck || this.convKey;
    if (this.runningConvs[key] === rid) {
      const next = { ...this.runningConvs };
      delete next[key];
      this.runningConvs = next;
    }
  },

  /** 提问即把本会话在侧栏标成运行中（未归档会话由 liveRow 的 running 覆盖，不在这里管）。 */
  markConvRunning(key = this.convKey, rid = this.recordId) {
    if (!this.workspace || !key || !rid) return;
    if (!this.runningSessionIds.includes(rid)) this.runningSessionIds = this.runningSessionIds.concat(rid);
    if (this.runningConvs[key] !== rid) this.runningConvs = { ...this.runningConvs, [key]: rid };
  },

  /** 未归档的当前对话也占一行，否则用户看不到「正在写的这条」在哪。
   *  工作台并行会话：切走后仍在后台跑的会话靠 liveRows 各占一行，点它切回。 */
  liveRow() {
    if (!this.workspace) {
      if (!this.items.length || this.recordId) return null;
      return this.buildLiveRow();
    }
    // 只负责「当前正在看的这一场」；切到后台的那些由 liveRows 在 historyRowsView 里补
    if (!this.historyRows.some((row) => 'ws:' + row.id === this.convKey) && this.items.length) return this.buildLiveRow();
    return null;
  },

  buildLiveRow() {
    const texts = [];
    // 列表摘要只关心看得见的内容：提问与正文算消息，命令、审批算步骤
    let nodes = 0;
    for (const i of this.items) {
      if (i.kind === 'user') { texts.push(i.text || (i.attachments || []).map((a) => a.name).join(' ')); continue; }
      if (i.kind !== 'turn') continue;
      for (const n of i.nodes) {
        if (n.nk === 'say' && String(n.text || '').trim()) texts.push(n.text);
        if (n.nk === 'cmd' || n.nk === 'ask' || n.nk === 'choice') nodes += 1;
      }
    }
    const at = Date.now();
    return {
      // 每场会话一个唯一的行 id：同时有多场后台会话时，统一用 'live' 会撞掉列表的 key
      id: this.workspace ? this.convKey.slice(3) : 'live', isLive: true,
      // 带上槽位身份：切走后点这条行要切回的正是这一场会话，不能用当前面板的 convKey 去猜
      convKey: this.convKey,
      // 未归档不等于还在跑：失败/停止后留在侧栏的那条快照不能再转圈
      running: !!this.running,
      // 等用户在面板里选/确认时给提醒图标；上一轮失败且没有在跑给异常图标
      waiting: !!this.awaitingInput,
      failed: !this.running && !!this.error && this.error.code !== 'AI_CANCELED',
      // 默认名 = 首条提问（与主进程归档的 autoTitle 同口径），AI 起名成功后再覆盖
      title: this.sessionTitle || clip(String(texts[0] || '').replace(/\s+/g, ' ').trim(), 40),
      updatedAt: at,
      messages: texts.length, steps: nodes,
      preview: clip(String(texts[texts.length - 1] || ''), 160),
    };
  },

  startRename(s) {
    this.editingId = s.id;
    this.editingTitle = s.title || '';
    // 重命名框在共用子组件里，聚焦由它的 editingId watch 处理
  },

  /** 会话右键菜单：定位于光标（贴边收拢），挂全局关闭监听；live 行没有落盘记录，不弹菜单 */
  openSessMenu(row, ev) {
    if (!row || row.isLive) return;
    // 菜单已开着时再右键另一行：先摘干净旧监听，避免重复注册
    this.closeSessMenu();
    const MENU_W = 190;
    const MENU_H = 190;
    this.sessMenu = {
      visible: true,
      row,
      x: Math.max(4, Math.min(ev.clientX, window.innerWidth - MENU_W - 8)),
      y: Math.max(4, Math.min(ev.clientY, window.innerHeight - MENU_H - 8)),
    };
    document.addEventListener('mousedown', this._sessMenuClose, true);
    document.addEventListener('keydown', this._sessMenuEsc, true);
    window.addEventListener('blur', this._sessMenuBlur, true);
  },

  closeSessMenu() {
    if (!this.sessMenu.visible) return;
    this.sessMenu = { ...this.sessMenu, visible: false, row: null };
    document.removeEventListener('mousedown', this._sessMenuClose, true);
    document.removeEventListener('keydown', this._sessMenuEsc, true);
    window.removeEventListener('blur', this._sessMenuBlur, true);
  },

  /** 菜单动作全部回抛既有方法：重命名走行内编辑框，删除走 deleteSession（含清空联动） */
  async onSessMenu(cmd) {
    const row = this.sessMenu.row;
    this.closeSessMenu();
    if (!row || row.isLive) return;
    if (cmd === 'rename') { this.startRename(row); return; }
    if (cmd === 'delete') {
      // 原行内按钮自带 popconfirm，菜单化后确认不能丢
      ElMessageBox.confirm(
        t('ai.histDeleteWarn', { name: row.title || t('ai.untitled') }),
        t('ai.histDelete'),
        { confirmButtonText: t('ai.histDelete'), cancelButtonText: t('msg.cancel'), type: 'warning' },
      ).then(() => this.deleteSession(row)).catch(() => {});
      return;
    }
    if (cmd === 'pin') {
      try {
        const r = unwrap(await api.aiSessionPin({ sessionId: this.sessionId, assetId: row.assetId, protocol: row.protocol, id: row.id, pinned: !row.pinned }));
        const hit = this.historyRows.find((x) => x.id === row.id);
        if (hit && r && r.session) hit.pinned = !!r.session.pinned;
      } catch (e) {
        this.reportHistoryActionError(e);
      }
      return;
    }
    if (cmd === 'export') {
      try {
        const r = unwrap(await api.aiSessionExport({ sessionId: this.sessionId, assetId: row.assetId, protocol: row.protocol, id: row.id }));
        if (r && r.ok) this.$message.success(t('ai.exported', { name: row.title || t('ai.untitled') }));
      } catch (e) {
        this.reportHistoryActionError(e);
      }
    }
  },

  async saveRename(s) {
    const title = this.editingTitle.trim();
    this.editingId = '';
    if (!title) return;
    if (s.isLive) {
      this.sessionTitle = title;
      this.$message.success(t('ai.renamed', { name: title }));
      return;
    }
    if (!api.aiSessionRename) return;
    try {
      const r = unwrap(await api.aiSessionRename({ sessionId: this.sessionId, assetId: s.assetId, protocol: s.protocol, id: s.id, title }));
      const hit = this.historyRows.find((x) => x.id === s.id);
      if (hit) hit.title = r.session.title;
      if (s.id === this.recordId) this.sessionTitle = r.session.title;
      this.$message.success(t('ai.renamed', { name: r.session.title }));
    } catch (e) {
      this.error = { code: e.code || 'AI_REQUEST', message: e.message };
    }
  },

  async deleteSession(s) {
    if (!api.aiSessionDelete) return;
    try {
      const draftKey = 'ws:' + s.id;
      if (this.workspace && this._pendingSends[draftKey]) throw { code: 'AI_BUSY' };
      const r = unwrap(await api.aiSessionDelete({ sessionId: this.sessionId, assetId: s.assetId, protocol: s.protocol, id: s.id }));
      this.historyRows = this.historyRows.filter((x) => x.id !== s.id);
      if (this.workspace && draftKey === this.convKey) {
        this.clearLocal();
      } else if (r?.cleared) this.clearLocal();
      const draft = this.drafts[draftKey];
      if (this.workspace) {
        this._deletedConvs.add(draftKey);
        this._savedDraftKeys.delete(draftKey);
        if (this.draftSlotKey === draftKey) this.draftSlotKey = '';
        const ids = (draft?.attachments || []).map((a) => a.id).concat(
          (this.queuedByConv[draftKey] || []).flatMap((item) => item.attachmentIds || []),
        );
        if (ids.length) this.dropAttachmentIds([...new Set(ids)]);
        delete this.drafts[draftKey];
        delete this.queuedByConv[draftKey];
        delete this.liveRows[draftKey];
        delete this._holdQueues[draftKey];
        releaseAiTargets(draftKey);
        this.refreshHistory(true);
      }
      this.$message.success(t('ai.deleted', { name: s.title || t('ai.untitled') }));
    } catch (e) {
      this.reportHistoryActionError(e);
    }
  },
};

export const conversationsComputed = {
  sessionTitleText() {
    if (this.sessionTitle) return this.sessionTitle;
    if (!this.items.length) return t('ai.sessionNew');
    const first = this.items.find((i) => i.kind === 'user');
    const text = first ? (first.text || (first.attachments || []).map((a) => a.name).join(' ')) : '';
    return text ? clip(String(text).replace(/\s+/g, ' ').trim(), 40) : t('ai.untitled');
  },

  historyAssetText() {
    const a = this.historyAsset;
    if (!a) return this.hostText;
    return [a.assetName || a.host, a.host + ':' + a.port, String(a.protocol).toUpperCase()].filter(Boolean).join(' · ');
  },

  /** 归档过的记录加上未归档的当前对话，过滤与排序都在这里收敛，模板只管分组渲染。 */
  historyRowsView() {
    const live = this.liveRow();
    const running = new Set(this.runningSessionIds);
    const waiting = new Set(this.waitingSessionIds);
    // 归档记录带运行/未读标记：运行中转圈，完成但没再查看显示绿点
    // 后台并行会话各占一行：凡是切走时还在跑、又还没落盘的，都从 liveRows 补回来，
    // 这样同时开几场会话不会互相顶掉，也不会从列表里凭空消失
    const recRows = this.historyRows.map((s) => ({
      ...s,
      running: running.has(s.id),
      // 等用户回话的会话不转圈；上一轮失败的会话给异常图标，手动停止不算失败
      waiting: s.id === this.recordId ? this.running && this.awaitingInput : waiting.has(s.id),
      failed: !!s.lastError && s.lastError !== 'AI_CANCELED',
      // 当前正在查看的不算未读
      unread: s.id !== this.recordId && !running.has(s.id)
        && (Number(s.updatedAt) || 0) > (Number(this.seenRecords[s.id]) || 0),
    }));
    const recordKeys = new Set(recRows.map((r) => 'ws:' + r.id));
    const pending = Object.values(this.liveRows)
      .filter((r) => r && r.convKey && !recordKeys.has(r.convKey)
        && (r.convKey !== this.convKey || !live))
      .map((r) => ({ ...r, waiting: r.running && waiting.has(r.id) }));
    const rows = (live && !recordKeys.has(live.convKey) ? [live] : []).concat(pending).concat(recRows);
    // 「当前会话」只认正在看的那一场：后台跑着、只是留在侧栏占位的 live 快照行不能被高亮，
    // 否则切到历史会话后新建的那条还挂着选中脊线，看起来像两个会话同时选中。
    for (const r of rows) {
      r.isCur = r.isLive ? (r.convKey || '') === this.convKey : (!!r.id && r.id === this.recordId);
    }
    const kw = this.historyKeyword.trim().toLowerCase();
    const hit = kw
      ? rows.filter((s) => ((s.title || '') + ' ' + (s.preview || '')).toLowerCase().includes(kw))
      : rows.slice();
    if (this.historySort === 'name') {
      hit.sort((a, b) => String(a.title || t('ai.untitled')).localeCompare(String(b.title || t('ai.untitled')), 'zh'));
    } else {
      hit.sort((a, b) => b.updatedAt - a.updatedAt);
    }
    return hit;
  },

  historyCount() {
    return this.historyRowsView.length;
  },

  historyGroups() {
    const order = ['Pinned', 'Today', 'Yesterday', 'Earlier'];
    const buckets = new Map();
    for (const s of this.historyRowsView) {
      const key = s.pinned && !s.isLive ? 'Pinned' : this.dayKey(s.updatedAt);
      if (!buckets.has(key)) buckets.set(key, { key, label: t('ai.day' + key), items: [] });
      buckets.get(key).items.push(s);
    }
    return order.filter((key) => buckets.has(key)).map((key) => buckets.get(key));
  },
};
