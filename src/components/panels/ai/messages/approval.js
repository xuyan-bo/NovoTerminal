import { api, unwrap } from '@/src/store';

export const approval = {
  async decide(node, decision) {
    // 编辑态下点「执行修改后的命令」：把改后的命令一起发回主进程，实际执行以它为准
    const edited = decision === 'allow' && node.editing && typeof node.editCommand === 'string'
      ? node.editCommand.trim()
      : '';
    node.decided = decision;
    if (!api.aiApprove) return;
    const sessionId = this.sessionId;
    const convId = this.convKey;
    const selection = this._loadSeq;
    try {
      const payload = { sessionId, convId, requestId: node.requestId, decision };
      if (edited && edited !== node.command) payload.command = edited;
      const r = unwrap(await api.aiApprove(payload));
      if (node.settled) return;
      // stale 说明主进程早已把这条审批结掉（整轮被停止或会话结束）。把卡片恢复成可点只会永远点不动，
      // 所以按「未执行」收场，命令本身确定没有跑过。
      if (r && r.ok === false) node.decided = 'canceled';
      // 主进程以改后的命令为准：卡片跟着显示真正执行的那一条
      else if (payload.command) node.command = payload.command;
      // 允许、拒绝、过期都一样：编辑态收掉，卡片回到结论态
      node.editing = false;
      node.editCommand = '';
    } catch (e) {
      if (node.settled) return;
      node.decided = '';
      if (!this._disposed && this.sessionId === sessionId && this.convKey === convId && this._loadSeq === selection) {
        this.error = { code: e.code || 'AI_REQUEST', message: e.message };
      }
    }
  },

  /** 审批卡进入编辑态：把命令原文带出来，改完点「执行修改后的命令」才发回主进程。 */
  editApproval(node) {
    node.editCommand = node.command || '';
    node.editing = true;
  },

  cancelApprovalEdit(node) {
    node.editing = false;
    node.editCommand = '';
  },

  /** 反问的答复同样走 ai:approve，只是 decision 换成选中的那一项文本；不选就什么都不发。 */
  async pick(node, option, freeform) {
    node.picked = option;
    node.state = 'picked';
    if (!api.aiApprove) return;
    const sessionId = this.sessionId;
    const convId = this.convKey;
    const selection = this._loadSeq;
    try {
      const r = unwrap(await api.aiApprove({ sessionId, convId, requestId: node.requestId, choice: option, freeform: !!freeform }));
      if (node.settled) return;
      if (r && r.ok === false) { node.picked = ''; node.state = 'skipped'; }
    } catch (e) {
      if (node.settled) return;
      node.picked = '';
      node.state = 'waiting';
      if (!this._disposed && this.sessionId === sessionId && this.convKey === convId && this._loadSeq === selection) {
        this.error = { code: e.code || 'AI_REQUEST', message: e.message };
      }
    }
  },

  /** 「其他」的自由文本：提问期间输入框是锁的，只能在卡片里回答。 */
  submitOther(node) {
    const text = String(node.other || '').trim().slice(0, 200);
    if (!text || node.state !== 'waiting') return;
    node.other = '';
    this.pick(node, text, true);
  },
};

export const approvalComputed = {
  /** 唯一还在等人的节点（审批或反问）。回放的记录早已带结论，不会命中这里。 */
  pending() {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const row = this.items[i];
      if (row.kind !== 'turn') continue;
      for (let j = row.nodes.length - 1; j >= 0; j--) {
        const n = row.nodes[j];
        if (n.nk === 'ask' && !n.decided) return n;
        if (n.nk === 'choice' && n.state === 'waiting') return n;
      }
    }
    return null;
  },

  /** 有一张审批卡或反问卡在等用户回话：此时回合仍在进行，但不是机器在跑。 */
  awaitingInput() {
    for (const i of this.items) {
      if (i.kind !== 'turn') continue;
      for (const n of i.nodes) {
        if (n.nk === 'ask' && !n.decided) return true;
        if (n.nk === 'choice' && n.state === 'waiting') return true;
      }
    }
    return false;
  },
};
