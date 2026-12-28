import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, findAsset } from '@/src/store';
import taskMethods from '@/src/components/sftp/transfer/taskMethods';
import transferMethods from '@/src/components/sftp/transfer/transferMethods';
import dragDropMethods from '@/src/components/sftp/transfer/dragDropMethods';

vi.mock('@/src/store', () => ({
  api: {
    sftpLocalExists: vi.fn(), sftpStat: vi.fn(), sftpDownload: vi.fn(), sftpUpload: vi.fn(),
    sftpCancelBatch: vi.fn(), sftpCancel: vi.fn(), sftpClipboardFiles: vi.fn(),
    sftpTasks: vi.fn(), sftpPauseBatch: vi.fn(),
    sftpList: vi.fn(), sftpLocalList: vi.fn(), sftpMkdirp: vi.fn(), sftpLocalMkdir: vi.fn(),
  },
  unwrap: (value) => value,
  connectionErrorMessage: (error) => error.message,
  findAsset: vi.fn(),
}));

let session;
let view;

it('Windows 文件 URI 保留共享主机、解码文件名，并跳过损坏的条目', () => {
  const original = api.platform;
  api.platform = 'win32';
  try {
    const uri = 'file:///bad%ZZ\r\nfile://server/share/a%20b.txt\r\nfile:///C:/dir/b.txt';
    const dataTransfer = { getData: (type) => type === 'text/uri-list' ? uri : '' };
    const files = dragDropMethods.collectExternalPaths.call({}, { dataTransfer });
    expect(files.map((f) => f.path)).toEqual(['\\\\server\\share\\a b.txt', 'C:\\dir\\b.txt']);
  } finally {
    api.platform = original;
  }
});

it('POSIX 文件 URI 保留冒号目录、换行和末尾空格', () => {
  const original = api.platform;
  api.platform = 'linux';
  try {
    const dataTransfer = { getData: (type) => type === 'text/uri-list' ? 'file:///C:/report%0A2026%20' : '/C:/report' };
    const files = dragDropMethods.collectExternalPaths.call({}, { dataTransfer });
    expect(files.map((f) => f.path)).toEqual(['/C:/report\n2026 ']);
  } finally {
    api.platform = original;
  }
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  session = {
    connId: 'fixture', alive: true, tasks: [], pendingAdd: [], pendingTransfers: new Set(), progressBuffer: new Map(),
    folderStates: new Map(), recalcPending: new Set(),
    rowByKey: new Map(), rowByXferId: new Map(), standaloneById: new Map(),
    activeStandalonePaths: new Map(), standaloneReplies: new Set(), pendingDone: new Set(),
  };
  view = { ...taskMethods, ...transferMethods, ...dragDropMethods, $message: { error: vi.fn(), warning: vi.fn() } };
});

afterEach(() => vi.useRealTimers());

it('创建子目录不会挡住当前目录文件，子目录可同时扫描', async () => {
  const root = { taskId: 'root', isFolder: true, sourcePath: 'C:/source', targetPath: '/target', children: [] };
  view.registerFolderRoot(session, root);
  view.sftpOverwritePolicy = () => 'replace';
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  api.sftpMkdirp.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  api.sftpLocalList.mockResolvedValue({ items: [] }).mockResolvedValueOnce({ items: [
    { name: 'a', isDir: true }, { name: 'b', isDir: true }, { name: 'file', size: 1 },
  ] });
  api.sftpUpload.mockResolvedValue({});
  const scanning = view.scanFolder(session, root, 'upload');
  await vi.advanceTimersByTimeAsync(0);
  expect(api.sftpMkdirp).toHaveBeenCalledTimes(2);
  expect(api.sftpUpload).toHaveBeenCalledOnce();
  expect(api.sftpLocalList).toHaveBeenCalledWith('C:/source', 'scan');
  first.resolve({ ok: true });
  second.resolve({ ok: true });
  await scanning;
});

