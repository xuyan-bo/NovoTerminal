/**
 * AI 会话记录的落盘存储。
 *
 * 目录结构：<数据存储路径>/ai-sessions/<资产 ID>--<协议>/<会话 ID>.json，
 * 一个会话一个文件，所以「A 资产的 SSH」这类归属天然隔离，删资产也不会牵连别处。
 * version 2 存展示记录（用户提问、思考、正文、命令、审批/选择、压缩行、整轮统计）与
 * context——当时真正发给模型的那份序列与水位快照，加载会话才能原样接上。
 * 两者都不写 system 提示词与审批等待中的凭证。
 *
 * 同目录另有 index.list：该目录所有会话的摘要缓存（含每个文件的 mtime/大小）。
 * 列历史只读它，不再逐个打开会话文件；与目录对不上时按差异单个重读或删除条目并写回。
 * 它只是加速层，缺失/损坏都按「整目录重建」处理，删掉也不影响正确性。
 */

const fs = require('fs');
const { redactToolOutput } = require('@/electron/logs/logStore');
const { normalizeRows, normalizeWorkflow, normalizeJob } = require('@/electron/ai/tools/aiOps');
const fsp = require('fs/promises');
const path = require('path');
const { normalizeRules } = require('@/electron/ai/tools/aiPermission');
const { attachmentIds } = require('@/electron/ai/sessions/aiAttachments');

const ROOT_DIR = 'ai-sessions';
const INDEX_FILE = 'index.list';
const INDEX_VERSION = 2;
const LIST_BATCH = 16;
const USAGE_CACHE_LIMIT = 4096;
const ASSET_KEY = /^a-[a-zA-Z0-9-]{1,64}$/;
const PROTOCOL_KEY = /^[a-z0-9-]{1,16}$/;
const SESSION_KEY = /^ais-[a-zA-Z0-9-]{1,64}$/;
const OUTPUT_CHARS = 4000;
const TEXT_CHARS = 8000;
const ATTACH_NAME_CHARS = 120;
const ATTACH_PREVIEW_CHARS = 20000;
const CONTEXT_IMAGE_CHARS = 8 * 1024 * 1024;
const CONTEXT_PARTS = 8;
/** 正文与思考的上限：远高于单次输出派生上限（`aiManager` 的 OUTPUT_MAX 8192 token）能产出的长度，否则长答案会在记录里被腰斩。 */
const ANSWER_CHARS = 200000;
const CONTEXT_ARGS_CHARS = 4000;
const CONTEXT_CALLS = 8;
const AGENT_ENTRIES = 300;
const PERMISSION_VALUES = ['ask', 'auto', 'full'];

