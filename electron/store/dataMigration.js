const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

/** 附带数据目录名：与 AssetStore.dataDir()/logsDir() 同级约定保持一致 */
const AI_DIR = 'ai-sessions';
const LOG_DIR = 'logs';

/** 递归列出文件（相对路径 + 字节数），目录本身不参与搬运统计 */
async function listFiles(root, errors, rel = '') {
  const out = [];
  let entries;
  try {
    entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT' || rel) errors.push({ file: path.join(root, rel), reason: error.message });
    return out;
  }
  for (const e of entries) {
    const next = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) out.push(...(await listFiles(root, errors, next)));
    else if (e.isFile()) {
      try {
        out.push({ rel: next, size: (await fsp.stat(path.join(root, next))).size });
      } catch (error) {
        errors.push({ file: path.join(root, next), reason: error.message });
      }
    }
  }
  return out;
}

/** 复制并逐文件校验字节数；只有校验通过的才算搬成功 */
async function copyVerified(src, dst) {
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  await fsp.copyFile(src, dst, fs.constants.COPYFILE_EXCL);
  const [a, b] = await Promise.all([fsp.stat(src), fsp.stat(dst)]);
  if (a.size !== b.size) {
    try {
      await fsp.rm(dst, { force: true });
    } catch (_) {}
    return false;
  }
  return true;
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
  await fsp.mkdir(dstDir, { recursive: true });
  const copied = [];
  for (const item of todo) {
    const from = path.join(srcDir, item.rel);
    const to = path.join(dstDir, item.rel);
    try {
      if (fs.existsSync(to)) {
        stat.skipped++;
        continue;
      }
      if (!(await copyVerified(from, to))) {
        errors.push({ file: item.rel, reason: 'size-mismatch' });
        continue;
      }
      copied.push(item);
      stat.files++;
      stat.bytes += item.size;
    } catch (e) {
      errors.push({ file: item.rel, reason: e.message });
    }
  }
  for (const item of copied) {
    try {
      await fsp.rm(path.join(srcDir, item.rel), { force: true });
    } catch (_) {}
  }
  await pruneEmptyDirs(srcDir);
  await removeIfEmpty(srcDir);
  return stat;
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
        const size = (await fsp.stat(from)).size;
        if (!(await copyVerified(from, path.join(dstDir, name)))) {
          errors.push({ file: path.basename(from), reason: 'size-mismatch' });
          continue;
        }
        await fsp.rm(from, { force: true });
        stat.files++;
        stat.bytes += size;
      } catch (e) {
        errors.push({ file: path.basename(from), reason: e.message });
      }
    }
    await pruneEmptyDirs(srcDir);
    await removeIfEmpty(srcDir);
    return stat;
  }

  stat.merged = true;
  const srcFirst = mtimeOf(src[0]) > mtimeOf(dst[0]);
  const entries = (srcFirst ? src : dst).concat(srcFirst ? dst : src);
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
        if (!(await copyVerified(archivePath, file))) {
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
      const size = (await fsp.stat(original)).size;
      if (!(await copyVerified(original, path.join(dstDir, name)))) {
        errors.push({ file: original, reason: 'size-mismatch' });
        continue;
      }
      stat.files++;
      stat.bytes += size;
      if (!archived.has(file)) await fsp.rm(file, { force: true });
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
  if (path.resolve(fromDir) === path.resolve(toDir)) return result;
  result.aiSessions = await moveTree(path.join(fromDir, AI_DIR), path.join(toDir, AI_DIR), result.errors);
  result.attachments = await moveTree(path.join(fromDir, 'ai-uploads'), path.join(toDir, 'ai-uploads'), result.errors);
  result.backgrounds = await moveTree(path.join(fromDir, 'backgrounds'), path.join(toDir, 'backgrounds'), result.errors);
  const logDir = path.join(toDir, LOG_DIR);
  result.logs = await logStore.moveDir(logDir, () =>
    moveLogs(path.join(fromDir, LOG_DIR), logDir, 1 + logStore.keepBackups, result.errors)
  );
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
    logArchiveDir: result.logs.archiveDir,
    errors: result.errors.length,
  });
  return result;
}

module.exports = { migrateSideData };
