import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';

let tmp;
let encryptionAvailable = true;
let lastPlaintext = '';
let beforeEncrypt;
const origLoad = Module._load;
// assetStore 是 CJS，内部 require('electron') 不走 vi.mock，直接补一个进程内的假模块
Module._load = function (request) {
  if (request === 'electron') {
    return {
      app: { getPath: () => tmp, isPackaged: false },
      ipcMain: { on() {} },
      safeStorage: {
        isAsyncEncryptionAvailable: async () => encryptionAvailable,
        encryptStringAsync: async (s) => {
          await beforeEncrypt?.(s);
          lastPlaintext = s;
          return Buffer.from(s);
        },
        decryptStringAsync: async (b) => ({ result: b.toString(), shouldReEncrypt: false }),
      },
    };
  }
  return origLoad.apply(this, arguments);
};
afterAll(() => { Module._load = origLoad; });

const loadStore = () => import('@/electron/store/assetStore');

const CIPHER = 'novoterminal1:';

it('最近连接补齐 Telnet 默认端口，并拒绝带端口的未知协议', async () => {
  const { AssetStore } = await loadStore();
  const asset = { id: 'a-fixture', name: 'Fixture', host: 'fixture.invalid' };
  const store = {
    data: { recent: [] }, findAsset: () => ({ asset }),
    persistSoon: vi.fn(), recentCap: () => 50,
  };
  await expect(AssetStore.prototype.pushRecent.call(store, asset, { id: 'telnet' }))
    .resolves.toMatchObject([{ method: 'telnet', port: 23 }]);
  await expect(AssetStore.prototype.pushRecent.call(store, asset, { id: 'unknown', port: 1234 })).resolves.toBeNull();
  expect(store.data.recent).toHaveLength(1);
  expect(store.persistSoon).toHaveBeenCalledOnce();
});

function readStore(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return JSON.parse(raw.startsWith(CIPHER) ? Buffer.from(raw.slice(CIPHER.length), 'base64').toString() : raw);
}

it('迟到的凭证答复不能重新启用已删除的访问方式', async () => {
  const { AssetStore } = await loadStore();
  const previous = { id: 'fixture', host: 'fixture.invalid', methods: { rdp: { port: 3389 } } };
  const current = { ...previous, methods: {} };
  const group = { nodes: [current] };
  const library = {};
  const store = {
    library, findAsset: () => ({ asset: current, group }), L: (zh) => zh,
    replaceData: vi.fn(), data: { groups: [group] },
  };
  const request = AssetStore.prototype.rememberMethodAuth.call(
    store, previous.id, 'rdp', { mode: 'inline', user: 'fixture', pass: 'test-only' },
    { asset: previous, library },
  );
  await expect(request).rejects.toMatchObject({ code: 'AUTH_CANCELED' });
  expect(store.replaceData).not.toHaveBeenCalled();
});

describe('设置写入边界', () => {
  it('外部设置里的脏值按设置页同一套边界收敛', async () => {
    const { cleanSettings } = await import('@/electron/store/settings');
    const out = cleanSettings({
      theme: 'neon',
      lang: 'fr',
      zoom: 9999,
      fontSize: 'huge',
      uiOpacity: 5,
      bgCustom: 'red',
      accentColor: '#ABCDEF',
      accentCustom: 'red',
      terminalTheme: { id: 'custom', custom: { background: 'red', ansi: ['#fff'] } },
      shortcuts: { 'app.settings': ['Mod+S'], constructor: ['x'] },
      ai: { permission: 'god' },
    });
    expect(out).toMatchObject({
      theme: 'system',
      lang: 'zh',
      zoom: 200,
      fontSize: 'normal',
      uiOpacity: 1,
      bgCustom: '',
      accentColor: '#abcdef',
      accentCustom: '',
    });
    expect(out.terminalTheme.custom.background).toBe('#000000');
    expect(out.terminalTheme.custom.ansi).toEqual([]);
    expect(out.shortcuts).toEqual({ 'app.settings': ['Mod+S'] });
    expect(out.ai.permission).toBe('ask');
  });
});

