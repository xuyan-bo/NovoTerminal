/**
 * AI 的文件系统能力：目录列举与三方向传输。
 *
 * 本地端用 node:fs，远端端用 SSH 连接上的 SFTP 子系统——`client.sftp()` 在同一条
 * 已建好的连接上开通道，不新建 TCP，也不走 SftpManager（那套 connId 绑窗口，AI 用不了）。
 *
 * 三个方向共用一套「读取端 / 写入端」描述符，所以目录递归、进度节流、中止只有一份实现：
 *   本地 → 远端  fastPut
 *   远端 → 本地  fastGet
 *   远端 → 远端  createReadStream().pipe(createWriteStream())，不落本地磁盘
 *
 * 列举与递归共用一个遍历器：先看目录再决定传什么，和整目录上传需要的是同一件事。
 */

const fs = require('fs');
const path = require('path');

/** 单次列举返回的条目上限。列 /usr/lib 这种目录有上万项，全塞给模型会撑爆上下文。 */
const LIST_DEFAULT_LIMIT = 200;
const LIST_MAX_LIMIT = 500;
/** 列举的递归深度上限；不传就不递归，只列当前层。 */
const LIST_MAX_DEPTH = 3;
/** 一次传输最多搬多少个文件。整目录上传没有这个上限，误传 / 会让回合永远结束不了。 */
const WALK_MAX_FILES = 2000;
/** 遍历时的目录深度上限，防止顺着深层嵌套目录或链接环跑飞。 */
const WALK_MAX_DEPTH = 24;
/** 进度回调节流：中间百分比刷新过密只会让卡片反复重渲染。 */
const PROGRESS_MS = 400;
/** SFTP 通道空闲多久后主动关掉；SSH 连接本身由会话管理器管生命周期。 */
const SFTP_IDLE_MS = 5 * 60 * 1000;

/** sessionId → { sftp, client, at, timer }；SFTP 子系统握手有开销，一个回合里反复用同一个。 */
const handles = new Map();
/** 连接断开只需要挂一次监听，重复挂会累积。 */
const watched = new WeakSet();

function xferError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** 远端一律 POSIX：Windows 服务器在 SFTP 下也用正斜杠，不能用本机 path 的语义。 */
function posixJoin(dir, name) {
  if (!dir || dir === '/') return '/' + name;
  return /\/$/.test(dir) ? dir + name : dir + '/' + name;
}

function posixBase(p) {
  const s = String(p || '').replace(/\/+$/, '');
  return s.slice(s.lastIndexOf('/') + 1) || '';
}

function posixDir(p) {
  const s = String(p || '').replace(/\/+$/, '');
  const at = s.lastIndexOf('/');
  return at <= 0 ? (at === 0 ? '/' : '') : s.slice(0, at);
}

function isRemote(side) {
  return side && side.kind === 'remote';
}

