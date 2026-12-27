import { describe, it, expect, vi } from 'vitest';
import AiAssistantPanel from '@/src/components/panels/AiAssistantPanel.vue';
import { api } from '@/src/store';
import { newTurn } from '@/src/lib/ai/aiSession';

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

it('updates the correct tool row and ignores events after stop', () => {
  const panel = {
    ...AiAssistantPanel.methods, items: [], running: true, $t: (key) => key,
    stick: vi.fn(), flushQueue: vi.fn(),
  };
  const tool = { type: 'tool', callId: 'tool-a', turnId: 'turn-a', name: 'upload_file' };
  panel.onEvent({ ...tool, state: 'running' });
  panel.onEvent({ ...tool, type: 'toolProgress', bytes: 5, totalBytes: 10 });
  const nodes = panel.items[0].nodes;
  expect(nodes[0].progress.bytes).toBe(5);
  panel.onEvent({ ...tool, state: 'done', hostKey: 'host-a', output: 'a' });
  panel.onEvent({ ...tool, state: 'failed', hostKey: 'host-b', output: 'b' });
  expect(nodes.map((node) => node.output)).toEqual(['a', 'b']);
  panel.onEvent({ type: 'state', running: false });
  panel.onEvent({ type: 'delta', turnId: 'late', text: 'late' });
  panel.onEvent({ type: '__proto__' });
  expect(panel.items).toHaveLength(1);
  expect(nodes).toHaveLength(2);
  expect(panel.flushQueue).toHaveBeenCalledOnce();
});

it('exposes each event handler and derived field under a single panel option', () => {
  const methods = Object.keys(AiAssistantPanel.methods);
  const fields = Object.keys(AiAssistantPanel.data.call({}));
  const derived = Object.keys(AiAssistantPanel.computed);
  const names = [...methods, ...fields, ...derived, ...Object.keys(AiAssistantPanel.props)];
  expect(new Set(names).size).toBe(names.length);
});
