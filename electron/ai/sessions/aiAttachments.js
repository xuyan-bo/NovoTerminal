/**
 * AI 助手附件的临时存储。文件落地到数据目录的 ai-uploads/，
 * 渲染端只拿 id 与缩略图；发送时主进程按 id 读取内容，随后清理临时文件。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { dialog, nativeImage } = require('electron');

const DIR_NAME = 'ai-uploads';
const TTL_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;
const IMAGE_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
};
const IMAGE_MAX = 5 * 1024 * 1024;
const TEXT_MAX = 2 * 1024 * 1024;
const TEXT_CHARS = 12000;
const NAME_CHARS = 120;
const MAX_FILES = 6;
const ID_RE = /^[a-f0-9]{32}$/;

let lastSweep = 0;

/** 文件名保留原扩展名，系统打开时才认得出类型；UUID 前缀同时避免覆盖与越界。 */
function fileOf(dataDir, id, meta) {
  let m = meta;
  if (!m) {
    try { m = readMeta(path.join(dataDir, DIR_NAME), id); } catch (_) { /* 旧数据按 id.bin 找 */ }
  }
  const name = (m && m.storedName) || (id + '.bin');
  return path.join(dataDir, DIR_NAME, name);
}

function readMeta(dir, id) {
  return JSON.parse(fs.readFileSync(path.join(dir, id + '.json'), 'utf8'));
}

function attachError(code, message) {
  return Object.assign(new Error(message), { code });
}

function sweep(dir, now) {
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    if (!ID_RE.test(id)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (meta.draftOwner || now - (Number(meta.createdAt) || 0) <= TTL_MS) continue;
      fs.rmSync(fileOf(path.dirname(dir), id, meta), { force: true });
      fs.rmSync(path.join(dir, name), { force: true });
    } catch (_) { /* 单个损坏的临时文件不挡住其余清理 */ }
  }
}

function dirOf(dataDir) {
  const dir = path.join(dataDir, DIR_NAME);
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  if (now - lastSweep > SWEEP_INTERVAL_MS) {
    lastSweep = now;
    sweep(dir, now);
  }
  return dir;
}

function thumb(file) {
  try {
    const img = nativeImage.createFromPath(file);
    if (img.isEmpty()) return '';
    return img.resize({ width: 72 }).toDataURL();
  } catch (_) {
    return '';
  }
}

function stageBuffer(buf, rawName, image, dataDir, log) {
  const name = String(rawName || 'file').slice(0, NAME_CHARS);
  const meta = {
    name, kind: image ? 'image' : 'text',
    mime: image ? (IMAGE_MIME[path.extname(name).slice(1).toLowerCase()] || 'image/png') : 'text/plain',
    size: buf.length, createdAt: Date.now(), truncated: false,
  };
  let payload = buf;
  if (image) {
    if (buf.length > IMAGE_MAX) throw attachError('AI_ATTACH_TOO_LARGE', 'image too large');
  } else {
    if (buf.length > TEXT_MAX) throw attachError('AI_ATTACH_TOO_LARGE', 'text file too large');
    if (buf.includes(0)) throw attachError('AI_ATTACH_BINARY', 'binary file unsupported');
    let text = buf.toString('utf8').replace(/^\uFEFF/, '');
    meta.truncated = text.length > TEXT_CHARS;
    if (meta.truncated) text = text.slice(0, TEXT_CHARS) + '\n[content truncated]';
    payload = Buffer.from(text, 'utf8');
  }
  const dir = dirOf(dataDir);
  const id = crypto.randomUUID().replace(/-/g, '');
  const safe = String(rawName || 'file').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, NAME_CHARS);
  const storedName = id + '-' + safe;
  const bin = path.join(dir, storedName);
  fs.writeFileSync(bin, payload);
  meta.storedName = storedName;
  meta.preview = image ? thumb(bin) : '';
  try {
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify(meta));
  } catch (e) {
    fs.rmSync(bin, { force: true });
    throw e;
  }
  const out = { id, ...meta };
  if (log) log.info('ai', 'ai attachment staged', { id, kind: meta.kind, bytes: meta.size, truncated: meta.truncated });
  return out;
}

function stagePath(filePath, dataDir, log) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw attachError('AI_ATTACH_PATH', 'invalid file path');
  const base = path.basename(filePath);
  const image = IMAGE_EXT.test(base);
  const maxBytes = image ? IMAGE_MAX : TEXT_MAX;
  const fd = fs.openSync(filePath, 'r');
  const chunks = [];
  let size = 0;
  try {
    if (fs.fstatSync(fd).size > maxBytes) throw attachError('AI_ATTACH_TOO_LARGE', 'attachment too large');
    // 文件可能在大小检查后继续增长，读取本身也必须有上限。
    while (size <= maxBytes) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - size));
      const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > maxBytes) throw attachError('AI_ATTACH_TOO_LARGE', 'attachment too large');
      chunks.push(chunk.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return stageBuffer(Buffer.concat(chunks, size), base, image, dataDir, log);
}

function stageInlineImage(name, dataUrl, dataDir, log) {
  const match = /^data:image\/(png|jpe?g|gif|webp|bmp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!match) throw attachError('AI_ATTACH_IMAGE', 'invalid image data');
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const buf = Buffer.from(match[2], 'base64');
  return stageBuffer(buf, String(name || 'pasted.' + ext), true, dataDir, log);
}

function attachmentIds(ids) {
  return Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === 'string' && ID_RE.test(id)))].slice(0, MAX_FILES) : [];
}

