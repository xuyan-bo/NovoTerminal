import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';

let tmp;
let encryptionAvailable = true;
let lastPlaintext = '';
const origLoad = Module._load;
// assetStore 是 CJS，内部 require('electron') 不走 vi.mock，直接补一个进程内的假模块
Module._load = function (request) {
  if (request === 'electron') {
    return {
      app: { getPath: () => tmp, isPackaged: false },
      safeStorage: {
        isEncryptionAvailable: () => encryptionAvailable,
        encryptString: (s) => { lastPlaintext = s; return Buffer.from(s); },
        decryptString: (b) => b.toString(),
      },
    };
  }
  return origLoad.apply(this, arguments);
};
afterAll(() => { Module._load = origLoad; });

const loadStore = () => import('./assetStore');

const CIPHER = 'novoterminal1:';

function readStore(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return JSON.parse(raw.startsWith(CIPHER) ? Buffer.from(raw.slice(CIPHER.length), 'base64').toString() : raw);
}

describe('设置写入边界', () => {
  it('外部设置里的脏值按设置页同一套边界收敛', async () => {
    const { cleanSettings } = await loadStore();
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
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('失败的设置写入不会改变内存，后续正常写入也不会捎带失败设置', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    store.updateSettings({ lang: 'zh' });
    encryptionAvailable = false;
    expect(() => store.updateSettings({ lang: 'en' })).toThrow();
    expect(store.getSettings().lang).toBe('zh');
    encryptionAvailable = true;
    store.updateSettings({ zoom: 120 });
    expect(readStore(store.file).settings.lang).toBe('zh');
  });

  it('位置记录无法落盘时仍使用原库，并清理刚创建的副本', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    store.updateSettings({ lang: 'en' });
    const oldFile = store.file;
    fs.mkdirSync(path.join(store.dataDir(), 'location'));
    const target = path.join(tmp, 'relocated');

    expect(() => store.setCustomPath(target)).toThrow();
    expect(store.file).toBe(oldFile);
    expect(store.getSettings().lang).toBe('en');
    expect(fs.existsSync(path.join(target, 'novoterminal.json'))).toBe(false);
    expect(new AssetStore().file).toBe(oldFile);
  });

  it('从备份载入后首次保存保留原有可读备份', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    store.updateSettings({ lang: 'en' });
    const backup = fs.readFileSync(store.backupFile, 'utf8');
    fs.writeFileSync(store.file, 'unreadable');
    const recovered = new AssetStore();
    recovered.updateSettings({ lang: 'en' });
    expect(fs.readFileSync(store.backupFile, 'utf8')).toBe(backup);
    expect(readStore(store.file).settings.lang).toBe('en');
  });

  it('口令写入磁盘后只以密文形态存在，解密能还原', async () => {
    const { AssetStore } = await loadStore();
    const store = new AssetStore();
    store.importCredentials(JSON.stringify([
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
    store.importCredentials(JSON.stringify([{ id: 'c1', name: 'first', kind: 'password', pass: 'OLD' }]));
    const file = path.join(tmp, 'data', 'novoterminal.json');
    const before = fs.readFileSync(file, 'utf8');

    encryptionAvailable = false;
    expect(() => store.importCredentials(JSON.stringify([
      { id: 'c2', name: 'second', kind: 'password', pass: 'NEW' },
    ]))).toThrow(/encryption unavailable/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(readStore(file).credentials.map((c) => c.id)).toEqual(['c1']);
    encryptionAvailable = true;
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
    expect(store.getSettings().terminalTheme).toMatchObject({ id: 'custom', custom: { background: '#123456' } });
    expect(readStore(file).settings.terminalTheme).toMatchObject({ id: 'custom', custom: { background: '#123456' } });
  });
});