function fmtSize(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
  if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB';
  return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function fmtTime(ms) {
  const v = Number(ms);
  if (!v) return '';
  const d = new Date(v);
  const pad = (x) => (x < 10 ? '0' + x : String(x));
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

/** 只有 `*` 与 `?` 参与通配，其余字符按字面量匹配——模型传进来的常是 `*.jar` 这种。 */
function matcher(pattern) {
  if (!pattern) return null;
  const body = String(pattern)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  let re;
  try {
    re = new RegExp('^' + body + '$', 'i');
  } catch (_) {
    return null;
  }
  return (name) => re.test(name);
}

/** 空闲回收：只摘自己这张表，不动 SSH 连接本身。 */
function touchIdle(key, rec) {
  if (rec.timer) clearTimeout(rec.timer);
  rec.timer = setTimeout(() => {
    const cur = handles.get(key);
    if (cur !== rec) return;
    handles.delete(key);
    try { rec.sftp.end(); } catch (_) {}
  }, SFTP_IDLE_MS);
  if (rec.timer.unref) rec.timer.unref();
}

function openSftp(host) {
  const client = host && host.target && host.target.client;
  if (!client) return Promise.reject(xferError('AI_XFER_NO_CHANNEL', 'no live ssh channel'));
  const key = host.sessionId || host.host;
  const hit = handles.get(key);
  if (hit && hit.client === client) {
    hit.at = Date.now();
    touchIdle(key, hit);
    return Promise.resolve(hit.sftp);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    client.sftp((err, sftp) => {
      if (settled) return;
      settled = true;
      if (err) return reject(xferError('AI_XFER_NO_SFTP', 'sftp unavailable: ' + err.message));
      const rec = { sftp, client, at: Date.now(), timer: null };
      handles.set(key, rec);
      touchIdle(key, rec);
      if (!watched.has(client)) {
        watched.add(client);
        const drop = () => {
          const cur = handles.get(key);
          if (cur && cur.client === client) {
            if (cur.timer) clearTimeout(cur.timer);
            handles.delete(key);
          }
        };
        try {
          client.once('close', drop);
          client.once('end', drop);
        } catch (_) { /* 老连接可能已摘掉监听接口，忽略即可 */ }
      }
      resolve(sftp);
    });
  });
}

function remoteDir(sftp, p) {
  return new Promise((resolve, reject) => {
    sftp.readdir(p, (err, list) => (err ? reject(err) : resolve(list)));
  });
}

function remoteStat(sftp, p) {
  return new Promise((resolve, reject) => {
    sftp.stat(p, (err, st) => (err ? reject(err) : resolve(st)));
  });
}

function remoteMkdir(sftp, p) {
  return new Promise((resolve, reject) => {
    sftp.mkdir(p, (err) => (err ? reject(err) : resolve()));
  });
}

/**
 * 逐级创建远端目录。SFTP 没有 mkdir -p，只能一级一级来；
 * 已存在的目录会报 FAILURE，按成功处理——并发上传同一父目录时这是常态。
 */
async function ensureRemoteDir(sftp, dirPath, seen) {
  if (!dirPath || dirPath === '/' || dirPath === '.') return;
  if (seen && seen.has(dirPath)) return;
  try {
    const st = await remoteStat(sftp, dirPath);
    if (!st.isDirectory()) throw xferError('AI_XFER_NOT_DIR', dirPath + ' 已存在且不是目录');
    if (seen) seen.add(dirPath);
    return;
  } catch (err) {
    // stat 失败基本等于「还不存在」，往下逐级创建；不是这原因的（比如权限）交给 mkdir 报出来
    if (err && err.code === 'AI_XFER_NOT_DIR') throw err;
    const parent = posixDir(dirPath);
    if (parent && parent !== dirPath) await ensureRemoteDir(sftp, parent, seen);
    try {
      await remoteMkdir(sftp, dirPath);
    } catch (mkErr) {
      // 并发上传同一个父目录时对方刚建好，这里会报失败：再确认一次是目录就当成功
      try {
        const st = await remoteStat(sftp, dirPath);
        if (!st.isDirectory()) throw mkErr;
      } catch (_) {
        throw mkErr;
      }
    }
    if (seen) seen.add(dirPath);
  }
}

function localStat(p) {
  return fs.promises.stat(p);
}

function localReaddir(p) {
  return fs.promises.readdir(p, { withFileTypes: true });
}

/**
 * 统一的目录遍历器。reader 只暴露 read(dir) 一个动作，本地与远端在它后面各写各的。
 * 返回扁平列表，每项带相对路径，传输时按 rel 拼目标路径。
 */
async function collectTree(reader, root, opts) {
  const maxDepth = Math.min(Number(opts.maxDepth) || 0, WALK_MAX_DEPTH);
  const maxItems = Math.min(Number(opts.maxItems) || WALK_MAX_FILES, WALK_MAX_FILES);
  const match = opts.pattern ? matcher(opts.pattern) : null;
  const items = [];
  let truncated = false;
  const queue = [{ dir: root, rel: '', depth: 0 }];
  while (queue.length) {
    const cur = queue.shift();
    let entries;
    try {
      entries = await reader.read(cur.dir);
    } catch (err) {
      if (!cur.rel) throw err;
      // 子目录读不到（权限/竞态删除）不该让整次操作失败，跳过并记账
      items.push({ rel: cur.rel, name: posixBase(cur.rel), isDir: true, size: 0, mtime: 0, unreadable: true });
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (items.length >= maxItems) {
        truncated = true;
        break;
      }
      const rel = cur.rel ? posixJoin(cur.rel, e.name) : e.name;
      const hit = !match || e.isDir || match(e.name);
      if (!hit) continue;
      items.push({ rel, name: e.name, isDir: e.isDir, size: e.size || 0, mtime: e.mtime || 0 });
      if (e.isDir && cur.depth < maxDepth) queue.push({ dir: posixJoin(cur.dir, e.name), rel, depth: cur.depth + 1 });
    }
    if (truncated) break;
  }
  return { items, truncated };
}

function localReader(root) {
  return {
    kind: 'local',
    root,
    async read(dir) {
      const ents = await localReaddir(dir);
      const out = [];
      for (const ent of ents) {
        const abs = path.join(dir, ent.name);
        let st = null;
        try {
          st = await localStat(abs);
        } catch (_) { /* 竞态删除：这一项直接略过 */ }
        if (!st) continue;
        out.push({
          name: ent.name,
          // 符号链接不跟随：既避免环，也避免把一个指向别处的链接当成实体目录搬
          isDir: !ent.isSymbolicLink() && st.isDirectory(),
          size: st.size,
          mtime: st.mtimeMs,
        });
      }
      return out;
    },
  };
}

function remoteReader(sftp) {
  return {
    kind: 'remote',
    async read(dir) {
      const list = await remoteDir(sftp, dir);
      return list.map((e) => ({
        name: e.filename,
        isDir: !!(e.attrs && e.attrs.isDirectory && e.attrs.isDirectory()),
        size: (e.attrs && e.attrs.size) || 0,
        mtime: e.attrs && e.attrs.mtime ? e.attrs.mtime * 1000 : 0,
      }));
    },
  };
}

function readerOf(side) {
  return isRemote(side) ? remoteReader(side.sftp) : localReader(side.path);
}

/**
 * 列举目录。side 是本地或远端，返回结构化文本给模型。
 * 截断必须如实上报：模型据此知道「还有更多」，而不是以为目录就这些。
 */
async function listDir(side, opts = {}) {
  const target = side.path;
  if (typeof target !== 'string' || !target.trim()) throw xferError('AI_ARGS', 'path required');
  const limitRaw = Number(opts.limit) || LIST_DEFAULT_LIMIT;
  const limit = Math.max(1, Math.min(limitRaw, LIST_MAX_LIMIT));
  const depth = Math.max(0, Math.min(Number(opts.depth) || 0, LIST_MAX_DEPTH));

  if (!isRemote(side)) {
    let st;
    try {
      st = await localStat(target);
    } catch (err) {
      return { ok: false, code: 'AI_XFER_NO_PATH', text: '本地路径不存在或读不到：' + target + '（' + err.code + '）' };
    }
    if (!st.isDirectory()) {
      return { ok: true, text: target + ' 是文件，' + fmtSize(st.size) + ' · ' + fmtTime(st.mtimeMs) };
    }
  } else {
    try {
      const st = await remoteStat(side.sftp, target);
      if (!st.isDirectory()) {
        return { ok: true, text: target + ' 是文件，' + fmtSize(st.size) + ' · ' + fmtTime(st.mtime * 1000) };
      }
    } catch (err) {
      return { ok: false, code: 'AI_XFER_NO_PATH', text: '远端路径不存在或读不到：' + target + '（' + err.message + '）' };
    }
  }

  const reader = readerOf(side);
  const { items, truncated } = await collectTree(reader, target, {
    maxDepth: depth,
    maxItems: limit,
    pattern: opts.pattern,
  });
  if (!items.length) {
    return { ok: true, text: target + ' 下没有匹配项' + (opts.pattern ? '（匹配 ' + opts.pattern + '）' : '') + '。' };
  }
  const lines = items.map((it) => (it.isDir ? '[目录] ' : '') + it.rel
    + (it.isDir ? '' : ' · ' + fmtSize(it.size))
    + (it.mtime ? ' · ' + fmtTime(it.mtime) : '')
    + (it.unreadable ? ' · 读不到内容' : ''));
  const head = target + '（' + items.length + ' 项' + (depth ? '，递归 ' + depth + ' 层' : '') + '）';
  const tail = truncated ? '\n已达 ' + limit + ' 项上限，目录里还有更多未显示：缩小范围、用 pattern 过滤或分批列举。' : '';
  return { ok: true, text: head + '：\n' + lines.join('\n') + tail };
}

function putFile(localPath, sftp, remotePath, onBytes, signal) {
  return new Promise((resolve, reject) => {
    let last = 0;
    let canceled = false;
    const step = (transferred, chunk, total) => {
      if (signal && signal.aborted) {
        canceled = true;
        return false;
      }
      const now = Date.now();
      if (onBytes && (now - last >= PROGRESS_MS || transferred === total)) {
        last = now;
        onBytes(transferred, total);
      }
      return true;
    };
    sftp.fastPut(localPath, remotePath, { concurrency: 16, chunkSize: 64 * 1024, step }, (err) => {
      if (canceled) return reject(xferError('AI_XFER_CANCELED', 'transfer canceled'));
      if (err) return reject(err);
      resolve();
    });
  });
}

function getFile(sftp, remotePath, localPath, onBytes, signal) {
  return new Promise((resolve, reject) => {
    let last = 0;
    let canceled = false;
    const step = (transferred, chunk, total) => {
      if (signal && signal.aborted) {
        canceled = true;
        return false;
      }
      const now = Date.now();
      if (onBytes && (now - last >= PROGRESS_MS || transferred === total)) {
        last = now;
        onBytes(transferred, total);
      }
      return true;
    };
    sftp.fastGet(remotePath, localPath, { concurrency: 16, chunkSize: 64 * 1024, step }, (err) => {
      if (canceled) return reject(xferError('AI_XFER_CANCELED', 'transfer canceled'));
      if (err) return reject(err);
      resolve();
    });
  });
}

/**
 * 远端到远端：两条 SFTP 流直接对接。数据过内存不过磁盘，
 * 带宽是一倍而不是「先落本地再传」的两倍。
 */
function pipeFile(srcSftp, srcPath, dstSftp, dstPath, onBytes, signal) {
  return new Promise((resolve, reject) => {
    let done = 0;
    let last = 0;
    let settled = false;
    let rs;
    let ws;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      fn(arg);
    };
    const onAbort = () => {
      try { if (rs) rs.destroy(); } catch (_) {}
      try { if (ws) ws.destroy(); } catch (_) {}
      finish(reject, xferError('AI_XFER_CANCELED', 'transfer canceled'));
    };
    try {
      rs = srcSftp.createReadStream(srcPath);
      ws = dstSftp.createWriteStream(dstPath);
    } catch (err) {
      return finish(reject, err);
    }
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    rs.on('data', (chunk) => {
      done += chunk.length;
      const now = Date.now();
      if (onBytes && now - last >= PROGRESS_MS) {
        last = now;
        onBytes(done, 0);
      }
    });
    rs.on('error', (err) => finish(reject, err));
    ws.on('error', (err) => finish(reject, err));
    ws.on('close', () => finish(resolve));
    rs.pipe(ws);
  });
}