function draftAttachments(ids, dataDir) {
  const dir = path.join(dataDir, DIR_NAME);
  return attachmentIds(ids).flatMap((id) => {
    try {
      const { name, kind, mime, size, preview } = readMeta(dir, id);
      if (!fs.existsSync(fileOf(dataDir, id))) return [];
      return [{ id, name, kind, mime, size, preview: preview || '' }];
    } catch (_) {
      return [];
    }
  });
}

function retainDraftAttachment(id, owner, keep, dataDir) {
  const dir = path.join(dataDir, DIR_NAME);
  const file = path.join(dir, id + '.json');
  if (!fs.existsSync(file)) return;
  const meta = readMeta(dir, id);
  if (keep) {
    if (meta.draftOwner === owner) return;
    if (meta.draftOwner) throw attachError('AI_ATTACH_ID', 'attachment belongs to another draft');
    meta.draftOwner = owner;
  } else {
    if (meta.draftOwner !== owner) return;
    delete meta.draftOwner;
    meta.createdAt = Date.now();
  }
  fs.writeFileSync(file + '.tmp', JSON.stringify(meta));
  fs.renameSync(file + '.tmp', file);
}

function readMany(ids, dataDir) {
  if (!Array.isArray(ids) || !ids.length) return [];
  if (ids.length > MAX_FILES) throw attachError('AI_ATTACH_LIMIT', 'too many attachments');
  const dir = path.join(dataDir, DIR_NAME);
  const out = [];
  for (const id of ids) {
    if (!ID_RE.test(id)) throw attachError('AI_ATTACH_ID', 'invalid attachment id');
    let meta;
    let buf;
    try {
      meta = readMeta(dir, id);
      buf = fs.readFileSync(fileOf(dataDir, id, meta));
    } catch (_) {
      throw attachError('AI_ATTACH_GONE', 'attachment missing');
    }
    out.push({
      id, name: meta.name, kind: meta.kind, mime: meta.mime, size: meta.size,
      preview: meta.preview || '',
      data: meta.kind === 'image' ? 'data:' + meta.mime + ';base64,' + buf.toString('base64') : buf.toString('utf8'),
    });
  }
  return out;
}

function removeMany(ids, dataDir) {
  if (!Array.isArray(ids)) return;
  const dir = path.join(dataDir, DIR_NAME);
  for (const id of ids) {
    if (!ID_RE.test(id)) continue;
    let meta = null;
    try { meta = readMeta(dir, id); } catch (_) { /* 元数据丢了就按旧命名清理 */ }
    fs.rmSync(fileOf(dataDir, id, meta), { force: true });
    fs.rmSync(path.join(dir, id + '.json'), { force: true });
  }
}

function stagePaths(paths, dataDir, log) {
  const files = [];
  const failed = [];
  for (const p of (Array.isArray(paths) ? paths : []).slice(0, MAX_FILES)) {
    try {
      files.push(stagePath(p, dataDir, log));
    } catch (e) {
      const name = typeof p === 'string' ? path.basename(p) : '';
      failed.push({ name, code: e.code || 'AI_ATTACH' });
      if (log) log.warn('ai', 'ai attachment rejected', { name, code: e.code, message: e.message });
    }
  }
  return { files, failed };
}

function stageImages(images, dataDir, log) {
  const files = [];
  const failed = [];
  for (const item of (Array.isArray(images) ? images : []).slice(0, MAX_FILES)) {
    try {
      files.push(stageInlineImage(item && item.name, item && item.dataUrl, dataDir, log));
    } catch (e) {
      failed.push({ name: String((item && item.name) || ''), code: e.code || 'AI_ATTACH' });
      if (log) log.warn('ai', 'ai attachment rejected', { name: String((item && item.name) || ''), code: e.code, message: e.message });
    }
  }
  return { files, failed };
}

function stageTexts(texts, dataDir, log) {
  const files = [];
  const failed = [];
  for (const item of (Array.isArray(texts) ? texts : []).slice(0, MAX_FILES)) {
    const name = String((item && item.name) || 'pasted.txt');
    try {
      const text = String((item && item.text) || '');
      if (text.includes('\0')) throw attachError('AI_ATTACH_BINARY', 'binary file unsupported');
      files.push(stageBuffer(Buffer.from(text, 'utf8'), name, false, dataDir, log));
    } catch (e) {
      failed.push({ name, code: e.code || 'AI_ATTACH' });
      if (log) log.warn('ai', 'ai attachment rejected', { name, code: e.code, message: e.message });
    }
  }
  return { files, failed };
}

async function pickFiles(parent, lang, dataDir, log) {
  const en = lang === 'en';
  const r = await dialog.showOpenDialog(parent, {
    properties: ['openFile', 'multiSelections'],
    title: en ? 'Select attachments' : '选择附件',
    filters: [
      {
        name: en ? 'Images and text files' : '图片与文本文件',
        extensions: [
          'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp',
          'txt', 'log', 'json', 'md', 'csv', 'yaml', 'yml', 'xml', 'ini', 'conf',
          'sh', 'js', 'mjs', 'cjs', 'ts', 'py', 'java', 'go', 'rs', 'sql',
        ],
      },
      { name: en ? 'All files' : '所有文件', extensions: ['*'] },
    ],
  });
  if (r.canceled || !r.filePaths.length) return { files: [], failed: [] };
  return stagePaths(r.filePaths, dataDir, log);
}

module.exports = { fileOf, pickFiles, stagePaths, stageImages, stageTexts, readMany, removeMany, draftAttachments, retainDraftAttachment, attachmentIds, MAX_FILES };
