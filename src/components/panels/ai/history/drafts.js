import { api, unwrap, store } from '@/src/store';

export const drafts = {
  saveDraft(ck) {
    if (!this.workspace || !ck || (this.workspaceLoading && !this.drafts[ck])) return;
    this.drafts[ck] = { input: this.input, attachments: this.attachments.slice() };
    this.flushDraft();
  },

  scheduleDraft(event) {
    if (!this.workspace || event.target.composing || event.isComposing) return;
    this._workspaceTouched = true;
    clearTimeout(this._draftTimer);
    const value = event.target.value;
    this._draftTimer = setTimeout(() => this.flushDraft(), 350);
    this._pendingDraft = value;
  },

  flushDraft() {
    if (!this._draftTimer) return;
    this.persistDraft(this._pendingDraft);
  },

  async persistDraft(draft, convId = this.convKey) {
    if (!this.workspace || !api.aiWorkspaceDraft || this._aiLibraryRevision !== store.aiLibraryRevision) return;
    this._workspaceTouched = true;
    const active = convId === this.convKey;
    if (active) {
      clearTimeout(this._draftTimer);
      this._draftTimer = null;
    }
    const row = this.historyRows.find((item) => 'ws:' + item.id === convId);
    const hasRecord = !!row || (active && !!this.recordId);
    const hadDraft = this._savedDraftKeys.has(convId) || !!row?.hasDraft;
    const attachments = active ? this.attachments.slice() : this.drafts[convId]?.attachments || [];
    this.drafts[convId] = { input: draft, attachments };
    const hasContent = !!String(draft || '').trim() || attachments.length > 0;
    // 记录一份「尚未发送但有内容」的草稿槽，供点「+」时回到这里。
    // 是否算草稿只看有没有输入，不看 recordId——配置范围/模型会提前认领 recordId，
    // 但那不等于这条会话已经发送过消息。
    if (active) {
      if (hasContent) this.draftSlotKey = convId;
      else if (this.draftSlotKey === convId) this.draftSlotKey = '';
    } else if (hasContent && !this.draftSlotKey) {
      this.draftSlotKey = convId;
    }
    // 空草稿不落盘：没有内容就没有可恢复的东西，也不该在主进程留下空记录
    if (!hasContent && !hasRecord && !hadDraft) return;
    if (hasContent) this._savedDraftKeys.add(convId);
    try {
      unwrap(await api.aiWorkspaceDraft({
        sessionId: this.sessionId, convId, draft, draftAttachmentIds: attachments.map((file) => file.id),
      }));
      // 新空草稿不用落盘，但清空已保存的草稿必须更新原记录。
      if (!hasContent && !String(this.drafts[convId]?.input || '').trim()
        && !this.drafts[convId]?.attachments?.length) this._savedDraftKeys.delete(convId);
      if (!this._disposed && (hasContent ? !hasRecord && !hadDraft : hadDraft)) this.refreshHistory(true);
    } catch (e) {
      this.reportSessionWriteError(convId, e);
    }
  },

  /** 选范围/权限/模型等操作会让主进程建好空记录，这里认领它的 id。
   *  不再主动刷新历史列表：认领不等于发送，纯草稿会话不该因此出现在侧栏；
   *  真正发送后由 record 事件刷新，那时它才有消息可展示。 */
  acceptWorkspaceRecord(convId) {
    if (!this._disposed && this.convKey === convId && !this.recordId) this.recordId = convId.slice(3);
  },

  reportSessionWriteError(convId, e) {
    this.logFail('session save', e, { convId });
    if (!this._disposed && this.convKey === convId) this.reportHistoryActionError(e);
  },

  /** 切回会话时恢复草稿；没有草稿就是干净的编辑区。附件只换引用，不删临时文件。 */
  restoreDraft(ck, savedInput, savedAttachments) {
    if (!this.workspace) return;
    const d = ck && this.drafts[ck];
    this.input = d ? String(d.input || '') : (savedInput || '');
    this.attachments = (d?.attachments || savedAttachments || []).slice();
  },
};
