import { beforeEach, expect, it, vi } from 'vitest';
import { api } from '@/src/store';
import SftpPage from '@/src/components/views/SftpPage.vue';

vi.mock('@/src/store', () => ({
  api: {
    sftpLocalUnlink: vi.fn(), sftpUnlink: vi.fn(), sftpPickLocalDir: vi.fn(),
    sftpList: vi.fn(), sftpOpen: vi.fn(), sftpLocalList: vi.fn(), sftpChmod: vi.fn(),
  },
  unwrap: (value) => value,
  connectionErrorMessage: (error) => error.message,
  refresh: vi.fn(),
  findAsset: vi.fn(),
}));

const selected = [{ name: 'first.txt' }, { name: 'second.txt' }];
let view;
let session;

beforeEach(() => {
  vi.resetAllMocks();
  session = { alive: true, connId: 'old-connection', remotePath: '/old', remoteSort: { key: 'name', dir: 'asc' } };
  view = {
    ...SftpPage.methods,
    ctx: { side: 'local', item: selected[0] },
    localPath: 'D:\\old',
    closeCtx: vi.fn(), needRemote: () => session, selItems: () => selected,
    $confirm: async () => {}, $message: { success: vi.fn(), error: vi.fn() },
    goLocal: vi.fn(), syncTasks: vi.fn(), downloadPaths: vi.fn(),
  };
});

it('批量删除期间切换本地目录，剩余文件仍按原目录删除', async () => {
  const entered = Promise.withResolvers();
  const pending = Promise.withResolvers();
  api.sftpLocalUnlink.mockImplementationOnce(() => {
    entered.resolve();
    return pending.promise;
  }).mockResolvedValue({ ok: true });
  const removing = view.runCtx({ act: 'delete' });
  await entered.promise;
  view.localPath = 'D:\\new';
  pending.resolve({ ok: true });
  await removing;
  expect(api.sftpLocalUnlink.mock.calls.map(([target]) => target)).toEqual([
    'D:\\old\\first.txt', 'D:\\old\\second.txt',
  ]);
  expect(view.goLocal).not.toHaveBeenCalled();
});

it('远端批量删除使用开始操作时的连接和目录', async () => {
  view.ctx.side = 'remote';
  const entered = Promise.withResolvers();
  const pending = Promise.withResolvers();
  api.sftpUnlink.mockImplementationOnce(() => {
    entered.resolve();
    return pending.promise;
  }).mockResolvedValue({ ok: true });
  const removing = view.runCtx({ act: 'delete' });
  await entered.promise;
  session.connId = 'new-connection';
  session.remotePath = '/new';
  pending.resolve({ ok: true });
  await removing;
  expect(api.sftpUnlink.mock.calls.map(([connId, target]) => [connId, target])).toEqual([
    ['old-connection', '/old/first.txt'], ['old-connection', '/old/second.txt'],
  ]);
  expect(api.sftpList).not.toHaveBeenCalled();
});

it('删除远端名称以反斜杠结尾的文件时保留原名', async () => {
  const item = { name: 'report\\', isDir: false };
  view.ctx = { side: 'remote', item };
  view.selItems = () => [item];
  view.goRemote = vi.fn();
  api.sftpUnlink.mockResolvedValue({ ok: true });

  await view.runCtx({ act: 'delete' });

  expect(api.sftpUnlink).toHaveBeenCalledExactlyOnceWith(session.connId, '/old/report\\', false);
});

it('取消下载目录选择时不提交传输', async () => {
  view.ctx.side = 'remote';
  api.sftpPickLocalDir.mockResolvedValue(null);
  await view.runCtx({ act: 'download-to' });
  expect(api.sftpPickLocalDir).toHaveBeenCalledOnce();
  expect(view.downloadPaths).not.toHaveBeenCalled();
});

it('选择下载目标期间，仍从启动操作时的远端目录下载已选文件', async () => {
  view.ctx.side = 'remote';
  const picker = Promise.withResolvers();
  api.sftpPickLocalDir.mockReturnValue(picker.promise);
  const downloading = view.runCtx({ act: 'download-to' });
  session.remotePath = '/new';
  picker.resolve('D:\\destination');
  await downloading;
  expect(view.downloadPaths).toHaveBeenCalledExactlyOnceWith(
    session, ['/old/first.txt', '/old/second.txt'], 'D:\\destination',
  );
});

it.each(['success', 'error'])('重连后忽略旧连接的目录结果 (%s)', async (outcome) => {
  const oldList = Promise.withResolvers();
  const newList = Promise.withResolvers();
  api.sftpList.mockReturnValueOnce(oldList.promise).mockReturnValueOnce(newList.promise);
  api.sftpOpen.mockResolvedValue({ connId: 'new-connection', home: '/new' });
  const stale = view.goRemote(session, '/old');
  session.connId = null;
  const reconnecting = view.bootSession(session);
  await Promise.resolve();
  expect(api.sftpList).toHaveBeenNthCalledWith(2, 'new-connection', '/new');
  expect(session.remoteItems).toEqual([]);
  if (outcome === 'success') oldList.resolve({ path: '/old', items: [{ name: 'old.txt' }] });
  else oldList.reject(new Error('old connection closed'));
  await stale;
  expect(session.remoteLoading).toBe(true);
  expect(view.$message.error).not.toHaveBeenCalled();
  newList.resolve({ path: '/new', items: [{ name: 'new.txt' }] });
  await reconnecting;
  expect(session.remoteLoading).toBe(false);
  expect(session.remotePath).toBe('/new');
  expect(session.remoteItems.map((item) => item.name)).toEqual(['..', 'new.txt']);
});

it('失效盘符不会让文件面板离开此电脑模式', async () => {
  view.localComputer = true;
  view.localPath = '/';
  view.localHome = 'C:/home';
  api.sftpLocalList.mockRejectedValue(new Error('not available'));
  await SftpPage.methods.goLocal.call(view, 'X:/');
  expect(view.localComputer).toBe(true);
  expect(view.localDropDir()).toBe('C:/home');
});

it('权限对话框预填并提交特殊权限位', async () => {
  const item = { name: 'shared', mode: 0o42775, isDir: true };
  view.ctx = { side: 'remote', item };
  view.selItems = () => [item];
  view.$prompt = vi.fn(async (_message, _title, options) => ({ value: options.inputValue }));
  view.goRemote = vi.fn();
  api.sftpChmod.mockResolvedValue({ ok: true });
  await view.runCtx({ act: 'chmod' });
  expect(api.sftpChmod).toHaveBeenCalledExactlyOnceWith(session.connId, '/old/shared', '2775');
});
