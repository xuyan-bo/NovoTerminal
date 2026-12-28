const fs = require('fs');
const path = require('path');
const { randomUUID } = require('node:crypto');

const LEVEL_ORDER = { error: 0, warn: 1, info: 2 };
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_TOTAL_DEFAULT_BYTES = 20 * 1024 * 1024;
const LOG_QUERY_MAX_LIMIT = 500;
const LOG_FLUSH_MS = 40;
const LOG_BATCH_ENTRIES = 256;
const FILTER_YIELD_LINES = 512;
const HEAD_PROBE_BYTES = 64;
const LOG_PAGE_READ_GAP = 16 * 1024;
const SENSITIVE_KEYS = new Set([
  'password',
  'pass',
  'passwd',
  'secret',
  'token',
  'apikey',
  'secretkey',
  'privatekey',
  'privatekeypath',
  'privatekeypassphrase',
  'passphrase',
  'answers',
  'responses',
  'cookie',
  '_password',
  '_pass',
  'credential',
  // Node 的 child_process 失败会把整条命令行挂到错误对象上（err.cmd / err.args），
  // 外置 RDP 的 /p: 明文就在里面，一旦有人把错误对象当 meta 传进来也不能落盘
  'args',
  'cmd',
  'command',
  'spawnargs',
]);

/**
 * 命令行形态的口令参数：xfreerdp/wfreerdp 的 /p:、cmdkey 的 /pass:，出现在任何字符串值里都先遮掉。
 * 口令可以带空格，所以一直遮到下一个「/旗标:」或行尾；含 / 的口令会被整段遮掉，
 * 但不能顺手把后面的 /size: /bpp: 这些诊断信息一起吃掉。
 */
const CLI_SECRET_RE = /(\/(?:p|pass|password|predipwd):)((?:[^\/\r\n]|\/(?![a-zA-Z][a-zA-Z0-9]*:))*)/gi;

function scrubCliSecrets(text) {
  return String(text).replace(CLI_SECRET_RE, '$1[redacted]');
}

function redactToolOutput(text) {
  return scrubCliSecrets(text ?? '')
    .replace(/(-----BEGIN [^\r\n]*PRIVATE KEY-----)[\s\S]*?(?:-----END [^\r\n]*PRIVATE KEY-----|$)/g, '$1 [redacted]')
    .replace(/^(.*?\b(?:requirepass|masterauth|sentinel\s+auth-pass\s+\S+)\s+).+$/gim, '$1[redacted]')
    .replace(/^(.*?\b(?:[\w-]*(?:PASSWORD|PASSWD|SECRET|API_KEY|ACCESS_TOKEN|PRIVATE_KEY)|MINIO_ROOT_USER)\s*[:=]\s*).+$/gim, '$1[redacted]');
}

/** Log entries are technical facts (host/port/code/duration) — never credentials. */
function sanitizeMeta(meta, ancestors = new WeakSet()) {
  if (meta == null) return undefined;
  const t = typeof meta;
  if (t === 'string') return redactToolOutput(meta);
  if (t === 'number' || t === 'boolean') return meta;
  if (t === 'object') {
    if (ancestors.has(meta)) return '[circular]';
    ancestors.add(meta);
    const out = Array.isArray(meta) ? meta.map((value) => sanitizeMeta(value, ancestors)) : {};
    if (!Array.isArray(meta)) {
      for (const k of Object.keys(meta)) {
        out[k] = SENSITIVE_KEYS.has(String(k).toLowerCase()) ? '[redacted]' : sanitizeMeta(meta[k], ancestors);
      }
    }
    ancestors.delete(meta);
    return out;
  }
  return undefined;
}

function readEntry(buf, start, end) {
  try {
    const entry = JSON.parse(buf.toString('utf8', start, end));
    if (entry && typeof entry.time === 'number') return entry;
  } catch (_) {}
  return null;
}

function makeTester(level, needle) {
  return (e) => {
    if (!e || typeof e.time !== 'number') return false;
    if (level && e.level !== level) return false;
    if (
      needle &&
      !(
        String(e.message).toLowerCase().includes(needle) ||
        JSON.stringify(e.meta || {}).toLowerCase().includes(needle)
      )
    ) {
      return false;
    }
    return true;
  };
}

