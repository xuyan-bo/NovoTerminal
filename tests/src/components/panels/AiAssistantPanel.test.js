import { describe, it, expect, vi } from 'vitest';
import AiAssistantPanel from '@/src/components/panels/AiAssistantPanel.vue';
import { api, store, releaseAiTarget, releaseAiTargets, setAiTargets, setAiSession } from '@/src/store';
import { newTurn } from '@/src/lib/ai/aiSession';

vi.mock('@/src/store', async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    api: {
      aiHistory: vi.fn(), aiApprove: vi.fn(), aiCancel: vi.fn(), aiArchiveSession: vi.fn(),
      aiTargetConnect: vi.fn(), sshDisconnect: vi.fn(),
    },
  };
});

it.each(['切换模型', 'SSH 重连', '重新查询'])('%s后忽略旧的上下文用量回包', async (change) => {
  const response = Promise.withResolvers();
  api.aiHistory.mockReturnValueOnce(response.promise).mockResolvedValueOnce({ context: { used: 2 } });
  const panel = {
    ...AiAssistantPanel.methods, available: true, sessionId: 'ssh-old', convKey: '', modelKey: 'service::old',
  };
  const old = panel.refreshContext();
  expect(api.aiHistory).toHaveBeenLastCalledWith(expect.objectContaining({ contextOnly: true }));
  if (change === '切换模型') panel.modelKey = 'service::new';
  if (change === 'SSH 重连') panel.sessionId = 'ssh-new';
  if (change === '重新查询') await panel.refreshContext();
  else panel.ctx = { used: 2 };
  api.aiHistory.mockReset();
  response.resolve({ context: { used: 1 } });
  await old;
  expect(panel.ctx).toEqual({ used: 2 });
});

it('长会话滚动时用少量位置读取定位当前提问', () => {
  const anchors = Array.from({ length: 4096 }, (_, index) => ({ rowIndex: index }));
  const readTop = vi.fn((index) => ({ top: index * 10 }));
  const log = {
    clientHeight: 100,
    children: anchors.map((_, index) => ({ getBoundingClientRect: () => readTop(index) })),
    getBoundingClientRect: () => ({ top: 20000 }),
  };
  const panel = { railAnchors: anchors, $refs: { logEl: log }, atBottom: () => false };
  AiAssistantPanel.methods.updateRailActive.call(panel);
  expect(panel.railActive).toBe(2003);
  expect(readTop.mock.calls.length).toBeLessThan(14);
});

it.each(['重连', '打开历史'])('归档回包到达时不清空%s后的对话', async (action) => {
  const response = Promise.withResolvers();
  api.aiArchiveSession.mockReturnValueOnce(response.promise);
  const panel = {
    ...AiAssistantPanel.methods, sessionId: 'ssh-old', convKey: '', items: [{ kind: 'user' }],
    _terminalRevision: 1, _loadSeq: 1, clearLocal: vi.fn(),
  };
  const archiving = panel.newSession();
  if (action === '重连') {
    panel.sessionId = 'ssh-new';
    panel._terminalRevision += 1;
  } else {
    panel._loadSeq += 1;
  }
  response.resolve({ ok: true });
  await archiving;
  expect(panel.clearLocal).not.toHaveBeenCalled();
  expect(panel.archiveBusy).toBe(false);
});

it('内嵌面板已有落盘记录时点「+」也要让主进程清空对话状态', async () => {
  api.aiArchiveSession.mockReset();
  api.aiArchiveSession.mockResolvedValueOnce({ ok: true, archived: { id: 'ais-old', title: '旧会话' } });
  const panel = {
    ...AiAssistantPanel.methods, sessionId: 'ssh-live', convKey: '', items: [{ kind: 'user' }],
    recordId: 'ais-old', _terminalRevision: 1, _loadSeq: 1,
    clearLocal: vi.fn(), refreshHistory: vi.fn(), $message: { success: vi.fn(), warning: vi.fn() },
  };
  await panel.newSession();
  expect(api.aiArchiveSession).toHaveBeenCalledExactlyOnceWith({ sessionId: 'ssh-live', convId: '', title: undefined });
  expect(panel.clearLocal).toHaveBeenCalledOnce();
});