it('大目录跳过上万个同名文件时保留兄弟下标并正确清除任务索引', () => {
  const root = { taskId: 'root', isFolder: true, children: [] };
  view.registerFolderRoot(session, root);
  const entries = Array.from({ length: 12001 }, (_, i) => ({ name: `test-${i}`, size: 1 }));
  const rows = view.addDiscoveredChildren(session, root, root, entries, 'upload', ({ name }) => ({
    sourcePath: `/src/${name}`, targetPath: `/dst/${name}`, size: 1,
  }));
  const last = rows.at(-1);
  const lookup = vi.spyOn(rows, 'indexOf');
  for (let i = 0; i < entries.length - 1; i++) view.dropChildRow(session, rows[i]);
  expect(lookup).not.toHaveBeenCalled();
  expect(root.children.filter(Boolean)).toEqual([last]);
  expect(session.rowByKey.size).toBe(1);
  view.forgetFolderTree(session, root.taskId);
  expect(session.rowByKey.size).toBe(0);
});

it('批量提交限制已接受但未完成的任务，完成后补充，取消会解除等待', async () => {
  const root = { taskId: 'root', isFolder: true, children: [] };
  view.registerFolderRoot(session, root);
  const state = view.folderState(session, root.taskId);
  view.allowFolderTarget = async () => false;
  api.sftpUpload.mockResolvedValue({});
  const rows = Array.from({ length: 100 }, (_, i) => ({ taskId: String(i), rootId: 'root', status: 'queued', sourcePath: `source/${i}`, targetPath: `target/${i}` }));
  const pending = view.submitFolderBatch(session, root, rows.map((row) => ({ row, run: () => view.submitFolderFile(session, root, state, row, 'upload') })));
  await vi.advanceTimersByTimeAsync(0);
  expect(api.sftpUpload).toHaveBeenCalledTimes(64);
  view.mergeTask(session, { taskId: rows[0].xferId, status: 'done' });
  await vi.advanceTimersByTimeAsync(0);
  expect(api.sftpUpload).toHaveBeenCalledTimes(65);
  view.forgetFolderTree(session, root.taskId);
  await pending;
});

it('进度汇总只重算变动目录及祖先，不遍历其他已扫描分支', async () => {
  const root = { taskId: 'root', isFolder: true, children: [] };
  view.registerFolderRoot(session, root);
  const dirs = view.addDiscoveredChildren(session, root, root, Array.from({ length: 100 }, (_, i) => ({ name: `dir-${i}`, isDir: true })), 'upload', (entry) => ({ sourcePath: `source/${entry.name}`, targetPath: `target/${entry.name}` }));
  for (const dir of dirs) {
    view.addDiscoveredChildren(session, root, dir, [{ name: 'file', size: 10 }], 'upload', () => ({ sourcePath: `${dir.sourcePath}/file`, targetPath: `${dir.targetPath}/file`, size: 10 }));
    view.markDirScanned(session, root.taskId, dir);
  }
  await vi.advanceTimersByTimeAsync(400);
  const recalc = vi.spyOn(view, 'recalcFolder');
  const row = dirs[0].children[0];
  view.bindTransfer(session, row, 'changed');
  view.mergeTask(session, { taskId: 'changed', status: 'running', transferred: 5 });
  await vi.advanceTimersByTimeAsync(400);
  expect(recalc).toHaveBeenCalledTimes(2);
  expect(root.transferred).toBe(5);
  expect(root.size).toBe(1000);
});

it('完成事件只覆盖自身的待处理进度，其他任务仍然合批', async () => {
  const first = { taskId: 'first', status: 'running' };
  const second = { taskId: 'second', status: 'running' };
  const done = { ...first, status: 'done' };
  view.mergeTask = vi.fn();
  view.queueProgress(session, first);
  view.queueProgress(session, second);
  view.queueProgress(session, done);
  expect(view.mergeTask).toHaveBeenCalledExactlyOnceWith(session, done);
  expect([...session.progressBuffer.values()]).toEqual([second]);
  await vi.runAllTimersAsync();
  expect(view.mergeTask).toHaveBeenLastCalledWith(session, second);
  expect(view.mergeTask).toHaveBeenCalledTimes(2);
});

