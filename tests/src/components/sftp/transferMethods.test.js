import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '../../../../src/store';
import taskMethods from '../../../../src/components/sftp/taskMethods';
import transferMethods from '../../../../src/components/sftp/transferMethods';

vi.mock('../../../../src/store', () => ({
  api: {
    sftpLocalExists: vi.fn(), sftpStat: vi.fn(), sftpDownload: vi.fn(), sftpUpload: vi.fn(),
    sftpCancelBatch: vi.fn(), sftpCancel: vi.fn(),
  },
  unwrap: (value) => value,
  connectionErrorMessage: (error) => error.message,
  findAsset: vi.fn(),
}));

let session;
let view;

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  session = {
    connId: 'fixture', alive: true, tasks: [], pendingAdd: [], pendingTransfers: new Set(),
    rowByKey: new Map(), rowByXferId: new Map(), standaloneById: new Map(),
  };
  view = { ...taskMethods, ...transferMethods, $message: { error: vi.fn() } };
});

afterEach(() => vi.useRealTimers());

it.each([
  ['startDownload', 'sftpDownload', '/remote.txt', 'D:/local.txt'],
  ['startUpload', 'sftpUpload', 'D:/local.txt', '/remote.txt'],
])('合并检查目标期间及任务尚在入表缓冲区时的重复请求 (%s)', async (start, submit, from, to) => {
  const lookup = Promise.withResolvers();
  api.sftpLocalExists.mockReturnValue(lookup.promise);
  api.sftpStat.mockResolvedValue({ exists: false });
  api[submit].mockResolvedValue({ taskId: 'file-task', status: 'queued' });

  const first = view[start](session, from, to);
  await view[start](session, from, to);
  lookup.resolve({ exists: false });
  await first;
  expect(session.tasks).toHaveLength(0);
  await view[start](session, from, to);
  expect(api[submit]).toHaveBeenCalledOnce();
  await vi.runAllTimersAsync();
  expect(session.tasks).toHaveLength(1);
});

it('入表前失败的任务保留在队列中，晚到的提交回包不会覆盖失败状态', async () => {
  const reply = Promise.withResolvers();
  api.sftpLocalExists.mockResolvedValue({ exists: false });
  api.sftpDownload.mockReturnValue(reply.promise);
  const submitting = view.startDownload(session, '/remote.txt', 'D:/local.txt');
  await Promise.resolve();
  expect(api.sftpDownload).toHaveBeenCalledOnce();

  view.mergeTask(session, { taskId: 'failed', name: 'remote.txt', status: 'error', error: 'permission denied' });
  reply.resolve({ taskId: 'failed', status: 'running' });
  await submitting;
  await vi.runAllTimersAsync();
  expect(session.tasks).toEqual([expect.objectContaining({ taskId: 'failed', status: 'error', error: 'permission denied' })]);
  expect(view.$message.error).toHaveBeenCalledOnce();
});

it.each(['folder', 'file'])('提交回包未到时仍可取消文件夹传输 (%s)', async (selection) => {
  const root = { taskId: 'folder', isFolder: true, children: [] };
  const row = { taskId: 'child', rootId: root.taskId, sourcePath: '/file', targetPath: 'D:/file', status: 'queued' };
  root.children = [row];
  session.folderStates = new Map();
  view.registerFolderRoot(session, root);
  session.rowByKey.set(view.childKey(row), row);
  view.allowFolderTarget = async () => true;
  view.sessionOf = () => session;
  view.collapseFolder = vi.fn();
  view.syncTasks = vi.fn();
  view.refreshListsAfterTaskRemove = vi.fn();
  view.scheduleRecalc = vi.fn();
  api.sftpCancelBatch.mockResolvedValue({ ok: true });
  api.sftpCancel.mockResolvedValue({ ok: true });
  const reply = Promise.withResolvers();
  api.sftpDownload.mockReturnValue(reply.promise);

  const state = view.folderState(session, root.taskId);
  const submitting = view.submitFolderFile(session, root, state, row, 'download');
  await Promise.resolve();
  const [{ taskId }] = api.sftpDownload.mock.calls[0];
  await view.removeTask(selection === 'folder' ? root : row);
  if (selection === 'folder') expect(api.sftpCancelBatch).toHaveBeenCalledExactlyOnceWith([taskId]);
  else expect(api.sftpCancel).toHaveBeenCalledExactlyOnceWith(taskId);
  view.mergeTask(session, { taskId, sourcePath: '/file', targetPath: 'D:/file', status: 'running' });
  reply.resolve({ taskId, status: 'running' });
  await submitting;
  expect(session.standaloneById.size).toBe(0);
  expect(session.rowByXferId.size).toBe(0);
});