/** 把源端一个文件搬到目标端一个文件；三方向在这里分派。 */
async function copyOne(from, to, fromPath, toPath, onBytes, signal) {
  if (isRemote(from) && isRemote(to)) return pipeFile(from.sftp, fromPath, to.sftp, toPath, onBytes, signal);
  if (!isRemote(from) && isRemote(to)) return putFile(fromPath, to.sftp, toPath, onBytes, signal);
  if (isRemote(from) && !isRemote(to)) return getFile(from.sftp, fromPath, toPath, onBytes, signal);
  throw xferError('AI_XFER_BAD_PAIR', 'local to local transfer is not supported');
}

/** 目标端补父目录：远端要逐级 mkdir，本地用 mkdir -p 语义。 */
async function ensureParent(to, toPath, seen) {
  if (isRemote(to)) return ensureRemoteDir(to.sftp, posixDir(toPath), seen);
  const dir = path.dirname(toPath);
  await fs.promises.mkdir(dir, { recursive: true });
}

/**
 * 主传输入口。from / to 是端描述符，源端决定是单文件还是整目录。
 * 目标是目录时保留源最后的文件名，与 rsync / scp 的习惯一致。
 */
async function transfer(from, to, opts = {}) {
  const signal = opts.signal;
  const onProgress = opts.onProgress;
  const srcPath = from.path;
  const dstPath = to.path;

  let srcIsDir = false;
  if (isRemote(from)) {
    const st = await remoteStat(from.sftp, srcPath);
    srcIsDir = !!(st.isDirectory && st.isDirectory());
  } else {
    let st;
    try {
      st = await localStat(srcPath);
    } catch (err) {
      throw xferError('AI_XFER_NO_PATH', '本地路径不存在：' + srcPath + '（' + err.code + '）');
    }
    srcIsDir = st.isDirectory();
  }

  if (!srcIsDir) {
    await ensureParent(to, dstPath);
    const st = isRemote(from) ? await remoteStat(from.sftp, srcPath) : await localStat(srcPath);
    const total = Number(st.size) || 0;
    let sent = 0;
    // 单文件不报件数：total=0 时面板只显示「已传 / 总量」，比「1/1 文件」更符合直觉
    await copyOne(from, to, srcPath, dstPath, (n, t) => {
      sent = n;
      if (onProgress) onProgress({ files: 1, done: 0, total: 0, bytes: sent, totalBytes: t || total });
    }, signal);
    return { files: 1, bytes: total, isDir: false };
  }

  if (!opts.recursive) {
    throw xferError('AI_XFER_NEED_RECURSIVE', 'source is a directory; pass recursive=true to transfer it');
  }

  const reader = readerOf(from);
  const { items, truncated } = await collectTree(reader, srcPath, { maxDepth: WALK_MAX_DEPTH, maxItems: WALK_MAX_FILES });
  const files = items.filter((it) => !it.isDir);
  if (!files.length) return { files: 0, bytes: 0, isDir: true, empty: true };

  // 目标端根：调用方已按「目录语义」拼好，子项按相对路径续接
  const seen = new Set();
  let doneFiles = 0;
  let doneBytes = 0;
  const totalBytes = files.reduce((sum, it) => sum + (Number(it.size) || 0), 0);
  if (isRemote(to)) await ensureRemoteDir(to.sftp, dstPath, seen);
  else await fs.promises.mkdir(dstPath, { recursive: true });

  for (const it of files) {
    if (signal && signal.aborted) throw xferError('AI_XFER_CANCELED', 'transfer canceled');
    const fromPath = isRemote(from) ? posixJoin(srcPath, it.rel) : path.join(srcPath, it.rel.split('/').join(path.sep));
    const toPath = isRemote(to) ? posixJoin(dstPath, it.rel) : path.join(dstPath, it.rel.split('/').join(path.sep));
    await ensureParent(to, toPath, seen);
    await copyOne(from, to, fromPath, toPath, (n) => {
      if (onProgress) {
        onProgress({
          files: doneFiles + 1, done: doneFiles + 1, total: files.length,
          bytes: doneBytes + n, totalBytes,
        });
      }
    }, signal);
    doneFiles += 1;
    doneBytes += Number(it.size) || 0;
    if (onProgress) onProgress({ files: doneFiles, done: doneFiles, total: files.length, bytes: doneBytes, totalBytes, name: it.rel });
  }
  return { files: doneFiles, bytes: doneBytes, isDir: true, truncated };
}

