import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { compileFunction } from 'node:vm';

let tmp;
const pickDataDir = vi.fn();
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') {
    return {
      app: { getPath: () => tmp, isPackaged: false },
      dialog: { showOpenDialog: pickDataDir },
      safeStorage: {
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async (s) => Buffer.from(s),
        decryptStringAsync: async (b) => ({ result: b.toString(), shouldReEncrypt: false }),
      },
    };
  }
  return origLoad.apply(this, arguments);
};
afterAll(() => { Module._load = origLoad; });

const loadModules = async () => ({
  backup: await import('@/electron/store/backup'),
  assetStore: await import('@/electron/store/assetStore'),
});

function zipFunctions() {
  const require = Module.createRequire(import.meta.url);
  const filename = require.resolve('@/electron/store/backup');
  return compileFunction(fs.readFileSync(filename, 'utf8') + '\nreturn { readZip, writeZip };',
    ['require', 'module', '__filename'], { filename })(Module.createRequire(filename), { exports: {} }, filename);
}

it.each(['local offset', 'local signature', 'payload range', 'entry range', 'checksum', 'size', 'compressed data', 'duplicate', 'directory size', 'entry count', 'comment length'])
('ZIP 解包拒绝损坏的 %s 并统一返回格式错误', (broken) => {
  const { readZip, writeZip } = zipFunctions();
  const entry = { name: 'fixture.txt', data: Buffer.from('fixture content') };
  const zip = writeZip(broken === 'duplicate' ? [entry, entry] : [entry]);
  const central = zip.readUInt32LE(zip.length - 6);
  if (broken === 'local offset') zip.writeUInt32LE(0xffffffff, central + 42);
  if (broken === 'local signature') zip.writeUInt32LE(0, 0);
  if (broken === 'payload range') zip.writeUInt32LE(0xffffffff, central + 20);
  if (broken === 'entry range') zip.writeUInt16LE(0xffff, central + 28);
  if (broken === 'checksum') zip.writeUInt32LE(0, central + 16);
  if (broken === 'size') zip.writeUInt32LE(1, central + 24);
  if (broken === 'compressed data') zip[30 + Buffer.byteLength(entry.name)] = 0xff;
  if (broken === 'directory size') zip.writeUInt32LE(0, zip.length - 10);
  if (broken === 'entry count') zip.writeUInt16LE(2, zip.length - 12);
  if (broken === 'comment length') zip.writeUInt16LE(10, zip.length - 2);
  expect(() => readZip(zip)).toThrow(expect.objectContaining({ code: 'BACKUP_BAD_FORMAT' }));
});

it('ZIP 解包保留空文件、UTF-8 名称和完整正文', () => {
  const { readZip, writeZip } = zipFunctions();
  const entries = [{ name: '空文件.txt', data: Buffer.alloc(0) }, { name: 'fixture.txt', data: Buffer.from('fixture') }];
  expect(readZip(writeZip(entries))).toEqual(entries);
});

async function makeStore(AssetStore) {
  const store = new AssetStore();
  await store.init();
  await store.updateSettings({ lang: 'en', zoom: 9999, terminalTheme: { id: 'custom', custom: { background: 'red' } } });
  await store.importCredentials(JSON.stringify([
    { id: 'c1', name: 'db', kind: 'password', user: 'root', pass: 's3cret' },
  ]));
  return store;
}

