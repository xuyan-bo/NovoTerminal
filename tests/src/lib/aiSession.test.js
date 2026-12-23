import { describe, it, expect, vi } from 'vitest';
import AiAssistantPanel from '@/src/components/panels/AiAssistantPanel.vue';
import { api } from '@/src/store';
import {
  pad2, clip, fmtS, fmtK, isUserRow, EMPTY_CTX,
  newTurn, splitSegments, isBadStep, closeTurn, rowsFromRecord,
} from '@/src/lib/aiSession';

vi.mock('@/src/store', async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, api: { aiHistory: vi.fn(), aiApprove: vi.fn(), aiCancel: vi.fn() } };
});

describe('AI 会话恢复与审批事件', () => {
  it('切回会话时，历史回包不会盖掉同时到达的新审批，也不会重复渲染同一张卡', async () => {
    const response = Promise.withResolvers();
    api.aiHistory.mockReturnValueOnce(response.promise);
    const panel = {
      ...AiAssistantPanel.methods,
      available: true, workspace: true, sessionId: 'ai-workspace', convKey: 'ws:fixture',
      _pendingSends: {}, _holdQueues: {}, queuedByConv: {}, items: [],
      $t: (key) => key, pickDefaultModel: vi.fn(), scrollToEnd: vi.fn(), needInput: vi.fn(), stick: vi.fn(),
    };
    const load = panel.loadHistory();
    const event = {
      sessionId: panel.sessionId, convKey: panel.convKey, turnId: 't1', type: 'approval',
      command: 'read fixture', name: 'read_file',
    };
    panel.receiveConversationEvent({ ...event, requestId: 'already-recorded', eventSeq: 1 });
    panel.receiveConversationEvent({ ...event, requestId: 'new-approval', eventSeq: 2 });
    response.resolve({
      eventSeq: 1, turnId: 't1', record: [], running: true, pending: [
        { kind: 'approval', name: 'read_file', command: 'read fixture', requestId: 'already-recorded' },
      ],
    });
    await load;
    expect(panel.items.flatMap((turn) => turn.nodes).filter((node) => node.nk === 'ask').map((node) => node.requestId))
      .toEqual(['already-recorded', 'new-approval']);
    panel.receiveConversationEvent({ ...event, requestId: 'already-recorded', eventSeq: 1 });
    expect(panel.items.flatMap((turn) => turn.nodes).filter((node) => node.nk === 'ask')).toHaveLength(2);
  });

  it('上一条会话的审批回包失败时不会覆盖当前会话的错误状态', async () => {
    const response = Promise.withResolvers();
    api.aiApprove.mockReturnValueOnce(response.promise);
    const panel = {
      ...AiAssistantPanel.methods, sessionId: 'ai-workspace', convKey: 'ws:first', _loadSeq: 1,
    };
    const deciding = panel.decide({ requestId: 'fixture', decided: '' }, 'allow');
    panel.convKey = 'ws:second';
    panel._loadSeq += 1;
    panel.error = { code: 'CURRENT' };
    response.reject(new Error('Previous conversation failed'));
    await deciding;
    expect(panel.error).toEqual({ code: 'CURRENT' });
  });

  it('SSH 重连后，旧连接返回已停止不会关闭新一轮的面板状态', async () => {
    const response = Promise.withResolvers();
    api.aiCancel.mockReturnValueOnce(response.promise);
    const panel = {
      ...AiAssistantPanel.methods, sessionId: 'ssh-old', convKey: '', _terminalRevision: 1,
      _holdQueues: {}, _pendingSends: {}, settleStopped: vi.fn(),
    };
    const stopping = panel.cancel();
    panel.sessionId = 'ssh-new';
    panel._terminalRevision += 1;
    panel.stopping = true;
    response.resolve({ ok: true, running: false });
    await stopping;
    expect(api.aiCancel).toHaveBeenCalledWith({ sessionId: 'ssh-old', convId: '' });
    expect(panel.settleStopped).not.toHaveBeenCalled();
    expect(panel.stopping).toBe(true);
  });

  it('SSH 面板重建时，历史中的待审批会通知宿主展开', () => {
    const turn = newTurn('t1');
    const panel = {
      ...AiAssistantPanel.methods, items: [turn], workspace: false, open: false,
      needInput: vi.fn(), pinTitle: () => 'Approval fixture',
    };
    panel.hydratePending(turn, [{ kind: 'approval', requestId: 'approval-fixture', command: 'fixture' }]);
    expect(turn.nodes).toContainEqual(expect.objectContaining({ requestId: 'approval-fixture', decided: '' }));
    expect(panel.needInput).toHaveBeenCalledExactlyOnceWith('Approval fixture');
  });
});

const node = (nk, extra = {}) => ({ key: 'k' + Math.random(), nk, ...extra });

describe('格式化与判定纯函数', () => {
  it('pad2 补零', () => {
    expect(pad2(3)).toBe('03');
    expect(pad2(12)).toBe('12');
  });

  it('clip 超长截断', () => {
    expect(clip('abcdef', 3)).toBe('abc…');
    expect(clip('abc', 3)).toBe('abc');
  });

  it('fmtS 与 fmtK 处理边界值', () => {
    expect(fmtS(1500)).toBe('1.5s');
    expect(fmtS(-100)).toBe('0.0s');
    expect(fmtK(999)).toBe('999');
    expect(fmtK(1500)).toBe('1.5k');
    expect(fmtK(0)).toBe('0');
  });

  it('插话与普通提问都算用户行', () => {
    expect(isUserRow({ kind: 'user' })).toBe(true);
    expect(isUserRow({ kind: 'steer' })).toBe(true);
    expect(isUserRow({ kind: 'turn' })).toBe(false);
  });

  it('EMPTY_CTX 冻结且字段齐全', () => {
    expect(Object.isFrozen(EMPTY_CTX)).toBe(true);
    expect(EMPTY_CTX).toMatchObject({ window: 0, used: 0, pct: 0, reserve: 0 });
  });
});