it('暂停尚未提交的子任务不占用提交槽，恢复时只提交该文件', async () => {
  const root = { taskId: 'folder', isFolder: true };
  const state = { root, paused: false, canceled: false };
  const files = Array.from({ length: 17 }, (_, i) => ({
    taskId: String(i), rootId: root.taskId, status: 'queued',
    sourcePath: 'source/' + i, targetPath: 'target/' + i,
  }));
  session.folderStates.set(root.taskId, state);
  view.sessionOf = () => session;
  view.recalcTree = vi.fn();
  view.scheduleRecalc = vi.fn();
  view.allowFolderTarget = vi.fn().mockResolvedValue(false);
  api.sftpUpload.mockResolvedValue({});
  const [first] = files;
  await view.togglePause(first);
  expect(state.paused).toBe(false);
  await view.submitFolderBatch(session, root, files.map((row) => ({
    row, run: () => view.submitFolderFile(session, root, state, row, 'upload'),
  })));
  expect(api.sftpUpload).toHaveBeenCalledTimes(16);
  expect(first.xferId).toBeFalsy();
  await view.togglePause(first);
  expect(api.sftpUpload).toHaveBeenCalledTimes(17);
  expect(api.sftpUpload).toHaveBeenLastCalledWith(expect.objectContaining({ remotePath: first.targetPath }));
});

it('恢复的子任务等待文件夹的在途队列腾出容量', async () => {
  const root = { taskId: 'folder', isFolder: true, children: [] };
  view.registerFolderRoot(session, root);
  view.sessionOf = () => session;
  view.recalcTree = vi.fn();
  view.allowFolderTarget = async () => false;
  api.sftpUpload.mockResolvedValue({});
  const state = view.folderState(session, root.taskId);
  const rows = Array.from({ length: 65 }, (_, i) => ({
    taskId: String(i), rootId: root.taskId, status: i === 0 ? 'paused' : 'queued',
    sourcePath: '/src/' + i, targetPath: '/dst/' + i,
  }));
  await view.submitFolderBatch(session, root, rows.map((row) => ({
    row, run: () => view.submitFolderFile(session, root, state, row, 'upload'),
  })));
  const resuming = view.togglePause(rows[0]);
  await vi.advanceTimersByTimeAsync(0);
  expect(api.sftpUpload).toHaveBeenCalledTimes(64);
  view.mergeTask(session, { taskId: rows[1].xferId, status: 'done' });
  await resuming;
  expect(api.sftpUpload).toHaveBeenCalledTimes(65);
  expect(api.sftpUpload).toHaveBeenLastCalledWith(expect.objectContaining({ remotePath: rows[0].targetPath }));
});

it('取消暂停中的扫描会立即唤醒等待者，无需轮询定时器', async () => {
  const root = { taskId: 'folder', isFolder: true, children: [] };
  view.registerFolderRoot(session, root);
  const state = view.folderState(session, root.taskId);
  state.paused = true;
  const scanning = view.scanFolder(session, root, 'upload');
  expect(vi.getTimerCount()).toBe(0);
  view.forgetFolderTree(session, root.taskId);
  await scanning;
  expect(api.sftpLocalList).not.toHaveBeenCalled();
});

it('断线会取消已入队和仍在批量缓冲区中的任务', async () => {
  view.mergeTask(session, { taskId: 'pending-row', status: 'running' });
  view.queueProgress(session, { taskId: 'pending-progress', status: 'queued' });
  session.connId = null;
  view.markTasksCanceled(session);
  session.connId = 'new';
  api.sftpTasks.mockResolvedValue([]);
  await view.syncTasks(session);
  await vi.advanceTimersByTimeAsync(600);
  expect(session.progressBuffer.size).toBe(0);
  expect(session.tasks).toEqual([]);
  expect([...session.standaloneById.values()].map((row) => row.status)).toEqual(['canceled', 'canceled']);
});