/**
 * Persistent log sink: append-only app.log with size-based rotation. Single
 * instance created in main; managers receive a bound `log` callback so connection
 * lifecycles can record key events.
 * Disk use is capped by totalBytes (current file + rotated copies), single file by maxBytes.
 * Queries read the files instead of a memory ring, so the viewer can page through the
 * whole retained history. Each file keeps an incremental byte-offset index of its lines:
 * the index only ever extends over newly appended bytes, total is the number of indexed
 * lines, and a page reads just the bytes of the lines it shows. Filtered queries keep the
 * matching line numbers per condition and only test the lines appended since the last query.
 */
class LogStore {
  constructor({ dir, maxBytes = LOG_MAX_BYTES, totalBytes = LOG_TOTAL_DEFAULT_BYTES, onNew } = {}) {
    this.dir = dir;
    this.maxBytes = maxBytes;
    this.totalBytes = totalBytes;
    this.keepBackups = this._backupCount(totalBytes);
    this.onNew = onNew || (() => {});
    this._indexMap = new Map(); // file -> { size, mtime, head, starts, ends, scanPos, key, ranges, upto }
    this._entries = [];
    this._flushTimer = null;
    this._writes = Promise.resolve();
    this._moves = 0;
    this.logFile = path.join(dir, 'app.log');
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (_) {}
  }

  _backupCount(totalBytes) {
    return Math.max(1, Math.floor(totalBytes / this.maxBytes) - 1);
  }

  /** 日志总量改变后立即按新上限淘汰多余的历史文件 */
  setTotalBytes(totalBytes) {
    return this._afterWrites(() => this._setTotalBytes(totalBytes));
  }

  _setTotalBytes(totalBytes) {
    const n = Number(totalBytes);
    if (!Number.isFinite(n) || n <= 0) return this.totalBytes;
    this.totalBytes = n;
    this.keepBackups = this._backupCount(n);
    try {
      for (const name of this._rotatedNames()) {
        if (Number(name.slice('app.log.'.length)) <= this.keepBackups) continue;
        try { fs.rmSync(path.join(this.dir, name), { force: true }); }
        catch (error) { console.error('[log] retention cleanup failed', error.message); }
      }
    } catch (error) { console.error('[log] retention enumeration failed', error.message); }
    this._forget();
    return this.totalBytes;
  }

