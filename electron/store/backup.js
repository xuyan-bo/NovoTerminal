/**
 * 备份包：把「应用设置 / 资产数据 / AI 会话」整理成 zip，再整包加密为一个可跨机器搬运的文件。
 *
 * 不能复用 AssetStore 的 safeStorage：DPAPI/Keychain 与机器绑定，换台机器解不开。
 * 这里用密码派生密钥（scrypt）+ AES-256-GCM，同一密码在任何平台都能解。
 * zip 只用 Node 内置 zlib 手写最小实现——现有 7zip-bin/extract-zip 都是 electron 的间接
 * devDependency，打包时不会随生产依赖进入安装包，运行时并不可用，因此不引依赖。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Worker, parentPort, workerData } = require('node:worker_threads');

/** 包格式标识（同时作为 GCM 的 AAD，被认证，防止换头） */
const MAGIC = Buffer.from('NTBK1', 'ascii');
const FORMAT = 'novoterminal-backup';
const FORMAT_VERSION = 1;
const AI_DIR = 'ai-sessions';
const AI_INDEX = 'index.list';
const MANIFEST = 'manifest.json';
const SETTINGS_ENTRY = 'settings.json';
const ASSETS_ENTRY = 'assets.json';
const CREDENTIALS_ENTRY = 'credentials.json';
const AI_PREFIX = 'ai-sessions/';
const ATTACHMENT_DIR = 'ai-uploads';
const ATTACHMENT_PREFIX = ATTACHMENT_DIR + '/';
const ATTACHMENT_ID = /^[a-f0-9]{32}$/;
/** scrypt 参数：N=2^14 时内存约 16MB，单次派生几十毫秒，适合交互式备份 */
const SCRYPT = { N: 1 << 14, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LEN = 32;
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const MIN_PASSWORD = 6;
const MAX_PASSWORD = 256;
/** 凭证单独成类：资产里的 credentialId 只有跟凭证库一起搬运才不会在还原后指空 */
const CATEGORIES = ['settings', 'assets', 'credentials', 'ai'];
/** 允许从备份包还原的设置项；dataPath 不在其中（由本机决定），其余未知键一并丢弃，避免备份包注入任意设置 */
const RESTORE_SETTINGS_KEYS = [
  'theme',
  'lang',
  'zoom',
  'font',
  'closeAction',
  'autoUpdateCheck',
  'skippedUpdateVersion',
  'autoLaunch',
  'bgPreset',
  'bgCustom',
  'accentColor',
  'accentCustom',
  'fontSize',
  'uiOpacity',
  'terminalTheme',
  'logTotalMb',
  'network',
  'ai',
  'shortcuts',
  'homeDashboard',
];

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function bufferize(data) {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  return Buffer.from(data);
}

/* ------------------------------- minimal zip ------------------------------- */

let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    CRC_TABLE = t;
  }
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

function dosDateTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

/** 写出一个标准 zip（条目用 deflate，UTF-8 文件名）；条目名一律用 '/' 分隔。 */
function writeZip(entries) {
  const { time, date } = dosDateTime(new Date());
  const parts = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = bufferize(entry.data);
    const comp = zlib.deflateRawSync(raw);
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);

    offset += local.length + nameBuf.length + comp.length;
  }

  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...parts, centralBuf, eocd]);
}