describe('凭证加密落盘', () => {
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-enc-'));
    encryptionAvailable = true;
    lastPlaintext = '';
    beforeEncrypt = null;
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('连续缩放请求在串行写入时逐次累加缩放比例', async () => {
    const { AssetStore } = await loadStore();
    const { clampedZoom } = await import('@/electron/store/settings');
    const store = new AssetStore();
    await store.init();
    const registerAppIpc = Module.createRequire(import.meta.url)('@/electron/ipc/app');
    const handlers = new Map();
    const applyZoom = vi.fn();
    registerAppIpc({ handle: (name, fn) => handlers.set(name, fn), store, applyZoom, clampedZoom });
    const zoom = handlers.get('app:zoom-step');
    const pending = Promise.withResolvers();
    beforeEncrypt = () => pending.promise;
    const sizing = [zoom({}, { delta: 10 }), zoom({}, { delta: 10 })];
    pending.resolve();
    await expect(Promise.all(sizing)).resolves.toEqual([{ zoom: 110 }, { zoom: 120 }]);
    expect(applyZoom).toHaveBeenCalledTimes(2);
    expect(readStore(store.file).settings.zoom).toBe(120);
  });

  it.each(['create', 'update', 'remember'])('凭证先被删除时拒绝保存新的引用 (%s)', async (operation) => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    await store.createGroup({ name: 'fixture group' });
    const gid = store.snapshot().groups.at(-1).id;
    const { asset } = await store.createAsset(gid, { host: 'fixture.invalid', methods: { ssh: {} } });
    await store.createCredential({ name: 'fixture credential', pass: 'fixture' });
    const cid = store.snapshot().credentials[0].id;
    const auth = { mode: 'credential', credentialId: cid };
    const deleting = store.deleteCredential(cid);
    const saving = operation === 'create' ? store.createAsset(gid, { auth })
      : operation === 'update' ? store.updateAsset(asset.id, { methods: { ssh: { auth: { use: 'custom', ...auth } } } })
        : store.rememberMethodAuth(asset.id, 'ssh', auth);
    await expect(saving).rejects.toThrow();
    await deleting;
    expect(readStore(store.file).groups.find((group) => group.id === gid).nodes).toEqual([asset]);
  });

  it('凭证拖放到自身保持顺序', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    for (const name of ['first', 'second', 'third']) await store.createCredential({ name });
    const before = store.snapshot().credentials;
    await store.reorderCredential({ fromId: before[0].id, beforeId: before[0].id });
    expect(store.snapshot().credentials).toEqual(before);
  });

  it('备份恢复按最终资产和凭证校验主凭证与方式级引用', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    const auth = { mode: 'credential', credentialId: 'main' };
    const methods = { ssh: { auth: { ...auth, use: 'custom', credentialId: 'custom' } } };
    const assets = JSON.stringify([{ id: 'g', nodes: [{ id: 'a', auth, methods }] }]);
    const credentials = JSON.stringify([{ id: 'main' }, { id: 'custom' }]);
    const missing = { code: 'BACKUP_MISSING_CREDENTIAL' };
    await expect(store.importGroups(assets)).rejects.toMatchObject(missing);
    await store.restoreData({ assets, credentials });
    const before = fs.readFileSync(store.file);
    for (const id of ['main', 'custom']) {
      await expect(store.importCredentials(JSON.stringify([{ id }]))).rejects.toMatchObject(missing);
      expect(store.snapshot().credentials).toHaveLength(2);
      expect(fs.readFileSync(store.file)).toEqual(before);
    }
    await store.restoreData({ assets: '[]', credentials: '[]' });
    expect(store.snapshot().credentials).toEqual([]);
  });

  it('拒绝同组和跨组的重复资产 ID，保留原库', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    await store.createGroup({ name: 'original' });
    const before = store.snapshot();
    const node = { id: 'dup' };
    for (const groups of [
      [{ id: 'g', nodes: [node, node] }],
      [{ id: 'g', nodes: [node] }, { id: 'h', nodes: [node] }],
    ]) {
      await expect(store.importGroups(JSON.stringify(groups))).rejects.toMatchObject({ code: 'BACKUP_BAD_FORMAT' });
      expect(store.snapshot()).toEqual(before);
    }
  });

  it('同级分组不能重名，跨级、改名与移动同样校验', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    await store.createGroup({ name: 'ops' });
    await expect(store.createGroup({ name: 'ops' })).rejects.toMatchObject({ code: 'GROUP_NAME_DUPLICATE' });
    await expect(store.createGroup({ name: ' OPS ' })).rejects.toMatchObject({ code: 'GROUP_NAME_DUPLICATE' });
    const prod = (await store.createGroup({ name: 'prod' })).groups.find((g) => g.name === 'prod');
    const sub = (await store.createGroup({ name: 'ops', pid: prod.id })).groups.find((g) => g.pid === prod.id);
    expect(sub).toMatchObject({ name: 'ops', pid: prod.id });
    await expect(store.updateGroup(prod.id, { name: 'OPS' })).rejects.toMatchObject({ code: 'GROUP_NAME_DUPLICATE' });
    await expect(store.updateGroup(sub.id, { pid: '' })).rejects.toMatchObject({ code: 'GROUP_NAME_DUPLICATE' });
    await expect(store.reorderGroups({ fromId: sub.id, toGid: '' })).rejects.toMatchObject({ code: 'GROUP_NAME_DUPLICATE' });
    await store.updateGroup(prod.id, { name: 'PROD' });
    await store.updateGroup(sub.id, { name: 'ops2' });
    await store.reorderGroups({ fromId: sub.id, toGid: '' });
    expect(store.getGroups().find((g) => g.id === sub.id).pid).toBe('');
  });

  it('已有库中资产 ID 重复时拒绝批量误删或误改', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    await store.createGroup({ name: 'fixture' });
    const nodes = store.data.groups[0].nodes;
    nodes.push({ id: 'dup', host: 'first' }, { id: 'dup', host: 'second' });
    const error = { code: 'DUPLICATE_ASSET_ID' };
    await expect(store.deleteAsset('dup')).rejects.toMatchObject(error);
    await expect(store.updateAsset('dup', { host: 'third' })).rejects.toMatchObject(error);
    await expect(store.reorderAsset({ assetId: 'dup' })).rejects.toMatchObject(error);
    expect(store.data.groups[0].nodes.map((a) => a.host)).toEqual(['first', 'second']);
  });

  it('手填凭证允许边界长度，超长时拒绝新建、编辑和记住凭证', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    await store.createGroup({ name: 'fixture' });
    const gid = store.getGroups()[0].id;
    const auth = { mode: 'inline', user: 'u'.repeat(256), pass: 'p'.repeat(8192) };
    const error = { code: 'CREDENTIAL_TOO_LONG' };
    await expect(store.createAsset(gid, { auth: { ...auth, user: auth.user + 'u' } })).rejects.toMatchObject(error);
    const { asset } = await store.createAsset(gid, { auth, methods: { ssh: {} } });
    const custom = { ...auth, use: 'custom', pass: auth.pass + 'p' };
    await expect(store.updateAsset(asset.id, { methods: { ssh: { auth: custom } } })).rejects.toMatchObject(error);
    await expect(store.rememberMethodAuth(asset.id, 'ssh', custom)).rejects.toMatchObject(error);
    expect(store.findAsset(asset.id).asset.auth).toEqual(auth);
    expect(store.findAsset(asset.id).asset.methods.ssh.auth).toBeUndefined();
  });

  it('资产删除后忽略晚到的连接记录', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    await store.createGroup({ name: 'fixture' });
    const { asset } = await store.createAsset(store.getGroups()[0].id, { name: 'fixture' });
    await store.pushRecent(asset, { id: 'ssh', port: 22 });
    expect(store.snapshot().recent).toHaveLength(1);
    await store.deleteAsset(asset.id);
    await store.pushRecent(asset, { id: 'ssh', port: 22 });
    expect(store.snapshot().recent).toEqual([]);
    await store.flushPersist();
  });

  it('失败的分组、资产和凭证变更保持内存与磁盘一致，之后重试只保存一份', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    await store.createGroup({ name: 'existing group' });
    const gid = store.getGroups()[0].id;
    const { asset } = await store.createAsset(gid, { name: 'existing asset' });
    await store.createCredential({ name: 'existing credential', kind: 'password', pass: 'fixture' });
    const cid = store.snapshot().credentials[0].id;
    const previous = store.snapshot();

    encryptionAvailable = false;
    await expect(store.createGroup({ name: 'retry group' })).rejects.toMatchObject({ code: 'STORE_ENCRYPT_UNAVAILABLE' });
    await expect(store.updateAsset(asset.id, { name: 'unsaved asset' })).rejects.toThrow();
    await expect(store.updateCredential(cid, { name: 'unsaved credential', kind: 'password', pass: 'fixture' })).rejects.toThrow();
    await expect(store.updateAsset(asset.id, { gid: 'missing', name: 'bad move' })).rejects.toThrow();
    expect(store.snapshot()).toEqual(previous);

    encryptionAvailable = true;
    await store.createGroup({ name: 'retry group' });
    const written = readStore(store.file);
    expect(written.groups.filter((g) => g.name === 'retry group')).toHaveLength(1);
    expect(written.groups.find((g) => g.id === gid).nodes[0].name).toBe('existing asset');
    expect(written.credentials.find((c) => c.id === cid).name).toBe('existing credential');
  });

  it('失败的设置写入不会改变内存，后续正常写入也不会捎带失败设置', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    await store.updateSettings({ lang: 'zh' });
    encryptionAvailable = false;
    await expect(store.updateSettings({ lang: 'en' })).rejects.toThrow();
    expect(store.getSettings().lang).toBe('zh');
    encryptionAvailable = true;
    await store.updateSettings({ zoom: 120 });
    expect(readStore(store.file).settings.lang).toBe('zh');
  });

  it('位置记录无法落盘时仍使用原库，并清理刚创建的副本', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    await store.updateSettings({ lang: 'en' });
    const oldFile = store.file;
    fs.mkdirSync(path.join(store.dataDir(), 'location'));
    const target = path.join(tmp, 'relocated');

    await expect(store.setCustomPath(target)).rejects.toThrow();
    expect(store.file).toBe(oldFile);
    expect(store.getSettings().lang).toBe('en');
    expect(fs.existsSync(path.join(target, 'novoterminal.json'))).toBe(false);
    const fresh = new AssetStore();
    await fresh.init();
    expect(fresh.file).toBe(oldFile);
  });

  it('从备份载入后首次保存保留原有可读备份', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    await store.updateSettings({ lang: 'en' });
    const backup = fs.readFileSync(store.backupFile, 'utf8');
    fs.writeFileSync(store.file, 'unreadable');
    const recovered = new AssetStore();
    await recovered.init();
    await recovered.updateSettings({ lang: 'en' });
    expect(fs.readFileSync(store.backupFile, 'utf8')).toBe(backup);
    expect(readStore(store.file).settings.lang).toBe('en');
  });

  it('口令写入磁盘后只以密文形态存在，解密能还原', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    await store.importCredentials(JSON.stringify([
      { id: 'c1', name: 'prod', kind: 'password', user: 'root', pass: 'SuperSecret-2026' },
    ]));

    const file = path.join(tmp, 'data', 'novoterminal.json');
    const onDisk = fs.readFileSync(file, 'utf8');
    expect(onDisk.startsWith(CIPHER)).toBe(true);
    expect(onDisk).not.toContain('SuperSecret-2026');
    expect(lastPlaintext).toContain('SuperSecret-2026');
    expect(readStore(file).credentials[0].pass).toBe('SuperSecret-2026');
  });

  it('加密不可用时拒绝写入且不破坏已有库', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    await store.importCredentials(JSON.stringify([{ id: 'c1', name: 'first', kind: 'password', pass: 'OLD' }]));
    const file = path.join(tmp, 'data', 'novoterminal.json');
    const before = fs.readFileSync(file, 'utf8');

    encryptionAvailable = false;
    await expect(store.importCredentials(JSON.stringify([
      { id: 'c2', name: 'second', kind: 'password', pass: 'NEW' },
    ]))).rejects.toThrow(/encryption unavailable/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(readStore(file).credentials.map((c) => c.id)).toEqual(['c1']);
    encryptionAvailable = true;
  });

  it('分组、资产和凭证删除落盘失败后，下一次保存仍保留原数据', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    await store.createGroup({ name: 'empty group' });
    await store.createGroup({ name: 'group with asset' });
    const empty = store.getGroups().find((g) => g.name === 'empty group');
    const group = store.getGroups().find((g) => g.name === 'group with asset');
    const { asset } = await store.createAsset(group.id, { name: 'asset', host: 'fixture.invalid' });
    await store.importCredentials(JSON.stringify([{ id: 'fixture-credential', name: 'credential', pass: 'fixture' }]));
    const before = readStore(store.file);

    encryptionAvailable = false;
    await expect(store.deleteGroup(empty.id)).rejects.toThrow(/encryption unavailable/);
    await expect(store.deleteAsset(asset.id)).rejects.toThrow(/encryption unavailable/);
    await expect(store.deleteCredential('fixture-credential')).rejects.toThrow(/encryption unavailable/);
    expect(store.findGroup(empty.id)).toBeTruthy();
    expect(store.findAsset(asset.id)).toBeTruthy();
    expect(store.findCredential('fixture-credential')).toBeTruthy();

    encryptionAvailable = true;
    await store.updateSettings({ zoom: 120 });
    const after = readStore(store.file);
    expect(after.groups).toEqual(before.groups);
    expect(after.credentials).toEqual(before.credentials);
  });

  it('按 Electron 的异步解密返回格式读回加密资产库并验证主库', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    await store.createGroup({ name: 'Existing group' });
    const fresh = new AssetStore();
    await fresh.init();
    expect(fresh.getGroups()).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Existing group' })]));
    await expect(fresh.verifyActiveFile()).resolves.toBe(true);
  });

  it('较慢的保存仍先落盘，后续请求和重新加载都取得较新的设置', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    const entered = Promise.withResolvers();
    const blocked = Promise.withResolvers();
    const writes = [];
    beforeEncrypt = async (json) => {
      const { zoom } = JSON.parse(json).settings;
      writes.push(zoom);
      if (zoom === 110) {
        entered.resolve();
        await blocked.promise;
      }
    };
    const older = store.updateSettings({ zoom: 110 });
    await entered.promise;
    const newer = store.updateSettings({ zoom: 125 });
    await new Promise(setImmediate);
    const startedBeforeRelease = writes.slice();
    blocked.resolve();
    await Promise.all([older, newer]);
    expect(startedBeforeRelease).toEqual([110]);
    expect(writes).toEqual([110, 125]);
    const fresh = new AssetStore();
    await fresh.init();
    expect(fresh.getSettings().zoom).toBe(125);
  });

  it('切库等待旧库写完，旧请求不会将资产写入目标库', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    await store.createGroup({ name: 'Source group' });
    const source = store.file;
    const targetDir = path.join(tmp, 'other');
    const destination = path.join(targetDir, 'novoterminal.json');
    fs.mkdirSync(targetDir);
    fs.writeFileSync(destination, JSON.stringify({ settings: { lang: 'zh' }, groups: [] }));
    const entered = Promise.withResolvers();
    const blocked = Promise.withResolvers();
    beforeEncrypt = async () => {
      entered.resolve();
      await blocked.promise;
    };
    const saving = store.updateSettings({ lang: 'en' });
    await entered.promise;
    const switching = store.setCustomPath(targetDir);
    await new Promise(setImmediate);
    const fileBeforeRelease = store.file;
    blocked.resolve();
    await Promise.all([saving, switching]);
    expect(fileBeforeRelease).toBe(source);
    expect(readStore(source).settings.lang).toBe('en');
    expect(readStore(destination)).toEqual({ settings: { lang: 'zh' }, groups: [] });
    expect(store.getSettings().lang).toBe('zh');
  });

  it('切换到损坏的库时保留原库和位置，发现有效备份后仍可切换', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    await store.createGroup({ name: 'original group' });
    const active = store.file;
    const library = store.library;
    const other = path.join(tmp, 'corrupt');
    fs.mkdirSync(other);
    const target = path.join(other, 'novoterminal.json');
    fs.writeFileSync(target, 'unreadable');
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(store.setCustomPath(other)).rejects.toMatchObject({ code: 'STORE_UNREADABLE' });
      expect(store.file).toBe(active);
      expect(store.library).toBe(library);
      expect(store.getGroups().some((g) => g.name === 'original group')).toBe(true);
      expect(new AssetStore().file).toBe(active);
      expect(fs.readFileSync(target, 'utf8')).toBe('unreadable');

      fs.writeFileSync(target + '.bak', JSON.stringify({ settings: { lang: 'en' } }));
      await store.setCustomPath(other);
      expect(store.file).toBe(target);
      expect(store.library).not.toBe(library);
      expect(store.getSettings().lang).toBe('en');
    } finally {
      quiet.mockRestore();
    }
  });

  it('损坏库留档失败时保留主库和备份，重试留档成功后才写入新库', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    fs.mkdirSync(store.dataDir(), { recursive: true });
    fs.writeFileSync(store.file, 'damaged main');
    fs.writeFileSync(store.backupFile, 'damaged backup');
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    await store.init().finally(() => quiet.mockRestore());
    const copyFile = fs.copyFileSync;
    const copy = vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, flags) => {
      if (from === store.backupFile) throw Object.assign(new Error('archive unavailable'), { code: 'EPERM' });
      return copyFile(from, to, flags);
    });
    try {
      await expect(store.updateSettings({ lang: 'en' })).rejects.toMatchObject({ code: 'STORE_ARCHIVE_FAILED' });
      expect(fs.readFileSync(store.file, 'utf8')).toBe('damaged main');
      expect(fs.readFileSync(store.backupFile, 'utf8')).toBe('damaged backup');
      expect(store.archiveBeforeOverwrite).toBe(true);
    } finally {
      copy.mockRestore();
    }
    await store.updateSettings({ lang: 'en' });
    expect(readStore(store.file).settings.lang).toBe('en');
    const archives = fs.readdirSync(store.dataDir()).filter((name) => name.startsWith('unreadable-'));
    const complete = archives.map((name) => path.join(store.dataDir(), name))
      .find((dir) => fs.existsSync(path.join(dir, 'novoterminal.json.bak')));
    expect(complete).toBeTruthy();
    expect(fs.readFileSync(path.join(complete, 'novoterminal.json'), 'utf8')).toBe('damaged main');
    expect(fs.readFileSync(path.join(complete, 'novoterminal.json.bak'), 'utf8')).toBe('damaged backup');
  });

  it('搬迁到空目录时保留同一库的归档身份', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    const scope = store.library;
    const target = path.join(tmp, 'new-location');
    await store.setCustomPath(target);
    expect(store.library).toBe(scope);
    expect(scope.dataDir).toBe(target);
  });

  it('迁移清理如实报告保留的旧库，也不会把原本不存在的备份算作已删除', async () => {
    const { AssetStore } = await loadStore();
    const logger = { warn: vi.fn(), info: vi.fn() };
    const store = new AssetStore(logger);
    await store.init();
    const originalFile = store.file;
    const originalDir = store.dataDir();
    await store.setCustomPath(path.join(tmp, 'new-location'));
    expect(fs.existsSync(originalFile + '.bak')).toBe(false);
    const blocked = Object.assign(new Error('file in use'), { code: 'EBUSY' });
    const rm = vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => { throw blocked; });
    try {
      expect(store.discardMovedFiles(originalDir)).toEqual({ removed: [], remaining: ['novoterminal.json'] });
      expect(fs.existsSync(originalFile)).toBe(true);
      expect(logger.warn).toHaveBeenCalledWith('assets', 'old library file could not be removed', expect.objectContaining({ code: 'EBUSY' }));
    } finally {
      rm.mockRestore();
    }
    expect(store.discardMovedFiles(originalDir)).toEqual({ removed: ['novoterminal.json'], remaining: [] });
    expect(await store.verifyActiveFile()).toBe(true);
  });

  it('选择当前数据目录的联接不会切库或重写数据位置', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    const original = store.file;
    const library = store.library;
    const alias = path.join(tmp, 'alias');
    fs.symlinkSync(store.dataDir(), alias, 'junction');
    await expect(store.setCustomPath(alias)).resolves.toBe(original);
    expect(store.file).toBe(original);
    expect(store.library).toBe(library);
  });

  it('迁移目标位于附带目录时，在创建新库和修改指针前拒绝', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    await store.init();
    const active = store.file;
    const target = path.join(store.dataDir(), 'ai-sessions', 'new-library');
    await expect(store.setCustomPath(target)).rejects.toMatchObject({ code: 'STORE_PATH_OVERLAP' });
    expect(store.file).toBe(active);
    expect(new AssetStore().file).toBe(active);
    expect(fs.existsSync(path.join(target, 'novoterminal.json'))).toBe(false);
  });

  it('排队的 AI 审批写入不会把旧库的服务配置和规则带到新库', async () => {
    const { AssetStore } = await loadStore();
    const { AiManager } = await import('@/electron/ai/aiManager');
    const store = new AssetStore();
    await store.init();
    await store.updateSettings({ ai: { enabled: true, services: [{ id: 'fixture', apiKey: 'local fixture' }] } });
    const oldFile = store.file;
    const target = path.join(tmp, 'other');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'novoterminal.json'), '{"settings":{"ai":{"enabled":false,"services":[]}}}');
    const queued = Promise.withResolvers();
    const waiting = store.runWrite(() => queued.promise);
    const conv = { sessionId: 'ssh-fixture', library: store.library };
    const switching = store.setCustomPath(target);
    const manager = new AiManager({ store });
    const remembering = manager._rememberRules([{ action: 'read', resource: 'test.txt', effect: 'allow' }], conv);
    queued.resolve();
    await Promise.all([waiting, switching, remembering]);
    expect(store.getSettings().ai).toMatchObject({ enabled: false, services: [] });
    expect(readStore(oldFile).settings.ai.services).toEqual([{ id: 'fixture', apiKey: 'local fixture' }]);
  });

  it('同一库的连续审批写入会按落盘顺序合并规则', async () => {
    const { AssetStore } = await loadStore();
    const { AiManager } = await import('@/electron/ai/aiManager');
    const store = new AssetStore();
    await store.init();
    const manager = new AiManager({ store });
    const conv = { sessionId: 'ssh-fixture', library: store.library };
    await Promise.all(['first.txt', 'second.txt'].map((resource) => manager._rememberRules(
      [{ action: 'read', resource, effect: 'allow' }], conv,
    )));
    expect(store.getSettings().ai.permissionRules.map((rule) => rule.resource)).toEqual(['first.txt', 'second.txt']);
  });
});

describe('老版本终端配色迁移', () => {
  beforeEach(() => {
    encryptionAvailable = true;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nt-store-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('读到老库时把资产级配色提升为全局设置并立即落盘', async () => {
    const { AssetStore } = await loadStore();
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, 'novoterminal.json');
    fs.writeFileSync(file, JSON.stringify({
      version: 3,
      groups: [{ id: 'g1', nodes: [{
        id: 'a1',
        methods: { ssh: { advanced: { colors: { background: '#123456', foreground: '#abcdef' } } } },
      }] }],
      credentials: [],
      recent: [],
      settings: { lang: 'zh' },
    }));

    const store = new AssetStore();
    await store.init();
    expect(store.getSettings().terminalTheme).toMatchObject({ id: 'custom', custom: { background: '#123456' } });
    expect(readStore(file).settings.terminalTheme).toMatchObject({ id: 'custom', custom: { background: '#123456' } });
  });
});
