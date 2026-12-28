import { beforeEach, expect, it, vi } from 'vitest';
import { api } from '@/src/store';
import SftpPage from '@/src/components/views/SftpPage.vue';

vi.mock('@/src/store', () => ({
  api: {
    platform: 'win32',
    sftpLocalUnlink: vi.fn(), sftpUnlink: vi.fn(), sftpPickLocalDir: vi.fn(),
    sftpList: vi.fn(), sftpOpen: vi.fn(), sftpClose: vi.fn(), sftpLocalList: vi.fn(), sftpChmod: vi.fn(), sftpDrives: vi.fn(),
    sftpSessionsReady: vi.fn(), sftpClipboardFiles: vi.fn(),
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
    ctx: { side: 'local', item: selected[0], targets: selected },
    localPath: 'D:\\old',
    closeCtx: vi.fn(), needRemote: () => session, selItems: () => selected,
    $confirm: async () => {}, $message: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
    goLocal: vi.fn(), syncTasks: vi.fn(), downloadPaths: vi.fn(),
  };
});

it.each([false, true])('盘符列表在页面销毁后不再回写或提示错误（失败 %s）', async (failed) => {
  const response = Promise.withResolvers();
  api.sftpDrives.mockReturnValue(response.promise);
  view.localItems = [{ name: 'original' }];
  view.localSort = { key: 'name', dir: 'asc' };
  const pending = view.loadDrives();
  view._destroyed = true;
  if (failed) response.reject(new Error('fixture error'));
  else response.resolve([{ name: 'C:', path: 'C:/', isDrive: true }]);
  await pending;
  expect(view.localItems).toEqual([{ name: 'original' }]);
  expect(view.$message.error).not.toHaveBeenCalled();
});

it('打开文件面板时只读取一次本地主目录并保留显示字段', async () => {
  const home = 'C:/fixture';
  const file = { name: 'mock.txt', sizeText: '11 B' };
  Object.assign(view, {
    goLocal: SftpPage.methods.goLocal,
    localSort: { key: 'name', dir: 'asc' },
    localPath: '',
    localHome: '',
  });
  api.sftpLocalList.mockResolvedValue({ path: home, home, items: [file] });
  await view.bootLocal();
  expect(api.sftpLocalList).toHaveBeenCalledExactlyOnceWith(undefined, true);
  expect(view.localPathInput).toBe(home);
  expect(view.localItems.at(-1)).toEqual(file);
});

it.each(['local', 'remote'])('主动导航可抢先执行，后台刷新晚返回时不覆盖列表 (%s)', async (side) => {
  const stale = Promise.withResolvers();
  const listing = { path: '/new', items: [{ name: 'current' }] };
  if (side === 'local') {
    Object.assign(view, { goLocal: SftpPage.methods.goLocal, localSort: { key: 'name', dir: 'asc' } });
    api.sftpLocalList.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(listing);
  } else {
    api.sftpList.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(listing);
  }
  const background = side === 'local' ? view.goLocal('/old', true) : view.goRemote(session, '/old', null, true);
  await (side === 'local' ? view.goLocal('/new') : view.goRemote(session, '/new'));
  stale.resolve({ path: '/old', items: [{ name: 'stale' }] });
  await background;
  const panel = side === 'local' ? view : session;
  expect(panel[side + 'Path']).toBe('/new');
  expect(panel[side + 'Items'].at(-1).name).toBe('current');
  expect(panel[side + 'Loading']).toBe(false);
});

it.each(['local', 'remote'])('切换目录关闭所属文件菜单，列表解析失败时保留原目录 (%s)', async (side) => {
  Object.assign(view, { goLocal: SftpPage.methods.goLocal, localSort: { key: 'name', dir: 'asc' }, s: session });
  view.ctx.side = side;
  const listing = side === 'local' ? api.sftpLocalList : api.sftpList;
  const navigate = () => side === 'local' ? view.goLocal('/new') : view.goRemote(session, '/new');
  const panel = side === 'local' ? view : session;
  const oldPath = panel[side + 'Path'];
  panel[side + 'PathInput'] = '/new';
  listing.mockResolvedValueOnce({ path: '/new', rows: new TextEncoder().encode('{') });
  await navigate();
  expect(panel[side + 'Path']).toBe(oldPath);
  expect(panel[side + 'PathInput']).toBe(oldPath);
  expect(view.closeCtx).not.toHaveBeenCalled();

  listing.mockResolvedValueOnce({ path: '/new', items: [] });
  await navigate();
  expect(panel[side + 'Path']).toBe('/new');
  expect(view.closeCtx).toHaveBeenCalledOnce();
});

it.each(['local', 'remote'])('输入不存在的目录时地址栏恢复到当前列表的目录 (%s)', async (side) => {
  view.goLocal = SftpPage.methods.goLocal;
  const panel = side === 'local' ? view : session;
  const oldPath = panel[side + 'Path'];
  const items = [{ name: 'current.txt' }];
  panel[side + 'Items'] = items;
  panel[side + 'PathInput'] = '/missing';
  const listing = side === 'local' ? api.sftpLocalList : api.sftpList;
  listing.mockRejectedValueOnce(new Error('Directory does not exist'));

  await (side === 'local' ? view.goLocal('/missing') : view.goRemote(session, '/missing'));

  expect(panel[side + 'PathInput']).toBe(oldPath);
  expect(panel[side + 'Items']).toBe(items);
  expect(panel[side + 'Loading']).toBe(false);
  expect(view.$message.error).toHaveBeenCalledExactlyOnceWith('Directory does not exist');
});

it('保留打开文件菜单时的多选目标，列表刷新后仍按原批次操作', async () => {
  view.localSel = selected.map(({ name }) => name);
  view.$nextTick = vi.fn();
  view.onItemCtx({ clientX: 5, clientY: 10 }, 'local', selected[0]);
  view.selItems = () => [];
  api.sftpLocalUnlink.mockResolvedValue({ ok: true });
  await view.runCtx({ act: 'delete' });
  expect(api.sftpLocalUnlink.mock.calls.map(([target]) => target)).toEqual([
    'D:\\old\\first.txt', 'D:\\old\\second.txt',
  ]);
});

it('剪贴板检查重叠时，粘贴菜单采用最新请求结果', async () => {
  const stale = Promise.withResolvers();
  api.sftpClipboardFiles.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(['C:/current.txt']);
  const paste = { act: 'paste', disabled: true };
  view.ctx = { visible: true, items: [paste] };
  const old = view.refreshClipFiles();
  await view.refreshClipFiles();
  stale.resolve([]);
  await old;
  expect(view.clipHasFiles).toBe(true);
  expect(paste.disabled).toBe(false);
});

it('页签拖动只查询一次节点，按可见页签的中点决定落点', () => {
  const tabs = ['first', 'dragged', 'last'].map((tabId, i) => ({
    dataset: { tabId }, getBoundingClientRect: vi.fn(() => ({ left: i * 100, width: 100 })),
  }));
  const bar = { querySelectorAll: vi.fn(() => tabs) };
  Object.assign(view, { tabDragId: 'dragged', $refs: { tabbar: bar } });
  expect(view.tabDropTargetAt(110)).toBe('last');
  expect(bar.querySelectorAll).toHaveBeenCalledOnce();
  expect(tabs[1].getBoundingClientRect).not.toHaveBeenCalled();
});

it('本地主目录尚未返回时就领取等待打开的远端会话', async () => {
  const local = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const meta = { assetId: 'fixture' };
  vi.stubGlobal('document', { addEventListener: vi.fn() });
  vi.stubGlobal('window', { addEventListener: vi.fn() });
  Object.assign(view, { bootLocal: () => local.promise, addSession: vi.fn(), $nextTick: vi.fn() });
  api.sftpSessionsReady.mockReturnValue(ready.promise);
  try {
    const mounted = SftpPage.mounted.call(view);
    expect(api.sftpSessionsReady).toHaveBeenCalledOnce();
    ready.resolve({ sessions: [meta], localHome: 'C:\\fixture' });
    await mounted;
    expect(view.addSession).toHaveBeenCalledExactlyOnceWith(meta);
    view.localPath = '';
    expect(view.localDropDir()).toBe('C:\\fixture');
  } finally {
    local.resolve();
    clearInterval(view._pollTimer);
    vi.unstubAllGlobals();
  }
});

it('卸载后不打开 IPC 晚返回的 SFTP 会话', async () => {
  const ready = Promise.withResolvers();
  vi.stubGlobal('document', { addEventListener: vi.fn() });
  vi.stubGlobal('window', { addEventListener: vi.fn() });
  Object.assign(view, { bootLocal: vi.fn(), addSession: vi.fn(), $nextTick: vi.fn() });
  api.sftpSessionsReady.mockReturnValue(ready.promise);
  try {
    const mounted = SftpPage.mounted.call(view);
    view._destroyed = true;
    ready.resolve({ sessions: [{ assetId: 'fixture' }] });
    await mounted;
    expect(view.addSession).not.toHaveBeenCalled();
  } finally {
    clearInterval(view._pollTimer);
    vi.unstubAllGlobals();
  }
});

function startDrag() {
  const event = {
    preventDefault() {}, stopPropagation() {},
    dataTransfer: { setData() {}, getData: () => '' },
  };
  Object.assign(view, { s: session, _dropLock: {}, localSel: [], itemsOf: () => [], runTransfers: vi.fn().mockResolvedValue() });
  view.onDragStart(event, 'local', selected[0]);
  return event;
}

it('向上导航使用 SFTP 返回的实际目录', async () => {
  api.sftpList.mockResolvedValueOnce({ path: '/physical', items: [] });
  await view.goRemote(session, '/work/link/..');
  expect(session.remotePath).toBe('/physical');
  api.sftpList.mockResolvedValueOnce({ path: '/', items: [] });
  view.remoteUp(session);
  expect(api.sftpList.mock.calls).toEqual([[session.connId, '/work/link/..', true], [session.connId, '/', true]]);
});

it('POSIX 根目录下的冒号目录按原名导航，Windows 根目录下的盘符沿用盘符格式', async () => {
  session.remotePath = '/';
  api.sftpList.mockResolvedValueOnce({ path: '/d:', items: [] });
  await view.onRemoteDbl(session, { name: 'd:', isDir: true });
  expect(session.remotePath).toBe('/d:');
  expect(api.sftpList).toHaveBeenLastCalledWith(session.connId, '/d:', true);
  session.remotePath = '/';
  session.windowsPaths = true;
  api.sftpList.mockResolvedValueOnce({ path: 'D:', items: [] });
  await view.onRemoteDbl(session, { name: 'D:', isDir: true });
  expect(session.remotePath).toBe('D:');
  expect(api.sftpList).toHaveBeenLastCalledWith(session.connId, 'D:', true);
});

it('首个远端目录读取失败后，可以用右键刷新重试主目录', async () => {
  Object.assign(session, { directoryReady: false, remotePath: '/', remoteHome: '/home/demo' });
  view.s = session;
  view.ctx = { side: 'remote', targets: [] };
  view.needRemote = SftpPage.methods.needRemote;
  api.sftpList.mockResolvedValueOnce({ path: '/home/demo', items: [] });

  await view.runCtx({ act: 'refresh' });

  expect(api.sftpList).toHaveBeenCalledExactlyOnceWith(session.connId, '/home/demo', true);
  expect(session.directoryReady).toBe(true);
  expect(view.$message.warning).not.toHaveBeenCalled();
});

it('页签菜单刷新未就绪的远端面板时读取主目录', async () => {
  Object.assign(session, { id: 'tab', directoryReady: false, remotePath: '/', remoteHome: '/home/demo' });
  view.sessions = [session];
  api.sftpList.mockResolvedValue({ path: '/home/demo', items: [] });

  view.onTabCtxSelect({ act: 'refresh', id: session.id });
  expect(api.sftpList).toHaveBeenCalledExactlyOnceWith(session.connId, '/home/demo', true);
});

it('拖拽悬停直接根据当前行高亮目录，实际落点仍从列表解析', () => {
  const event = startDrag();
  const directory = { name: 'target', isDir: true };
  view.remotePath = '/old';
  view.itemsOf = vi.fn(() => [directory]);
  const attributes = { 'data-name': directory.name, 'data-isdir': '1', 'data-parent': '0' };
  const row = { getAttribute: (key) => attributes[key] };
  event.target = { closest: () => row };

  view.onZoneDragOver(event, 'remote');
  expect(view.dropHi).toBe('r:target');
  expect(view.itemsOf).not.toHaveBeenCalled();
  expect(view.dropRowPath('remote', row)).toBe('/old/target');
  attributes['data-parent'] = '1';
  view.onZoneDragOver(event, 'remote');
  expect(view.dropHi).toBe('');
});

it('目录未就绪时双击和右键上传都不会提交文件', async () => {
  Object.assign(session, { directoryReady: false, remotePath: '/' });
  view.s = session;
  view.needRemote = SftpPage.methods.needRemote;
  view.uploadPaths = vi.fn();
  view.onLocalDbl(selected[0]);
  await view.runCtx({ act: 'upload-file' });
  expect(view.uploadPaths).not.toHaveBeenCalled();
  expect(view.$message.warning).toHaveBeenCalledTimes(2);
  session.directoryReady = true;
  session.remotePath = '/verified';
  view.onLocalDbl(selected[0]);
  expect(view.uploadPaths).toHaveBeenCalledExactlyOnceWith(session, expect.any(Array), '/verified');
});

it.each(['connecting', 'listing', 'failed', 'closed'])('拖放共用连接并等待首个目录，失败或关闭时不上传 (%s)', async (phase) => {
  vi.useFakeTimers();
  try {
    const opened = Promise.withResolvers();
    const listed = Promise.withResolvers();
    api.sftpOpen.mockReturnValue(opened.promise);
    api.sftpList.mockReturnValue(listed.promise);
    api.sftpClose.mockResolvedValue({});
    Object.assign(session, { connId: null, remotePath: '/', assetId: 'demo', id: 'one' });
    const boot = view.bootSession(session);
    if (phase === 'listing') {
      opened.resolve({ connId: 'one', home: '/home/test' });
      await Promise.resolve();
    }
    const event = startDrag();
    const drop = view.onZoneDrop(event, 'remote');
    view.onDragEnd();
    if (phase === 'closed') session.alive = false;
    opened.resolve({ connId: 'one', home: '/home/test' });
    await Promise.resolve();
    expect(view.runTransfers).not.toHaveBeenCalled();
    if (phase === 'failed') listed.reject(new Error('listing failed'));
    else listed.resolve({ path: '/actual', items: [] });
    await Promise.all([boot, drop]);
    expect(api.sftpOpen).toHaveBeenCalledOnce();
    if (phase === 'failed') {
      expect(session).toMatchObject({ status: 'ready', directoryReady: false });
      expect(view.$message.error).toHaveBeenCalledOnce();
    }
    if (phase === 'failed' || phase === 'closed') expect(view.runTransfers).not.toHaveBeenCalled();
    else expect(view.runTransfers).toHaveBeenCalledExactlyOnceWith(session, expect.any(Array), 'remote', '/actual');
    if (phase === 'failed') {
      const retry = startDrag();
      await view.onZoneDrop(retry, 'remote');
      expect(view.runTransfers).not.toHaveBeenCalled();
      api.sftpList.mockResolvedValueOnce({ path: '/recovered', items: [] });
      await view.goRemote(session, '/recovered');
      const next = startDrag();
      await view.onZoneDrop(next, 'remote');
      expect(view.runTransfers).toHaveBeenCalledOnce();
    }
    if (phase === 'closed') expect(api.sftpClose).toHaveBeenCalledExactlyOnceWith('one');
  } finally {
    vi.useRealTimers();
  }
});

it('外部文件拖入等待连接和目录，同一个事件仅处理一次', async () => {
  const opened = Promise.withResolvers();
  api.sftpOpen.mockReturnValue(opened.promise);
  api.sftpList.mockResolvedValue({ path: '/home/target', items: [] });
  Object.assign(session, { connId: null, remotePath: '/', assetId: 'demo' });
  view.s = session;
  view.startUpload = vi.fn();
  const event = {
    preventDefault() {}, stopPropagation() {},
    dataTransfer: { getData: (type) => type === 'text/uri-list' ? 'file:///C:/file.txt' : '' },
  };
  const boot = view.bootSession(session);
  const drop = view.onZoneDrop(event, 'remote');
  await view.runDrop(event, 'remote');
  expect(view.startUpload).not.toHaveBeenCalled();
  opened.resolve({ connId: 'one', home: '/home/test' });
  await Promise.all([boot, drop]);
  expect(view.startUpload).toHaveBeenCalledExactlyOnceWith(session, 'C:\\file.txt', '/home/target/file.txt');
});

it('拖动取消后立即接收外部 URI，不复用旧文件', () => {
  const event = startDrag();
  view.onDragEnd();
  event.dataTransfer.getData = (type) => type === 'text/uri-list' ? 'file:///C:/wanted.txt' : '';
  view.handleExternalDrop = vi.fn();
  view.onZoneDrop(event, 'remote');
  expect(view.handleExternalDrop.mock.calls[0][1].map((item) => item.path)).toEqual(['C:\\wanted.txt']);
  expect(view.runTransfers).not.toHaveBeenCalled();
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
  view.ctx = { side: 'remote', item, targets: [item] };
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
  expect(api.sftpList).toHaveBeenNthCalledWith(2, 'new-connection', '/new', true);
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
  view.ctx = { side: 'remote', item, targets: [item] };
  view.$prompt = vi.fn(async (_message, _title, options) => ({ value: options.inputValue }));
  view.goRemote = vi.fn();
  api.sftpChmod.mockResolvedValue({ ok: true });
  await view.runCtx({ act: 'chmod' });
  expect(api.sftpChmod).toHaveBeenCalledExactlyOnceWith(session.connId, '/old/shared', '2775');
});