/** 读回 zip（支持 store/deflate 两种压缩方法）。 */
function readZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw fail('BACKUP_BAD_FORMAT', 'not a zip');
  const min = Math.max(0, buf.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50 && i + 22 + buf.readUInt16LE(i + 20) === buf.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw fail('BACKUP_BAD_FORMAT', 'zip end record not found');
  const count = buf.readUInt16LE(eocd + 10);
  const centralStart = buf.readUInt32LE(eocd + 16);
  const centralEnd = centralStart + buf.readUInt32LE(eocd + 12);
  if (buf.readUInt16LE(eocd + 4) || buf.readUInt16LE(eocd + 6)
    || buf.readUInt16LE(eocd + 8) !== count || centralEnd > eocd) {
    throw fail('BACKUP_BAD_FORMAT', 'invalid zip directory range');
  }
  let ptr = centralStart;
  const out = [];
  const names = new Set();
  for (let i = 0; i < count; i += 1) {
    if (ptr + 46 > centralEnd || buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw fail('BACKUP_BAD_FORMAT', 'corrupt central directory');
    }
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const rawSize = buf.readUInt32LE(ptr + 24);
    const expectedCrc = buf.readUInt32LE(ptr + 16);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOff = buf.readUInt32LE(ptr + 42);
    const next = ptr + 46 + nameLen + extraLen + commentLen;
    if (next > centralEnd || localOff + 30 > centralStart || buf.readUInt32LE(localOff) !== 0x04034b50) {
      throw fail('BACKUP_BAD_FORMAT', 'invalid zip entry range');
    }
    const name = buf.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    if (names.has(name) || (buf.readUInt16LE(ptr + 8) & 1) || buf.readUInt16LE(localOff + 8) !== method) {
      throw fail('BACKUP_BAD_FORMAT', 'invalid zip entry');
    }
    names.add(name);
    // 数据起点按本地头的名字/扩展长度算，可能与中央目录不同
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > centralStart) throw fail('BACKUP_BAD_FORMAT', 'invalid zip payload range');
    const comp = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = Buffer.from(comp);
    else if (method === 8) {
      try {
        data = zlib.inflateRawSync(comp, { maxOutputLength: Math.max(1, rawSize) });
      } catch (_) {
        throw fail('BACKUP_BAD_FORMAT', 'invalid compressed entry');
      }
    }
    else throw fail('BACKUP_BAD_FORMAT', 'unsupported compression method ' + method);
    if (data.length !== rawSize || crc32(data) !== expectedCrc) throw fail('BACKUP_BAD_FORMAT', 'zip entry checksum mismatch');
    out.push({ name, data });
    ptr = next;
  }
  if (ptr !== centralEnd) throw fail('BACKUP_BAD_FORMAT', 'invalid zip directory size');
  return out;
}

/* ------------------------------- crypto ------------------------------- */

function deriveKey(password, salt) {
  return crypto.scryptSync(Buffer.from(String(password), 'utf8'), salt, KEY_LEN, SCRYPT);
}

function encrypt(zipBuf, password) {
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = deriveKey(password, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(MAGIC);
  const body = Buffer.concat([cipher.update(zipBuf), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body]);
}

function decrypt(buf, password) {
  const head = MAGIC.length + SALT_LEN + IV_LEN + TAG_LEN;
  if (!Buffer.isBuffer(buf) || buf.length <= head || !buf.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw fail('BACKUP_BAD_FORMAT', 'not a NovoTerminal backup');
  }
  const salt = buf.subarray(MAGIC.length, MAGIC.length + SALT_LEN);
  const iv = buf.subarray(MAGIC.length + SALT_LEN, MAGIC.length + SALT_LEN + IV_LEN);
  const tag = buf.subarray(MAGIC.length + SALT_LEN + IV_LEN, head);
  const body = buf.subarray(head);
  const key = deriveKey(password, salt);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(MAGIC);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch (_) {
    throw fail('BACKUP_PASSWORD', 'wrong password or corrupted file');
  }
}

/* ------------------------------- collect / restore ------------------------------- */

/** 会话目录尚未创建时没有数据可导出，读取过程中丢失的子目录视为导出失败。 */
function listFiles(root, rel = '', out = []) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch (error) {
    if (rel || error.code !== 'ENOENT') throw error;
    return out;
  }
  for (const e of entries) {
    const next = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) listFiles(root, next, out);
    else if (e.isFile()) out.push(next);
  }
  return out;
}

function attachmentPayloadName(id, metadata) {
  let meta;
  try { meta = JSON.parse(metadata.toString('utf8')); }
  catch (_) { throw fail('BACKUP_BAD_FORMAT', 'invalid AI attachment metadata'); }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw fail('BACKUP_BAD_FORMAT', 'invalid AI attachment metadata');
  }
  const name = meta?.storedName ?? id + '.bin';
  if (typeof name === 'string' && !/[\\/:*?"<>|\x00-\x1f]/.test(name)
    && (name === id + '.bin' || name.startsWith(id + '-'))) return name;
  throw fail('BACKUP_BAD_FORMAT', 'invalid AI attachment filename');
}

function collectAttachmentIds(data, ids) {
  let record;
  try { record = JSON.parse(data.toString('utf8')); } catch (_) { return; }
  if (Array.isArray(record?.draftAttachmentIds)) {
    for (const id of record.draftAttachmentIds) if (typeof id === 'string' && ATTACHMENT_ID.test(id)) ids.add(id);
  }
  if (!Array.isArray(record?.messages)) return;
  for (const message of record.messages) {
    if (!Array.isArray(message?.attachments)) continue;
    for (const att of message.attachments) if (typeof att?.id === 'string' && ATTACHMENT_ID.test(att.id)) ids.add(att.id);
  }
}

