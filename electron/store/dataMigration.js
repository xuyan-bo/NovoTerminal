const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

/** 附带数据目录名：与 AssetStore.dataDir()/logsDir() 同级约定保持一致 */
const AI_DIR = 'ai-sessions';
const LOG_DIR = 'logs';
const ATTACHMENT_DIR = 'ai-uploads';
const BACKGROUND_DIR = 'backgrounds';
const SIDE_DIRS = [AI_DIR, ATTACHMENT_DIR, BACKGROUND_DIR, LOG_DIR];

function physicalPath(dir) {
  const absolute = path.resolve(dir);
  try {
    return fs.realpathSync(absolute);
  } catch (error) {
    const parent = path.dirname(absolute);
    if (error.code !== 'ENOENT' || parent === absolute) throw error;
    return path.join(physicalPath(parent), path.basename(absolute));
  }
}

function sameDataDirectory(a, b) {
  return path.relative(physicalPath(a), physicalPath(b)) === '';
}

function containsPath(parent, candidate) {
  const rel = path.relative(parent, candidate);
  return !rel || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function validateDataMove(fromDir, toDir) {
  const from = physicalPath(fromDir);
  const to = physicalPath(toDir);
  if (path.relative(from, to) === '') return false;
  if (SIDE_DIRS.some((dir) =>
    containsPath(physicalPath(path.join(from, dir)), to) ||
    containsPath(physicalPath(path.join(to, dir)), from))) {
    throw Object.assign(new Error('The data directory overlaps a library side-data folder'), { code: 'STORE_PATH_OVERLAP' });
  }
  return true;
}

/** 递归列出文件的相对路径，目录本身不参与搬运统计。 */
async function listFiles(root, errors, rel = '', out = []) {
  let entries;
  try {
    entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT' || rel) errors.push({ file: path.join(root, rel), reason: error.message });
    return out;
  }
  for (const e of entries) {
    const next = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) await listFiles(root, errors, next, out);
    else if (e.isFile()) out.push(next);
  }
  return out;
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

async function publishCopy(staged, dst, times) {
  try {
    await fsp.link(staged, dst);
    return;
  } catch (error) {
    if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'].includes(error.code)) throw error;
  }
  const file = await fsp.open(dst, 'wx');
  let created;
  try {
    created = await file.stat();
    for await (const chunk of fs.createReadStream(staged)) await file.writeFile(chunk);
    if (times) await file.utimes(times.atime, times.mtime);
  } catch (error) {
    await file.close().catch(() => {});
    // 没有硬链接时写入独占打开的句柄；失败只移除自己创建、且仍在该路径的文件。
    try {
      const current = fs.lstatSync(dst, { throwIfNoEntry: false });
      if (current && created?.ino && current.dev === created.dev && current.ino === created.ino) fs.unlinkSync(dst);
    } catch (_) {}
    throw error;
  } finally {
    await file.close().catch(() => {});
  }
}

/** 在目标盘暂存并校验，发布时独占最终路径。应用随后写入的文件不参与校验或清理。 */
async function copyVerified(src, dst, preserveTimes = false) {
  const dir = path.dirname(dst);
  await fsp.mkdir(dir, { recursive: true });
  const stage = await fsp.mkdtemp(path.join(dir, '.migration-'));
  const temp = path.join(stage, 'copy');
  try {
    const before = await fsp.stat(src);
    await fsp.copyFile(src, temp, fs.constants.COPYFILE_EXCL);
    const [after, staged] = await Promise.all([fsp.stat(src), fsp.stat(temp)]);
    if (!sameFile(before, after) || before.size !== staged.size) return null;
    if (preserveTimes) await fsp.utimes(temp, before.atime, before.mtime);
    await publishCopy(temp, dst, preserveTimes ? before : null);
    return before;
  } finally {
    await fsp.rm(temp, { force: true }).catch(() => {});
    await fsp.rmdir(stage).catch(() => {});
  }
}

function removeCopiedSource(file, original) {
  const current = fs.statSync(file, { throwIfNoEntry: false });
  if (!current) return;
  if (!sameFile(current, original)) throw new Error('source file changed during migration');
  fs.unlinkSync(file);
}

/** 删掉搬运后留下的空目录（自底向上），有剩余文件的目录保留 */
async function pruneEmptyDirs(root, rel = '') {
  let entries;
  try {
    entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true });
  } catch (_) {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory()) await pruneEmptyDirs(root, rel ? path.join(rel, e.name) : e.name);
  }
  if (!rel) return;
  try {
    if ((await fsp.readdir(path.join(root, rel))).length === 0) await fsp.rmdir(path.join(root, rel));
  } catch (_) {}
}

