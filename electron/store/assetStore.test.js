import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';

let tmp;
const origLoad = Module._load;
// assetStore 是 CJS，内部 require('electron') 不走 vi.mock，直接补一个进程内的假模块
Module._load = function (request) {
  if (request === 'electron') {
    return {
      app: { getPath: () => tmp, isPackaged: false },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(s),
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
    });
    expect(out.terminalTheme.custom.background).toBe('#000000');
    expect(out.terminalTheme.custom.ansi).toEqual([]);
    expect(out.shortcuts).toEqual({ 'app.settings': ['Mod+S'] });
    expect(out.ai.permission).toBe('ask');
  });
});

describe('老版本终端配色迁移', () => {
  beforeEach(() => {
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