function normalizeInclude(include) {
  const wanted = Array.isArray(include) ? include.filter((c) => CATEGORIES.includes(c)) : [];
  return CATEGORIES.filter((c) => wanted.includes(c));
}

/** 整理所选类别 → zip → 加密，返回可直接落盘的 Buffer。 */
function packBackup({ store, include, password, appVersion }) {
  const cats = normalizeInclude(include);
  if (!cats.length) throw fail('BACKUP_EMPTY', 'nothing selected to export');
  const snap = store.snapshot();
  const entries = [];
  const counts = {};

  if (cats.includes('settings') && snap.settings) {
    // dataPath 与 fileEditor 都是本机路径，带到另一台机器只会指向不存在的目录或程序；
    // 背景图同理：文件留在原机器的数据目录里，导出只带设置不带图
    const settings = { ...snap.settings };
    delete settings.dataPath;
    delete settings.fileEditor;
    delete settings.bgImage;
    entries.push({ name: SETTINGS_ENTRY, data: Buffer.from(JSON.stringify(settings, null, 2), 'utf8') });
  }
  if (cats.includes('assets')) {
    const groups = snap.groups || [];
    entries.push({ name: ASSETS_ENTRY, data: Buffer.from(JSON.stringify(groups, null, 2), 'utf8') });
    counts.groups = groups.length;
    counts.assets = groups.reduce((n, g) => n + ((g && g.nodes ? g.nodes.length : 0)), 0);
  }
  if (cats.includes('credentials')) {
    // 资产里的 credentialId 必须和凭证库一起搬运，否则还原后每条引用型资产都只能在连接时报「凭证不存在」
    const credentials = store.exportCredentials();
    entries.push({ name: CREDENTIALS_ENTRY, data: Buffer.from(JSON.stringify(credentials, null, 2), 'utf8') });
    counts.credentials = credentials.length;
  }
  if (cats.includes('ai')) {
    const root = path.join(store.dataDir(), AI_DIR);
    // index.list 是可重建的摘要缓存，不随包搬运（还原后 mtime 全变，带了也得重建），也不计入会话数
    const files = listFiles(root).filter((rel) => path.basename(rel) !== AI_INDEX);
    const ids = new Set();
    for (const rel of files) {
      const data = fs.readFileSync(path.join(root, rel));
      entries.push({ name: AI_PREFIX + rel, data });
      if (rel.endsWith('.json')) collectAttachmentIds(data, ids);
    }
    const attachmentDir = path.join(store.dataDir(), ATTACHMENT_DIR);
    for (const id of ids) {
      const metaName = id + '.json';
      let metadata;
      try {
        metadata = fs.readFileSync(path.join(attachmentDir, metaName));
      } catch (error) {
        // Temporary attachments can expire after a conversation has been recorded.
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      const name = attachmentPayloadName(id, metadata);
      try {
        const data = fs.readFileSync(path.join(attachmentDir, name));
        entries.push({ name: ATTACHMENT_PREFIX + metaName, data: metadata });
        entries.push({ name: ATTACHMENT_PREFIX + name, data });
      } catch (error) {
        if (error.code === 'ENOENT') throw fail('BACKUP_ATTACHMENT_MISSING', 'AI attachment payload missing');
        throw error;
      }
    }
    counts.sessions = files.length;
  }

  const manifest = {
    format: FORMAT,
    version: FORMAT_VERSION,
    appVersion: String(appVersion || ''),
    createdAt: Date.now(),
    categories: cats,
    counts,
  };
  entries.unshift({ name: MANIFEST, data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') });
  return encrypt(writeZip(entries), password);
}

function runBackupWorker(operation, payload) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { operation, payload } });
    worker.once('message', ({ result, error }) => {
      if (error) reject(Object.assign(new Error(error.message), { code: error.code }));
      else resolve(result);
    });
    worker.once('error', reject);
    worker.once('exit', (code) => reject(fail('BACKUP_WORKER', `backup worker exited (${code})`)));
  });
}

