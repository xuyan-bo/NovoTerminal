import { expect, it, vi } from 'vitest';
import { api } from '../../../../src/store';
import TerminalView from '../../../../src/components/views/TerminalView.vue';

vi.mock('../../../../src/store', () => ({
  api: { onSshData: vi.fn(), onSshState: vi.fn(), sshAttach: vi.fn() },
  refresh: async () => {},
  unwrap: (value) => value,
  store: {},
  findAsset: vi.fn(),
  takeSessionHandover: vi.fn(),
  connectionErrorMessage: (error) => error.message,
}));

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
