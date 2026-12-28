import { expect, it, vi } from 'vitest';
import { searchQuery } from '@/src/components/session/terminal/searchQuery';
import { api } from '@/src/store';
import TerminalView from '@/src/components/views/TerminalView.vue';

vi.mock('@/src/store', () => ({
  api: { onSshData: vi.fn(), onSshState: vi.fn(), sshAttach: vi.fn(), sshResize: vi.fn(), sshAcknowledgeOutput: vi.fn(), clipboardReadText: vi.fn(), monitorUiGet: vi.fn(), monitorUiSet: vi.fn(), monitorStart: vi.fn() },
  findTab: vi.fn(),
  unwrap: (value) => value,
  store: {},
  findAsset: vi.fn(),
  takeSessionHandover: vi.fn(),
  connectionErrorMessage: (error) => error.message,
}));

it('重连不重新套用监控面板首次读取的偏好', async () => {
  api.monitorUiGet.mockClear().mockResolvedValue({ open: true, intervalSec: 8 });
  api.monitorUiSet.mockResolvedValue({ ok: true });
  const view = {
    ...TerminalView.methods, sessionId: 'tab-fixture', status: 'ready', monitorWidth: 25,
    subscribeMonitor: vi.fn(), startMonitor: vi.fn(), stopMonitor: vi.fn(),
  };
  await view.applyMonitorUi();
  expect(view.monitorOpen).toBe(true);
  view.closeMonitor();
  await view.applyMonitorUi();
  expect(view.monitorOpen).toBe(false);
  expect(view.startMonitor).toHaveBeenCalledOnce();
  expect(api.monitorUiGet).toHaveBeenCalledOnce();
});

it('xterm 解析完批次才确认输出，旧宿主不确认迟到批次', () => {
  api.onSshData.mockClear();
  api.sshAcknowledgeOutput.mockReset().mockResolvedValue(undefined);
  const current = vi.fn(() => true);
  const term = { write: vi.fn() };
  const view = { ...TerminalView.methods, term, isWatched: () => true };
  view.bindSession('ssh-output', current);
  const [, receive] = api.onSshData.mock.calls[0];
  receive({ text: 'first', ack: 65536 });
  expect(api.sshAcknowledgeOutput).not.toHaveBeenCalled();
  term.write.mock.calls[0][1]();
  expect(api.sshAcknowledgeOutput).toHaveBeenCalledExactlyOnceWith('ssh-output', 65536);
  receive({ text: 'second', ack: 131072 });
  current.mockReturnValue(false);
  term.write.mock.calls[1][1]();
  expect(api.sshAcknowledgeOutput).toHaveBeenCalledOnce();
  api.onSshData.mockClear();
});

it('旧回放的写入回调不能提前解除新会话的输入闸门', () => {
  const term = { write: vi.fn() };
  const view = { ...TerminalView.methods, term, _connectVersion: 1, _replayPending: 0 };
  view.writeReplay(['old replay']);
  view._connectVersion++;
  view._replayPending = 0;
  view.writeReplay(['current replay']);
  term.write.mock.calls[0][1]();
  expect(view._replayPending).toBe(1);
  term.write.mock.calls[1][1]();
  expect(view._replayPending).toBe(0);
});