it('目录未就绪时不读取剪贴板或上传到根目录', async () => {
  Object.assign(session, { directoryReady: false, remotePath: '/' });
  view.s = session;
  view.uploadPaths = vi.fn();
  await view.pasteFromClipboard();
  expect(api.sftpClipboardFiles).not.toHaveBeenCalled();
  expect(view.uploadPaths).not.toHaveBeenCalled();
  expect(view.$message.warning).toHaveBeenCalledOnce();
});

it.each(['cancel', 'disconnect'])('文件夹建目录的迟到错误不会覆盖取消或断线 (%s)', async (reason) => {
  const root = { taskId: 'folder', name: 'folder', children: [], status: 'running' };
  view.registerFolderRoot(session, root);
  const pending = Promise.withResolvers();
  const preparing = view.ensureFolderRoot(session, root, pending.promise);
  root.status = 'canceled';
  if (reason === 'cancel') view.forgetFolderTree(session, root.taskId);
  else session.connId = null;
  pending.reject(new Error('late failure'));
  await expect(preparing).resolves.toBe(false);
  expect(root.status).toBe('canceled');
  expect(view.$message.error).not.toHaveBeenCalled();
});

it('扫描期间取消文件夹，延迟重算不会发出完成通知', async () => {
  const pending = Promise.withResolvers();
  api.sftpMkdirp.mockResolvedValueOnce({ ok: true }).mockReturnValueOnce(pending.promise);
  api.sftpLocalList.mockResolvedValueOnce({ items: [{ name: 'nested', isDir: true }] });
  Object.assign(view, { sessionOf: () => session, expandedKeys: [], goRemote: vi.fn(), notifyTaskDone: vi.fn() });
  const transferring = view.transferFolderUpload(session, 'C:\\empty', '/work');
  await vi.advanceTimersByTimeAsync(1);
  expect(api.sftpMkdirp).toHaveBeenCalledTimes(2);
  const [root] = session.tasks;
  await view.removeTask(root);
  pending.resolve({ ok: true });
  await transferring;
  await vi.advanceTimersByTimeAsync(700);
  expect(session.tasks).toEqual([]);
  expect(root.status).not.toBe('done');
  expect(view.notifyTaskDone).not.toHaveBeenCalled();
});

it.each(['navigate', 'switch', 'background', 'stay'])('下载完成后刷新当前共享的本地目录 (%s)', async (action) => {
  Object.assign(session, { pendingDone: new Set() });
  Object.assign(view, { s: session, localPath: 'C:\\old', goLocal: vi.fn() });
  if (action === 'background') view.s = { id: 'other-session' };
  view.refreshAfterDone(session, { direction: 'download', targetPath: 'C:\\old\\file.txt' });
  if (action === 'navigate') view.localPath = 'C:\\new';
  if (action === 'switch') view.s = { id: 'other-session' };
  await vi.advanceTimersByTimeAsync(600);
  if (action === 'navigate') expect(view.goLocal).not.toHaveBeenCalled();
  else expect(view.goLocal).toHaveBeenCalledExactlyOnceWith('C:\\old', true);
});

it.each(['local', 'remote'])('目录读取期间完成传输时，在读取结束后补一次刷新 (%s)', async (side) => {
  Object.assign(session, { pendingDone: new Set(), remotePath: '/work', remoteLoading: true });
  Object.assign(view, { s: session, localPath: 'C:\\work', localLoading: true, goLocal: vi.fn(), goRemote: vi.fn() });
  const task = side === 'local'
    ? { direction: 'download', targetPath: 'C:\\work\\file.txt' }
    : { direction: 'upload', targetPath: '/work/file.txt' };
  view.refreshAfterDone(session, task);
  await vi.advanceTimersByTimeAsync(600);
  expect(view.goLocal).not.toHaveBeenCalled();
  expect(view.goRemote).not.toHaveBeenCalled();

  view.localLoading = false;
  session.remoteLoading = false;
  await vi.advanceTimersByTimeAsync(600);
  if (side === 'local') expect(view.goLocal).toHaveBeenCalledExactlyOnceWith('C:\\work', true);
  else expect(view.goRemote).toHaveBeenCalledExactlyOnceWith(session, '/work', null, true);
  expect(session.refreshTimer).toBeNull();
});