describe('回合分段', () => {
  it('连续思考与命令聚成一段，正文打断，末段标记 tail', () => {
    const turn = { nodes: [
      node('think', { text: '想一想' }),
      node('cmd', { name: 'ls' }),
      node('say', { text: '回答', typing: false }),
      node('cmd', { name: 'cat' }),
    ] };
    const segs = splitSegments(turn);
    expect(segs.map((s) => s.t)).toEqual(['steps', 'say', 'steps']);
    expect(segs[0].nodes).toHaveLength(2);
    expect(segs.map((s) => s.tail)).toEqual([false, false, true]);
  });

  it('空白 say 与压缩提示按规则处理', () => {
    const turn = { nodes: [
      node('say', { text: '  ', typing: false }),
      node('zip', {}),
      node('cmd', { name: 'pwd' }),
    ] };
    const segs = splitSegments(turn);
    expect(segs[0].t).toBe('zip');
    expect(segs[1].t).toBe('steps');
  });

  it('只有空白内容的回合判定为空', () => {
    const turn = newTurn('t1');
    turn.nodes.push(node('say', { text: '', typing: false }));
    expect(closeTurn(turn)).toBe(true);
    expect(turn.running).toBe(false);
    expect(turn.live).toBe('');

    const real = newTurn('t2');
    real.nodes.push(node('say', { text: '有内容', typing: false }));
    expect(closeTurn(real)).toBe(false);
  });
});

describe('失败步骤判定', () => {
  it('拒绝/失败/非零退出/用户点拒才算失败', () => {
    expect(isBadStep(node('cmd', { state: 'denied' }))).toBe(true);
    expect(isBadStep(node('cmd', { state: 'failed' }))).toBe(true);
    expect(isBadStep(node('cmd', { exitCode: 1 }))).toBe(true);
    expect(isBadStep(node('cmd', { state: 'done', exitCode: 0 }))).toBe(false);
    expect(isBadStep(node('ask', { decided: 'deny' }))).toBe(true);
    expect(isBadStep(node('ask', { decided: 'allow' }))).toBe(false);
  });
});

describe('落盘记录回放', () => {
  it('插话后请求失败且无新输出时，上一处理段仍显示整轮耗时和用量', () => {
    const history = rowsFromRecord([
      { role: 'user', text: '巡检' },
      { role: 'ai', text: '已找到主机' },
      { role: 'user', steer: true, text: '增加磁盘检查' },
      { role: 'turn', ms: 2200, promptTokens: 31, completionTokens: 5, error: 'NETWORK' },
      { role: 'user', steer: true, text: '另一轮插话' },
      { role: 'turn', ms: 100, promptTokens: 1, error: 'NETWORK' },
    ]);
    expect(history.map(({ kind }) => kind)).toEqual(['user', 'turn', 'steer', 'steer']);
    expect(history[1]).toMatchObject({ ms: 2200, usage: { promptTokens: 31, completionTokens: 5 } });
  });

  it('把记录还原为行序列并保留对话结构', () => {
    const rows = rowsFromRecord([
      { role: 'user', text: '查下磁盘', at: 1000 },
      { role: 'think', text: '先看看 df', ms: 120 },
      { role: 'step', name: 'run_command', command: 'df -h', state: 'done', exitCode: 0 },
      { role: 'ai', text: '磁盘充足' },
      { role: 'turn', ms: 900, promptTokens: 10, completionTokens: 5 },
      { role: 'user', text: '插一句', steer: true },
    ]);
    expect(rows).toHaveLength(3);
    expect(rows[0].kind).toBe('user');
    expect(rows[1].kind).toBe('turn');
    expect(rows[1].running).toBe(false);
    expect(rows[1].usage).toEqual({ promptTokens: 10, completionTokens: 5 });
    expect(rows[1].nodes.map((n) => n.nk)).toEqual(['think', 'cmd', 'say']);
    expect(rows[1].nodes[1].command).toBe('df -h');
    expect(rows[2].kind).toBe('steer');
    expect(rows[2].state).toBe('injected');
  });

  it('计划记录还原成独立的计划段，不折进过程块', () => {
    const rows = rowsFromRecord([
      { role: 'user', text: '升级并巡检', at: 1000 },
      { role: 'todo', todos: [{ content: '升级 nginx', status: 'completed' }, { content: '巡检', status: 'pending' }] },
      { role: 'ai', text: '开始' },
      { role: 'turn', ms: 100, promptTokens: 1, completionTokens: 1 },
    ]);
    const turn = rows.find((r) => r.kind === 'turn');
    expect(turn.nodes.map((n) => n.nk)).toEqual(['todo', 'say']);
    const segs = splitSegments(turn);
    expect(segs.map((s) => s.t)).toEqual(['todo', 'say']);
    expect(segs[0].node.todos).toHaveLength(2);
  });

  it('空记录返回空行', () => {
    expect(rowsFromRecord([])).toEqual([]);
    expect(rowsFromRecord(null)).toEqual([]);
  });

  it('巡检过程重开对话后仍保留结构化结果', () => {
    const rows = [{ label: 'exists /etc/app.conf', target: 'web-1', state: 'unknown', detail: '目标不可用' }];
    const history = rowsFromRecord([
      { role: 'user', text: '检查资产' },
      { role: 'step', name: 'run_checks', channel: 'ops', state: 'unknown', rows },
    ]);
    expect(history.find((item) => item.kind === 'turn').nodes[0]).toMatchObject({ nk: 'cmd', rows, state: 'unknown' });
  });
});