describe('备份包加解密封装', () => {
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-backup-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('导出写入中断时保留旧备份并删除临时文件，重试后完整替换', async () => {
    const destination = path.join(tmp, 'fixture.ntbak');
    fs.writeFileSync(destination, 'previous backup');
    const require = Module.createRequire(import.meta.url);
    const filename = require.resolve('@/electron/ipc/store');
    const mod = { exports: {} };
    compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })((id) => {
      if (id === 'electron') return {
        app: { getPath: () => tmp, getVersion: () => '1.0.0' },
        BrowserWindow: {},
        dialog: { showSaveDialog: async () => ({ filePath: destination }) },
      };
      if (id === '@/electron/store/backup') return {
        MIN_PASSWORD: 8, MAX_PASSWORD: 128, packBackupInWorker: async () => Buffer.from('new backup'),
      };
      if (id === '@/electron/auth/systemAuth') return { verifySystemAuth: async () => ({ ok: true }) };
      return require(id);
    }, mod);
    const handlers = new Map();
    mod.exports({
      handle: (channel, fn) => handlers.set(channel, fn), isMainWindow: () => true,
      logger: { info: vi.fn(), error: vi.fn() },
      liveState: { win: { isDestroyed: () => false } }, mainWindowHwnd: () => 0,
      store: { dataDir: () => tmp, getSettings: () => ({ lang: 'en' }), L: (_, en) => en },
    });
    const writeFile = fs.promises.writeFile;
    const write = vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (file) => {
      await writeFile(file, 'partial backup');
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    const exporting = () => handlers.get('backup:export')({ isDestroyed: () => false }, {
      password: 'fixture-password', include: ['settings'],
    });
    try {
      await expect(exporting()).rejects.toMatchObject({ code: 'ENOSPC' });
      expect(fs.readFileSync(destination, 'utf8')).toBe('previous backup');
      expect(fs.readdirSync(tmp)).toEqual(['fixture.ntbak']);
      await expect(exporting()).resolves.toMatchObject({ ok: true, path: destination });
      expect(fs.readFileSync(destination, 'utf8')).toBe('new backup');
      expect(fs.readdirSync(tmp)).toEqual(['fixture.ntbak']);
    } finally {
      write.mockRestore();
    }
  });

  it('会话子目录读取失败时拒绝生成缺少记录的备份', async () => {
    const { backup, assetStore } = await loadModules();
    const store = await makeStore(assetStore.AssetStore);
    const sessionDir = path.join(store.dataDir(), 'ai-sessions', 'machine');
    fs.mkdirSync(sessionDir, { recursive: true });
    const readdir = fs.readdirSync;
    const read = vi.spyOn(fs, 'readdirSync').mockImplementation((file, options) => {
      if (file === sessionDir) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
      return readdir(file, options);
    });
    try {
      expect(() => backup.packBackup({ store, include: ['ai'], password: 'fixture-password' }))
        .toThrow(expect.objectContaining({ code: 'EACCES' }));
    } finally {
      read.mockRestore();
    }
  });

  it('导入提交后通知失败仍返回成功并移除暂存文件', async () => {
    const { backup, assetStore } = await loadModules();
    const store = await makeStore(assetStore.AssetStore);
    const name = 'ai-sessions/machine/session.json';
    const finish = vi.fn(() => { throw new Error('notification unavailable'); });
    await expect(backup.restoreBackup({
      store, entries: [{ name, data: Buffer.from('{}') }], beforeAiRestore: () => finish,
    })).resolves.toMatchObject({ aiSessions: 1 });
    expect(finish).toHaveBeenCalledExactlyOnceWith(true);
    expect(fs.readFileSync(path.join(store.dataDir(), name), 'utf8')).toBe('{}');
    expect(fs.readdirSync(store.dataDir()).some((name) => name.startsWith('.restore-'))).toBe(false);
  });

  it('口令正确时往返还原设置、资产、凭证', async () => {
    const { backup, assetStore } = await loadModules();
    const store = await makeStore(assetStore.AssetStore);
    const data = backup.packBackup({
      store,
      include: ['settings', 'assets', 'credentials'],
      password: 'strongpass',
      appVersion: '1.0.0',
    });
    expect(Buffer.isBuffer(data)).toBe(true);

    const { manifest, entries } = backup.unpackBackup({ data, password: 'strongpass' });
    expect(manifest.format).toBe('novoterminal-backup');
    const names = entries.map((e) => e.name);
    expect(names).toContain('settings.json');
    expect(names).toContain('assets.json');
    expect(names).toContain('credentials.json');
    expect(entries.find((e) => e.name === 'credentials.json').data.toString()).toContain('s3cret');
  });

  it('后台备份与已有包格式互通，回传的条目可直接进入还原链路', async () => {
    const { backup, assetStore } = await loadModules();
    const store = await makeStore(assetStore.AssetStore);
    const options = { store, include: ['settings', 'assets'], password: 'fixture-only' };
    const data = await backup.packBackupInWorker(options);
    const fromWorker = backup.unpackBackup({ data, password: options.password });
    const fromMain = await backup.unpackBackupInWorker({ data: backup.packBackup(options), password: options.password });
    expect(fromMain.manifest.categories).toEqual(fromWorker.manifest.categories);
    expect(fromMain.entries.every(({ data: content }) => Buffer.isBuffer(content))).toBe(true);
    expect(fromMain.entries.find(({ name }) => name === 'settings.json').data)
      .toEqual(fromWorker.entries.find(({ name }) => name === 'settings.json').data);
  });

  it.each([true, false])('恢复期间的归档不会覆盖备份，会话只在恢复成功后失效 (%s)', async (success) => {
    const { backup, assetStore } = await loadModules();
    const store = await makeStore(assetStore.AssetStore);
    const require = Module.createRequire(import.meta.url);
    const { AiSessionStore } = require('@/electron/ai/sessions/sessionStore');
    const { AiManager } = require('@/electron/ai/aiManager');
    const sessions = new AiSessionStore({ store });
    const send = vi.fn();
    const manager = new AiManager({ store, sessions, send, ssh: { execTarget: () => null } });
    const ids = { id: 'ais-fixture', assetId: 'a-workspace', protocol: 'workspace' };
    const req = { sessionId: 'ai-workspace', convId: 'ws:ais-fixture', id: ids.id };
    const scope = [ids.assetId, ids.protocol, ids.id];
    sessions.write({ ...ids, title: 'Original', messages: [{ role: 'user', text: 'Original question' }] });
    manager.openSession(req);
    const conv = manager._meta(req.sessionId, req.convId);
    const slot = manager._convSlot(req.sessionId, req.convId);
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    store.restoreData = async () => {
      entered.resolve();
      await resume.promise;
      if (!success) throw new Error('failed settings restore');
    };
    const restored = { ...ids, title: 'Restored', messages: [{ role: 'user', text: 'Restored question' }] };
    const entries = [
      { name: 'settings.json', data: Buffer.from('{}') },
      { name: 'ai-sessions/a-workspace--workspace/ais-fixture.json', data: Buffer.from(JSON.stringify(restored)) },
    ];
    const importing = backup.restoreBackup({
      store, entries, beforeAiRestore: (files) => manager.beginSessionRestore(files),
    });
    const result = success ? expect(importing).resolves.toMatchObject({ aiSessions: 1 })
      : expect(importing).rejects.toThrow('failed settings restore');
    await entered.promise;
    await expect(manager.turn({ ...req, text: 'Question during restore' })).rejects.toMatchObject({ code: 'AI_RESTORE_IN_PROGRESS' });
    expect(() => manager.steer({ ...req, text: 'Steering during restore' })).toThrow(expect.objectContaining({ code: 'AI_RESTORE_IN_PROGRESS' }));
    conv.record.push({ role: 'ai', text: 'Late turn' });
    expect(manager._archive(conv)).toBeNull();
    expect(() => sessions.rename(...scope, 'Blocked rename')).toThrow(expect.objectContaining({ code: 'AI_RESTORE_IN_PROGRESS' }));
    resume.resolve();
    await result;

    if (success) {
      expect(manager.conversations.has(slot)).toBe(false);
      expect(manager._archive(conv)).toBeNull();
      expect(sessions.read(...scope)).toMatchObject(restored);
      expect(send).toHaveBeenCalledWith('ai:event', { type: 'sessions-restored', records: [ids] });
    } else {
      expect(manager.conversations.get(slot)).toBe(conv);
      expect(sessions.read(...scope)).toMatchObject({
        title: 'Original', messages: [{ role: 'user', text: 'Original question' }, { role: 'ai', text: 'Late turn' }],
      });
      expect(send).not.toHaveBeenCalled();
    }
  });

  it('AI 会话备份恢复草稿附件的内容与元数据，跳过未引用的临时附件', async () => {
    const { backup, assetStore } = await loadModules();
    const store = await makeStore(assetStore.AssetStore);
    const from = store.dataDir();
    const id = 'a'.repeat(32);
    const unreferenced = 'b'.repeat(32);
    const sessions = path.join(from, 'ai-sessions', 'workspace--ai');
    const uploads = path.join(from, 'ai-uploads');
    fs.mkdirSync(sessions, { recursive: true });
    fs.mkdirSync(uploads, { recursive: true });
    fs.writeFileSync(path.join(sessions, 'session.json'), JSON.stringify({ id: 'record', draftAttachmentIds: [id] }));
    for (const attachment of [id, unreferenced]) {
      const storedName = attachment + '-draft.txt';
      fs.writeFileSync(path.join(uploads, attachment + '.json'), JSON.stringify({ storedName, draftOwner: 'record' }));
      fs.writeFileSync(path.join(uploads, storedName), 'fixture attachment');
    }
    const password = 'fixture-password';
    const data = backup.packBackup({ store, include: ['ai'], password });
    const { entries } = backup.unpackBackup({ data, password });
    expect(entries.filter(({ name }) => name.startsWith('ai-uploads/')).map(({ name }) => name)).toEqual([
      `ai-uploads/${id}.json`, `ai-uploads/${id}-draft.txt`,
    ]);
    const target = path.join(tmp, 'restore');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'novoterminal.json'), '{}');
    await store.setCustomPath(target);
    await expect(backup.restoreBackup({ store, entries })).resolves.toMatchObject({ aiSessions: 1 });
    expect(fs.readFileSync(path.join(target, 'ai-uploads', id + '-draft.txt'), 'utf8')).toBe('fixture attachment');
    expect(JSON.parse(fs.readFileSync(path.join(target, 'ai-uploads', id + '.json'), 'utf8')).draftOwner).toBe('record');
    expect(JSON.parse(fs.readFileSync(path.join(target, 'ai-sessions', 'workspace--ai', 'session.json'), 'utf8')))
      .toMatchObject({ draftAttachmentIds: [id] });
  });

  it('会话附件元数据存在但文件丢失时拒绝导出不完整的备份', async () => {
    const { backup, assetStore } = await loadModules();
    const store = await makeStore(assetStore.AssetStore);
    const id = 'a'.repeat(32);
    const sessions = path.join(store.dataDir(), 'ai-sessions', 'workspace--ai');
    const uploads = path.join(store.dataDir(), 'ai-uploads');
    fs.mkdirSync(sessions, { recursive: true });
    fs.mkdirSync(uploads, { recursive: true });
    fs.writeFileSync(path.join(sessions, 'session.json'), JSON.stringify({ draftAttachmentIds: [id] }));
    fs.writeFileSync(path.join(uploads, id + '.json'), JSON.stringify({ storedName: id + '-fixture.txt' }));
    expect(() => backup.packBackup({ store, include: ['ai'], password: 'fixture-only' }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_ATTACHMENT_MISSING' }));
  });

  it('排队还原期间切库时拒绝导入，两个库都不会收到备份内容', async () => {
    const { backup, assetStore } = await loadModules();
    const store = await makeStore(assetStore.AssetStore);
    const original = store.dataDir();
    const target = path.join(tmp, 'other-library');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'novoterminal.json'), JSON.stringify({ settings: { lang: 'zh' } }));
    const queued = Promise.withResolvers();
    const writing = store.runWrite(() => queued.promise);
    const switched = store.setCustomPath(target);
    const importing = backup.restoreBackup({ store, entries: [
      { name: 'settings.json', data: Buffer.from('{"lang":"en"}') },
      { name: 'ai-sessions/machine/session.json', data: Buffer.from('{}') },
    ] });
    const rejected = expect(importing).rejects.toMatchObject({ code: 'BACKUP_LIBRARY_CHANGED' });
    queued.resolve();
    await Promise.all([writing, switched, rejected]);
    expect(store.getSettings().lang).toBe('zh');
    for (const dir of [original, target]) {
      expect(fs.existsSync(path.join(dir, 'ai-sessions', 'machine', 'session.json'))).toBe(false);
    }
  });

  it('先执行的还原写完设置和会话后，才允许下一次切换库', async () => {
    const { backup, assetStore } = await loadModules();
    const store = await makeStore(assetStore.AssetStore);
    const original = store.dataDir();
    const target = path.join(tmp, 'other-library');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'novoterminal.json'), JSON.stringify({ settings: { lang: 'zh' } }));
    const importing = backup.restoreBackup({ store, entries: [
      { name: 'settings.json', data: Buffer.from('{"lang":"zh","zoom":125}') },
      { name: 'ai-sessions/machine/session.json', data: Buffer.from('{}') },
    ] });
    const switched = store.setCustomPath(target);
    await Promise.all([importing, switched]);
    expect(store.getSettings().zoom).toBe(100);
    expect(fs.existsSync(path.join(original, 'ai-sessions', 'machine', 'session.json'))).toBe(true);
    expect(fs.existsSync(path.join(target, 'ai-sessions'))).toBe(false);
    await store.setCustomPath(original);
    expect(store.getSettings().zoom).toBe(125);
  });

  it('备份导入和切换已有库都同步运行态，单独导入资产时不修改系统登录项', async () => {
    const load = Module._load;
    const applyProxy = vi.fn(async () => {});
    Module._load = function (request) {
      if (request === '@/electron/auth/systemAuth') return { verifySystemAuth: async () => ({ ok: true }) };
      if (request === '@/electron/proxy') return { applyProxy };
      return load.apply(this, arguments);
    };
    let registerStoreIpc;
    try {
      registerStoreIpc = Module.createRequire(import.meta.url)('@/electron/ipc/store');
    } finally {
      Module._load = load;
    }

    const { backup, assetStore } = await loadModules();
    const store = await makeStore(assetStore.AssetStore);
    const password = 'strongpass';
    const pack = (include) => backup.packBackup({ store, include, password, appVersion: '1.0.0' });
    await store.updateSettings({ autoLaunch: false });
    const disabledBackup = pack(['settings']);
    await store.updateSettings({ autoLaunch: true });
    const enabledBackup = pack(['settings']);
    const assets = pack(['assets']);

    const handlers = new Map();
    const applyAutoLaunch = vi.fn();
    const applyZoom = vi.fn();
    const setTotalBytes = vi.fn();
    const rebuildTrayMenu = vi.fn();
    const publishTheme = vi.fn();
    const send = vi.fn();
    const sendToPanel = vi.fn();
    const target = path.join(tmp, 'other-library');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'novoterminal.json'), JSON.stringify({
      settings: { zoom: 140, autoLaunch: false, logTotalMb: 40, network: { proxyMode: 'none' } },
    }));
    registerStoreIpc({
      handle: (name, handler) => handlers.set(name, handler),
      store,
      logger: { info() {}, warn() {} },
      isMainWindow: () => true,
      mainWindowHwnd: () => 0,
      logStore: { setTotalBytes },
      clampedLogTotalMb: (value) => value,
      MB: 1024 * 1024,
      applyZoom,
      applyAutoLaunch,
      rebuildTrayMenu,
      publishTheme,
      send,
      sendToPanel,
      unwrap: (value) => value,
      liveState: { win: {} },
      switchDataPath: async (dir) => {
        await store.setCustomPath(dir);
        return { switchedLibrary: true };
      },
    });

    const originalUpdate = store.updateAsset;
    const pending = Promise.withResolvers();
    store.updateAsset = vi.fn(() => pending.promise);
    const saving = handlers.get('store:update-asset')({}, 'fixture', { methods: { sftp: { advanced: { overwrite: 'skip' } } } });
    expect(sendToPanel).not.toHaveBeenCalled();
    pending.resolve({ updated: true });
    await expect(saving).resolves.toEqual({ updated: true });
    expect(sendToPanel).toHaveBeenCalledExactlyOnceWith('store:changed', { reason: 'asset' });
    store.updateAsset = originalUpdate;

    const importBackup = (data) => handlers.get('backup:import')({ isDestroyed: () => false }, { data, password });
    await expect(importBackup(disabledBackup)).resolves.toMatchObject({ ok: true, summary: { settings: true } });
    expect(store.getSettings().autoLaunch).toBe(false);
    expect(applyAutoLaunch).toHaveBeenNthCalledWith(1, false);
    await expect(importBackup(enabledBackup)).resolves.toMatchObject({ ok: true, summary: { settings: true } });
    expect(store.getSettings().autoLaunch).toBe(true);
    expect(applyAutoLaunch).toHaveBeenNthCalledWith(2, true);
    await expect(importBackup(assets)).resolves.toMatchObject({ ok: true, summary: { settings: false } });
    expect(applyAutoLaunch).toHaveBeenCalledTimes(2);

    pickDataDir.mockResolvedValueOnce({ canceled: false, filePaths: [target] });
    await expect(handlers.get('app:browse-data-path')({})).resolves.toEqual({ switchedLibrary: true });
    expect(store.getSettings().zoom).toBe(140);
    expect(applyZoom).toHaveBeenCalledTimes(4);
    expect(setTotalBytes).toHaveBeenLastCalledWith(40 * 1024 * 1024);
    expect(applyAutoLaunch).toHaveBeenNthCalledWith(3, false);
    expect(applyProxy).toHaveBeenLastCalledWith({ proxyMode: 'none' }, expect.any(Object));
    expect(rebuildTrayMenu).toHaveBeenCalledTimes(4);
    expect(publishTheme).toHaveBeenCalledTimes(4);
    expect(send).toHaveBeenLastCalledWith('store:changed', { reason: 'library-switch' });
  });

  it('错误口令与被篡改的字节流都被拒绝', async () => {
    const { backup, assetStore } = await loadModules();
    const store = await makeStore(assetStore.AssetStore);
    const data = backup.packBackup({
      store, include: ['settings'], password: 'strongpass', appVersion: '1.0.0',
    });

    expect(() => backup.unpackBackup({ data, password: 'wrongpass' })).toThrow(/wrong password or corrupted/);
    const tampered = Buffer.from(data);
    tampered[tampered.length - 1] ^= 0xff;
    expect(() => backup.unpackBackup({ data: tampered, password: 'strongpass' })).toThrow(/wrong password or corrupted/);
  });

  it('还原外部包时设置按设置页边界清洗，不把脏值写进库', async () => {
    const { backup, assetStore } = await loadModules();
    const store = await makeStore(assetStore.AssetStore);
    const data = backup.packBackup({
      store, include: ['settings'], password: 'strongpass', appVersion: '1.0.0',
    });
    const { entries } = backup.unpackBackup({ data, password: 'strongpass' });
    const settingsEntry = entries.find((e) => e.name === 'settings.json');
    settingsEntry.data = Buffer.from(JSON.stringify({
      zoom: 9999,
      lang: 'fr',
      terminalTheme: { id: 'custom', custom: { background: 'red' } },
      uiOpacity: 5,
      injected: 'yes',
    }));

    await backup.restoreBackup({ store, entries });
    const settings = store.getSettings();
    expect(settings.zoom).toBe(200);
    expect(settings.lang).toBe('zh');
    expect(settings.uiOpacity).toBe(1);
    expect(settings.terminalTheme.custom.background).toBe('#000000');
    expect(settings).not.toHaveProperty('injected');
  });

  it.each([null, true, 42, 'settings', []])('拒绝非对象的备份设置 %j', async (value) => {
    const { backup, assetStore } = await loadModules();
    const store = await makeStore(assetStore.AssetStore);
    const before = store.getSettings();
    const entries = [{ name: 'settings.json', data: Buffer.from(JSON.stringify(value)) }];

    await expect(async () => backup.restoreBackup({ store, entries }))
      .rejects.toMatchObject({ code: 'BACKUP_BAD_FORMAT' });
    expect(store.getSettings()).toEqual(before);
  });

  it('还原拒绝把会话文件写到目录之外', async () => {
    const { backup, assetStore } = await loadModules();
    const store = new assetStore.AssetStore();
    await store.init();
    const outside = path.join(tmp, 'outside.txt');
    await backup.restoreBackup({
      store,
      entries: [{ name: 'ai-sessions/../../outside.txt', data: Buffer.from('pwned') }],
    });
    expect(fs.existsSync(outside)).toBe(false);
    expect(fs.existsSync(path.join(tmp, 'outside.txt'))).toBe(false);
  });

  it('恢复写入失败时回滚已经替换的 AI 文件，并保留原数据', async () => {
    const { backup, assetStore } = await loadModules();
    const store = await makeStore(assetStore.AssetStore);
    const dir = path.join(store.dataDir(), 'ai-sessions', 'a-test--ssh');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'old.json');
    fs.writeFileSync(target, 'old');
    const id = 'c'.repeat(32);
    const uploads = path.join(store.dataDir(), 'ai-uploads');
    fs.mkdirSync(uploads);
    fs.writeFileSync(path.join(uploads, id + '.bin'), 'original attachment');
    const originalPersist = store.persist;
    store.persist = async () => { throw Object.assign(new Error('simulated write failure'), { code: 'EIO' }); };

    await expect(backup.restoreBackup({ store, entries: [
      { name: 'settings.json', data: Buffer.from('{"lang":"zh"}') },
      { name: 'ai-sessions/a-test--ssh/old.json', data: Buffer.from('new') },
      { name: 'ai-sessions/a-test--ssh/new.json', data: Buffer.from('new') },
      { name: `ai-uploads/${id}.json`, data: Buffer.from('{}') },
      { name: `ai-uploads/${id}.bin`, data: Buffer.from('new attachment') },
    ] })).rejects.toThrow('simulated write failure');

    store.persist = originalPersist;
    expect(fs.readFileSync(target, 'utf8')).toBe('old');
    expect(fs.existsSync(path.join(dir, 'new.json'))).toBe(false);
    expect(fs.existsSync(path.join(uploads, id + '.json'))).toBe(false);
    expect(fs.readFileSync(path.join(uploads, id + '.bin'), 'utf8')).toBe('original attachment');
    expect(store.getSettings().lang).toBe('en');
    const fresh = new assetStore.AssetStore();
    await fresh.init();
    expect(fresh.getSettings().lang).toBe('en');
  });

  it('AI 文件无法暂存时保留备份导入前的设置', async () => {
    const { backup, assetStore } = await loadModules();
    const store = await makeStore(assetStore.AssetStore);
    fs.writeFileSync(path.join(store.dataDir(), 'ai-sessions'), 'file instead of directory');
    await expect(backup.restoreBackup({ store, entries: [
      { name: 'settings.json', data: Buffer.from('{"lang":"zh"}') },
      { name: 'ai-sessions/a-test--ssh/one.json', data: Buffer.from('{}') },
    ] })).rejects.toThrow();
    const fresh = new assetStore.AssetStore();
    await fresh.init();
    expect(fresh.getSettings().lang).toBe('en');
  });
});
