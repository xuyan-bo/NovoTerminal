const fs = require('fs');
const path = require('path');
const { app, safeStorage } = require('electron');
const { AI_DEFAULTS, normalize: normalizeAi } = require('@/electron/ai/aiSettings');
const { normalizeNetwork } = require('@/electron/proxy');
const { sameDataDirectory, validateDataMove } = require('@/electron/store/dataMigration');

const CIPHER_PREFIX = 'novoterminal1:';

function newId(prefix) {
  return prefix + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
}

const RECENT_LIMIT = 50;
const LOG_TOTAL_DEFAULT_MB = 20;
const LOG_TOTAL_MIN_MB = 10;
const LOG_TOTAL_MAX_MB = 200;

/** 凭证库的取值边界：秘密字段整库密文落盘，这里只收类型与长度，不做字段级加密。 */
const CREDENTIAL_KINDS = ['password', 'key'];
const CREDENTIAL_NAME_MAX = 128;
const CREDENTIAL_USER_MAX = 256;
const CREDENTIAL_NOTE_MAX = 512;
const CREDENTIAL_SECRET_MAX = 8192;
const CREDENTIAL_PASSPHRASE_MAX = 512;

/** 最近连接缺端口时的回落值；只登记主进程真正支持的协议 */
const RECENT_DEFAULT_PORTS = new Map([
  ['ssh', 22],
  ['telnet', 23],
  ['sftp', 22],
  ['vnc', 5900],
  ['rdp', 3389],
]);

/** 系统自带编辑器的默认值：只有主进程知道真实平台与 SystemRoot，渲染端拿不到。 */
function defaultFileEditor() {
  if (process.platform === 'win32') {
    return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe');
  }
  if (process.platform === 'darwin') return '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit';
  return 'xdg-open';
}

/** 文本型凭证字段的边界收敛：脏值、非字符串都回落到空串。 */
function credText(value, max) {
  const s = typeof value === 'string' ? value : value == null ? '' : String(value);
  return s.slice(0, max);
}

/** 快照会下发到每个窗口，凭证只带摘要；秘密字段留在主进程，取用走 credential:reveal。 */
function credentialSummary(c) {
  return {
    id: c.id,
    kind: c.kind,
    name: c.name,
    user: c.user || '',
    note: c.note || '',
    createdAt: c.createdAt || 0,
    updatedAt: c.updatedAt || 0,
  };
}

/** 表单提交与持久化记录共用同一套归一化，只保留当前类型用到的秘密。 */
function normalizeCredential(input, base) {
  const src = input && typeof input === 'object' ? input : {};
  const kind = CREDENTIAL_KINDS.includes(src.kind) ? src.kind : 'password';
  const out = {
    id: base && base.id ? base.id : newId('c'),
    kind,
    name: credText(src.name, CREDENTIAL_NAME_MAX).trim(),
    user: credText(src.user, CREDENTIAL_USER_MAX),
    note: credText(src.note, CREDENTIAL_NOTE_MAX),
    createdAt: base && base.createdAt ? base.createdAt : Date.now(),
    updatedAt: Date.now(),
  };
  if (kind === 'key') {
    out.privateKey = credText(src.privateKey, CREDENTIAL_SECRET_MAX);
    out.passphrase = credText(src.passphrase, CREDENTIAL_PASSPHRASE_MAX);
  } else {
    out.pass = credText(src.pass, CREDENTIAL_SECRET_MAX);
  }
  return out;
}

// 与 src/constants.js 的 ASSET_ICONS 保持一致，缺项会在保存时被回落成 generic
const ASSET_ICONS = ['win', 'mac', 'linux', 'router', 'nas', 'firewall', 'generic'];
/** 主凭证三选一；方式级自定义只有两档，两边都没配凭证时由连接入口当场询问。 */
const MAIN_AUTH_MODES = ['none', 'inline', 'credential'];
const METHOD_AUTH_MODES = ['inline', 'credential'];
const ID_MAX = 64;

/**
 * 各访问方式能消费的凭证类型；与 src/protocols.js 的 authKinds 同义，
 * 主进程不 import 渲染端注册表（那份带 .vue 的动态 import）。
 */
const AUTH_KINDS_BY_METHOD = {
  ssh: ['password', 'key'],
  telnet: ['password'],
  sftp: ['password', 'key'],
  rdp: ['password'],
  vnc: ['password'],
};

function authKindsFor(methodId) {
  return Object.prototype.hasOwnProperty.call(AUTH_KINDS_BY_METHOD, methodId)
    ? AUTH_KINDS_BY_METHOD[methodId]
    : ['password'];
}

function idText(value) {
  return String(value == null ? '' : value).slice(0, ID_MAX);
}

/** 主凭证：用户名与口令同属一份凭证，换模式即清掉另一模式的残留。 */
function normalizeMainAuth(input) {
  const src = input && typeof input === 'object' ? input : {};
  const mode = MAIN_AUTH_MODES.includes(src.mode) ? src.mode : 'none';
  if (mode === 'inline') {
    return {
      mode,
      user: credText(src.user, CREDENTIAL_USER_MAX),
      pass: credText(src.pass, CREDENTIAL_SECRET_MAX),
    };
  }
  if (mode === 'credential') return { mode, credentialId: idText(src.credentialId) };
  return { mode: 'none' };
}

/** 方式级凭证：返回 null 表示沿用主凭证，界面上就是那颗「主凭证」胶囊。 */
function normalizeMethodAuth(input) {
  const src = input && typeof input === 'object' ? input : null;
  if (!src || src.use !== 'custom') return null;
  const mode = METHOD_AUTH_MODES.includes(src.mode) ? src.mode : 'inline';
  if (mode === 'credential') {
    const credentialId = idText(src.credentialId);
    return credentialId ? { use: 'custom', mode: 'credential', credentialId } : null;
  }
  return {
    use: 'custom',
    mode: 'inline',
    user: credText(src.user, CREDENTIAL_USER_MAX),
    pass: credText(src.pass, CREDENTIAL_SECRET_MAX),
  };
}

/** 行存在即启用；高级参数原样保留，取值由所属方式在使用时按 schema 收敛。 */
function normalizeAssetMethods(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const id of Object.keys(src)) {
    const conf = src[id] && typeof src[id] === 'object' ? src[id] : null;
    if (!conf) continue;
    const port = Number(conf.port);
    const row = { port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 0 };
    const advanced =
      conf.advanced && typeof conf.advanced === 'object' && !Array.isArray(conf.advanced)
        ? conf.advanced
        : null;
    if (advanced && Object.keys(advanced).length) row.advanced = advanced;
    const auth = normalizeMethodAuth(conf.auth);
    if (auth) row.auth = auth;
    out[id] = row;
  }
  return out;
}

/** 读库与导入共用的收敛：脏值、越界端口回落到默认，消费端只见到一种形状。 */
function normalizeAssets(nodes) {
  if (!Array.isArray(nodes)) return;
  nodes.forEach((node) => {
    if (!node || typeof node !== 'object') return;
    node.icon = ASSET_ICONS.includes(node.icon) ? node.icon : 'generic';
    node.auth = normalizeMainAuth(node.auth);
    node.methods = normalizeAssetMethods(node.methods);
    node.aiAccess = node.aiAccess === 'allow' ? 'allow' : 'deny';
  });
}