/**
 * 传输前的预扫描：审批卡片要显示文件数与总大小，这些必须在动手前算出来。
 * 目录会完整走一遍遍历，与真正的传输是两次读——本地遍历很快，
 * 远端 readdir 的开销也远小于传输本身。
 */
async function inspectSource(from, srcPath, recursive) {
  let st;
  if (isRemote(from)) {
    st = await remoteStat(from.sftp, srcPath);
    if (!st.isDirectory()) return { isDir: false, files: 1, bytes: Number(st.size) || 0 };
  } else {
    try {
      st = await localStat(srcPath);
    } catch (err) {
      throw xferError('AI_XFER_NO_PATH', '本地路径不存在或读不到：' + srcPath);
    }
    if (!st.isDirectory()) return { isDir: false, files: 1, bytes: st.size };
  }
  if (!recursive) return { isDir: true, files: 0, bytes: 0, needRecursive: true };
  const reader = readerOf(from);
  const { items, truncated } = await collectTree(reader, srcPath, {
    maxDepth: WALK_MAX_DEPTH,
    maxItems: WALK_MAX_FILES,
  });
  const files = items.filter((it) => !it.isDir);
  return {
    isDir: true,
    files: files.length,
    bytes: files.reduce((sum, it) => sum + (Number(it.size) || 0), 0),
    truncated,
  };
}

/**
 * 目标端是目录还是文件：以末尾斜杠或 stat 结果判断。
 * 语义跟 scp 一致——目标是已存在的目录时，把源的名字放进去，而不是覆盖整个目录。
 */
async function resolveTargetPath(from, to, srcPath) {
  const srcBase = isRemote(from) ? posixBase(srcPath) : path.basename(srcPath);
  const raw = String(to.path || '');
  if (/[\\/]$/.test(raw)) {
    return isRemote(to) ? posixJoin(raw, srcBase) : path.join(raw, srcBase);
  }
  if (isRemote(to)) {
    try {
      const st = await remoteStat(to.sftp, raw);
      if (st.isDirectory()) return posixJoin(raw, srcBase);
    } catch (_) { /* 不存在就是单文件目标路径 */ }
    return raw;
  }
  try {
    const st = await localStat(raw);
    if (st.isDirectory()) return path.join(raw, srcBase);
  } catch (_) { /* 不存在就是单文件目标路径 */ }
  return raw;
}

module.exports = {
  listDir, transfer, inspectSource, resolveTargetPath, openSftp,
  posixJoin, posixBase, posixDir, fmtSize, fmtTime,
  LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, LIST_MAX_DEPTH, WALK_MAX_FILES,
};