  _rotatedNames() {
    try {
      return fs.readdirSync(this.dir).filter((name) => /^app\.log\.[1-9]\d*$/.test(name));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  /** 日志目录跟随「存储位置」：后续写入与查询都指向新目录 */
  setDir(dir) {
    return this._afterWrites(() => this._setDir(dir));
  }

  _setDir(dir) {
    if (!dir || dir === this.dir) return this.dir;
    this.dir = dir;
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (_) {}
    this.logFile = path.join(dir, 'app.log');
    this._forget();
    return this.dir;
  }

  moveDir(dir, migrate) {
    this._moves++;
    return this._afterWrites(async () => {
      try {
        return await migrate();
      } finally {
        this._setDir(dir);
        this._moves--;
      }
    });
  }

  _forget() {
    this._indexMap.clear();
  }

  async _readRange(file, pos, len) {
    if (len <= 0) return Buffer.alloc(0);
    const fd = await fs.promises.open(file, 'r');
    try {
      const buf = Buffer.allocUnsafe(len);
      let offset = 0;
      while (offset < len) {
        const { bytesRead } = await fd.read(buf, offset, len - offset, pos + offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      return buf.subarray(0, offset);
    } finally {
      await fd.close();
    }
  }

  async _readHead(file, n) {
    try {
      return await this._readRange(file, 0, n);
    } catch (_) {
      return Buffer.alloc(0);
    }
  }

  /**
   * 行字节索引。追加只会让文件变长、mtime 变新、开头字节不动，三条同时成立才敢只扫
   * 尾部；轮转把旧文件改名进来、切换存储位置把历史拼接进来，都会落到整份重建分支。
   */
  async _index(file) {
    let st;
    try {
      st = await fs.promises.stat(file);
    } catch (_) {
      this._indexMap.delete(file);
      return null;
    }
    const prev = this._indexMap.get(file);
    if (prev && prev.size === st.size && prev.mtime === st.mtimeMs) return prev;
    const grown =
      prev &&
      prev.scanPos > 0 &&
      st.size > prev.size &&
      st.mtimeMs >= prev.mtime &&
      prev.head.length > 0 &&
      (await this._readHead(file, prev.head.length)).equals(prev.head);
    let e;
    if (grown) {
      e = { ...prev, size: st.size, mtime: st.mtimeMs };
    } else {
      e = {
        size: st.size,
        mtime: st.mtimeMs,
        head: await this._readHead(file, Math.min(HEAD_PROBE_BYTES, st.size)),
        starts: [],
        ends: [],
        scanPos: 0,
        key: '',
        ranges: [],
        upto: 0,
      };
    }
    try {
      await this._scan(e, file, e.scanPos);
    } catch (_) {
      return grown ? prev : null;
    }
    this._indexMap.set(file, e);
    return e;
  }

  /** 只索引以换行收尾的有效记录，截断尾行等下次查询再检查。 */
  async _scan(e, file, from) {
    if (e.size <= from) return;
    const buf = await this._readRange(file, from, e.size - from);
    let pos = 0;
    let scanned = 0;
    for (;;) {
      const nl = buf.indexOf(0x0a, pos);
      if (nl < 0) break;
      if (nl > pos && readEntry(buf, pos, nl)) {
        e.starts.push(from + pos);
        e.ends.push(from + nl);
      }
      pos = nl + 1;
      if (++scanned % 4096 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    e.scanPos = from + pos;
  }

  /** 过滤命中行号：条件不变时只测试上次之后新增的行 */
  async _matched(e, file, key, test) {
    if (e.key !== key) {
      e.key = key;
      e.ranges = [];
      e.upto = 0;
    }
    const len = e.starts.length;
    if (e.upto >= len) return e.ranges;
    const a = e.starts[e.upto];
    let buf;
    try {
      buf = await this._readRange(file, a, e.ends[len - 1] + 1 - a);
    } catch (_) {
      return e.ranges;
    }
    for (let n = e.upto; n < len; n++) {
      const entry = readEntry(buf, e.starts[n] - a, e.ends[n] - a);
      if (test(entry)) e.ranges.push(n);
      if ((n - e.upto + 1) % FILTER_YIELD_LINES === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    e.upto = len;
    return e.ranges;
  }

  _seq(from, to) {
    const out = [];
    for (let n = from; n < to; n++) out.push(n);
    return out;
  }

  /** 合并相邻的命中行，跳过两组记录之间的大段未命中内容。 */
  async _pick(e, file, idx) {
    const out = [];
    if (!e || !idx.length) return out;
    let first = 0;
    while (first < idx.length) {
      let next = first + 1;
      while (next < idx.length && e.starts[idx[next]] - e.ends[idx[next - 1]] <= LOG_PAGE_READ_GAP) next++;
      const start = e.starts[idx[first]];
      let buf;
      try {
        buf = await this._readRange(file, start, e.ends[idx[next - 1]] + 1 - start);
      } catch (_) {
        return out;
      }
      for (; first < next; first++) {
        const line = idx[first];
        const entry = readEntry(buf, e.starts[line] - start, e.ends[line] - start);
        if (entry) out.push(entry);
      }
    }
    return out;
  }

  log(level, source, message, meta) {
    const entry = {
      id: randomUUID(),
      time: Date.now(),
      level: LEVEL_ORDER[level] !== undefined ? level : 'info',
      source: source || 'sys',
      message: redactToolOutput(message == null ? '' : String(message)),
      meta: sanitizeMeta(meta),
    };
    this.append(entry);
    return entry;
  }

  info(source, message, meta) {
    return this.log('info', source, message, meta);
  }

  warn(source, message, meta) {
    return this.log('warn', source, message, meta);
  }

  error(source, message, meta) {
    return this.log('error', source, message, meta);
  }

  /** 从磁盘按分页取样：默认跨文件从新到旧、文件内从尾到头，order:'asc' 整体反向，只解析当前页需要的行 */
  list(filter = {}) {
    return this._afterWrites(() => this._list(filter));
  }

  async _list(filter) {
    const limit = Math.min(LOG_QUERY_MAX_LIMIT, Math.max(1, Math.floor(Number(filter.limit)) || 200));
    const offset = Math.max(0, Math.floor(Number(filter.offset) || 0));
    const asc = filter.order === 'asc';
    const level = filter.level && LEVEL_ORDER[filter.level] !== undefined ? filter.level : '';
    const needle = String(filter.keyword || '').trim().toLowerCase();
    const hasFilter = Boolean(level || needle);
    const key = level + '|' + needle;
    const test = hasFilter ? makeTester(level, needle) : null;
    const files = [];
    let total = 0;
    for (let i = 0; i <= this.keepBackups; i++) {
      const file = i ? this.logFile + '.' + i : this.logFile;
      const index = await this._index(file);
      if (!index) continue;
      const hits = hasFilter ? await this._matched(index, file, key, test) : null;
      const count = hits ? hits.length : index.starts.length;
      files.push({ file, index, hits, count });
      total += count;
    }
    const entries = [];
    let skip = offset;
    for (let k = 0; k < files.length && entries.length < limit; k++) {
      const i = asc ? files.length - 1 - k : k;
      const { file, index, hits, count: c } = files[i];
      if (skip >= c) {
        skip -= c;
        continue;
      }
      const want = limit - entries.length;
      const from = asc ? skip : Math.max(0, c - skip - want);
      const to = asc ? Math.min(c, skip + want) : c - skip;
      const part = await this._pick(index, file, hits ? hits.slice(from, to) : this._seq(from, to));
      if (asc) {
        for (let j = 0; j < part.length; j++) entries.push(part[j]);
      } else {
        for (let j = part.length - 1; j >= 0; j--) entries.push(part[j]);
      }
      skip = 0;
    }
    return { entries, total, offset, limit };
  }

  async clear() {
    if (this._moves) {
      throw Object.assign(new Error('Log files are being moved'), { code: 'LOG_CLEAR_FAILED' });
    }
    return this._afterWrites(() => this._clear());
  }

  _clear() {
    this._forget();
    const failures = [];
    let names = ['app.log'];
    try { names = names.concat(this._rotatedNames()); }
    catch (error) { failures.push(error); }
    for (const name of names) {
      const file = path.join(this.dir, name);
      try {
        fs.rmSync(file, { force: true });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) {
      throw Object.assign(new AggregateError(failures, 'Some log files could not be removed'), { code: 'LOG_CLEAR_FAILED' });
    }
    return { ok: true };
  }

  append(entry) {
    try {
      this._entries.push({ entry, line: JSON.stringify(entry) + '\n' });
    } catch (_) {
      return;
    }
    if (this._entries.length >= LOG_BATCH_ENTRIES) this.flush();
    else if (!this._flushTimer) this._flushTimer = setTimeout(() => this.flush(), LOG_FLUSH_MS);
  }

  flush() {
    clearTimeout(this._flushTimer);
    this._flushTimer = null;
    if (this._entries.length) {
      const entries = this._entries;
      this._entries = [];
      this._writes = this._writes.then(() => this._appendBatch(entries.map(({ line }) => line))).catch((error) => {
        console.error('[log] write failed', error.message);
      });
      try {
        this.onNew(entries.map(({ entry }) => entry));
      } catch (_) {}
    }
    return this._writes;
  }

  _afterWrites(operation) {
    const result = this.flush().then(operation);
    // 列表、轮转、清理和搬运也进同一队列，磁盘读写不会交叉。
    this._writes = result.catch(() => {});
    return result;
  }

  async _appendBatch(lines) {
    let size = 0;
    try {
      size = (await fs.promises.stat(this.logFile)).size;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const needsSeparator = size && (await this._readRange(this.logFile, size - 1, 1))[0] !== 0x0a;
    if (needsSeparator && size <= this.maxBytes) lines[0] = '\n' + lines[0];
    let start = 0;
    for (let i = 0; i < lines.length; i++) {
      if (size > this.maxBytes) {
        if (i > start) await fs.promises.appendFile(this.logFile, lines.slice(start, i).join(''), 'utf8');
        const rotated = await this._rotate();
        start = i;
        if (!rotated) {
          if (i === 0 && needsSeparator) lines[0] = '\n' + lines[0];
          break;
        }
        size = 0;
      }
      size += Buffer.byteLength(lines[i], 'utf8');
    }
    await fs.promises.appendFile(this.logFile, lines.slice(start).join(''), 'utf8');
  }

  rotate() {
    return this._afterWrites(() => this._rotate());
  }

  async _rotate() {
    try {
      const oldest = this.logFile + '.' + this.keepBackups;
      await fs.promises.rm(oldest, { force: true });
      this._indexMap.delete(oldest);
      for (let i = this.keepBackups - 1; i >= 0; i--) {
        const from = i ? this.logFile + '.' + i : this.logFile;
        const to = this.logFile + '.' + (i + 1);
        const index = this._indexMap.get(from);
        this._indexMap.delete(from);
        try {
          await fs.promises.rename(from, to);
          if (index) this._indexMap.set(to, index);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      return true;
    } catch (error) {
      this._forget();
      console.error('[log] rotation failed', error.message);
      return false;
    }
  }
}

module.exports = { LogStore, redactToolOutput };