it('上传时保留 POSIX 本地文件名内的反斜杠，并兼容 Windows 路径', async () => {
  view.startUpload = vi.fn();
  const posix = '/home/user/weekly\\report.txt';
  const windows = 'D:\\exports\\report.txt';
  await view.uploadPaths(session, [posix, windows], '/dest');
  expect(view.startUpload.mock.calls).toEqual([
    [session, posix, '/dest/weekly\\report.txt'],
    [session, windows, '/dest/report.txt'],
  ]);
});

it.each([
  ['startDownload', 'sftpDownload', '/remote.txt', 'D:/local.txt'],
  ['startUpload', 'sftpUpload', 'D:/local.txt', '/remote.txt'],
])('合并检查目标期间及任务尚在入表缓冲区时的重复请求 (%s)', async (start, submit, from, to) => {
  const lookup = Promise.withResolvers();
  api.sftpLocalExists.mockReturnValue(lookup.promise);
  api.sftpStat.mockResolvedValue({ exists: false });
  api[submit].mockImplementation(async ({ taskId }) => ({ taskId, status: 'queued' }));
  const scan = vi.spyOn(session.standaloneById, 'values');

  const first = view[start](session, from, to);
  await view[start](session, from, to);
  lookup.resolve({ exists: false });
  await first;
  expect(session.tasks).toHaveLength(0);
  await view[start](session, from, to);
  expect(api[submit]).toHaveBeenCalledOnce();
  expect(scan).not.toHaveBeenCalled();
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

  const [{ taskId }] = api.sftpDownload.mock.calls[0];
  view.mergeTask(session, { taskId, name: 'remote.txt', status: 'error', error: 'permission denied' });
  reply.resolve({ taskId, status: 'running' });
  await submitting;
  await vi.runAllTimersAsync();
  expect(session.tasks).toEqual([expect.objectContaining({ taskId, status: 'error', error: 'permission denied' })]);
  expect(view.$message.error).toHaveBeenCalledOnce();
});