it('终端适配失败后可用原容器尺寸重试，行列相同时不重复滚动', () => {
  const frame = vi.fn();
  vi.stubGlobal('requestAnimationFrame', frame);
  const term = { cols: 80, rows: 24, buffer: { active: { viewportY: 0, baseY: 0 } } };
  const fit = vi.fn().mockImplementationOnce(() => { throw new Error('layout unavailable'); });
  const view = {
    ...TerminalView.methods, term, fit: { fit }, scheduleRemoteResize: vi.fn(),
    $refs: { termEl: { clientWidth: 720, clientHeight: 480 } },
  };
  try {
    view.doFit();
    view.doFit();
    view.doFit();
    expect(fit).toHaveBeenCalledTimes(2);
    expect(frame).not.toHaveBeenCalled();
    expect(view.scheduleRemoteResize).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('待确认的终端尺寸变化不会丢掉恢复到原尺寸的操作，晚到回包也不会覆盖尺寸缓存', async () => {
  vi.useFakeTimers();
  const first = Promise.withResolvers();
  api.sshResize.mockReset().mockReturnValueOnce(first.promise).mockResolvedValueOnce(true);
  const view = {
    ...TerminalView.methods, liveSessionId: 'ssh-size', status: 'ready', _connectVersion: 1,
    _sentCols: 80, _sentRows: 24, term: { cols: 96, rows: 24 },
  };
  try {
    view.scheduleRemoteResize();
    await vi.advanceTimersByTimeAsync(220);
    view.term.cols = 80;
    view.scheduleRemoteResize();
    await vi.advanceTimersByTimeAsync(220);
    first.resolve(true);
    await Promise.resolve();
    expect(api.sshResize.mock.calls).toEqual([['ssh-size', 96, 24], ['ssh-size', 80, 24]]);
    expect(view._sentCols).toBe(80);
  } finally {
    first.resolve(true);
    vi.useRealTimers();
  }
});

it('旧间隔回包和启动回包不能覆盖最后一次间隔设置', async () => {
  const first = Promise.withResolvers();
  const startup = Promise.withResolvers();
  api.monitorStart.mockReset()
    .mockReturnValueOnce(startup.promise)
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ intervalSec: 10 });
  const view = {
    ...TerminalView.methods, liveSessionId: 'ssh-fixture', status: 'ready', monitorOpen: true,
    _monitorGen: 0, _monitorIntervalRevision: 0, $refs: {}, persistMonitorUi: vi.fn(),
  };
  const starting = view.startMonitor();
  const earlier = view.onMonitorInterval(5);
  await view.onMonitorInterval(10);
  first.resolve({ intervalSec: 5 });
  startup.resolve({ supported: true, intervalSec: 4, snapshot: { cpu: {} } });
  await Promise.all([starting, earlier]);
  expect(view.monitorIntervalSec).toBe(10);
  expect(view.monitorState).toBe('live');
});

it('交接时先回放历史，再写入后续实时输出，每个分片只写一次', async () => {
  const reply = Promise.withResolvers();
  const term = { clear: vi.fn(), write: vi.fn(), cols: 80, rows: 24 };
  const view = {
    ...TerminalView.methods,
    sessionId: 'tab-fixture',
    term,
    $emit: vi.fn(),
    disconnectNow: vi.fn(),
    scheduleFit: vi.fn(),
    doFit: vi.fn(),
    isWatched: () => true,
    applyMonitorUi: vi.fn(),
    stopMonitor: vi.fn(),
  };
  api.sshAttach.mockReturnValue(reply.promise);
  const attaching = view.attachTo('ssh-fixture');
  const [, receive] = api.onSshData.mock.calls[0];
  const [{ replayId }] = api.sshAttach.mock.calls[0];

  receive('during handover');
  receive({ replayId: 'superseded', chunks: ['stale'], ready: false });
  expect(term.write).not.toHaveBeenCalled();

  receive({ replayId, chunks: ['history', 'during handover'], ready: true });
  receive('after snapshot');
  reply.resolve({ ok: true });
  await attaching;

  expect(term.write.mock.calls.map(([chunk]) => chunk)).toEqual([
    'history', 'during handover', 'after snapshot',
  ]);
  expect(view.status).toBe('ready');
});

it('交接时远端还不能调整窗口，终端就绪后会补发当前尺寸', async () => {
  vi.useFakeTimers();
  api.sshResize.mockReset().mockResolvedValue(true);
  api.onSshState.mockClear();
  api.sshAttach.mockResolvedValueOnce({ ok: true, resized: false });
  const view = {
    ...TerminalView.methods, sessionId: 'tab-fixture', _connectVersion: 1,
    term: { clear: vi.fn(), cols: 120, rows: 32 }, $emit: vi.fn(),
    scheduleFit: vi.fn(), doFit: vi.fn(), applyMonitorUi: vi.fn(), stopMonitor: vi.fn(),
  };
  try {
    await view.attachTo('ssh-size-pending');
    await vi.advanceTimersByTimeAsync(220);
    expect(api.sshResize).not.toHaveBeenCalled();
    api.onSshState.mock.calls[0][0]({ sessionId: 'ssh-size-pending', type: 'ready' });
    await vi.advanceTimersByTimeAsync(220);
    expect(api.sshResize).toHaveBeenCalledExactlyOnceWith('ssh-size-pending', 120, 32);
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])('剪贴板回包只允许写入原会话（重建终端 %s）', async (replaceTerm) => {
  const response = Promise.withResolvers();
  api.clipboardReadText.mockReturnValue(response.promise);
  const term = { paste: vi.fn() };
  const view = { term, liveSessionId: 'ssh-old', _connectVersion: 1 };
  const pending = TerminalView.methods.pasteFromClipboard.call(view);
  view.liveSessionId = 'ssh-new';
  view._connectVersion++;
  if (replaceTerm) view.term = { paste: vi.fn() };
  response.resolve('fixture');
  await pending;
  expect(term.paste).not.toHaveBeenCalled();
  expect(view.term.paste).not.toHaveBeenCalled();
});

it('keeps literal terminal searches distinct from regex and whole-word searches', () => {
  const literal = searchQuery('a.b', { findRegex: false, findWord: false }, '#fff');
  expect(literal.pattern).toBe('a.b');
  expect(literal.opts.regex).toBe(false);
  const word = searchQuery('a.b', { findWord: true, findCase: true }, '#000');
  expect(word.opts.caseSensitive).toBe(true);
  expect(word.opts.decorations.matchBackground).not.toBe(literal.opts.decorations.matchBackground);
  expect('a.b axb za.b a.b'.match(new RegExp(word.pattern, 'g'))).toEqual(['a.b', 'a.b']);
  expect(searchQuery('a.b', { findRegex: true }).pattern).toBe('a.b');
});
