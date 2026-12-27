import { api, unwrap } from '@/src/store';
import { nextKey, nodesFromLive, isUserRow, EMPTY_CTX, newTurn, rowsFromRecord } from '@/src/lib/ai/aiSession';

export const restore = {
  /** 会话断开或换成另一条会话：旧对话不属于当前主机，直接清空，连上后再拉历史。 */
  clearConversation() {
    this._terminalRevision += 1;
    this._histSeq = (this._histSeq || 0) + 1;
    this._historyLoad = null;
    this._historyFloor = null;
    this.running = false;
    this.compacting = false;
    this.stopping = false;
    this.sessionLoading = false;
    if (!this.workspace) {
      this._pendingSends = {};
      this._lastSent = {};
      this._holdQueues = {};
    }
    this.items = [];
    this.queued = [];
    this.clearAttachments();
    this.stopTypewriter();
    this.error = null;
    this.follow = true;
    this.railHover = -1;
    this.railActive = 0;
    this.ctx = { ...EMPTY_CTX };
    this.sessionPermission = '';
    this.sessionModel = null;
    this.sessionTitle = '';
    this.recordId = '';
    this.editingId = '';
    // 换会话/断开重连：范围键跟着换新，避免旧对话的限定范围泄进新对话。
    // 工作台例外：live 槽位身份（convKey）必须保持稳定，否则后台并行会话的句柄会丢
    this.pickDefaultModel();
    if (!this.available) return;
    if (!this.workspace) this.loadHistory();
  },

  noteDispatched(ev) {
    const key = ev.convKey || '';
    if (this._pendingSends[key]?.dispatched && (ev.type === 'record' || (ev.type === 'state' && ev.running))) {
      delete this._pendingSends[key];
    }
  },

  receiveConversationEvent(ev, replay = false) {
    const load = this._historyLoad;
    const floor = this._historyFloor;
    if (Number.isSafeInteger(ev.eventSeq)) {
      if (!replay && load?.sessionId === ev.sessionId && load.convId === (ev.convKey || '') && load.seq === this._histSeq) {
        load.events.push(ev);
        return;
      }
      this.noteDispatched(ev);
      if (floor?.sessionId === ev.sessionId && floor.convId === (ev.convKey || '') && ev.eventSeq <= floor.eventSeq) return;
    } else this.noteDispatched(ev);
    this.onEvent(ev);
  },

  async loadHistory(open = false) {
    if (!this.available || !api.aiHistory) return;
    // 回包前先记住会话身份：等回包期间用户切走的话，这份历史不能灌进切过去的那场会话
    const ck = this.convKey;
    const sessionId = this.sessionId;
    // 快速来回切同一场会话会并发两个回包：只认最后一次，否则先发后到的旧快照
    // 会盖掉新数据，表现为中间几段内容凭空消失
    const seq = (this._histSeq = (this._histSeq || 0) + 1);
    const previous = this._historyLoad;
    const events = previous?.sessionId === sessionId && previous.convId === ck ? previous.events : [];
    const load = { sessionId, convId: ck, seq, events };
    this._historyLoad = load;
    this.sessionLoading = true;
    try {
      // 这里不传 modelRef：下拉此时还停在设置默认模型上，主进程按会话覆盖值回退才是这条会话真正的窗口
      const r = unwrap(await api.aiHistory({ sessionId, convId: ck, open }));
      if (this._disposed || !r || this.sessionId !== sessionId || ck !== this.convKey || seq !== this._histSeq) return;
      this.sessionPermission = r.permissionOverride || '';
      // 没有覆盖也要显式回落到默认：否则模型下拉会停留在上一条会话选过的模型上
      this.sessionModel = r.modelOverride || null;
      this.pickDefaultModel();
      this.sessionTitle = r.title || '';
      this.recordId = r.recordId || '';
      // 上一条会话的报错不该跟着切换过来
      this.error = null;
      if (open && this.workspace) this.restoreDraft(ck, r.draft, r.draftAttachments);
      // 以 record 重建已完成的轮次（后台最新进展），再把主进程给的进行中节点补成一条现场 turn
      this.items = rowsFromRecord(r.record);
      const liveNodes = nodesFromLive(r.liveNodes);
      if (liveNodes.length) {
        const live = newTurn(r.turnId || '');
        live.nodes = liveNodes;
        live.live = '';
        this.items.push(live);
      }
      // 切回还在跑/已完成首轮的会话不经过 applySession：范围条要按槽位（或记录）
      // 记着的目标清单还原，否则限定会话切回来显示「全部资产」、之后每轮都被收窄。
      // 只在范围表还没有本会话的表项时才还原——用户本运行期增删过就以现表为准。
      const rTargets = Array.isArray(r.targetAssets) ? r.targetAssets.map((x) => x && x.assetId).filter(Boolean) : [];
      if (open && this.workspace) {
        this.resolveTargetAssets(rTargets);
      }
      for (const s of r.steering || []) this.putSteerBubble(s, 'queued');
      this.ctx = r.context || { ...EMPTY_CTX };
      // 上一轮还在跑：优先复用 liveNodes 构造出的进行中 turn（补审批卡片），
      // 没有现场 turn 时才新起一条，避免切回后出现空白的「处理中」占位。
      this.running = !!r.running;
      this.compacting = !!r.compacting;
      if (this.workspace && this.recordId && !this.running) this.markConvIdle(this.recordId, ck);
      if (!this.running) this.stopping = false;
      if (this.running && !this.compacting) {
        const liveTurn = this.items.findLast((i) => i.kind === 'turn' && i.running);
        const turn = liveTurn || this.startTurn(r.turnId || '');
        // 切回正在跑的会话时，这一轮可能还没产生任何可见节点（模型还在思考、等网关首包）：
        // 补上占位提示，否则面板里只剩自己那条提问气泡，像「回答已经丢了」。
        if (!turn.live && !this.turnHasContent(turn)) {
          turn.live = this.$t('ai.liveRequest');
          turn.liveStart = Date.now();
        }
        this.hydratePending(turn, r.pending);
      }
      if (this.workspace) this.queued = this.queuedByConv[this.convKey] || [];
      // 提问还没交给主进程时，这条会话在主进程里什么都没有：只按它重建会得到一张空白页
      this.restorePendingSend(ck);
      this._historyFloor = { sessionId, convId: ck, eventSeq: r.eventSeq };
      this.follow = true;
      this.scrollToEnd();
    } catch (e) {
      if (open && !this._disposed && this.sessionId === sessionId && ck === this.convKey && seq === this._histSeq) this.reportHistoryActionError(e);
    } finally {
      if (this._historyLoad === load) {
        const active = !this._disposed && this.sessionId === sessionId && ck === this.convKey && seq === this._histSeq;
        if (active) {
          for (const event of events) this.receiveConversationEvent(event, true);
          this.sessionLoading = false;
        }
        this._historyLoad = null;
        if (active && !this.running) this.flushQueue();
      }
    }
  },

  /**
   * 补回「在途提问」：发消息前要先让「全部资产」的后台通道就绪（异步、可能要几秒），
   * 这段间隙里主进程还没建会话槽位，切走再切回按主进程重建就只剩空白页。
   * 按发起时记下的消息 id 判断主进程是否已经接手：record 里已有同一个 id 就不再补。
   */
  restorePendingSend(ck) {
    const pend = this._pendingSends && this._pendingSends[ck || ''];
    if (!pend || pend.convKey !== (ck || '')) return;
    if (this.items.some((row) => isUserRow(row) && row.id === pend.id)) return;
    this.items.push({
      key: nextKey(), kind: 'user', text: pend.text, attachments: pend.attachments || [],
      id: pend.id, at: pend.at, accepted: false,
    });
    const turn = newTurn('');
    turn.live = this.$t('ai.liveRequest');
    turn.liveStart = pend.at || Date.now();
    this.items.push(turn);
    // 提问确实还在路上：输入框保持锁定，等待与计时照常进行
    this.running = true;
  },

  /** 这一轮有没有能直接看到的内容：纯空节点（还没吐字的思考/正文）不算，用来看要不要补占位提示。 */
  turnHasContent(turn) {
    return (turn.nodes || []).some((n) => n.nk === 'cmd' || n.nk === 'ask' || n.nk === 'choice'
      || n.nk === 'zip' || String(n.text || '').trim());
  },

  /**
   * 待审批/待选择随历史一起交回：结论要到用户点完才落进 record，
   * 所以面板重建（拆窗、重连、重开面板）后必须按主进程还在等的登记把卡片补回来，
   * 否则输入框被 running 锁死，用户只能点停止。
   */
  hydratePending(turn, list) {
    let restored;
    for (const p of list || []) {
      if (!p || !p.requestId || this.findNode((n) => n.requestId === p.requestId)) continue;
      const askedAt = Number(p.askedAt) || Date.now();
      if (p.kind === 'choice') {
        turn.nodes.push({
          key: nextKey(), nk: 'choice', requestId: p.requestId, question: p.question || '',
          options: p.options || [], picked: '', other: '', state: 'waiting', askedAt, open: false,
        });
      } else {
        turn.nodes.push({
          key: nextKey(), nk: 'ask', requestId: p.requestId, name: p.name || '', command: p.command || '',
          reason: p.reason || '', readOnly: !!p.readOnly, decided: '', askedAt, hosts: p.hosts || null,
          save: Array.isArray(p.save) ? p.save : null, open: false,
        });
      }
      if (!restored) restored = turn.nodes.at(-1);
      turn.live = '';
    }
    if (restored && !this.workspace && !this.open) {
      this.needInput(restored.nk === 'choice' ? this.$t('ai.needChoice') : this.pinTitle(restored));
    }
  },

  onSessionsRestored(records) {
    const applicable = (records || []).filter((record) => this.workspace
      ? record.assetId === 'a-workspace' && record.protocol === 'workspace'
      : record.protocol === 'ssh' && (!this.historyAsset?.assetId || this.historyAsset.assetId === record.assetId));
    if (!applicable.length) return;
    for (const record of this.workspace ? applicable : []) {
      const key = 'ws:' + record.id;
      this._restoredConvs.set(key, (this._restoredConvs.get(key) || 0) + 1);
      this._deletedConvs.delete(key);
      this._savedDraftKeys.delete(key);
      if (this.draftSlotKey === key) this.draftSlotKey = '';
      delete this.drafts[key];
      delete this._pendingSends[key];
      delete this._lastSent[key];
      delete this.liveRows[key];
      if (this.queuedByConv[key]?.length || (key === this.convKey && this.queued.length)) this._holdQueues[key] = true;
    }
    const active = applicable.find((record) => this.workspace ? 'ws:' + record.id === this.convKey : record.id === this.recordId);
    if (active) {
      this.running = false;
      this.stopping = false;
      if (this.workspace) {
        clearTimeout(this._draftTimer);
        this._draftTimer = null;
        this.loadHistory(true);
      } else {
        this._terminalRevision += 1;
        this._pendingSends = {};
        this.recordId = '';
        this.loadSession(active);
      }
    }
    this.refreshHistory(true);
  },

  /** 切走当前会话前的现场保管：排队消息、进行中会话的侧栏快照都随会话身份存放。
   *  进行中的流式回答由主进程 liveNodes 负责，这里只维护「哪几场会话还在后台跑」。 */
  parkCurrent() {
    if (!this.workspace) return;
    const ck = this.convKey;
    if (!ck) return;
    this.saveDraft(ck);
    this.stopTypewriter();
    // 离开前把「这条会话已经看到最新」记下来：只在它没有在跑时才补记，
    // 后台还在跑的会话结束后仍应正常冒出未读点。
    if (this.recordId && !this.running) {
      this.seenRecords = {
        ...this.seenRecords,
        [this.recordId]: Math.max(Number(this.seenRecords[this.recordId]) || 0, Date.now()),
      };
    }
    this.queuedByConv[ck] = this.queued;
    this.queued = [];
    if (!this.items.length) return;
    if (this.historyRows.some((row) => 'ws:' + row.id === ck)) {
      // 离开的是一场已落盘会话：它自己有记录行，留着快照只会渲染出重复的一条
      if (this.liveRows[ck]) delete this.liveRows[ck];
      return;
    }
    this.liveRows[ck] = { ...this.buildLiveRow(), convKey: ck };
  },

  async loadSession(s) {
    this.historyOpen = false;
    if (this.workspace) {
      const key = s.isLive ? s.convKey : 'ws:' + s.id;
      if (!key || key === this.convKey) return;
      this._loadSeq = (this._loadSeq || 0) + 1;
      this.parkCurrent();
      this.convKey = key;
      this.recordId = s.isLive ? '' : s.id;
      this.items = [];
      this.queued = this.queuedByConv[key] || [];
      this.running = !!s.running;
      this.compacting = false;
      this.stopping = false;
      this.error = null;
      this.follow = true;
      this.railHover = -1;
      this.railActive = 0;
      this.sessionTitle = s.title || '';
      this.sessionPermission = '';
      this.sessionModel = null;
      this.modelKey = '';
      this.ctx = { ...EMPTY_CTX };
      this.agentOpen = false;
      this.agentView = null;
      this.targetDlg.visible = false;
      this.restoreDraft(key);
      const selection = this._loadSeq;
      this.workspaceLoading = true;
      this.sessionLoading = true;
      try {
        await this.loadHistory(!s.isLive);
      } finally {
        if (selection === this._loadSeq) {
          this.workspaceLoading = false;
          this.sessionLoading = false;
        }
      }
      this.refreshHistory(true);
      return;
    }
    if (s.isLive || s.id === this.recordId || !api.aiSessionOpen) return;
    const seq = this._loadSeq = (this._loadSeq || 0) + 1;
    this.historyLoading = true;
    try {
      const r = unwrap(await api.aiSessionOpen({ sessionId: this.sessionId, convId: 'ws:' + s.id, id: s.id }));
      if (this._disposed || seq !== this._loadSeq) return;
      this.applySession(r.session, r);
      this.refreshHistory();
    } catch (e) {
      if (!this._disposed && seq === this._loadSeq) this.reportHistoryActionError(e);
    } finally {
      if (seq === this._loadSeq) this.historyLoading = false;
    }
  },

  applySession(rec, extra) {
    this.stopTypewriter();
    this.railHover = -1;
    this.railActive = 0;
    // 打开即视为已读：清掉这条会话的未读绿点（用新对象触发响应式）
    if (rec && rec.id) this.seenRecords = { ...this.seenRecords, [rec.id]: Number(rec.updatedAt) || 0 };
    // 会话级覆盖按这条会话自己恢复：清了再取默认会让权限条与下拉停在上一条会话的值上
    this.sessionPermission = (extra && extra.permissionOverride) || '';
    if (this.workspace) this.restoreDraft(this.convKey, rec.draft);
    this.sessionModel = (extra && extra.modelOverride) || null;
    this.pickDefaultModel();
    this.items = rowsFromRecord(rec.messages);
    this.error = null;
    this.follow = true;
    this.sessionTitle = rec.title || '';
    this.recordId = rec.id;
    // 会话里引用的目标资产跟着恢复：已有的后台通道复用，没连的静默建连，chips 状态点呈现进度
    const extras = Array.isArray(rec.targetAssets)
      ? rec.targetAssets.map((t) => t && t.assetId).filter(Boolean)
      : [];
    if (extras.length) this.resolveTargetAssets(extras);
    this.refreshContext();
    this.scrollToEnd();
  },
};