async function packBackupInWorker({ store, include, password, appVersion }) {
  const cats = normalizeInclude(include);
  if (!cats.length) throw fail('BACKUP_EMPTY', 'nothing selected to export');
  const snapshot = {
    settings: cats.includes('settings') ? store.getSettings() : null,
    groups: cats.includes('assets') ? store.getGroups() : [],
  };
  const credentials = cats.includes('credentials') ? store.exportCredentials() : [];
  const dataDir = cats.includes('ai') ? store.dataDir() : null;
  return runBackupWorker('pack', { include: cats, snapshot, credentials, dataDir, password, appVersion });
}

async function unpackBackupInWorker({ data, password }) {
  const result = await runBackupWorker('unpack', { data, password });
  // Worker IPC 将 Buffer 反序列化为 Uint8Array。主进程恢复原接口，复用转移后的内存。
  for (const entry of result.entries) entry.data = Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
  return result;
}

/** 解密 + 解包，返回 manifest 与全部条目。 */
function unpackBackup({ data, password }) {
  const entries = readZip(decrypt(bufferize(data), password));
  const man = entries.find((e) => e.name === MANIFEST);
  if (!man) throw fail('BACKUP_BAD_FORMAT', 'manifest missing');
  let manifest;
  try {
    manifest = JSON.parse(man.data.toString('utf8'));
  } catch (_) {
    throw fail('BACKUP_BAD_FORMAT', 'manifest unreadable');
  }
  if (!manifest || manifest.format !== FORMAT) throw fail('BACKUP_BAD_FORMAT', 'unknown backup format');
  return { manifest, entries };
}

/**
 * 还原：只处理包里实际存在的类别。
 * 设置、资产与凭证为覆盖（dataPath 不动），AI 会话按文件叠加（同名覆盖、其余保留）。
 */
/** 备份条目落盘前各自解一遍：坏包不该只恢复一半（两条 import 都会当场 persist）。 */
function readEntryList(entry, label) {
  if (!entry) return null;
  const text = entry.data.toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    throw fail('BACKUP_BAD_FORMAT', label + ' unreadable');
  }
  if (!Array.isArray(parsed) || parsed.some((x) => !x || typeof x !== 'object' || !x.id)) {
    throw fail('BACKUP_BAD_FORMAT', label + ' is not a valid list');
  }
  return text;
}

function restoreBackup({ store, entries, expectedDir = store.dataDir(), beforeAiRestore }) {
  return store.runWrite(() => restoreIntoLibrary(store, entries, expectedDir, beforeAiRestore));
}