/** 目录搬空后把目录本身也清掉；还有文件留下就保持原样 */
async function removeIfEmpty(dir) {
  try {
    if ((await fsp.readdir(dir)).length === 0) await fsp.rmdir(dir);
  } catch (_) {}
}

/** AI 会话记录：整树搬运，目标已有同名文件时跳过并保留源文件 */
async function moveTree(srcDir, dstDir, errors) {
  const stat = { files: 0, bytes: 0, skipped: 0 };
  const todo = await listFiles(srcDir, errors);
  if (!todo.length) return stat;
  try {
    await fsp.mkdir(dstDir, { recursive: true });
  } catch (error) {
    errors.push({ file: dstDir, reason: error.message });
    return stat;
  }
  for (const rel of todo) {
    const from = path.join(srcDir, rel);
    const to = path.join(dstDir, rel);
    try {
      if (fs.existsSync(to)) {
        stat.skipped++;
        continue;
      }
      const copied = await copyVerified(from, to);
      if (!copied) {
        errors.push({ file: rel, reason: 'source changed or copy size mismatch' });
        continue;
      }
      removeCopiedSource(from, copied);
      stat.files++;
      stat.bytes += copied.size;
    } catch (e) {
      if (e.code === 'EEXIST') stat.skipped++;
      else errors.push({ file: rel, reason: e.message });
    }
  }
  await pruneEmptyDirs(srcDir);
  await removeIfEmpty(srcDir);
  return stat;
}

async function copyAttachments(srcDir, dstDir, errors) {
  const stat = { files: 0, bytes: 0, skipped: 0 };
  const copies = [];
  const todo = await listFiles(srcDir, errors);
  if (!todo.length) return { stat, copies };

  const existing = new Set(await listFiles(dstDir, errors));
  const files = new Set(todo);
  const attachmentId = (rel) => /^[a-f0-9]{32}(?=[.-])/.exec(path.basename(rel))?.[0];
  const ids = new Set(todo.map(attachmentId).filter(Boolean));
  for (const rel of existing) {
    if (ids.has(attachmentId(rel)) && !files.has(rel)) stat.skipped += 1;
  }
  // Check the whole set before publishing anything so an attachment can never bind to a different payload.
  for (const rel of todo) {
    if (!existing.has(rel)) continue;
    const from = path.join(srcDir, rel);
    try {
      const original = await fsp.stat(from);
      const [source, target] = await Promise.all([fsp.readFile(from), fsp.readFile(path.join(dstDir, rel))]);
      if (!source.equals(target) || !sameFile(original, await fsp.stat(from))) stat.skipped += 1;
      else copies.push({ from, original });
    } catch (error) {
      errors.push({ file: rel, reason: error.message });
    }
  }
  if (stat.skipped || errors.length) return { stat, copies: [] };

  const isMetadata = (rel) => /^[a-f0-9]{32}\.json$/.test(path.basename(rel));
  todo.sort((a, b) => Number(isMetadata(a)) - Number(isMetadata(b)));
  for (const rel of todo) {
    if (existing.has(rel)) continue;
    const from = path.join(srcDir, rel);
    try {
      const original = await copyVerified(from, path.join(dstDir, rel));
      if (!original) throw new Error('source changed or copy size mismatch');
      copies.push({ from, original });
      stat.files += 1;
      stat.bytes += original.size;
    } catch (error) {
      errors.push({ file: rel, reason: error.message });
      break;
    }
  }
  return { stat, copies };
}

/** 日志文件链（新→旧）：app.log、app.log.1 …，只取窗口内的名字 */
function logChain(dir, window) {
  const out = [];
  const first = path.join(dir, 'app.log');
  if (fs.existsSync(first)) out.push(first);
  for (let i = 1; i < window; i++) {
    const f = path.join(dir, 'app.log.' + i);
    if (fs.existsSync(f)) out.push(f);
  }
  return out;
}

function mtimeOf(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch (_) {
    return 0;
  }
}

/**
 * 日志按「新在前」合并到活动链。超出窗口的源文件留在原处，目标的原始日志保存在归档目录。
 */