it('内嵌面板上一轮还没结束时不清空会话再开新的', async () => {
  api.aiArchiveSession.mockReset();
  const panel = {
    ...AiAssistantPanel.methods, sessionId: 'ssh-live', convKey: '', items: [{ kind: 'user' }],
    recordId: '', running: true, _terminalRevision: 1, _loadSeq: 1,
    clearLocal: vi.fn(), $message: { success: vi.fn(), warning: vi.fn() },
  };
  await panel.newSession();
  expect(api.aiArchiveSession).not.toHaveBeenCalled();
  expect(panel.clearLocal).not.toHaveBeenCalled();
  expect(panel.$message.warning).toHaveBeenCalledOnce();
});

it('新建工作台会话时清除上一场后台压缩的忙状态', async () => {
  const panel = {
    ...AiAssistantPanel.methods,
    workspace: true, convKey: 'ws:old', running: true, compacting: true,
    targetDlg: {}, liveRows: {}, saveDraft: vi.fn(), stopTypewriter: vi.fn(), pickDefaultModel: vi.fn(),
    parkCurrent: vi.fn(), persistDraft: vi.fn(),
  };
  await panel.newSession();
  expect(panel.convKey).not.toBe('ws:old');
  expect(panel.running).toBe(false);
  expect(panel.compacting).toBe(false);
});

it.each(['成功', '失败'])('重新添加目标后，旧连接%s不会覆盖新连接', async (outcome) => {
  const groups = store.snapshot.groups;
  const asset = { id: 'target-fixture', methods: { ssh: {} } };
  const scopeKey = 'scope-fixture';
  const response = Promise.withResolvers();
  api.aiTargetConnect.mockReturnValueOnce(response.promise).mockResolvedValueOnce({ sessionId: 'ssh-new' });
  api.sshDisconnect.mockClear().mockResolvedValue({});
  store.snapshot.groups = [{ id: 'group-fixture', nodes: [asset] }];
  const panel = { ...AiAssistantPanel.methods, scopeKey, workspace: false };
  try {
    const old = panel.resolveTargetAssets([asset.id]);
    releaseAiTarget(scopeKey, asset.id);
    await panel.resolveTargetAssets([asset.id]);
    expect(store.aiSessions[asset.id]).toMatchObject({ state: 'ready', sessionId: 'ssh-new' });
    if (outcome === '成功') response.resolve({ sessionId: 'ssh-old' });
    else response.reject(new Error('old connection failed'));
    await old;
    expect(store.aiSessions[asset.id]).toMatchObject({ state: 'ready', sessionId: 'ssh-new' });
    if (outcome === '成功') expect(api.sshDisconnect).toHaveBeenCalledExactlyOnceWith('ssh-old');
    else expect(api.sshDisconnect).not.toHaveBeenCalled();
  } finally {
    releaseAiTarget(scopeKey, asset.id);
    store.snapshot.groups = groups;
  }
});

it('目标被排到上限之外时释放最后一个引用对应的后台连接', async () => {
  const scopeKey = 'scope-cap-fixture';
  const assetId = 'old-target-fixture';
  const ids = Array.from({ length: 16 }, (_, i) => 'target-cap-' + i);
  const panel = { ...AiAssistantPanel.methods, scopeKey, workspace: false };
  setAiTargets(scopeKey, [assetId]);
  setAiSession(assetId, 'ssh-dropped', 'ready');
  try {
    await panel.resolveTargetAssets([...ids, assetId]);
    expect(store.aiTargets[scopeKey]).toEqual(ids);
    expect(store.aiSessions[assetId]).toBeUndefined();
  } finally {
    releaseAiTargets(scopeKey);
    delete store.aiSessions[assetId];
  }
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