function usageStamp(st) {
  return `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

function str(v, max) {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

function numOrNull(v) {
  return Number.isFinite(v) ? v : null;
}

function normalizeRecordAttachments(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const a of list.slice(0, 6)) {
    if (!a || typeof a !== 'object') continue;
    const name = str(a.name, ATTACH_NAME_CHARS).trim();
    const kind = a.kind === 'image' ? 'image' : a.kind === 'text' ? 'text' : '';
    if (!name || !kind) continue;
    out.push({
      id: str(a.id, 32), name, kind,
      mime: str(a.mime, 60),
      fileUrl: str(a.fileUrl, 200),
      size: Number.isFinite(a.size) ? a.size : 0,
      preview: kind === 'image' ? str(a.preview, ATTACH_PREVIEW_CHARS) : '',
    });
  }
  return out;
}

function normalizeContentParts(list) {
  const out = [];
  for (const p of list.slice(0, CONTEXT_PARTS)) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'text') out.push({ type: 'text', text: str(p.text, ANSWER_CHARS) });
    else if (p.type === 'image_url') {
      const url = str(p.image_url && p.image_url.url, CONTEXT_IMAGE_CHARS);
      if (url) out.push({ type: 'image_url', image_url: { url } });
    }
  }
  return out;
}

/** 会话引用的目标资产（多机范围）：只留合法资产 id 与展示名，重启后面板据此重连。 */
function normalizeTargetAssets(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const t of list.slice(0, 16)) {
    if (!t || typeof t !== 'object') continue;
    const id = str(t.assetId, 64);
    if (!ASSET_KEY.test(id)) continue;
    if (out.some((x) => x.assetId === id)) continue;
    out.push({ assetId: id, assetName: str(t.assetName, 120) });
  }
  return out.length ? out : null;
}

/** 会话级审批级别与模型覆盖：只留合法值，未知/损坏字段一律丢弃，读取端按「未覆盖」回落默认。 */
function normalizeOverrides(src) {
  const out = {};
  if (src && PERMISSION_VALUES.includes(src.permission)) out.permission = src.permission;
  const m = src && src.modelRef;
  if (m && typeof m === 'object') {
    const serviceId = str(m.serviceId, 64).trim();
    const modelId = str(m.modelId, 120).trim();
    if (serviceId && modelId) out.modelRef = { serviceId, modelId };
  }
  return out;
}

function summaryOf(rec) {
  const hasDraft = !!(typeof rec.draft === 'string' && rec.draft.trim()) || attachmentIds(rec.draftAttachmentIds).length > 0;
  let preview = '';
  for (let i = rec.messages.length - 1; i >= 0; i -= 1) {
    const m = rec.messages[i];
    if (m.role === 'ai' || m.role === 'user') {
      preview = m.text || (m.attachments || []).map((a) => a.name).join(' ');
      break;
    }
  }
  // 只认最后一条整轮统计：这一轮成功就没标记，失败才留错误码，下一轮成功即自动消掉。
  // 手动停止留下的 AI_CANCELED 不算异常，旧记录里带着它也不能把会话标成失败。
  let lastTurn = null;
  for (let i = rec.messages.length - 1; i >= 0; i -= 1) {
    if (rec.messages[i].role === 'turn') { lastTurn = rec.messages[i]; break; }
  }
  const lastError = lastTurn && lastTurn.error && lastTurn.error !== 'AI_CANCELED' ? lastTurn.error : '';
  return {
    id: rec.id,
    title: rec.title,
    pinned: !!rec.pinned,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    assetId: rec.assetId,
    assetName: rec.assetName,
    protocol: rec.protocol,
    host: rec.host,
    port: rec.port,
    lastError,
    // 与面板里「未归档」那一行同口径：提问与正文算消息，命令/审批/反问算步骤，否则同一段对话两处数字对不上
    messages: rec.messages.filter((m) => m.role === 'user' || m.role === 'ai').length,
    steps: rec.messages.filter((m) => m.role === 'step' || m.role === 'approval' || m.role === 'choice').length,
    hasDraft,
    preview: str(preview || (hasDraft ? rec.draft : ''), 160),
  };
}

class AiSessionStore {
  constructor({ store, log } = {}) {
    this.store = store;
    this.log = log;
    this.restoringFiles = new Set();
    this.lastArchive = null;
    this.usageCache = new Map();
  }

  root(dataDir = this.store.library?.dataDir ?? this.store.dataDir()) {
    return path.join(dataDir, ROOT_DIR);
  }

  /** 归属目录；非法 assetId / protocol 直接拒绝，避免拼出越界路径。 */
  dirOf(assetId, protocol, dataDir) {
    if (typeof assetId !== 'string' || !ASSET_KEY.test(assetId)) throw this.error('AI_REQUEST', 'invalid assetId');
    if (typeof protocol !== 'string' || !PROTOCOL_KEY.test(protocol)) throw this.error('AI_REQUEST', 'invalid protocol');
    return path.join(this.root(dataDir), assetId + '--' + protocol);
  }

  fileOf(assetId, protocol, id, dataDir) {
    if (typeof id !== 'string' || !SESSION_KEY.test(id)) throw this.error('AI_REQUEST', 'invalid session id');
    return path.join(this.dirOf(assetId, protocol, dataDir), id + '.json');
  }

  lockForRestore(files) {
    for (const file of files) this.restoringFiles.add(file);
    return () => {
      for (const file of files) this.restoringFiles.delete(file);
    };
  }

  assertWritable(file) {
    if (this.restoringFiles.has(path.resolve(file))) {
      throw this.error('AI_RESTORE_IN_PROGRESS', 'AI conversation is being restored');
    }
  }

  error(code, message) {
    return Object.assign(new Error(message), { code });
  }

  async list(assetId, protocol, dataDir) {
    return (await this.listRecords(assetId, protocol, dataDir)).map(({ summary }) => summary);
  }

  async listRecords(assetId, protocol, dataDir, includeUsage = false) {
    const dir = this.dirOf(assetId, protocol, dataDir);
    let names;
    try {
      names = await fsp.readdir(dir);
    } catch (_) {
      return [];
    }
    const onDisk = new Set();
    for (const name of names) {
      if (name.endsWith('.json')) onDisk.add(name);
    }
    const cached = this._readIndex(dir);
    const files = cached ? { ...cached } : {};
    const out = [];
    let dirty = !cached;
    // 目录里已删除的文件，对应条目一并去掉
    for (const name of Object.keys(files)) {
      if (!onDisk.has(name)) {
        delete files[name];
        this.usageCache.delete(path.join(dir, name));
        dirty = true;
      }
    }
    // 新出现或 mtime/大小变过的文件才单独读取，其余直接复用摘要
    const candidates = [...onDisk];
    for (const name of candidates) if (!Object.hasOwn(files, name)) files[name] = undefined;
    const order = new Map(Object.keys(files).map((name, index) => [name, index]));
    for (let i = 0; i < candidates.length; i += LIST_BATCH) {
      const batch = await Promise.all(candidates.slice(i, i + LIST_BATCH).map(async (name) => {
        const file = path.join(dir, name);
        const st = await fsp.stat(file).catch(() => null);
        const old = files[name];
        if (!st) return old?.summary ? { name, summary: old.summary } : null;
        const stamp = usageStamp(st);
        if (old && old.mtimeMs === st.mtimeMs && old.size === st.size) {
          return old.summary ? { name, file, stamp, summary: old.summary } : null;
        }
        const rec = await this._readFileAsync(file, true);
        const summary = rec ? summaryOf(rec) : null;
        files[name] = { mtimeMs: st.mtimeMs, size: st.size, summary };
        dirty = true;
        if (rec && includeUsage) this.cacheUsage(file, stamp, rec);
        return summary ? { name, file, stamp, summary } : null;
      }));
      out.push(...batch.filter(Boolean));
    }
    if (dirty) this._writeIndex(dir, files);
    out.sort((a, b) => (b.summary.updatedAt - a.summary.updatedAt) || (order.get(a.name) - order.get(b.name)));
    return out;
  }

  read(assetId, protocol, id) {
    const file = this.fileOf(assetId, protocol, id);
    this.assertWritable(file);
    return this._readFile(file);
  }

  /** 新建或覆盖一条会话记录；createdAt 由已有记录保留，返回摘要给渲染端直接上列表。 */
  write(record, dataDir) {
    const file = this.fileOf(record.assetId, record.protocol, record.id, dataDir);
    this.assertWritable(file);
    const prev = this._previousArchive(file);
    const context = normalizeContext(record.context);
    // touch=false 表示「内容没变、只换了标题」的写回（AI 自动命名）：沿用原来的 updatedAt，
    // 否则列表排序与未读标记都会被这次纯展示性的写盘搅乱。
    const keepTime = record.touch === false && prev;
    const rec = {
      version: 2,
      id: record.id,
      assetId: record.assetId,
      assetName: str(record.assetName, 120),
      protocol: record.protocol,
      host: str(record.host, 200),
      port: Number.isInteger(record.port) ? record.port : 0,
      title: str(record.title, 120),
      createdAt: prev ? prev.createdAt : record.createdAt || Date.now(),
      updatedAt: keepTime ? (Number(prev.updatedAt) || Date.now()) : Date.now(),
      // 置顶标记不在归档链路里传：只认磁盘上的现值，后续每轮覆盖写不会把它洗掉
      pinned: prev ? !!prev.pinned : false,
      messages: (record.messages || []).map(normalizeMessage).filter(Boolean),
      context,
    };
    const targets = normalizeTargetAssets(record.targetAssets);
    const workflows = record.workflows ?? prev?.workflows;
    if (Array.isArray(workflows)) rec.workflows = workflows.slice(-12).map((item) => normalizeWorkflow(item, redactToolOutput)).filter(Boolean);
    const jobs = record.jobs ?? prev?.jobs;
    if (Array.isArray(jobs)) rec.jobs = jobs.slice(-24).map((item) => normalizeJob(item, redactToolOutput)).filter(Boolean);
    if (targets) rec.targetAssets = targets;
    // 会话覆盖项随记录落盘：只有调用方显式给了字段才覆盖，没给时沿用旧值，
    // 避免某条只写正文的归档路径把磁盘上的审批级别/模型选择洗掉
    const ov = normalizeOverrides({
      permission: record.permission === undefined ? prev?.permission : record.permission,
      modelRef: record.modelRef === undefined ? prev?.modelRef : record.modelRef,
    });
    if (ov.permission) rec.permission = ov.permission;
    if (ov.modelRef) rec.modelRef = ov.modelRef;
    const rules = record.permissionRules ?? prev?.permissionRules;
    if (Array.isArray(rules)) rec.permissionRules = normalizeRules(rules);
    const draft = typeof record.draft === 'string' ? record.draft : prev?.draft;
    if (typeof draft === 'string' && draft) rec.draft = draft;
    const draftIds = attachmentIds(record.draftAttachmentIds ?? prev?.draftAttachmentIds);
    if (draftIds.length) rec.draftAttachmentIds = draftIds;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // 先写临时文件再改名：中途崩溃不会留下半截 JSON
    fs.writeFileSync(file + '.tmp', JSON.stringify(rec), 'utf8');
    fs.renameSync(file + '.tmp', file);
    const refreshUsage = this.usageCache.delete(file);
    this._rememberArchive(file, rec);
    const summary = summaryOf(rec);
    this._indexPut(path.dirname(file), path.basename(file), file, summary, refreshUsage ? rec : undefined);
    this.log && this.log.info('ai', 'ai session archived', { file: path.basename(file), assetId: rec.assetId, messages: rec.messages.length });
    return summary;
  }

  /** 改名只改标题，不动 updatedAt：改个名字不该把会话顶到最前，也不该让它变成「未读」。 */
  rename(assetId, protocol, id, title) {
    const file = this.fileOf(assetId, protocol, id);
    this.assertWritable(file);
    const rec = this._readFile(file);
    if (!rec) throw this.error('AI_SESSION_GONE', 'session record not found');
    const next = str(title, 120).trim();
    if (!next) throw this.error('AI_REQUEST', 'empty title');
    rec.title = next;
    fs.writeFileSync(file + '.tmp', JSON.stringify(rec, null, 2), 'utf8');
    fs.renameSync(file + '.tmp', file);
    const summary = summaryOf(rec);
    this._indexPut(path.dirname(file), path.basename(file), file, summary);
    return summary;
  }

  /**
   * 置顶/取消置顶：只改标记不动 updatedAt——置顶不应该把会话在时间排序里顶到最新，
   * 顺序由读取端（Pinned 分组优先）决定。
   */
  pin(assetId, protocol, id, pinned) {
    const file = this.fileOf(assetId, protocol, id);
    this.assertWritable(file);
    const rec = this._readFile(file);
    if (!rec) throw this.error('AI_SESSION_GONE', 'session record not found');
    rec.pinned = !!pinned;
    fs.writeFileSync(file + '.tmp', JSON.stringify(rec, null, 2), 'utf8');
    fs.renameSync(file + '.tmp', file);
    const summary = summaryOf(rec);
    this._indexPut(path.dirname(file), path.basename(file), file, summary);
    return summary;
  }

  remove(assetId, protocol, id) {
    const file = this.fileOf(assetId, protocol, id);
    this.assertWritable(file);
    fs.rmSync(file, { force: true });
    this.usageCache.delete(file);
    if (this.lastArchive?.file === file) this.lastArchive = null;
    this._indexDrop(path.dirname(file), path.basename(file));
    this.log && this.log.info('ai', 'ai session deleted', { sessionId: id, assetId });
    return { ok: true };
  }

  /**
   * 只更新目标范围清单，不动 updatedAt——用户增删目标资产不该把会话顶到列表最前。
   * 空清单 = 删除字段（回到「全部资产」语义）；记录不存在则报 AI_SESSION_GONE。
   */
  setTargetAssets(assetId, protocol, id, targets) {
    const file = this.fileOf(assetId, protocol, id);
    this.assertWritable(file);
    const rec = this._readFile(file);
    if (!rec) throw this.error('AI_SESSION_GONE', 'session record not found');
    const norm = normalizeTargetAssets(targets);
    if (norm) rec.targetAssets = norm;
    else delete rec.targetAssets;
    fs.writeFileSync(file + '.tmp', JSON.stringify(rec, null, 2), 'utf8');
    fs.renameSync(file + '.tmp', file);
    const summary = summaryOf(rec);
    this._indexPut(path.dirname(file), path.basename(file), file, summary);
    return summary;
  }

  /**
   * 只更新会话级覆盖项（审批级别 / 模型选择），不动 updatedAt——改偏好不该把会话顶到列表最前。
   * 传入对象里出现了哪个键就改哪个；非法值按清除处理。记录不存在报 AI_SESSION_GONE。
   */
  setOverrides(assetId, protocol, id, patch) {
    const file = this.fileOf(assetId, protocol, id);
    this.assertWritable(file);
    const rec = this._readFile(file);
    if (!rec) throw this.error('AI_SESSION_GONE', 'session record not found');
    const src = patch && typeof patch === 'object' ? patch : {};
    if (Object.prototype.hasOwnProperty.call(src, 'permission')) {
      const ov = normalizeOverrides({ permission: src.permission });
      if (ov.permission) rec.permission = ov.permission;
      else delete rec.permission;
    }
    if (Object.prototype.hasOwnProperty.call(src, 'modelRef')) {
      const ov = normalizeOverrides({ modelRef: src.modelRef });
      if (ov.modelRef) rec.modelRef = ov.modelRef;
      else delete rec.modelRef;
    }
    if (typeof src.draft === 'string') {
      if (src.draft) rec.draft = src.draft;
      else delete rec.draft;
    }
    if (Array.isArray(src.draftAttachmentIds)) {
      const ids = attachmentIds(src.draftAttachmentIds);
      if (ids.length) rec.draftAttachmentIds = ids;
      else delete rec.draftAttachmentIds;
    }
    if (Array.isArray(src.permissionRules)) rec.permissionRules = normalizeRules(src.permissionRules);
    fs.writeFileSync(file + '.tmp', JSON.stringify(rec, null, 2), 'utf8');
    fs.renameSync(file + '.tmp', file);
    const summary = summaryOf(rec);
    this._indexPut(path.dirname(file), path.basename(file), file, summary);
    return summary;
  }

  /**
   * 首页用量统计：按模型聚合整轮 usage（turn 记录）。
   * 文件级先用摘要 updatedAt 粗筛（轮次只会追加，文件改动时间不会早于窗口内任何一轮），
   * 轮级再用段首提问的 at 精筛，长会话里更早的轮次不会算进窗口。
   * days 按本地日历日聚合、只保留最近 60 天，供组件画趋势。旧版会话的 turn 没有模型字段，归入 unknown。
   */
  async usageStats({ sinceMs = 0 } = {}) {
    const dataDir = this.store.library?.dataDir ?? this.store.dataDir();
    const DAY = 86400000;
    const oldest = Date.now() - 60 * DAY;
    const buckets = new Map();
    const days = new Map();
    let sessions = 0;
    // 旧版 turn 记录没有 model 字段，聚成「其他」桶，tokens/工具照常计入总量
    const unknown = { turns: 0, promptTokens: 0, completionTokens: 0, tools: 0, ms: 0 };
    let names;
    try {
      names = await fsp.readdir(this.root(dataDir));
    } catch (_) {
      return { sessions: 0, unknown: { turns: 0, promptTokens: 0, completionTokens: 0, tools: 0, ms: 0 }, models: [], days: [] };
    }
    for (const name of names) {
      const sep = name.lastIndexOf('--');
      if (sep <= 0) continue;
      const assetId = name.slice(0, sep);
      const protocol = name.slice(sep + 2);
      let summaries;
      try {
        summaries = await this.listRecords(assetId, protocol, dataDir, true);
      } catch (_) {
        continue;
      }
      for (const { summary: sum, file, stamp } of summaries) {
        if (sinceMs && (sum.updatedAt || 0) < sinceMs) continue;
        if (!file || !SESSION_KEY.test(sum.id) || path.basename(file) !== sum.id + '.json') continue;
        let cached = this.usageCache.get(file);
        if (cached?.stamp !== stamp) {
          const rec = await this._readFileAsync(file, true);
          if (!rec) continue;
          cached = this.cacheUsage(file, stamp, rec);
        }
        let hit = false;
        for (const { turn, tools: turnTools, at: turnAt } of cached.turns) {
          if (sinceMs && turnAt && turnAt < sinceMs) continue;
          const key = turn.model || '';
          const b = buckets.get(key) || { model: key, turns: 0, promptTokens: 0, completionTokens: 0, tools: 0, ms: 0 };
          b.turns += 1;
          b.promptTokens += turn.promptTokens || 0;
          b.completionTokens += turn.completionTokens || 0;
          b.tools += turnTools;
          b.ms += turn.ms || 0;
          buckets.set(key, b);
          if (!key) {
            unknown.turns += 1;
            unknown.promptTokens += turn.promptTokens || 0;
            unknown.completionTokens += turn.completionTokens || 0;
            unknown.tools += turnTools;
            unknown.ms += turn.ms || 0;
          }
          hit = true;
          const ts = turnAt || cached.updatedAt || 0;
          if (ts >= oldest) {
            const d = new Date(ts);
            const day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
            const dm = days.get(day) || Object.create(null);
            const cur = dm[key] || { tin: 0, tout: 0 };
            cur.tin += turn.promptTokens || 0;
            cur.tout += turn.completionTokens || 0;
            dm[key] = cur;
            days.set(day, dm);
          }
        }
        if (hit) sessions += 1;
      }
    }
    const models = [...buckets.values()]
      .filter((b) => b.model)
      .sort((a, b) => b.promptTokens + b.completionTokens - (a.promptTokens + a.completionTokens));
    const dayList = [...days.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([d, modelsOfDay]) => ({ d, models: modelsOfDay }));
    return { sessions, unknown, models, days: dayList };
  }

  cacheUsage(file, stamp, record) {
    const turns = [];
    let at = 0;
    let tools = 0;
    for (const entry of record.messages) {
      if (entry.role === 'user' && entry.at > 0 && !at) at = entry.at;
      else if (entry.role === 'step') tools++;
      else if (entry.role === 'turn') {
        turns.push({ turn: entry, at, tools });
        at = 0;
        tools = 0;
      }
    }
    this.usageCache.delete(file);
    this.usageCache.set(file, { stamp, updatedAt: record.updatedAt, turns });
    if (this.usageCache.size > USAGE_CACHE_LIMIT) this.usageCache.delete(this.usageCache.keys().next().value);
    return this.usageCache.get(file);
  }

  /** 读取目录摘要缓存；缺失、损坏或版本不符一律返回 null，交调用方整目录重建。 */
  _readIndex(dir) {
    try {
      const obj = JSON.parse(fs.readFileSync(path.join(dir, INDEX_FILE), 'utf8'));
      if (!obj || obj.version !== INDEX_VERSION || !obj.files || typeof obj.files !== 'object') return null;
      return obj.files;
    } catch (_) {
      return null;
    }
  }

  _writeIndex(dir, files) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, INDEX_FILE);
      fs.writeFileSync(file + '.tmp', JSON.stringify({ version: INDEX_VERSION, files }, null, 2), 'utf8');
      fs.renameSync(file + '.tmp', file);
    } catch (_) {
      // 索引只是加速层，写不进去就等下次整目录重建
    }
  }

  /** 单条摘要写回；索引还不存在时不急着建，避免建出缺项的半成品，交给 list 全量重建。 */
  _indexPut(dir, name, file, summary, record) {
    const files = this._readIndex(dir);
    if (!files && !record) return;
    try {
      const st = fs.statSync(file);
      if (files) files[name] = { mtimeMs: st.mtimeMs, size: st.size, summary };
      if (record) this.cacheUsage(file, usageStamp(st), record);
    } catch (_) {
      if (files) delete files[name];
    }
    if (files) this._writeIndex(dir, files);
  }

  _indexDrop(dir, name) {
    const files = this._readIndex(dir);
    if (!files) return;
    delete files[name];
    this._writeIndex(dir, files);
  }

  _previousArchive(file) {
    const cached = this.lastArchive;
    if (cached?.file === file) {
      const current = this._archiveStamp(file);
      if (current && current === cached.stamp) return cached.metadata;
    }
    // 正文与上下文会整体替换，旧文件只用于继承元数据。
    const record = this._readJson(file);
    return record && typeof record.id === 'string' && Array.isArray(record.messages) ? record : null;
  }

  _rememberArchive(file, record) {
    const stamp = this._archiveStamp(file);
    const { createdAt, updatedAt, pinned, modelRef, permission, permissionRules, workflows, jobs, draft, draftAttachmentIds } = record;
    this.lastArchive = stamp ? {
      file, stamp, metadata: { createdAt, updatedAt, pinned, modelRef, permission, permissionRules, workflows, jobs, draft, draftAttachmentIds },
    } : null;
  }

  _archiveStamp(file) {
    try {
      const st = fs.statSync(file, { bigint: true });
      return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    } catch (_) {
      return '';
    }
  }

  _readJson(file) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) {
      return null;
    }
  }

  _readFile(file) {
    return this._parseRecord(this._readJson(file));
  }

  /** list 的逐文件读取走异步版，避免列历史时同步读整份文件把主进程卡住。 */
  async _readFileAsync(file, skipContext) {
    try {
      return this._parseRecord(JSON.parse(await fsp.readFile(file, 'utf8')), skipContext);
    } catch (_) {
      return null;
    }
  }

  _parseRecord(parsed, skipContext) {
    if (!parsed || !Array.isArray(parsed.messages) || typeof parsed.id !== 'string') return null;
    parsed.messages = parsed.messages.map(normalizeMessage).filter(Boolean);
    if (Array.isArray(parsed.workflows)) {
      parsed.workflows = parsed.workflows.slice(-12).map((item) => normalizeWorkflow(item, redactToolOutput)).filter(Boolean);
    }
    if (Array.isArray(parsed.jobs)) parsed.jobs = parsed.jobs.slice(-24).map((item) => normalizeJob(item, redactToolOutput)).filter(Boolean);
    parsed.title = str(parsed.title, 120);
    const ov = normalizeOverrides(parsed);
    delete parsed.permission;
    delete parsed.modelRef;
    if (ov.permission) parsed.permission = ov.permission;
    if (ov.modelRef) parsed.modelRef = ov.modelRef;
    const context = skipContext ? null : normalizeContext(parsed.context);
    if (!skipContext && Array.isArray(parsed.context?.pi) && !context?.pi) {
      this.log?.warn('ai', 'invalid pi conversation branch ignored', { recordId: parsed.id });
    }
    parsed.context = context;
    return parsed;
  }
}

/** 子代理过程流的单条：思考 / 正文 / 步骤各留面板要用的字段，未知类型直接丢掉。 */
function normalizeAgentEntry(e) {
  if (!e || typeof e !== 'object') return null;
  if (e.k === 'think' || e.k === 'say') {
    const text = str(e.text, TEXT_CHARS);
    if (!text) return null;
    const out = { k: e.k, text };
    if (e.k === 'think') {
      out.running = !!e.running;
      out.ms = numOrNull(e.ms);
      out.open = !!e.open;
      if (Number.isFinite(e.startedAt)) out.startedAt = e.startedAt;
    }
    return out;
  }
  if (e.k === 'step') {
    const out = {
      k: 'step',
      tool: str(e.tool, 60),
      label: str(e.label, 200),
      out: str(redactToolOutput(e.out), OUTPUT_CHARS),
      failed: !!e.failed,
      elapsed: numOrNull(e.elapsed),
      exitCode: Number.isInteger(e.exitCode) ? e.exitCode : null,
      state: ['running', 'done', 'failed'].includes(e.state) ? e.state : 'done',
      open: !!e.open,
    };
    return out;
  }
  return null;
}

/** 记录条目只保留面板要消费的字段，多余内容一律丢掉，避免旧文件结构变化把渲染端带崩。 */
function normalizeMessage(m) {
  if (!m || typeof m !== 'object') return null;
  if (m.role === 'user' || m.role === 'ai') {
    const text = str(m.text, ANSWER_CHARS).trim();
    const atts = m.role === 'user' ? normalizeRecordAttachments(m.attachments) : [];
    if (!text && !atts.length) return null;
    const out = { role: m.role, text };
    // 用户提问的 id/at 必须跟着落盘：编辑回退靠它定位，丢了就得按序号猜，重启后序号也会漂
    if (m.role === 'user') {
      const id = str(m.id, 64);
      if (/^[a-zA-Z0-9_-]{1,64}$/.test(id)) out.id = id;
      if (Number.isFinite(m.at)) out.at = m.at;
      // 插话标记也要落盘：丢了这条回放出来就成了普通提问，标题自动命名与气泡排版都会跟着变
      if (m.steer) out.steer = true;
    }
    if (atts.length) out.attachments = atts;
    return out;
  }
  if (m.role === 'approval') {
    const out = {
      role: 'approval',
      name: str(m.name, 60),
      command: str(m.command, TEXT_CHARS),
      reason: str(m.reason, 1000),
      readOnly: !!m.readOnly,
      // 读不懂的结论按「未允许」处理：脏记录不能伪装成用户点过允许。
      decision: ['allow', 'always', 'deny', 'canceled', 'ended'].includes(m.decision) ? m.decision : 'deny',
    };
    const hosts = normalizeHostRows(m.hosts);
    if (hosts) out.hosts = hosts;
    return out;
  }
  if (m.role === 'todo') {
    // 计划卡只服务回放：内容短、条数有限，状态白名单之外一律按待办处理
    const todos = (Array.isArray(m.todos) ? m.todos : [])
      .map((t) => ({
        content: str(t && t.content, 200).trim(),
        status: ['pending', 'in_progress', 'completed'].includes(t && t.status) ? t.status : 'pending',
      }))
      .filter((t) => t.content)
      .slice(0, 12);
    return todos.length ? { role: 'todo', todos } : null;
  }
  if (m.role === 'think') {
    const text = str(m.text, ANSWER_CHARS).trim();
    return text ? { role: 'think', text, ms: numOrNull(m.ms) } : null;
  }
  if (m.role === 'choice') {
    const options = (Array.isArray(m.options) ? m.options : [])
      .map((o) => str(o, 200).trim())
      .filter(Boolean)
      .slice(0, 6);
    if (!options.length) return null;
    return {
      role: 'choice',
      question: str(m.question, TEXT_CHARS),
      options,
      choice: str(m.choice, 200),
      state: m.state === 'skipped' ? 'skipped' : 'picked',
    };
  }
  if (m.role === 'turn') {
    // 只承载整轮统计，回放时给回合头部一个耗时与用量，不参与模型上下文
    const out = { role: 'turn', ms: numOrNull(m.ms) };
    if (m.promptTokens) out.promptTokens = numOrNull(m.promptTokens);
    if (m.completionTokens) out.completionTokens = numOrNull(m.completionTokens);
    if (m.truncated) out.truncated = true;
    if (m.clipped) out.clipped = true;
    const model = str(m.model, 120);
    if (model) out.model = model;
    // 失败那轮的错码：列表摘要据此给出异常标记，成功轮不带这个字段
    const error = str(m.error, 40);
    if (error) out.error = error;
    return out;
  }
  if (m.role === 'compress') {
    // 展示行只留「这里压过一次」的数字，备忘正文在 context 段里，不重复存一遍
    return { role: 'compress', moved: numOrNull(m.moved), from: numOrNull(m.from), to: numOrNull(m.to) };
  }
  if (m.role === 'agent') {
    // 子代理卡：过程流与结论一起落盘，否则重启后卡片整张消失。字段逐条清洗，状态走白名单。
    const entries = (Array.isArray(m.entries) ? m.entries : [])
      .map(normalizeAgentEntry).filter(Boolean).slice(-AGENT_ENTRIES);
    const out = {
      role: 'agent',
      agentId: str(m.agentId, 60),
      // 任务提示是用户/主助手决定的完整输入，和用户消息同档，不按过程文本的长度砍
      task: str(m.task, ANSWER_CHARS),
      steps: Number.isInteger(m.steps) && m.steps >= 0 ? m.steps : 0,
      entries,
      state: ['done', 'failed', 'canceled', 'running'].includes(m.state) ? m.state : 'done',
      summary: str(m.summary, ANSWER_CHARS),
      ms: numOrNull(m.ms),
    };
    return out;
  }
  if (m.role === 'step') {
    const out = {
      role: 'step',
      name: str(m.name, 60),
      command: str(m.command, TEXT_CHARS),
      channel: str(m.channel, 20),
      state: ['done', 'denied', 'failed', 'stopped', 'background', 'unknown'].includes(m.state) ? m.state : 'done',
      exitCode: Number.isInteger(m.exitCode) ? m.exitCode : null,
      ms: Number.isFinite(m.ms) ? m.ms : null,
      auto: !!m.auto,
      output: str(redactToolOutput(m.output), OUTPUT_CHARS),
    };
    if (Array.isArray(m.rows)) out.rows = normalizeRows(m.rows, redactToolOutput);
    // 多机命令卡按主机逐条落盘，hosts 行带资产名，回放时才能继续按资产名标注
    const hosts = normalizeHostRows(m.hosts);
    if (hosts) out.hosts = hosts;
    return out;
  }
  return null;
}

/** 命令/审批卡的逐台主机行：只留展示要用的字段，状态枚举白名单，脏记录直接整组丢弃。 */
function normalizeHostRows(list) {
  if (!Array.isArray(list) || !list.length) return null;
  const out = [];
  for (const h of list.slice(0, 8)) {
    if (!h || typeof h !== 'object') continue;
    const row = {
      sessionId: str(h.sessionId, 100),
      host: str(h.host, 200),
      assetName: str(h.assetName, 120),
      state: ['done', 'failed', 'stopped', 'background', 'unknown', 'denied'].includes(h.state) ? h.state : 'done',
    };
    if (Number.isInteger(h.exitCode)) row.exitCode = h.exitCode;
    out.push(row);
  }
  return out.length ? out : null;
}

/** 上下文里的单条消息：只认模型序列用得上的四种角色，其余一律丢弃。 */
function normalizeContextMessage(m) {
  if (!m || typeof m !== 'object') return null;
  if (!['system', 'user', 'assistant', 'tool'].includes(m.role)) return null;
  // 与展示记录同一把上限：重启后恢复的模型序列必须和内存里那份一致，否则重开一次就换了上下文
  const out = { role: m.role, content: Array.isArray(m.content) ? normalizeContentParts(m.content) : str(m.content, ANSWER_CHARS) };
  if (m.role === 'tool') {
    const callId = str(m.tool_call_id, 60);
    if (!callId) return null;
    out.tool_call_id = callId;
    if (m.isError === true) out.isError = true;
    return out;
  }
  const calls = Array.isArray(m.tool_calls) ? m.tool_calls.slice(0, CONTEXT_CALLS) : [];
  const kept = [];
  for (const call of calls) {
    const id = str(call?.id, 60);
    const name = str(call?.function?.name, 60);
    const args = str(call?.function?.arguments, CONTEXT_ARGS_CHARS) || '{}';
    if (!id || !name) continue;
    try {
      const parsed = JSON.parse(args);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        kept.push({ id, type: 'function', function: { name, arguments: args } });
      }
    } catch {
      continue;
    }
  }
  if (kept.length) out.tool_calls = kept;
  return out;
}

function isPiBranch(entries) {
  if (!Array.isArray(entries) || entries[0]?.type !== 'session' || typeof entries[0].id !== 'string') return false;
  const ids = new Set();
  let parentId = null;
  for (let index = 1; index < entries.length; index += 1) {
    const entry = entries[index];
    if (typeof entry?.id !== 'string' || !entry.id || ids.has(entry.id) || entry.parentId !== parentId) return false;
    if (entry.type === 'message' && typeof entry.message?.role !== 'string') return false;
    if (entry.type === 'compaction' && (!ids.has(entry.firstKeptEntryId) || typeof entry.summary !== 'string')) return false;
    if (entry.type === 'context_edit' && !ids.has(entry.targetId)) return false;
    ids.add(entry.id);
    parentId = entry.id;
  }
  return true;
}

function normalizeContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return null;
  const stats = {
    window: Number.isFinite(ctx.window) ? ctx.window : 0,
    used: Number.isFinite(ctx.used) ? ctx.used : 0,
  };
  if (isPiBranch(ctx.pi)) return { ...stats, pi: ctx.pi };
  if (!Array.isArray(ctx.messages)) return null;
  const messages = ctx.messages.map(normalizeContextMessage).filter(Boolean);
  while (messages.length && messages[0].role === 'tool') messages.shift();
  const called = new Set();
  for (const m of messages) for (const c of m.tool_calls || []) called.add(c.id);
  return {
    ...stats,
    messages: messages.filter((m) => m.role !== 'tool' || called.has(m.tool_call_id)),
  };
}

module.exports = { AiSessionStore, normalizeTargetAssets };