async function moveLogs(srcDir, dstDir, window, errors) {
  const stat = { files: 0, bytes: 0, dropped: 0, merged: false };
  const src = logChain(srcDir, window);
  if (!src.length) return stat;
  const dst = logChain(dstDir, window);

  if (!dst.length) {
    await fsp.mkdir(dstDir, { recursive: true });
    for (let i = 0; i < src.length; i++) {
      const from = src[i];
      const name = i === 0 ? 'app.log' : 'app.log.' + i;
      try {
        const copied = await copyVerified(from, path.join(dstDir, name), true);
        if (!copied) {
          errors.push({ file: path.basename(from), reason: 'size-mismatch' });
          continue;
        }
        removeCopiedSource(from, copied);
        stat.files++;
        stat.bytes += copied.size;
      } catch (e) {
        errors.push({ file: path.basename(from), reason: e.message });
      }
    }
    await pruneEmptyDirs(srcDir);
    await removeIfEmpty(srcDir);
    return stat;
  }

  stat.merged = true;
  const entries = dst.concat(src)
    .map((file) => ({ file, mtime: mtimeOf(file) }))
    .sort((a, b) => b.mtime - a.mtime)
    .map(({ file }) => file);
  const keep = entries.slice(0, window);
  stat.dropped = entries.length - keep.length;

  const archiveDir = await fsp.mkdtemp(path.join(dstDir, 'pre-migration-'));
  stat.archiveDir = archiveDir;
  const archived = new Map();
  try {
    for (const file of dst) {
      const archivePath = path.join(archiveDir, path.basename(file));
      await fsp.rename(file, archivePath);
      archived.set(file, archivePath);
    }
  } catch (e) {
    errors.push({ file: dstDir, reason: e.message });
    for (const [file, archivePath] of archived) {
      try {
        if (!(await copyVerified(archivePath, file, true))) {
          errors.push({ file: archivePath, reason: 'size-mismatch' });
        }
      } catch (error) {
        errors.push({ file: archivePath, reason: error.message });
      }
    }
    return stat;
  }

  for (const [index, file] of keep.entries()) {
    const original = archived.get(file) || file;
    const name = index === 0 ? 'app.log' : 'app.log.' + index;
    try {
      const copied = await copyVerified(original, path.join(dstDir, name), true);
      if (!copied) {
        errors.push({ file: original, reason: 'size-mismatch' });
        continue;
      }
      if (!archived.has(file)) removeCopiedSource(file, copied);
      stat.files++;
      stat.bytes += copied.size;
    } catch (e) {
      errors.push({ file: name, reason: e.message });
    }
  }
  await pruneEmptyDirs(srcDir);
  await removeIfEmpty(srcDir);
  return stat;
}

/**
 * 「存储位置」变更后把附带数据搬到新目录：AI 会话记录整树、日志链按窗口拼接。
 * 只在数据真的换了目录时调用；目标目录原本已有数据文件时由调用方决定是否调用。
 */
async function migrateSideData({ fromDir, toDir, logStore }) {
  const result = { aiSessions: null, attachments: null, backgrounds: null, logs: null, errors: [] };
  if (!fromDir || !toDir) return result;
  if (!validateDataMove(fromDir, toDir)) return result;
  const attachmentSource = path.join(fromDir, ATTACHMENT_DIR);
  const { stat, copies } = await copyAttachments(attachmentSource, path.join(toDir, ATTACHMENT_DIR), result.errors);
  result.attachments = stat;
  result.aiSessions = { files: 0, bytes: 0, skipped: 0 };
  if (!stat.skipped && !result.errors.length) {
    result.aiSessions = await moveTree(path.join(fromDir, AI_DIR), path.join(toDir, AI_DIR), result.errors);
    // A retained session may still reference the source attachments.
    if (!result.aiSessions.skipped && !result.errors.length) {
      for (const { from, original } of copies) {
        try {
          removeCopiedSource(from, original);
        } catch (error) {
          result.errors.push({ file: from, reason: error.message });
        }
      }
      await pruneEmptyDirs(attachmentSource);
      await removeIfEmpty(attachmentSource);
    }
  }
  result.backgrounds = await moveTree(path.join(fromDir, BACKGROUND_DIR), path.join(toDir, BACKGROUND_DIR), result.errors);
  const logDir = path.join(toDir, LOG_DIR);
  result.logs = await logStore.moveDir(logDir, () =>
    moveLogs(path.join(fromDir, LOG_DIR), logDir, 1 + logStore.keepBackups, result.errors)
  );
  const remainingLogs = await listFiles(path.join(fromDir, LOG_DIR), result.errors);
  result.logs.remaining = remainingLogs.filter((file) => /^app\.log(?:\.\d+)?$/.test(file)).length;
  logStore.info('settings', 'side data migrated', {
    from: fromDir,
    to: toDir,
    aiFiles: result.aiSessions.files,
    aiBytes: result.aiSessions.bytes,
    aiSkipped: result.aiSessions.skipped,
    attachments: result.attachments.files,
    backgrounds: result.backgrounds.files,
    logFiles: result.logs.files,
    logBytes: result.logs.bytes,
    logDropped: result.logs.dropped,
    logRemaining: result.logs.remaining,
    logArchiveDir: result.logs.archiveDir,
    errors: result.errors.length,
  });
  return result;
}

module.exports = { migrateSideData, sameDataDirectory, validateDataMove };