/**
 * 快捷键绑定只收「动作 id → 组合键数组」这种形状：动作 id 与合法性由渲染端定义，
 * 主进程只做边界收敛（键名格式、条数上限），避免配置文件被写坏后渲染端拿到一团脏数据。
 * 设置保存与备份还原共用这一份，别在两处各写一遍。
 */
function sanitizeShortcuts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let count = 0;
  for (const [id, value] of Object.entries(raw)) {
    if (count >= 80) break;
    if (!/^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+){1,2}$/.test(id)) continue;
    if (!Array.isArray(value)) continue;
    const keys = value
      .slice(0, 12)
      .map((combo) => String(combo == null ? '' : combo).trim().slice(0, 40))
      .filter(Boolean);
    if (!keys.length) continue;
    out[id] = keys;
    count += 1;
  }
  return out;
}

/** 从十六进制色值里取规范化小写形式，非法值一律回空串（渲染端据此回落预设色） */
function cleanHexColor(v) {
  const s = String(v == null ? '' : v).trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(s)) {
    return ('#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3]).toLowerCase();
  }
  return '';
}

/** 自定义配色的颜色项逐个校验：非法色值回落到默认，ANSI 不满 16 项就留空（渲染端回落默认色板） */
function sanitizeCustomColors(c) {
  const ansi = Array.isArray(c.ansi) ? c.ansi.slice(0, 16).map(cleanHexColor) : [];
  return {
    background: cleanHexColor(c.background) || '#000000',
    foreground: cleanHexColor(c.foreground) || '#c0c0c0',
    cursor: cleanHexColor(c.cursor) || '#ffffff',
    ansi: ansi.length === 16 ? ansi : [],
  };
}

/** 终端配色：内置 id 或 custom + 一份颜色对象，颜色值逐项校验，坏值直接丢弃 */
function sanitizeTerminalTheme(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const id = String(src.id || '').trim().slice(0, 40) || 'xshell';
  const c = src.custom && typeof src.custom === 'object' ? src.custom : null;
  // 自定义配色要跟着设置一起留着：选中内置方案时也不能丢，
  // 否则保存一次再点「编辑自定义配色」就只剩当前内置方案的值了
  const custom = c ? sanitizeCustomColors(c) : null;
  // 选了自定义却没有可用配色：回落内置默认，避免终端应用一份空配色
  if (id === 'custom' && !custom) return { id: 'xshell', custom: null };
  return { id, custom };
}

/** 设置项取值集合；字体 id 不在这里收敛，可选项由渲染端 UI_FONTS 定义 */
const SETTING_THEMES = ['dark', 'light', 'system'];
const SETTING_CLOSE_ACTIONS = ['ask', 'minimize', 'quit'];
const SETTING_FONT_SIZES = ['normal', 'large', 'bold'];

function clampedLogTotalMb(v) {
  return Math.min(LOG_TOTAL_MAX_MB, Math.max(LOG_TOTAL_MIN_MB, Math.floor(Number(v)) || LOG_TOTAL_DEFAULT_MB));
}

function clampedZoom(v) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(200, Math.max(50, n)) : 100;
}

/** 透明度夹到 0~1；0 是合法值（完全透明），不能用 `|| 1` 兜底 */
function cleanOpacity(v) {
  const n = Number(v);
  return Math.min(1, Math.max(0, Number.isFinite(n) ? n : 1));
}

/**
 * 设置写入的统一边界：设置页保存与备份还原共用，外部文件不能绕过校验直接落库。
 * 只收敛传入的字段；dataPath 要走目录搬迁，fileEditor 要校验可执行文件，都由调用方另行处理。
 */
function cleanSettings(raw) {
  const clean = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  if ('ai' in clean) clean.ai = normalizeAi(clean.ai);
  if ('logTotalMb' in clean) clean.logTotalMb = clampedLogTotalMb(clean.logTotalMb);
  if ('zoom' in clean) clean.zoom = clampedZoom(clean.zoom);
  if ('theme' in clean && !SETTING_THEMES.includes(clean.theme)) clean.theme = 'system';
  if ('lang' in clean) clean.lang = clean.lang === 'en' ? 'en' : 'zh';
  if ('closeAction' in clean && !SETTING_CLOSE_ACTIONS.includes(clean.closeAction)) clean.closeAction = 'ask';
  // 网络代理：模式与地址由 electron/proxy.js 收敛，主进程只调它的 applyProxy 生效
  if ('network' in clean) clean.network = normalizeNetwork(clean.network);
  if ('autoUpdateCheck' in clean) clean.autoUpdateCheck = !!clean.autoUpdateCheck;
  if ('autoLaunch' in clean) clean.autoLaunch = !!clean.autoLaunch;
  if ('bgPreset' in clean) clean.bgPreset = String(clean.bgPreset || '').trim().slice(0, 40);
  if ('bgCustom' in clean) clean.bgCustom = cleanHexColor(clean.bgCustom);
  if ('fontSize' in clean) clean.fontSize = SETTING_FONT_SIZES.includes(clean.fontSize) ? clean.fontSize : 'normal';
  if ('accentColor' in clean) clean.accentColor = cleanHexColor(clean.accentColor);
  if ('accentCustom' in clean) clean.accentCustom = cleanHexColor(clean.accentCustom);
  if ('bgImage' in clean) clean.bgImage = String(clean.bgImage || '').trim().slice(0, 120);
  if ('uiOpacity' in clean) clean.uiOpacity = cleanOpacity(clean.uiOpacity);
  if ('terminalTheme' in clean) clean.terminalTheme = sanitizeTerminalTheme(clean.terminalTheme);
  if ('skippedUpdateVersion' in clean) clean.skippedUpdateVersion = String(clean.skippedUpdateVersion || '').trim().slice(0, 60);
  if ('shortcuts' in clean) clean.shortcuts = sanitizeShortcuts(clean.shortcuts);
  return clean;
}

/** 老库的终端配色默认值：与这里一致就说明用户没改过，不必迁移 */
const LEGACY_TERMINAL_COLORS = { background: '#000000', foreground: '#c0c0c0', cursor: '#ffffff' };

/**
 * v1.0.0 的终端配色是资产级（asset.methods.ssh.advanced.colors），现在统一成全局 settings.terminalTheme，
 * 主进程已经不再读取资产级配色。老库第一次被新版本读到（settings 里还没有 terminalTheme）时，
 * 把第一条真正改过的配色提升成全局自定义方案，避免升级后所有终端回到出厂黑底。
 * 返回 null 表示没有可迁移的配色。
 */
function legacyTerminalTheme(groups) {
  for (const g of Array.isArray(groups) ? groups : []) {
    for (const node of (g && Array.isArray(g.nodes) ? g.nodes : [])) {
      const advanced = node && node.methods && node.methods.ssh && node.methods.ssh.advanced;
      const colors = advanced && advanced.colors;
      if (!colors || typeof colors !== 'object' || Array.isArray(colors)) continue;
      const custom = sanitizeCustomColors(colors);
      // 只比背景/前景/光标三项：ANSI 色板默认值在渲染端，主进程不再存第二份
      const changed = ['background', 'foreground', 'cursor'].some((k) => {
        const raw = cleanHexColor(colors[k]);
        return raw && raw !== LEGACY_TERMINAL_COLORS[k];
      });
      if (changed) return { id: 'custom', custom };
    }
  }
  return null;
}

