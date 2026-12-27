import { api, unwrap, store } from '@/src/store';
import { t } from '@/src/i18n';
import { nextKey, nextUserId, closeTurn } from '@/src/lib/ai/aiSession';

const LINE_LIMIT = 120;

export const send = {
  /** 送进模型的屏幕：只取最近若干行，且尊重设置里的「读取屏幕」开关。 */
  screenText() {
    if (this.ai.readScreen === false) return '';
    const raw = String(this.readScreen() || '');
    return raw.split(/\r?\n/).slice(-LINE_LIMIT).join('\n');
  },

  send(mode) {
    if (this.workspaceLoading) return;
    const text = this.input.trim();
    const attachments = this.attachments.slice();
    if ((!text && !attachments.length) || !this.available) return;
    if (text.length > 8000) {
      this.$message.warning(t('ai.messageTooLong', { limit: 8000 }));
      return;
    }
    // 桥接缺失时先报错并保留输入，不能让用户的文字无声消失
    if (!api.aiSend) { this.error = { code: 'NO_BRIDGE', message: t('msg.needElectron') }; return; }
    // 用户主动发消息：解除上一轮「停止」对排队消息的冻结
    delete this._holdQueues[this.convKey];
    this.input = '';
    this.attachments = [];
    this.persistDraft('');
    const ids = attachments.map((a) => a.id);
    if (this.running || this.compacting) {
      if (mode === 'steer' && !this.compacting) this.sendSteer(text, ids, attachments);
      else this.queueText(text, ids, attachments);
      return;
    }
    this.sendText(text, ids, attachments);
  },

  queueText(text, attachmentIds, attachments) {
    this.queued.push({ id: 'q' + (this._queueSeq += 1), text, attachmentIds: attachmentIds || [], attachments: attachments || [] });
    this.follow = true;
    this.scrollToEnd();
  },

  async sendSteer(text, attachmentIds, attachments) {
    if (this.compacting) {
      this.queueText(text, attachmentIds, attachments);
      return;
    }
    if (!api.aiSend) { this.error = { code: 'NO_BRIDGE', message: t('msg.needElectron') }; return; }
    this.error = null;
    this._lastSent[this.convKey] = attachments || [];
    // 与 sendText 同理：会话身份在 await 之前固化，插话不能发进切走后的那场会话
    const convId = this.convKey;
    const req = {
      sessionId: this.sessionId, convId, text, mode: 'steer', attachmentIds: attachmentIds || [],
      targetAssets: this.targetsAssetPayload,
      scopeAll: this.scopeAll,
    };
    try {
      // 排队插话在会话空闲时会被主进程转成普通回合，目标范围必须带上，否则会按单机跑
      unwrap(await api.aiSend({ ...req, targets: await this.turnTargets() }));
    } catch (e) {
      this.logFail('steer', e, { chars: text.length, attachments: (attachmentIds || []).length });
      const item = { id: 'q' + (this._queueSeq += 1), text, attachmentIds, attachments };
      const queue = convId === this.convKey ? this.queued : (this.queuedByConv[convId] ||= []);
      queue.unshift(item);
      if (convId === this.convKey) this.error = { code: e.code || 'AI_UI', message: e.message };
    }
  },

  flushQueue() {
    // 用户刚点过停止：排队消息先留着，等他手动再发时恢复自动续发
    if (this._holdQueues[this.convKey]) return;
    const load = this._historyLoad;
    if (load && load.seq === this._histSeq && load.sessionId === this.sessionId && load.convId === this.convKey) return;
    if (this.running || this.compacting || !this.queued.length || !this.available) return;
    const q = this.queued.shift();
    this.sendText(q.text, q.attachmentIds, q.attachments, q.msgId);
  },

  removeQueued(item) {
    const at = this.queued.findIndex((q) => q.id === item.id);
    if (at < 0) return;
    this.queued.splice(at, 1);
    if (item.attachmentIds && item.attachmentIds.length) this.dropAttachmentIds(item.attachmentIds);
  },

  editQueued(item) {
    const at = this.queued.findIndex((q) => q.id === item.id);
    if (at < 0) return;
    if (this.input || this.attachments.length) {
      this.$message.warning(t('ai.finishDraftBeforeEditingQueue'));
      return;
    }
    this.queued.splice(at, 1);
    this.input = item.text;
    this.attachments = (item.attachments || []).slice();
    this.persistDraft(this.input);
    this.$nextTick(() => {
      this.$refs.composer?.focus();
    });
  },

  showQueuedAttachments(item) {
    const first = (item.attachments || []).find((a) => a.kind === 'image' && a.preview);
    if (first) { this.showImageViewer(first); return; }
    const file = (item.attachments || [])[0];
    if (file) this.openAttachment(file);
  },

  steerQueued(item) {
    // 附件要跟着引导一起送，不能像 removeQueued 那样先删掉临时文件
    const at = this.queued.findIndex((q) => q.id === item.id);
    if (at < 0) return;
    this.queued.splice(at, 1);
    this.sendSteer(item.text, item.attachmentIds, item.attachments);
  },

  startEdit(item) {
    if (this.running) return;
    for (const row of this.items) row.editing = false;
    item.editText = item.text || '';
    item.editing = true;
    this.$nextTick(() => {
      const el = this.$refs.logEl && this.$refs.logEl.querySelector('.msg-edit textarea');
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
      this.stick();
    });
  },

  cancelEdit(item) {
    item.editing = false;
  },

  async copyMessage(item) {
    if (!api.clipboardWriteText) return;
    try {
      const copied = unwrap(await api.clipboardWriteText(item.text || ''));
      if (copied) this.$message.success(t('ai.editCopied'));
      else this.$message.warning(t('ai.copyFailed'));
    } catch (_) {
      this.$message.warning(t('ai.copyFailed'));
    }
  },

  async submitEdit(item) {
    if (!item.editing) return;
    if (!api.aiRewrite) { this.$message.warning(t('msg.needElectron')); return; }
    if (this.running) { this.$message.warning(t('err.AI_BUSY')); return; }
    const text = String(item.editText || '').trim();
    if (!text) return;
    const attachments = item.attachments || [];
    const attachmentIds = attachments.map((a) => a.id).filter((id) => /^[a-f0-9]{32}$/.test(id));
    // 只数真正进了主进程记录的那几条：失败留下的气泡不能把「第几条提问」顶偏
    const at = this.items.indexOf(item);
    const convId = this.convKey;
    const ordinal = this.items.filter((row, i) => i < at && row.kind === 'user' && row.accepted !== false).length;
    try {
      unwrap(await api.aiRewrite({ sessionId: this.sessionId, convId, id: item.id, ordinal }));
    } catch (e) {
      this.logFail('rewrite', e, { ordinal });
      this.$message.warning(e.code === 'AI_BUSY' ? t('err.AI_BUSY') : (e.message || t('ai.editFailed')));
      return;
    }
    if (this._disposed || convId !== this.convKey) return;
    // 回退事件可能先于 invoke 的回包到达，这里只补还没撤掉的部分
    if (at >= 0) {
      this.items.splice(at + 1);
      this.items.splice(at, 1);
    }
    await this.sendText(text, attachmentIds, attachments);
  },

  async sendText(text, attachmentIds, attachments, msgId) {
    if (!api.aiSend) { this.error = { code: 'NO_BRIDGE', message: t('msg.needElectron') }; return; }
    const terminalRevision = this._terminalRevision;
    this._lastSent[this.convKey] = attachments || [];
    const id = msgId || nextUserId();
    // 会话身份与上下文必须在任何 await 之前固化：turnTargets 建连的空隙里用户切走会话时，
    // 请求仍要发回发起时的那场，否则问题整轮跑进切过去的会话（回复串台、原会话凭空消失）。
    const convId = this.convKey;
    const req = {
      sessionId: this.sessionId, convId, text, attachmentIds: attachmentIds || [], id,
      screen: this.screenText(), cwd: this.cwd, modelRef: this.modelRef, title: this.sessionTitle,
      targetAssets: this.targetsAssetPayload,
      scopeAll: this.scopeAll,
    };
    const restoreRevision = this._restoredConvs.get(convId);
    const currentHost = () => !this._disposed && this._aiLibraryRevision === store.aiLibraryRevision
      && this.sessionId === req.sessionId && this._terminalRevision === terminalRevision
      && this._restoredConvs.get(convId) === restoreRevision;
    // 新一轮提问开始了：上一轮若还在排空打字的余量立刻贴完，别让两轮文字抢同一台打字机
    this.flushTypewriter();
    const bubble = {
      key: nextKey(), kind: 'user', text, attachments: attachments || [],
      id, at: Date.now(), accepted: false,
    };
    this.items.push(bubble);
    const turn = this.startTurn('');
    this.error = null;
    this.running = true;
    // 侧栏图标要立刻转圈：列表数据要等 done 后刷新，不就地标记的话会晚一步才变
    this.markConvRunning();
    this.follow = true;
    // 主进程接手之前这条提问只存在于本地：记下来，切走再切回时按它把空白视图补回去
    this._pendingSends[convId || ''] = { convKey: convId, id, text, attachments: attachments || [], at: bubble.at };
    this.scrollToEnd();
    try {
      // 默认「全部资产」范围在这里就地建连（异步）：通道就绪后才把会话 id 清单递给主进程
      const targets = await this.turnTargets();
      if (!currentHost() || this._pendingSends[convId]?.id !== id) return;
      this._pendingSends[convId].dispatched = true;
      unwrap(await api.aiSend({ ...req, targets }));
      if (!currentHost()) return;
      bubble.accepted = true;
      // 成功回执不等于主进程已经开跑：兜底继续留着，等第一个事件到了再撤，
      // 否则正好在这段空隙切走的会话，切回来会既没消息也没转圈
    } catch (e) {
      if (!currentHost()) return;
      if (this._pendingSends[convId || ''] && this._pendingSends[convId || ''].id === id) delete this._pendingSends[convId || ''];
      const mine = convId === this.convKey;
      if (mine) {
        this.running = false;
        // 主进程在校验阶段就回绝了（未启用、上一条还没结束等），不该留下空回合
        this.removeTurn(turn);
        this.error = { code: e.code || 'AI_UI', message: e.message };
      }
      if (e.code !== 'AI_BUSY') {
        this.markConvIdle(convId.slice(3), convId);
        delete this._lastSent[convId];
        if (!mine && this.liveRows[convId]) this.liveRows[convId] = { ...this.liveRows[convId], running: false, failed: true };
      }
      this.logFail('send', e, { chars: text.length, attachments: (attachmentIds || []).length });
      // done 与下一轮 state 之间有个极短窗口 running 被置回 false，此时发的消息主进程仍在忙；
      // 退回队列，等当前轮结束的 state 事件统一 flush，不能就这么丢了。
      if (e.code === 'AI_BUSY') {
        const at = this.items.indexOf(bubble);
        if (at >= 0) this.items.splice(at, 1);
        const item = {
          id: 'q' + (this._queueSeq += 1), text, attachmentIds: attachmentIds || [], attachments: attachments || [], msgId: id,
        };
        // 排队消息归发起时的那场会话：切走后落进当前会话的队列就串了
        if (mine) this.queued.push(item);
        else (this.queuedByConv[convId] = this.queuedByConv[convId] || []).push(item);
      } else {
        // 其余失败把消息留在面板上并标记失败：用户发过的话不能因为一次失败就无声消失
        bubble.failed = true;
      }
      // 其余校验失败主进程不会发 state，队列要在这里接手，否则后续消息永远卡住
      if (e.code !== 'AI_BUSY' && mine) this.flushQueue();
    }
  },

  removeTurn(turn) {
    const at = this.items.indexOf(turn);
    if (at >= 0) this.items.splice(at, 1);
  },

  /** 引导采纳时收掉引导之前那个进行中的块：保留已有步骤，只摘掉进行中状态。 */
  closeRunningTurn() {
    const turn = this.items.findLast((i) => i.kind === 'turn' && i.running);
    if (!turn) return;
    this.endThink(turn);
    this.closeSay(turn);
    turn.live = '';
    turn.running = false;
  },

  async compactNow() {
    if (!this.available || this.running || this.compacting) return;
    const sessionId = this.sessionId;
    const convId = this.convKey;
    const active = () => !this._disposed && this.sessionId === sessionId && this.convKey === convId;
    this.compacting = true;
    try {
      const result = unwrap(await api.aiCompact({ sessionId, convId, modelRef: this.modelRef }));
      if (!active() || result.canceled) return;
      if (result.compacted) this.$message.success(this.$t('ai.compactDone'));
      else this.$message.info(this.$t('ai.compactUnchanged'));
    } catch (error) {
      this.logFail('compact', error);
      if (active()) {
        const key = 'err.' + (error.code || 'AI_REQUEST');
        const message = this.$t(key);
        this.$message.error(message === key ? this.$t('err.AI_REQUEST') : message);
      }
    } finally {
      if (active()) {
        this.compacting = false;
        this.flushQueue();
      }
    }
  },

  async cancel() {
    if (!this.sessionId || !api.aiCancel || this.stopping) return;
    // 主进程要等当前模型请求真正断开才回 done，中间可能静默几秒：先给出「正在停止」的反馈，
    // 否则按钮毫无变化，看起来就是点了没反应
    this.stopping = true;
    // 停止意味着「这一轮到此为止」：排队消息不再自动接着发，避免停完又自己开一轮
    const convId = this.convKey;
    const sessionId = this.sessionId;
    const revision = this._terminalRevision;
    const active = () => !this._disposed && this.sessionId === sessionId
      && this.convKey === convId && this._terminalRevision === revision;
    this._holdQueues[convId] = true;
    if (this._pendingSends[convId] && !this._pendingSends[convId].dispatched) {
      delete this._pendingSends[convId];
      delete this._lastSent[convId];
      if (this.recordId) this.markConvIdle(this.recordId, convId);
      this.settleStopped();
      return;
    }
    try {
      const r = unwrap(await api.aiCancel({ sessionId, convId }));
      // 主进程说这一轮已经不在跑（done 事件丢了或断连过）：就地收尾，别让按钮和计时一直挂着
      if (active() && r?.running === false) this.settleStopped();
    } catch (_) {
      if (active()) this.stopping = false;
    }
  },

  /** 等不到 done 时的兜底收尾：收掉进行中状态，并补一行终止提示。 */
  settleStopped() {
    this.running = false;
    this.stopping = false;
    this.flushTypewriter();
    const turn = this.items.findLast((i) => i.kind === 'turn' && i.running);
    if (turn) {
      this.endThink(turn);
      this.closeSay(turn);
      turn.live = '';
      turn.running = false;
      if (closeTurn(turn)) this.removeTurn(turn);
    }
    // 兜底路径没有 done 事件可依赖，终止提示只能在这里补一行
    this.items.push({ key: nextKey(), kind: 'note', text: this.$t('err.AI_CANCELED') });
    this.flushQueue();
  },
};