it('完成且已移除的任务不被迟到的提交回包复活，相同路径可以重新传输', async () => {
  const reply = Promise.withResolvers();
  api.sftpLocalExists.mockResolvedValue({ exists: false });
  api.sftpDownload.mockReturnValueOnce(reply.promise)
    .mockImplementation(async ({ taskId }) => ({ taskId, status: 'queued' }));
  view.notifyTaskDone = vi.fn();
  view.refreshAfterDone = vi.fn();
  const submitting = view.startDownload(session, '/file', 'D:/file');
  await Promise.resolve();
  const [{ taskId }] = api.sftpDownload.mock.calls[0];
  const paths = { direction: 'download', sourcePath: '/file', targetPath: 'D:/file' };
  view.mergeTask(session, { taskId, ...paths, status: 'running' });
  expect(session.activeStandalonePaths.size).toBe(1);
  view.mergeTask(session, { taskId, ...paths, status: 'done' });
  await vi.advanceTimersByTimeAsync(350);
  expect(session.standaloneById.has(taskId)).toBe(false);
  reply.resolve({ taskId, status: 'running' });
  await submitting;
  expect(session.standaloneById.has(taskId)).toBe(false);
  expect(session.activeStandalonePaths.size).toBe(0);
  await view.startDownload(session, '/file', 'D:/file');
  expect(api.sftpDownload).toHaveBeenCalledTimes(2);
  expect(session.activeStandalonePaths.size).toBe(1);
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

it.each(['ask', 'skip'])('覆盖探测失败时停止文件和文件夹上传 (%s)', async (policy) => {
  session.assetId = 'asset';
  findAsset.mockReturnValue({ asset: { methods: { sftp: { advanced: { overwrite: policy } } } } });
  api.sftpLocalExists.mockResolvedValue({ exists: true, isDir: false });
  const error = Object.assign(new Error('stat denied'), { code: 'SFTP_STAT' });
  api.sftpStat.mockRejectedValue(error);

  await expect(view.startUpload(session, 'D:/file', '/file')).rejects.toBe(error);
  const row = { sourcePath: 'D:/file', targetPath: '/file', status: 'queued' };
  await view.submitFolderFile(session, { taskId: 'folder' }, {}, row, 'upload');
  expect(row).toMatchObject({ status: 'error', errorCode: 'SFTP_STAT' });
  expect(api.sftpUpload).not.toHaveBeenCalled();
});

it.each([false, true])('粘贴使用发起时的目录，换连接则取消 (%s)', async (reconnect) => {
  const clipboard = Promise.withResolvers();
  api.sftpClipboardFiles.mockReturnValue(clipboard.promise);
  session.remotePath = '/original';
  view.s = session;
  view.uploadPaths = vi.fn();
  const pasting = view.pasteFromClipboard();
  session.remotePath = '/other';
  if (reconnect) session.connId = 'replacement';
  clipboard.resolve(['D:/file']);
  await pasting;
  if (reconnect) expect(view.uploadPaths).not.toHaveBeenCalled();
  else expect(view.uploadPaths).toHaveBeenCalledExactlyOnceWith(session, ['D:/file'], '/original');
});

it.each(['remote', 'local'])('混合拖放中途换连接时停止后续文件夹 (%s)', async (side) => {
  const files = Promise.withResolvers();
  view.uploadPaths = view.downloadPaths = () => files.promise;
  view.transferFolderUpload = vi.fn();
  view.transferFolderDownload = vi.fn();
  const sending = view.runTransfers(session, [{ path: '/file' }, { path: '/folder', isDir: true }], side, '/dest');
  session.connId = 'replacement';
  files.resolve();
  await sending;
  expect(view.transferFolderUpload).not.toHaveBeenCalled();
  expect(view.transferFolderDownload).not.toHaveBeenCalled();
});

it('文件夹在覆盖询问期间暂停，恢复后才提交文件', async () => {
  const allowed = Promise.withResolvers();
  view.allowFolderTarget = () => allowed.promise;
  api.sftpDownload.mockResolvedValue({ taskId: 'download' });
  const row = { sourcePath: '/file', targetPath: 'D:/file' };
  const state = { paused: false };
  const submitting = view.submitFolderFile(session, {}, state, row, 'download');
  state.paused = true;
  allowed.resolve(true);
  await vi.advanceTimersByTimeAsync(300);
  expect(api.sftpDownload).not.toHaveBeenCalled();
  state.paused = false;
  view.wakeFolder(state);
  await submitting;
  expect(api.sftpDownload).toHaveBeenCalledOnce();
});

it('轮询和进度事件都按传输 ID 更新，路径相同的其他任务保留自己的状态', async () => {
  const paths = { sourcePath: '/file', targetPath: 'D:/file' };
  const done = { ...paths, taskId: 'child', xferId: 'first', status: 'done' };
  const rejected = { ...paths, taskId: 'rejected-child', status: 'error' };
  const root = { taskId: 'folder', children: [done, rejected], isFolder: true };
  view.registerFolderRoot(session, root);
  session.rowByKey.set(view.childKey(done), done);
  session.rowByXferId.set('first', done);
  const unrelated = { ...paths, taskId: 'other', status: 'running' };
  view.mergeTask(session, unrelated);
  view.mergeTask(session, { ...paths, taskId: 'first', status: 'running' });
  api.sftpTasks.mockResolvedValue([unrelated]);
  await view.syncTasks(session);
  expect(done).toMatchObject({ status: 'done', xferId: 'first' });
  expect(rejected.status).toBe('error');
  expect(rejected.xferId).toBeUndefined();
  expect(session.standaloneById.get('other')?.status).toBe('running');
});

it('轮询不重叠，旧快照不覆盖进行中的状态，并补齐漏掉的传输终态', async () => {
  const response = Promise.withResolvers();
  api.sftpTasks.mockReturnValueOnce(response.promise);
  view.mergeTask(session, { taskId: 'running', status: 'running', transferred: 50 });
  view.mergeTask(session, { taskId: 'failed', status: 'running' });
  const syncing = view.syncTasks(session);
  await view.syncTasks(session);
  expect(api.sftpTasks).toHaveBeenCalledExactlyOnceWith(session.connId, true);
  response.resolve([
    { taskId: 'running', status: 'running', transferred: 10 },
    { taskId: 'failed', status: 'error', name: 'failed' },
  ]);
  await syncing;
  expect(session.standaloneById.get('running').transferred).toBe(50);
  expect(session.standaloneById.get('failed').status).toBe('error');
  expect(session.taskPollConnId).toBeNull();
});

it('批量暂停回包不会回退已完成子任务', async () => {
  const child = { taskId: 'child', xferId: 'file', status: 'running' };
  const root = { taskId: 'folder', children: [child], isFolder: true, status: 'running' };
  view.registerFolderRoot(session, root);
  view.sessionOf = () => session;
  view.recalcTree = vi.fn();
  view.syncTasks = vi.fn();
  const response = Promise.withResolvers();
  api.sftpPauseBatch.mockReturnValue(response.promise);
  const pausing = view.togglePause(root);
  child.status = 'done';
  response.resolve({ ok: true, changed: 0 });
  await pausing;
  expect(child.status).toBe('done');
});

it('系统文件拖入期间换连接时忽略晚到的文件类型结果', async () => {
  const listing = Promise.withResolvers();
  api.sftpLocalExists.mockReturnValue(listing.promise);
  view.transferFolderUpload = vi.fn();
  view.startUpload = vi.fn();
  const dropping = view.handleExternalDrop(session, [{ path: 'D:/folder', name: 'folder' }], 'remote');
  session.connId = 'replacement';
  listing.resolve({ exists: true, isDir: true });
  await dropping;
  expect(view.transferFolderUpload).not.toHaveBeenCalled();
  expect(view.startUpload).not.toHaveBeenCalled();
});

it('上传和下载文件夹暂停后等待恢复才创建子目录', async () => {
  for (const [direction, list, mkdir] of [
    ['upload', 'sftpLocalList', 'sftpMkdirp'],
    ['download', 'sftpList', 'sftpLocalMkdir'],
  ]) {
    const pending = Promise.withResolvers();
    api[list].mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ items: [] });
    api[mkdir].mockResolvedValue({ ok: true });
    const state = { paused: false };
    view.folderState = () => state;
    view.markDirScanned = vi.fn();
    view.scheduleRecalc = vi.fn();
    view.addDiscoveredChildren = () => [{ name: 'new', sourcePath: '/fixture/new', targetPath: '/target/new' }];

    const scanning = view.scanFolder(session, { taskId: 'root', sourcePath: '/fixture', targetPath: '/target' }, direction);
    state.paused = true;
    pending.resolve({ items: [{ name: 'new', isDir: true }] });
    await vi.advanceTimersByTimeAsync(300);
    expect(api[mkdir]).not.toHaveBeenCalled();
    expect(api[list]).toHaveBeenCalledOnce();
    state.paused = false;
    view.wakeFolder(state);
    await scanning;
    expect(api[mkdir]).toHaveBeenCalledOnce();
    expect(api[list]).toHaveBeenCalledTimes(2);
  }
});

it('目标不存在时跳过策略提交禁止覆盖的下载任务', async () => {
  view.sftpOverwritePolicy = () => 'skip';
  api.sftpLocalExists.mockResolvedValue({ exists: false });
  api.sftpDownload.mockResolvedValue({});
  await view.startDownload(session, '/source', 'D:/target');
  expect(api.sftpDownload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ overwrite: false }));
});