function defaultData() {
  return {
    version: 3,
    groups: [],
    credentials: [],
    recent: [],
    settings: {
      theme: 'system',
      lang: 'zh',
      dataPath: '',
      zoom: 100,
      font: 'default',
      closeAction: 'ask', // 'ask' = 每次询问, 'minimize' = 直接最小化, 'quit' = 直接退出
      autoUpdateCheck: true,
      // SFTP「编辑文件」调用的程序；清空即视为无可用编辑器，不再回落到系统默认
      fileEditor: defaultFileEditor(),
      // 用户勾选「忽略此版本」后记住的发行版标签；同版本不再提示更新
      skippedUpdateVersion: '',
      autoLaunch: false,
      // 外观：背景预设、主题色、背景图片文件名、应用内不透明度
      bgPreset: '',
      bgCustom: '',
      accentColor: '',
      accentCustom: '',
      bgImage: '',
      fontSize: 'normal',
      uiOpacity: 1,
      // 终端配色全局统一：内置方案 id 或 custom + 自定义配色
      terminalTheme: { id: 'xshell', custom: null },
      logTotalMb: LOG_TOTAL_DEFAULT_MB,
      // 网络代理：默认跟随系统，与升级前的 Chromium 默认行为一致
      network: { proxyMode: 'system', proxyUrl: '', proxyBypass: '' },
      // AI 助手配置：结构与取值范围由 electron/ai/aiSettings.js 收敛，这里只给持久化默认值
      ai: { ...AI_DEFAULTS, services: [], defaultRef: null },
    },
  };
}

function defaultDataDir() {
  return path.join(app.getPath('userData'), 'data');
}

// Sidecar in the default dir recording the active data directory, so a custom
// location survives restarts (the real DB may live elsewhere).
function pointerFile() {
  return path.join(defaultDataDir(), 'location');
}

class AssetStore {
  constructor(log) {
    this.log = log || null;
    this.file = this.resolveActiveFile();
    this.backupFile = this.file + '.bak';
    this.library = { dataDir: this.dataDir() };
    this.data = defaultData();
    this.archiveBeforeOverwrite = false;
    this.recoveredFromBackup = false;
    this.writeTail = Promise.resolve();
    // 整个修改（包括失败回滚）与切库按请求顺序执行。内部的 load/replaceData/persist 由当前操作调用。
    for (const method of [
      'init', 'setCustomPath', 'flushPersist', 'createGroup', 'updateGroup', 'reorderGroups', 'reorderAsset',
      'deleteGroup', 'createAsset', 'updateAsset', 'deleteAsset', 'rememberMethodAuth', 'createCredential',
      'updateCredential', 'deleteCredential', 'reorderCredential', 'pushRecent', 'removeRecent', 'updateSettings',
      'importGroups', 'importCredentials',
    ]) {
      const run = this[method].bind(this);
      this[method] = (...args) => this.runWrite(() => run(...args));
    }
  }

  runWrite(run) {
    const operation = this.writeTail.then(run);
    this.writeTail = operation.catch(() => {});
    return operation;
  }

  async init() {
    await this.load();
  }

  resolveActiveFile() {
    const defaultFile = path.join(defaultDataDir(), 'novoterminal.json');
    let dir;
    try {
      dir = fs.readFileSync(pointerFile(), 'utf8').trim();
    } catch (_) {
      return defaultFile;
    }
    const target = dir && path.join(dir, 'novoterminal.json');
    return target && target !== defaultFile && (fs.existsSync(target) || fs.existsSync(target + '.bak')) ? target : defaultFile;
  }

  writePointer() {
    const dir = defaultDataDir();
    fs.mkdirSync(dir, { recursive: true });
    const ptr = pointerFile();
    if (path.dirname(this.file) === dir) {
      fs.rmSync(ptr, { force: true });
      return;
    }
    const tmp = ptr + '.tmp';
    try {
      fs.writeFileSync(tmp, path.dirname(this.file), 'utf8');
      fs.renameSync(tmp, ptr);
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch (_) {}
      throw error;
    }
  }

  async setCustomPath(dir) {
    if (!dir) return this.file;
    const target = path.join(dir, 'novoterminal.json');
    if (target === this.file || sameDataDirectory(this.dataDir(), dir)) return this.file;
    const existing = fs.existsSync(target) || fs.existsSync(target + '.bak');
    if (!existing && !validateDataMove(this.dataDir(), dir)) return this.file;
    await this.persistPending();
    const { file, backupFile, recoveredFromBackup, archiveBeforeOverwrite, data } = this;
    let created = false;
    try {
      this.file = target;
      this.backupFile = target + '.bak';
      if (existing) {
        await this.load({ strict: true });
      } else {
        this.recoveredFromBackup = false;
        this.archiveBeforeOverwrite = false;
        await this.replaceData({ ...data, settings: { ...data.settings, dataPath: dir } });
        created = true;
      }
      this.writePointer();
    } catch (error) {
      Object.assign(this, { file, backupFile, recoveredFromBackup, archiveBeforeOverwrite, data });
      if (created) {
        try { fs.unlinkSync(target); }
        catch (cleanup) { this.logEvent('warn', 'unused store copy could not be removed', { code: cleanup.code }); }
      }
      throw error;
    }
    if (existing) this.library = { dataDir: this.dataDir() };
    else this.library.dataDir = this.dataDir();
    return this.file;
  }