async function restoreIntoLibrary(store, entries, expectedDir, beforeAiRestore) {
  const activeDir = store.dataDir();
  if (path.resolve(activeDir) !== path.resolve(expectedDir)) {
    throw fail('BACKUP_LIBRARY_CHANGED', 'The active data library changed during backup import');
  }
  const summary = { settings: false, assets: false, credentials: false, aiSessions: 0 };
  const byName = new Map(entries.map((e) => [e.name, e]));
  const assetsJson = readEntryList(byName.get(ASSETS_ENTRY), 'assets');
  const credentialsJson = readEntryList(byName.get(CREDENTIALS_ENTRY), 'credentials');

  let settings;
  const settingsEntry = byName.get(SETTINGS_ENTRY);
  if (settingsEntry) {
    const { cleanSettings } = require('@/electron/store/settings');
    let incoming;
    try {
      incoming = JSON.parse(settingsEntry.data.toString('utf8'));
    } catch (_) {
      throw fail('BACKUP_BAD_FORMAT', 'settings unreadable');
    }
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
      throw fail('BACKUP_BAD_FORMAT', 'settings must be an object');
    }
    const clean = {};
    for (const key of RESTORE_SETTINGS_KEYS) {
      if (Object.hasOwn(incoming, key)) clean[key] = incoming[key];
    }
    // 备份包是外部文件：设置字段与设置页保存走同一道清洗，脏值不能绕过边界直接落库
    // homeDashboard 只放布局与资产 id，渲染端 loadDashboard 会逐字段归一，
    // 这里直接透传，避免主进程再维护一份网格规则
    settings = cleanSettings(clean);
  }

  const dataDir = fs.realpathSync(activeDir);
  const aiEntries = [...byName.values()].filter((entry) => entry.name.startsWith(AI_PREFIX));
  const attachmentEntries = [];
  for (const entry of byName.values()) {
    if (!entry.name.startsWith(ATTACHMENT_PREFIX)) continue;
    const name = entry.name.slice(ATTACHMENT_PREFIX.length);
    const id = name.slice(0, -5);
    if (!name.endsWith('.json') || !ATTACHMENT_ID.test(id)) continue;
    const payload = byName.get(ATTACHMENT_PREFIX + attachmentPayloadName(id, entry.data));
    if (!payload) throw fail('BACKUP_BAD_FORMAT', 'AI attachment payload missing');
    attachmentEntries.push(entry, payload);
  }
  let staging;
  const staged = [];
  const applied = [];
  let finishAiRestore;
  let committed = false;
  try {
    for (const entry of [...attachmentEntries, ...aiEntries]) {
      const parts = entry.name.split('/');
      if (parts.some((part) => !part || part === '.' || part === '..' || /[\\:\0]/.test(part))) continue;
      staging ||= fs.mkdtempSync(path.join(dataDir, '.restore-'));
      const next = path.join(staging, String(staged.length));
      await fs.promises.writeFile(next, entry.data);
      staged.push({ parts, next, dest: path.join(dataDir, ...parts), previous: null, session: parts[0] === AI_DIR });
    }
    // 临时文件写完后再校验、备份当前目标并原子替换，期间不能让其他会话写入插进来。
    for (const item of staged) {
      const { parts, dest, next } = item;
      let dir = dataDir;
      for (const part of parts.slice(0, -1)) {
        dir = path.join(dir, part);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir);
        if (fs.realpathSync(dir) !== dir || !fs.statSync(dir).isDirectory()) {
          throw fail('BACKUP_BAD_FORMAT', 'invalid AI session directory');
        }
      }
      const current = fs.lstatSync(dest, { throwIfNoEntry: false });
      if (current && !current.isFile()) throw fail('BACKUP_BAD_FORMAT', 'invalid AI session file');
      if (current) {
        item.previous = next + '.bak';
        fs.copyFileSync(dest, item.previous);
      }
    }
    const sessionPaths = staged.filter((item) => item.session).map((item) => path.relative(path.join(dataDir, AI_DIR), item.dest));
    if (sessionPaths.length) finishAiRestore = beforeAiRestore?.(sessionPaths);
    for (const item of staged) {
      fs.renameSync(item.next, item.dest);
      applied.push(item);
    }
    if (settingsEntry || assetsJson !== null || credentialsJson !== null) {
      await store.restoreData({ settings, assets: assetsJson, credentials: credentialsJson });
    }
    committed = true;
  } catch (error) {
    const rollbackErrors = [];
    for (const { dest, previous } of applied.reverse()) {
      try {
        if (previous) fs.renameSync(previous, dest);
        else fs.unlinkSync(dest);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length) {
      store.logEvent('error', 'backup rollback incomplete', { staging, count: rollbackErrors.length });
      staging = null;
      throw Object.assign(new AggregateError([error, ...rollbackErrors], 'backup rollback incomplete'), {
        code: 'BACKUP_ROLLBACK',
      });
    }
    throw error;
  } finally {
    try { finishAiRestore?.(committed); }
    catch (error) { store.logEvent('warn', 'backup restore finalization failed', { committed, code: error.code }); }
    if (staging) {
      try { await fs.promises.rm(staging, { recursive: true, force: true }); }
      catch (error) { store.logEvent('warn', 'backup staging cleanup failed', { code: error.code }); }
    }
  }
  summary.settings = !!settingsEntry;
  summary.credentials = credentialsJson !== null;
  summary.assets = assetsJson !== null;
  summary.aiSessions = applied.filter((item) => item.session).length;
  return summary;
}

module.exports = {
  packBackup,
  packBackupInWorker,
  unpackBackup,
  unpackBackupInWorker,
  restoreBackup,
  MIN_PASSWORD,
  MAX_PASSWORD,
};

if (parentPort && workerData?.operation) {
  try {
    const { operation, payload } = workerData;
    if (operation === 'pack') {
      const { snapshot, credentials, dataDir, ...options } = payload;
      const store = { snapshot: () => snapshot, exportCredentials: () => credentials, dataDir: () => dataDir };
      const data = packBackup({ ...options, store });
      const result = Uint8Array.from(data);
      parentPort.postMessage({ result }, [result.buffer]);
    } else if (operation === 'unpack') {
      const result = unpackBackup(payload);
      const transfer = result.entries.map((entry) => {
        entry.data = Uint8Array.from(entry.data);
        return entry.data.buffer;
      });
      parentPort.postMessage({ result }, transfer);
    }
  } catch (error) {
    parentPort.postMessage({ error: { message: error.message, code: error.code } });
  }
}