  /** 主动读回当前库（解密 + 解析），用于搬迁后确认新位置可用再清理旧副本 */
  async verifyActiveFile() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const plain = raw.startsWith(CIPHER_PREFIX)
        ? (await safeStorage.decryptStringAsync(Buffer.from(raw.slice(CIPHER_PREFIX.length), 'base64'))).result
        : raw;
      return !!JSON.parse(plain);
    } catch (_) {
      return false;
    }
  }

  /** 数据已经写到新位置后，删掉原目录里遗留的库文件；只碰主库与它的备份 */
  discardMovedFiles(fromDir) {
    const removed = [];
    for (const name of ['novoterminal.json', 'novoterminal.json.bak']) {
      const p = path.join(fromDir, name);
      if (path.resolve(p) === path.resolve(this.file) || path.resolve(p) === path.resolve(this.backupFile)) continue;
      try {
        fs.rmSync(p, { force: true });
        removed.push(name);
      } catch (_) {}
    }
    return removed;
  }

  async load({ strict = false } = {}) {
    this.recoveredFromBackup = false;
    this.archiveBeforeOverwrite = false;
    let reEncrypt = false;
    try {
      if (!strict && !fs.existsSync(this.file) && !fs.existsSync(this.backupFile)) {
        this.data = defaultData();
        // 首次建库时若加密不可用会抛错：不能因落盘失败拦死启动，日志记录后以内存默认值继续
        try {
          await this.persist();
        } catch (e) {
          console.error('[store] initial persist failed', e);
        }
        return;
      }
      const raw = fs.readFileSync(this.file, 'utf8');
      let parsed;
      if (raw.startsWith(CIPHER_PREFIX)) {
        const buf = Buffer.from(raw.slice(CIPHER_PREFIX.length), 'base64');
        const decrypted = await safeStorage.decryptStringAsync(buf);
        reEncrypt = !!decrypted.shouldReEncrypt;
        parsed = JSON.parse(decrypted.result);
      } else {
        parsed = JSON.parse(raw);
      }
      this.data = this.mergeParsed(parsed);
      this.normalizeTree();
      this.data.settings.dataPath = path.dirname(this.file);
    } catch (e) {
      console.error('[store] load failed', e);
      let recovered = false;
      try {
        if (fs.existsSync(this.backupFile)) {
          // 备份是上一份主库的副本，与主库同为密文，必须按 CIPHER_PREFIX 解密后再解析
          const braw = fs.readFileSync(this.backupFile, 'utf8');
          let bplain = braw;
          if (braw.startsWith(CIPHER_PREFIX)) {
            const decrypted = await safeStorage.decryptStringAsync(Buffer.from(braw.slice(CIPHER_PREFIX.length), 'base64'));
            reEncrypt = reEncrypt || !!decrypted.shouldReEncrypt;
            bplain = decrypted.result;
          }
          this.data = this.mergeParsed(JSON.parse(bplain));
          recovered = true;
          this.recoveredFromBackup = true;
        }
      } catch (_) {}
      if (!recovered) {
        if (strict) {
          this.logEvent('warn', 'data library switch rejected: unreadable', { file: this.file, code: e.code });
          throw Object.assign(new Error('The selected library and its backup could not be read', { cause: e }), { code: 'STORE_UNREADABLE' });
        }
        this.data = defaultData();
        // 主库与备份都读不出来：磁盘上那份可能是唯一还有救的密文，落盘前先留档再覆盖
        this.archiveBeforeOverwrite = true;
        this.logEvent('error', 'asset store unreadable, started from defaults', {
          file: this.file,
          message: e.message,
          code: e.code,
        });
      }
      this.normalizeTree();
    }
    // 密钥轮换或更安全密钥可用时，返回的明文需要按当前密钥重新落盘一次
    if (reEncrypt) {
      try {
        await this.persist();
      } catch (e) {
        this.logEvent('warn', 're-encrypt after key rotation failed', { message: e.message, code: e.code });
      }
    }
    // 老库配色迁移若只改内存，用户在保存设置前改掉资产配色就会丢掉结果，检测到就立即落盘。
    // 落盘失败不能把已经读出来的数据打回默认值，因此单独兜底，不进入外层 try 的恢复分支。
    if (this._terminalThemeMigrated) {
      try {
        await this.persist();
      } catch (e) {
        this.logEvent('warn', 'terminal theme migration not persisted', { message: e.message });
      }
    }
  }

  /** 解析出的记录按默认值补齐，settings 单独合并，避免缺字段时 snapshot 直接崩 */
  mergeParsed(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Object.assign(new Error('asset store content is not an object'), { code: 'STORE_FORMAT' });
    }
    this._terminalThemeMigrated = false;
    const data = Object.assign(defaultData(), parsed);
    data.settings = Object.assign(defaultData().settings, parsed.settings || {});
    // 手改过的凭证段可能缺项/带脏值，一律按表单同一套边界收敛
    data.credentials = (Array.isArray(parsed.credentials) ? parsed.credentials : [])
      .filter((c) => c && typeof c === 'object' && c.id)
      .map((c) => normalizeCredential(c, c));
    (Array.isArray(data.groups) ? data.groups : []).forEach((g) => normalizeAssets(g && g.nodes));
    // 老库的终端配色还挂在资产上：只在设置里完全没有 terminalTheme 时迁移一次，
    // 之后用户在设置页选任何方案都会把它落盘，不会反复覆盖
    const rawSettings = parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {};
    if (!('terminalTheme' in rawSettings)) {
      const legacy = legacyTerminalTheme(data.groups);
      if (legacy) {
        data.settings.terminalTheme = legacy;
        this._terminalThemeMigrated = true;
      }
    }
    return data;
  }

  /**
   * 把持久化的 groups[] 收敛成可用的分组树：groups 仍是扁平数组，层级由 pid 表达。
   */
  normalizeTree(data = this.data) {
    if (!Array.isArray(data.groups)) data.groups = [];
    const ids = new Set();
    data.groups.forEach((g) => {
      if (!g || typeof g !== 'object') return;
      if (!Array.isArray(g.nodes)) g.nodes = [];
      if (typeof g.open !== 'boolean') g.open = true;
      if (typeof g.pid !== 'string') g.pid = '';
      if (g.pid && g.pid === g.id) g.pid = '';
      ids.add(g.id);
    });
    // 父级不存在的节点回落到根，避免断链分支从界面上消失
    data.groups.forEach((g) => {
      if (g.pid && !ids.has(g.pid)) g.pid = '';
    });
    this.breakParentCycles(data.groups);
    // 记录只在资产存在时才有意义：还原备份或手改数据后，指向已消失资产的记录一并收敛掉
    const alive = new Set();
    data.groups.forEach((g) => g.nodes.forEach((n) => alive.add(n.id)));
    data.recent = (data.recent || []).filter((r) => alive.has(r.id));
  }

  /** pid 链成环（手改数据或导入异常）时断掉成环的那一条 */
  breakParentCycles(groups) {
    groups.forEach((g) => {
      const seen = new Set([g.id]);
      let cur = g;
      while (cur.pid) {
        if (seen.has(cur.pid)) {
          g.pid = '';
          break;
        }
        seen.add(cur.pid);
        cur = groups.find((x) => x.id === cur.pid);
        if (!cur) break;
      }
    });
  }

  /**
   * 加密落盘：库文件只允许以 safeStorage 密文写入，加密不可用或被拒时抛错，
   * 绝不退回明文，也不覆盖已存在的库（失败时保持磁盘现状）。
   */
  async encrypt(json) {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) {
      throw Object.assign(new Error('safeStorage encryption unavailable'), {
        code: 'STORE_ENCRYPT_UNAVAILABLE',
      });
    }
    try {
      return await safeStorage.encryptStringAsync(json);
    } catch (e) {
      throw Object.assign(new Error('safeStorage encryption failed: ' + (e && e.message ? e.message : e)), {
        code: 'STORE_ENCRYPT_UNAVAILABLE',
      });
    }
  }

  async persist(data = this.data) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const json = JSON.stringify(data);
    // 先加密再落盘：加密失败时这一步就抛，下面不会碰任何文件
    const enc = await this.encrypt(json);
    if (this.archiveBeforeOverwrite) this.archiveUnreadableFiles();
    const tmp = this.file + '.tmp';
    try {
      await fs.promises.writeFile(tmp, CIPHER_PREFIX + enc.toString('base64'), 'utf8');
      // 两阶段写：主库要么是上一版完整密文、要么是这一版，不会留半截；备份因此永远是好的
      if (!this.archiveBeforeOverwrite && !this.recoveredFromBackup && fs.existsSync(this.file)) {
        await fs.promises.copyFile(this.file, this.backupFile + '.tmp');
        await fs.promises.rename(this.backupFile + '.tmp', this.backupFile);
      }
      await fs.promises.rename(tmp, this.file);
      this.recoveredFromBackup = false;
      this.archiveBeforeOverwrite = false;
    } catch (e) {
      try {
        fs.rmSync(tmp, { force: true });
        fs.rmSync(this.backupFile + '.tmp', { force: true });
      } catch (_) {}
      throw e;
    }
  }

  /** 把读不出来的库文件留档（含备份），覆盖写之前保住磁盘上原有的密文 */
  archiveUnreadableFiles() {
    let archive;
    try {
      archive = fs.mkdtempSync(path.join(this.dataDir(), 'unreadable-'));
      for (const p of [this.file, this.backupFile]) {
        if (fs.lstatSync(p, { throwIfNoEntry: false })) {
          fs.copyFileSync(p, path.join(archive, path.basename(p)), fs.constants.COPYFILE_EXCL);
        }
      }
    } catch (error) {
      this.logEvent('error', 'asset store archive failed', { directory: archive, code: error.code });
      throw Object.assign(new Error('Could not archive the unreadable library', { cause: error }), { code: 'STORE_ARCHIVE_FAILED' });
    }
    this.logEvent('info', 'asset store archived before overwrite', { directory: archive });
  }

  snapshot() {
    this.data.settings.dataPath = path.dirname(this.file);
    const data = JSON.parse(JSON.stringify(this.data));
    data.credentials = (data.credentials || []).map(credentialSummary);
    return data;
  }

  /** 展开状态与最近连接合批落盘，持续接收更新时也定期写入。 */
  persistSoon() {
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this.flushPersist().catch((e) => {
        this.logEvent('warn', 'deferred store write failed', { message: e.message, code: e.code });
      });
    }, 300);
  }

  flushPersist() {
    return this.persistPending();
  }

  async persistPending() {
    if (!this._persistTimer) return;
    clearTimeout(this._persistTimer);
    this._persistTimer = null;
    await this.persist();
  }

  /** 高级设置里的数据存储目录：附件类数据（AI 会话记录）都以此为根。 */
  dataDir() {
    return path.dirname(this.file);
  }

  getGroups() {
    return JSON.parse(JSON.stringify(this.data.groups));
  }

  L(zh, en) {
    return this.data.settings && this.data.settings.lang === 'en' ? en : zh;
  }

  findGroup(gid) {
    return gid ? this.data.groups.find((g) => g.id === gid) : null;
  }

  childFolders(pid) {
    const parent = pid || '';
    return this.data.groups.filter((g) => (g.pid || '') === parent);
  }

  /** 从根到该节点父级的 id 列表，不含自己 */
  ancestorsOf(gid) {
    const out = [];
    const seen = new Set([gid]);
    let cur = this.findGroup(gid);
    while (cur && cur.pid) {
      if (seen.has(cur.pid)) break;
      seen.add(cur.pid);
      out.unshift(cur.pid);
      cur = this.findGroup(cur.pid);
    }
    return out;
  }

  isDescendantOf(gid, ancestorId) {
    if (!gid || !ancestorId) return false;
    return this.ancestorsOf(gid).includes(ancestorId);
  }

  findAsset(aid) {
    for (const g of this.data.groups) {
      const n = g.nodes.find((x) => x.id === aid);
      if (n) return { group: g, asset: n };
    }
    return null;
  }

  requireUniqueAsset(aid) {
    let hit;
    for (const group of this.data.groups) {
      for (const asset of group.nodes) {
        if (asset.id !== aid) continue;
        if (hit) {
          this.logEvent('warn', 'asset change rejected: duplicate ID', { assetId: aid });
          throw Object.assign(new Error(this.L('资产标识重复，无法确定要修改的资产', 'Duplicate asset ID. Cannot identify the asset to change.')), {
            code: 'DUPLICATE_ASSET_ID',
          });
        }
        hit = { group, asset };
      }
    }
    if (!hit) throw new Error(this.L('资产不存在', 'Asset not found'));
    return hit;
  }

  requireGroup(gid) {
    const g = this.findGroup(gid);
    if (!g) throw new Error(this.L('分组不存在', 'Group not found'));
    return g;
  }

  /** 同级分组不能重名：忽略首尾空白与大小写，excludeId 用于编辑或移动时排除自身。 */
  assertUniqueGroupName(groups, name, pid, excludeId = null) {
    const target = String(name || '').trim().toLowerCase();
    if (!target) return;
    const parent = pid || '';
    const dup = (groups || []).some(
      (g) =>
        g.id !== excludeId &&
        (g.pid || '') === parent &&
        String(g.name || '').trim().toLowerCase() === target
    );
    if (dup) {
      throw Object.assign(
        new Error(this.L('同级分组下已存在同名分组', 'A sibling group with this name already exists')),
        { code: 'GROUP_NAME_DUPLICATE' }
      );
    }
  }

  logEvent(level, message, meta) {
    if (this.log) this.log[level]('assets', message, meta);
  }

  /** 把分组放到同一父级的兄弟之后；根级则接到数组末尾 */
  placeFolder(groups, g) {
    const cur = groups.indexOf(g);
    if (cur >= 0) groups.splice(cur, 1);
    const last = groups.findLast((group) => (group.pid || '') === (g.pid || ''));
    const parent = groups.find((group) => group.id === g.pid);
    const after = last || parent;
    groups.splice(after ? groups.indexOf(after) + 1 : groups.length, 0, g);
  }

  async createGroup(payload) {
    const input = payload || {};
    const pid = input.pid || '';
    if (pid) this.requireGroup(pid);
    const name = (input.name || '').trim() || this.L('未命名分组', 'Unnamed group');
    this.assertUniqueGroupName(this.data.groups, name, pid);
    const g = {
      id: newId('g'),
      pid,
      name,
      color: input.color || '#409EFF',
      open: true,
      nodes: [],
    };
    const groups = [...this.data.groups];
    this.placeFolder(groups, g);
    await this.replaceData({ ...this.data, groups });
    this.logEvent('info', 'group created', { gid: g.id, pid, name: g.name });
    return this.snapshot();
  }

  async updateGroup(gid, payload) {
    const current = this.requireGroup(gid);
    const input = payload || {};
    if (typeof input.open === 'boolean' && Object.keys(input).length === 1) {
      current.open = input.open;
      this.persistSoon();
      return this.snapshot();
    }
    const g = { ...current };
    const groups = this.data.groups.map((group) => group === current ? g : group);
    if ('pid' in input) {
      const pid = input.pid || '';
      if (pid === g.id) throw new Error(this.L('分组不能挂到自己下面', 'A group cannot contain itself'));
      if (pid) {
        this.requireGroup(pid);
        if (this.isDescendantOf(pid, g.id)) {
          throw new Error(this.L('不能把分组移动到它自己的子分组里', 'Cannot move a group into its own descendant'));
        }
      }
      if (pid !== (g.pid || '')) {
        g.pid = pid;
        this.placeFolder(groups, g);
      }
    }
    if (input.name) g.name = input.name;
    if (input.color) g.color = input.color;
    if (typeof input.open === 'boolean') g.open = input.open;
    // 已有数据可能存着历史同名兄弟：只改颜色等字段不拦，避免老数据连编辑都做不了
    if (g.name !== current.name || (g.pid || '') !== (current.pid || '')) {
      this.assertUniqueGroupName(groups, g.name, g.pid || '', g.id);
    }
    await this.replaceData({ ...this.data, groups });
    if (g.pid !== current.pid) this.logEvent('info', 'group moved', { gid: g.id, pid: g.pid, name: g.name });
    return this.snapshot();
  }

  /**
   * 拖动分组：改从属并排序。
   * @param {object} p { fromId, toGid, beforeId? } — beforeId 为同级的参考分组，null 表示排到末尾
   */
  async reorderGroups(p) {
    const input = p || {};
    const current = this.requireGroup(input.fromId);
    const g = { ...current };
    const groups = this.data.groups.map((group) => group === current ? g : group);
    const toGid = input.toGid || '';
    if (toGid) {
      this.requireGroup(toGid);
      if (toGid === g.id || this.isDescendantOf(toGid, g.id)) {
        throw new Error(this.L('不能把分组移动到它自己的子分组里', 'Cannot move a group into its own descendant'));
      }
    }
    // 参考点是自己就没有排序意义，按「排到末尾」处理，否则摘掉自己后 indexOf 会指到数组末尾
    const beforeId = input.beforeId && input.beforeId !== input.fromId ? input.beforeId : null;
    const before = beforeId ? this.requireGroup(beforeId) : null;
    if (before && (before.pid || '') !== toGid) {
      throw new Error(this.L('参考分组不在同一层级', 'The reference group is not a sibling'));
    }
    // 同一父级内只是排序，不产生新的同级关系；跨父级搬移才需要查重
    if (toGid !== (current.pid || '')) this.assertUniqueGroupName(groups, g.name, toGid, g.id);
    g.pid = toGid;
    if (before) {
      groups.splice(groups.indexOf(g), 1);
      groups.splice(groups.indexOf(before), 0, g);
    } else {
      this.placeFolder(groups, g);
    }
    const parentIndex = groups.findIndex((group) => group.id === toGid);
    if (parentIndex >= 0) groups[parentIndex] = { ...groups[parentIndex], open: true };
    await this.replaceData({ ...this.data, groups });
    this.logEvent('info', 'group moved', { gid: g.id, toGid, beforeId });
    return this.snapshot();
  }

  /**
   * Drag-sort assets, optionally across groups.
   * @param {object} p { assetId, toGid, beforeAssetId? }
   *   beforeAssetId null/absent → append to end of target group
   */
  async reorderAsset(p) {
    const assetId = p && p.assetId;
    const hit = this.requireUniqueAsset(assetId);
    const source = hit.group;
    const target = p.toGid ? this.requireGroup(p.toGid) : source;
    const fromG = { ...source, nodes: source.nodes.filter((n) => n.id !== assetId) };
    const toG = target === source ? fromG : { ...target, nodes: [...target.nodes] };
    let insertAt = toG.nodes.length;
    if (p.beforeAssetId) {
      const bi = toG.nodes.findIndex((n) => n.id === p.beforeAssetId);
      if (bi >= 0) insertAt = bi;
    }
    toG.nodes.splice(insertAt, 0, hit.asset);
    toG.open = true;
    const groups = this.data.groups.map((g) => g === source ? fromG : g === target ? toG : g);
    await this.replaceData({ ...this.data, groups });
    this.logEvent('info', 'asset moved', {
      assetId,
      fromGid: fromG.id,
      toGid: toG.id,
      beforeAssetId: p.beforeAssetId || null,
    });
    return this.snapshot();
  }

  async deleteGroup(gid) {
    const g = this.requireGroup(gid);
    const kids = this.childFolders(gid);
    if (kids.length) {
      throw new Error(
        this.L(
          `分组「${g.name}」下还有 ${kids.length} 个子分组，请先移出或删除它们`,
          `Group “${g.name}” still has ${kids.length} subgroup(s); move or delete them first`
        )
      );
    }
    if (g.nodes.length) {
      throw new Error(
        this.L(
          `分组「${g.name}」下还有 ${g.nodes.length} 个资产，请先移出或删除它们`,
          `Group “${g.name}” still has ${g.nodes.length} asset(s); move or delete them first`
        )
      );
    }
    await this.replaceData({ ...this.data, groups: this.data.groups.filter((x) => x.id !== gid) });
    this.logEvent('info', 'group deleted', { gid, name: g.name });
    return this.snapshot();
  }

  assertAssetAuth(payload) {
    if (payload.auth?.mode === 'inline') this.assertCredentialSecrets(payload.auth);
    for (const method of Object.values(payload.methods || {})) {
      const auth = method?.auth;
      if (auth?.use === 'custom' && auth.mode !== 'credential') this.assertCredentialSecrets(auth);
    }
  }

  async createAsset(gid, payload) {
    if (!this.data.groups.length) {
      throw new Error(this.L('还没有分组，请先新建一个分组', 'No group yet; create a group first'));
    }
    const g = this.requireGroup(gid);
    this.assertAssetAuth(payload);
    const asset = {
      id: newId('a'),
      name: payload.name || this.L('未命名资产', 'Unnamed asset'),
      icon: ASSET_ICONS.includes(payload.icon) ? payload.icon : 'generic',
      host: payload.host || '',
      auth: normalizeMainAuth(payload.auth),
      tags: payload.tags || '',
      note: payload.note || '',
      ping: payload.ping || '—',
      pclass: payload.pclass || 'ok',
      aiAccess: payload.aiAccess === 'allow' ? 'allow' : 'deny',
      methods: normalizeAssetMethods(payload.methods),
    };
    const groups = this.data.groups.map((group) => group === g ? { ...g, nodes: [...g.nodes, asset] } : group);
    await this.replaceData({ ...this.data, groups });
    this.logEvent('info', 'asset created', { assetId: asset.id, gid: g.id, name: asset.name, host: asset.host });
    return { snapshot: this.snapshot(), asset };
  }

  async updateAsset(aid, payload) {
    const hit = this.requireUniqueAsset(aid);
    const { group } = hit;
    const target = payload.gid && payload.gid !== group.id ? this.requireGroup(payload.gid) : group;
    this.assertAssetAuth(payload);
    const asset = { ...hit.asset };
    Object.assign(asset, {
      name: payload.name != null ? payload.name : asset.name,
      icon:
        payload.icon != null
          ? ASSET_ICONS.includes(payload.icon)
            ? payload.icon
            : 'generic'
          : asset.icon,
      host: payload.host != null ? payload.host : asset.host,
      tags: payload.tags != null ? payload.tags : asset.tags,
      note: payload.note != null ? payload.note : asset.note,
      methods: payload.methods != null ? normalizeAssetMethods(payload.methods) : asset.methods,
      aiAccess: payload.aiAccess != null ? (payload.aiAccess === 'allow' ? 'allow' : 'deny') : asset.aiAccess,
    });
    if (payload.auth != null) asset.auth = normalizeMainAuth(payload.auth);
    const moved = group !== target;
    const groups = this.data.groups.map((g) => {
      if (g === group) {
        const nodes = moved ? g.nodes.filter((n) => n.id !== aid) : g.nodes.map((n) => n.id === aid ? asset : n);
        return { ...g, nodes };
      }
      if (g === target) return { ...g, nodes: [...g.nodes, asset], open: true };
      return g;
    });
    await this.replaceData({ ...this.data, groups });
    if (moved) this.logEvent('info', 'asset moved', { assetId: aid, fromGid: group.id, toGid: target.id });
    this.logEvent('info', 'asset updated', {
      assetId: aid,
      gid: target.id,
      name: asset.name,
      host: asset.host,
    });
    return this.snapshot();
  }

  async deleteAsset(aid) {
    const hit = this.requireUniqueAsset(aid);
    const groups = this.data.groups.map((group) => group === hit.group
      ? { ...group, nodes: group.nodes.filter((n) => n.id !== aid) }
      : group);
    const recent = (this.data.recent || []).filter((r) => r.id !== aid);
    await this.replaceData({ ...this.data, groups, recent });
    this.logEvent('info', 'asset deleted', { assetId: aid, gid: hit.group.id, name: hit.asset.name });
    return this.snapshot();
  }

  findCredential(cid) {
    return cid ? this.data.credentials.find((c) => c.id === cid) || null : null;
  }

  requireCredential(cid) {
    const c = this.findCredential(cid);
    if (!c) {
      throw new Error(this.L('凭证不存在或已被删除', 'Credential not found'));
    }
    return c;
  }

  /**
   * 连接用凭证的唯一收敛点：主凭证设了就用主凭证，方式自己选了自定义才覆盖它。
   * 引用凭证的秘密只在这里取，不因为它进快照；口令为空时 needsPrompt 为真，由连接入口询问。
   */
  resolveAssetAuth(asset, methodId) {
    const method = asset && asset.methods ? asset.methods[methodId] : null;
    const custom = method && method.auth && method.auth.use === 'custom' ? method.auth : null;
    const main = normalizeMainAuth(asset && asset.auth);
    const cfg = custom || main;
    const resolved = {
      username: '',
      password: '',
      privateKey: '',
      passphrase: '',
      source: custom ? 'custom' : 'main',
    };
    if (cfg.mode === 'inline') {
      resolved.username = String(cfg.user || '');
      resolved.password = String(cfg.pass || '');
    } else if (cfg.mode === 'credential') {
      const credential = this.requireCredential(cfg.credentialId);
      resolved.username = credential.user || '';
      if (credential.kind === 'key') {
        resolved.privateKey = credential.privateKey || '';
        resolved.passphrase = credential.passphrase || '';
      } else {
        resolved.password = credential.pass || '';
      }
      resolved.source = 'credential';
    } else {
      resolved.source = 'none';
    }
    resolved.kind = resolved.privateKey ? 'key' : 'password';
    // 本方式消费不了这个类型（例如私钥主凭证接到只吃口令的 RDP/VNC）等同没配凭证：
    // 交给连接入口询问，不能带着空口令去握手（撞服务器失败黑名单，也看不出是没配凭证）。
    resolved.needsPrompt =
      !authKindsFor(methodId).includes(resolved.kind) ||
      (resolved.kind === 'password' && !resolved.password);
    return resolved;
  }

  /**
   * 连接时勾了「记住凭证」：把这次的答案写进该访问方式的凭证设置，之后这条方式不再询问。
   * 只写方式级，不动资产级主凭证；日志只记模式，不记账号与口令。
   */
  async rememberMethodAuth(aid, methodId, answer, { asset, library, signal } = {}) {
    const hit = this.findAsset(aid);
    const methods = { ...hit?.asset.methods };
    const implicitSftp = methodId === 'sftp' && asset && !asset.methods?.sftp && methods.ssh;
    if (!hit || signal?.aborted || (library && library !== this.library)
      || (asset && asset.host !== hit.asset.host) || (!Object.hasOwn(methods, methodId) && !implicitSftp)) {
      throw Object.assign(new Error(this.L('连接已取消', 'Connection canceled')), { code: 'AUTH_CANCELED' });
    }
    const row = { ...methods[methodId] };
    if (answer.mode !== 'credential') this.assertCredentialSecrets(answer);
    const auth = normalizeMethodAuth(
      answer.mode === 'credential'
        ? { use: 'custom', mode: 'credential', credentialId: answer.credentialId }
        : { use: 'custom', mode: 'inline', user: answer.user, pass: answer.pass }
    );
    if (!auth) throw new Error(this.L('凭证信息不完整，无法记住', 'Credential is incomplete; nothing was saved'));
    row.auth = auth;
    methods[methodId] = row;
    const groups = this.data.groups.map((g) => g === hit.group
      ? { ...g, nodes: g.nodes.map((asset) => asset === hit.asset ? { ...asset, methods } : asset) }
      : g);
    await this.replaceData({ ...this.data, groups });
    this.logEvent('info', 'method credential remembered', {
      assetId: aid,
      methodId,
      mode: auth.mode,
    });
    return this.snapshot();
  }

  async createCredential(payload) {
    const credential = normalizeCredential(this.assertCredentialSecrets(payload), null);
    credential.name = credential.name || this.L('未命名凭证', 'Unnamed credential');
    await this.replaceData({ ...this.data, credentials: [...this.data.credentials, credential] });
    this.logEvent('info', 'credential created', {
      credentialId: credential.id,
      name: credential.name,
      kind: credential.kind,
    });
    return this.snapshot();
  }

  /** 换类型即换字段：normalizeCredential 只保留当前 kind 用到的秘密，另一类的旧值自然消失。 */
  async updateCredential(cid, payload) {
    const current = this.requireCredential(cid);
    const index = this.data.credentials.indexOf(current);
    const credential = normalizeCredential(this.assertCredentialSecrets(payload), current);
    credential.name = credential.name || this.L('未命名凭证', 'Unnamed credential');
    const credentials = [...this.data.credentials];
    credentials[index] = credential;
    await this.replaceData({ ...this.data, credentials });
    this.logEvent('info', 'credential updated', {
      credentialId: cid,
      name: credential.name,
      kind: credential.kind,
    });
    return this.snapshot();
  }

  /**
   * 秘密字段超长一律报错，不像名称那样静默截断：粘贴进来的私钥被剪掉只能等到连接时
   * 报「无法解析私钥」，用户在界面上完全看不出内容已经被改过。落库读取仍走归一化回落。
   */
  assertCredentialSecrets(payload) {
    const src = payload && typeof payload === 'object' ? payload : {};
    const labels = {
      user: [this.L('用户名', 'The username'), CREDENTIAL_USER_MAX],
      pass: [this.L('口令', 'The password'), CREDENTIAL_SECRET_MAX],
      privateKey: [this.L('私钥内容', 'The private key'), CREDENTIAL_SECRET_MAX],
      passphrase: [this.L('私钥口令', 'The private key passphrase'), CREDENTIAL_PASSPHRASE_MAX],
    };
    for (const field of Object.keys(labels)) {
      const value = src[field];
      const [label, max] = labels[field];
      if (typeof value === 'string' && value.length > max) {
        throw Object.assign(
          new Error(this.L(`${label}过长，最多 ${max} 个字符`, `${label} is too long — ${max} characters at most`)),
          { code: 'CREDENTIAL_TOO_LONG', field, limit: max }
        );
      }
    }
    return src;
  }

  /** 引用这条凭证的资产数：主凭证与方式级自定义都算。 */
  credentialRefCount(cid) {
    if (!cid) return 0;
    let count = 0;
    (this.data.groups || []).forEach((g) => {
      ((g && g.nodes) || []).forEach((a) => {
        if (!a || typeof a !== 'object') return;
        const methods = a.methods && typeof a.methods === 'object' ? a.methods : {};
        const usedByMethod = Object.keys(methods).some((id) => {
          const auth = methods[id] && methods[id].auth;
          return auth && auth.mode === 'credential' && auth.credentialId === cid;
        });
        const usedByMain = a.auth && a.auth.mode === 'credential' && a.auth.credentialId === cid;
        if (usedByMain || usedByMethod) count += 1;
      });
    });
    return count;
  }

  async deleteCredential(cid) {
    const current = this.requireCredential(cid);
    // 引用不检查就会留下打不开的资产：连接时才炸在「凭证不存在或已被删除」，界面上毫无预兆
    const refs = this.credentialRefCount(cid);
    if (refs) {
      throw Object.assign(
        new Error(this.L(
          `还有 ${refs} 个资产在引用这条凭证，请先在资产里改选其它凭证或改为手填`,
          `${refs} asset(s) still reference this credential; point them at another one or use inline credentials first`
        )),
        { code: 'CREDENTIAL_IN_USE', refs }
      );
    }
    await this.replaceData({ ...this.data, credentials: this.data.credentials.filter((c) => c !== current) });
    this.logEvent('info', 'credential deleted', { credentialId: cid, name: current.name });
    return this.snapshot();
  }

  /** 凭证列表是扁平数组，排序只按参考点插入；beforeId 为空表示移到末尾。 */
  async reorderCredential(p) {
    const fromId = p && p.fromId;
    const moved = this.requireCredential(fromId);
    const beforeId = p && p.beforeId && p.beforeId !== fromId ? p.beforeId : null;
    const before = beforeId ? this.requireCredential(beforeId) : null;
    const credentials = this.data.credentials.filter((credential) => credential !== moved);
    credentials.splice(
      before ? credentials.indexOf(before) : credentials.length,
      0,
      moved
    );
    await this.replaceData({ ...this.data, credentials });
    this.logEvent('info', 'credential moved', { credentialId: fromId, beforeId });
    return this.snapshot();
  }

  /** 最近连接固定保留 50 条，不再开放设置 */
  recentCap() {
    return RECENT_LIMIT;
  }

  async pushRecent(asset, method) {
    if (!asset?.id || !this.findAsset(asset.id)) return null;
    const mid = method && (method.id || method.protocol);
    if (!RECENT_DEFAULT_PORTS.has(mid)) return null;
    // 未登记的访问方式不写最近连接：过去一律回落 3389，等于把未知协议当成 RDP
    const port = (method && method.port) || RECENT_DEFAULT_PORTS.get(mid);
    if (!port) return null;
    const item = {
      id: asset.id,
      name: asset.name,
      icon: asset.icon,
      host: asset.host,
      method: mid,
      port,
      time: Date.now(),
    };
    // One entry per asset+method so SSH/RDP on the same host can both appear
    const recent = (this.data.recent || []).filter((r) => !(r.id === asset.id && r.method === item.method));
    this.data = { ...this.data, recent: [item, ...recent].slice(0, this.recentCap()) };
    this.persistSoon();
    return this.data.recent;
  }

  async removeRecent(id, method) {
    const recent = (this.data.recent || []).filter((r) => !(r.id === id && r.method === method));
    await this.replaceData({ ...this.data, recent });
    return this.data.recent;
  }

  getSettings() {
    return JSON.parse(JSON.stringify({ ...this.data.settings, dataPath: this.dataDir() }));
  }

  /** 日志跟随「存储位置」：与数据文件同级的 logs 目录 */
  logsDir() {
    return path.join(path.dirname(this.file), 'logs');
  }

  /** 背景图片放在数据目录下，跟「存储位置」一起搬，不进设置文件本体 */
  backgroundsDir() {
    const dir = path.join(path.dirname(this.file), 'backgrounds');
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (_) {}
    return dir;
  }

  /** 存储位置不在这里改：换路径必须走主进程的 switchDataPath，它同时搬日志与 AI 会话目录 */
  async updateSettings(patch, expectedLibrary) {
    if (expectedLibrary && this.library !== expectedLibrary) return null;
    const changes = typeof patch === 'function' ? patch(this.getSettings()) : patch;
    await this.replaceData({ ...this.data, settings: { ...this.data.settings, ...changes } });
    return this.getSettings();
  }

  async replaceData(data) {
    await this.persist(data);
    this.data = data;
  }

  /** 备份还原在同一个 runWrite 中写入会话文件与库文件。 */
  async restoreData({ settings, assets, credentials }) {
    const data = { ...this.data, settings: { ...this.data.settings, ...settings } };
    if (assets !== null) {
      data.groups = this.parseGroups(assets);
    }
    if (credentials !== null) {
      data.credentials = this.parseCredentials(credentials);
    }
    if (assets !== null) this.normalizeTree(data);
    if (assets !== null || credentials !== null) {
      const ids = new Set(data.credentials.map((c) => c.id));
      for (const group of data.groups) {
        for (const asset of group.nodes) {
          const auths = [asset.auth, ...Object.values(asset.methods || {}).map((m) => m.auth)];
          if (auths.some((auth) => auth?.mode === 'credential' && !ids.has(auth.credentialId))) {
            this.logEvent('warn', 'restore rejected: missing credential', { assetId: asset.id });
            throw Object.assign(new Error(this.L(
              '恢复后部分资产将缺少凭证，请同时恢复匹配的资产和凭证',
              'Some assets would lose their credentials. Restore matching assets and credentials together.'
            )), { code: 'BACKUP_MISSING_CREDENTIAL' });
          }
        }
      }
    }
    await this.replaceData(data);
  }

  checkImportIds(items, seen = new Set()) {
    for (const item of items) {
      if (typeof item?.id !== 'string' || !item.id.trim() || seen.has(item.id)) {
        this.logEvent('warn', 'restore rejected: invalid or duplicate ID');
        throw Object.assign(new Error(this.L('备份中存在无效或重复的标识', 'Invalid or duplicate ID in backup')), {
          code: 'BACKUP_BAD_FORMAT',
        });
      }
      seen.add(item.id);
    }
  }

  parseGroups(jsonText) {
    const groups = JSON.parse(jsonText);
    if (!Array.isArray(groups) || groups.some((g) => !g || typeof g !== 'object' || !g.id)) {
      throw new Error(this.L('导入内容不是有效的分组列表', 'Not a valid group list'));
    }
    // 导入内容是外部输入，与读库走同一条收敛，脏值不能绕过校验直接进运行时
    this.checkImportIds(groups);
    const assetIds = new Set();
    for (const group of groups) {
      if (group.nodes == null) group.nodes = [];
      if (!Array.isArray(group.nodes)) throw new Error(this.L('无效的资产列表', 'Invalid asset list'));
      this.checkImportIds(group.nodes, assetIds);
      group.nodes.forEach((asset) => this.assertAssetAuth(asset));
      normalizeAssets(group.nodes);
    }
    return groups;
  }

  async importGroups(jsonText) {
    await this.restoreData({ assets: jsonText, credentials: null });
    return this.snapshot();
  }

  /** 备份用的凭证导出：带秘密字段，只在加密包内出现，绝不进快照。 */
  exportCredentials() {
    return (this.data.credentials || []).map((c) => normalizeCredential(c, c));
  }

  parseCredentials(jsonText) {
    const parsed = JSON.parse(jsonText);
    if (!Array.isArray(parsed) || parsed.some((c) => !c || typeof c !== 'object' || !c.id)) {
      throw new Error(this.L('导入内容不是有效的凭证列表', 'Not a valid credential list'));
    }
    // 保留原 id：资产里的 credentialId 只有在不换主键的情况下才还指得上
    this.checkImportIds(parsed);
    return parsed.map((c) => normalizeCredential(this.assertCredentialSecrets(c), c));
  }

  async importCredentials(jsonText) {
    await this.restoreData({ assets: null, credentials: jsonText });
    return this.snapshot();
  }
}

module.exports = {
  AssetStore,
  authKindsFor,
  cleanHexColor,
  sanitizeTerminalTheme,
  cleanSettings,
  clampedLogTotalMb,
  clampedZoom,
  cleanOpacity,
  SETTING_THEMES,
  SETTING_FONT_SIZES,
  CREDENTIAL_SECRET_MAX,
  RECENT_LIMIT,
  LOG_TOTAL_DEFAULT_MB,
  LOG_TOTAL_MIN_MB,
  LOG_TOTAL_MAX_MB,
};
