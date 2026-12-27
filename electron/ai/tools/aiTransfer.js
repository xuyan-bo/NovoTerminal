/**
 * AI 的文件系统能力：目录列举与三方向传输。
 *
 * 本地端用 node:fs，远端端用 SSH 连接上的 SFTP 子系统——`client.sftp()` 在同一条
 * 已建好的连接上开通道，不新建 TCP，也不走 SftpManager（那套 connId 绑窗口，AI 用不了）。
 *
 * 三个方向共用一套「读取端 / 写入端」描述符，所以目录递归、进度节流、中止只有一份实现：
 *   本地 → 远端  SFTP 流写入暂存文件，校验后发布
 *   远端 → 本地  SFTP 流写入暂存文件，校验后发布
 *   远端 → 远端  createReadStream().pipe(createWriteStream())，不落本地磁盘
 *
 * 列举与递归共用一个遍历器：先看目录再决定传什么，和整目录上传需要的是同一件事。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { Writable } = require('stream');
const { acquireChannel, channelOpened } = require('@/electron/ssh/exec');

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
const SFTP_OPEN_TIMEOUT_MS = 10000;
const SFTP_IDLE_TIMEOUT_MS = 30000;

/** 按 SSH client 复用通道，活跃传输期间不触发空闲回收。 */
const handles = new Map();
const pendingHandles = new WeakMap();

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
  if (rec.users) return;
  rec.timer = setTimeout(() => {
    const cur = handles.get(key);
    if (cur !== rec) return;
    try { rec.sftp.end(); } catch (_) {}
  }, SFTP_IDLE_MS);
  if (rec.timer.unref) rec.timer.unref();
}

async function openSftp(host, signal, log) {
  const client = host && host.target && host.target.client;
  if (!client) return Promise.reject(xferError('AI_XFER_NO_CHANNEL', 'no live ssh channel'));
  checkCanceled(signal);
  let record = handles.get(client);
  if (!record) {
    if (!pendingHandles.has(client)) {
      const opening = acquireChannel(client).then((release) => new Promise((resolve, reject) => {
        let finished = false;
        const claim = () => {
          if (finished) return false;
          finished = true;
          clearTimeout(timer);
          client.removeListener?.('close', onClose);
          return true;
        };
        const fail = (error) => {
          if (!claim()) return;
          release(false);
          reject(error);
        };
        const onClose = () => fail(xferError('AI_XFER_NO_CHANNEL', 'SSH connection closed during SFTP handshake'));
        const timer = setTimeout(() => fail(xferError('AI_XFER_OPEN_TIMEOUT', 'SFTP handshake timed out')), SFTP_OPEN_TIMEOUT_MS);
        client.once?.('close', onClose);
        const onOpen = (err, sftp) => {
          if (err) {
            fail(xferError('AI_XFER_NO_SFTP', 'sftp unavailable: ' + err.message));
            return;
          }
          let drop;
          let failed = false;
          sftp.on?.('error', (error) => {
            if (failed) return;
            failed = true;
            log?.warn('ai', 'ai sftp channel failed', { sessionId: host.sessionId, host: host.host, code: error.code, message: error.message });
            drop?.();
            try {
              if (sftp.destroy) sftp.destroy();
              else sftp.end();
            } catch (_) {}
          });
          if (!claim()) {
            try { sftp.end(); } catch (_) {}
            return;
          }
          channelOpened(client);
          const rec = { sftp, users: 0, timer: null };
          drop = () => {
            if (handles.get(client) !== rec) return;
            clearTimeout(rec.timer);
            handles.delete(client);
            sftp.removeListener?.('close', drop);
            client.removeListener?.('close', drop);
            release();
          };
          handles.set(client, rec);
          client.once?.('close', drop);
          sftp.once?.('close', drop);
          touchIdle(client, rec);
          resolve(rec);
        };
        try { client.sftp(onOpen); }
        catch (error) { onOpen(error); }
      })).finally(() => pendingHandles.delete(client));
      pendingHandles.set(client, opening);
    }
    const pending = pendingHandles.get(client);
    if (!signal) record = await pending;
    else {
      let cancel;
      try {
        const aborted = new Promise((_, reject) => {
          cancel = () => reject(xferError('AI_XFER_CANCELED', 'SFTP operation canceled'));
          if (signal.aborted) cancel();
          else signal.addEventListener('abort', cancel, { once: true });
        });
        record = await Promise.race([pending, aborted]);
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    }
  }
  checkCanceled(signal);
  record.users += 1;
  touchIdle(client, record);
  return {
    sftp: record.sftp,
    release: () => {
      record.users -= 1;
      if (handles.get(client) === record) touchIdle(client, record);
    },
  };
}

function remoteDir(sftp, p) {
  return sftpRequest(sftp, 'readdir', p);
}

function remoteStat(sftp, p) {
  return sftpRequest(sftp, 'stat', p);
}

function remoteMkdir(sftp, p) {
  return sftpRequest(sftp, 'mkdir', p);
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
    if (err.code !== 2 && err.code !== 'ENOENT') throw err;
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

async function streamFile(source, destination, onBytes, signal, onChunk) {
  let transferred = 0;
  let last = 0;
  const idle = new AbortController();
  const timeout = () => idle.abort(xferError('AI_XFER_TIMEOUT', '文件传输长时间没有进展'));
  const timer = setTimeout(timeout, SFTP_IDLE_TIMEOUT_MS);
  const progress = (chunk) => {
    timer.refresh();
    onChunk?.(chunk);
    transferred += chunk.length;
    const now = Date.now();
    if (now - last >= PROGRESS_MS) {
      last = now;
      onBytes?.(transferred);
    }
  };
  source.on('data', progress);
  try {
    await pipeline(source, destination, { signal: signal ? AbortSignal.any([signal, idle.signal]) : idle.signal });
  } catch (error) {
    checkCanceled(signal);
    if (idle.signal.aborted) throw idle.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    source.removeListener('data', progress);
  }
  onBytes?.(transferred);
  return transferred;
}

function sftpRequest(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(xferError('AI_XFER_TIMEOUT', 'SFTP ' + method + ' 等待响应超时')), SFTP_IDLE_TIMEOUT_MS);
    try {
      sftp[method](...args, (error, value) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      });
    } catch (error) {
      clearTimeout(timer);
      reject(error);
    }
  });
}

function checkCanceled(signal) {
  if (signal?.aborted) throw xferError('AI_XFER_CANCELED', 'transfer canceled');
}

async function remoteVersion(sftp, file, signal) {
  const stat = await sftpRequest(sftp, 'lstat', file).catch((error) => {
    if (error.code === 2 || error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile()) throw xferError('AI_XFER_TARGET_TYPE', '目标必须是普通文件');
  checkCanceled(signal);
  const hash = crypto.createHash('sha256');
  const sink = new Writable({ write(chunk, encoding, next) { next(); } });
  const size = await streamFile(sftp.createReadStream(file), sink, null, signal, (chunk) => hash.update(chunk));
  if (size !== stat.size) throw xferError('AI_XFER_CONFLICT', '读取目标版本期间文件发生变化');
  return { stat, digest: hash.digest('hex') };
}

async function uploadOne(from, to, fromPath, toPath, size, onBytes, opts) {
  const { signal, expectedSha256 } = opts;
  checkCanceled(signal);
  const version = await remoteVersion(to.sftp, toPath, signal);
  const publish = () => stageRemoteFile(from, to, fromPath, toPath, size, onBytes, signal, version, expectedSha256);
  return to.withWriteLock ? to.withWriteLock(toPath, publish) : publish();
}

async function stageRemoteFile(from, to, fromPath, toPath, size, onBytes, signal, version, expectedSha256) {
  const sftp = to.sftp;
  const existing = version?.stat;
  const dir = posixJoin(posixDir(toPath), '.novo-upload-' + crypto.randomUUID());
  const staged = posixJoin(dir, 'file');
  checkCanceled(signal);
  await sftpRequest(sftp, 'mkdir', dir, { mode: 0o700 });
  let published = false;
  let uncertain = false;
  try {
    checkCanceled(signal);
    const source = isRemote(from) ? from.sftp.createReadStream(fromPath) : fs.createReadStream(fromPath);
    const destination = sftp.createWriteStream(staged, { flags: 'wx' });
    const hash = crypto.createHash('sha256');
    const sent = await streamFile(source, destination, onBytes, signal, (chunk) => hash.update(chunk));
    const expected = hash.digest('hex');
    if (expectedSha256 && expected !== expectedSha256) throw xferError('AI_XFER_CHECKSUM', '上传内容与预期 SHA256 不符，未发布文件');
    checkCanceled(signal);
    const actual = await remoteStat(sftp, staged);
    if (sent !== size || actual.size !== size) {
      throw xferError('AI_XFER_SIZE', '暂存文件大小与源文件不一致');
    }
    if (expectedSha256 && (await remoteVersion(sftp, staged, signal))?.digest !== expectedSha256) {
      throw xferError('AI_XFER_CHECKSUM', '目标暂存文件的 SHA256 与清单不符，未发布文件');
    }
    if (existing) {
      if (Number.isInteger(existing.uid) && Number.isInteger(existing.gid)
        && (existing.uid !== actual.uid || existing.gid !== actual.gid)) {
        await sftpRequest(sftp, 'chown', staged, existing.uid, existing.gid);
      }
      if (Number.isInteger(existing.mode) && (existing.mode & 0o777) !== (actual.mode & 0o777)) {
        await sftpRequest(sftp, 'chmod', staged, existing.mode & 0o777);
      }
    }
    const current = await remoteVersion(sftp, toPath, signal);
    if (current?.digest !== version?.digest || current?.stat.mode !== existing?.mode
      || current?.stat.uid !== existing?.uid || current?.stat.gid !== existing?.gid) {
      throw xferError('AI_XFER_CONFLICT', '目标文件在发布前发生变化，未覆盖，请重新核对目标');
    }
    checkCanceled(signal);
    try {
      await sftpRequest(sftp, existing ? 'ext_openssh_rename' : 'rename', staged, toPath);
    } catch (error) {
      const explicit = Number.isInteger(error.code) || ['EEXIST', 'EACCES', 'EPERM', 'ENOENT'].includes(error.code)
        || error.message === 'Server does not support this extended request';
      if (explicit) throw error;
      uncertain = true;
      const [remote, stagedGone] = await Promise.all([
        remoteVersion(sftp, toPath, signal).catch(() => null),
        sftpRequest(sftp, 'lstat', staged).then(() => false, (error) => error.code === 2 || error.code === 'ENOENT'),
      ]);
      if (remote?.digest !== expected || !stagedGone) {
        throw xferError('AI_XFER_UNVERIFIED', '未收到发布确认，当前无法核实目标文件。请先回读目标后再重试。');
      }
      uncertain = false;
    }
    published = true;
  } finally {
    if (!uncertain) {
      if (!published) await sftpRequest(sftp, 'unlink', staged).catch(() => {});
      await sftpRequest(sftp, 'rmdir', dir).catch(() => {});
    }
  }
}

function publishLocalFile(staged, file, overwrite) {
  return overwrite === true ? fs.promises.rename(staged, file) : fs.promises.link(staged, file);
}

async function downloadOne(from, fromPath, toPath, size, onBytes, opts) {
  const dir = await fs.promises.mkdtemp(path.join(path.dirname(toPath), '.novo-download-'));
  const staged = path.join(dir, 'file');
  try {
    checkCanceled(opts.signal);
    await streamFile(from.sftp.createReadStream(fromPath), fs.createWriteStream(staged), onBytes, opts.signal);
    if ((await fs.promises.stat(staged)).size !== size) {
      throw xferError('AI_XFER_SIZE', '下载的文件大小与源文件不一致');
    }
    if (opts.expectedSha256) {
      const hash = crypto.createHash('sha256');
      for await (const chunk of fs.createReadStream(staged, { signal: opts.signal })) hash.update(chunk);
      if (hash.digest('hex') !== opts.expectedSha256) {
        throw xferError('AI_XFER_CHECKSUM', '下载的文件 SHA256 与清单不符');
      }
    }
    checkCanceled(opts.signal);
    await publishLocalFile(staged, toPath, opts.overwrite);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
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
    const progress = (n, t) => {
      sent = n;
      if (onProgress) onProgress({ files: 1, done: 0, total: 0, bytes: sent, totalBytes: t || total });
    };
    if (isRemote(to)) await uploadOne(from, to, srcPath, dstPath, total, progress, opts);
    else await downloadOne(from, srcPath, dstPath, total, progress, opts);
    return { files: 1, bytes: total, isDir: false };
  }

  if (!opts.recursive) {
    throw xferError('AI_XFER_NEED_RECURSIVE', 'source is a directory; pass recursive=true to transfer it');
  }
  if (opts.expectedSha256) throw xferError('AI_XFER_CHECKSUM', '指定 SHA256 时只支持传输单个文件');

  const reader = readerOf(from);
  const { items, truncated } = await collectTree(reader, srcPath, { maxDepth: WALK_MAX_DEPTH, maxItems: WALK_MAX_FILES });
  if (truncated) throw xferError('AI_XFER_TOO_MANY_FILES', '目录超过单次传输范围，请缩小范围后重试');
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
    const progress = (n) => {
      if (onProgress) {
        onProgress({
          files: doneFiles + 1, done: doneFiles + 1, total: files.length,
          bytes: doneBytes + n, totalBytes,
        });
      }
    };
    if (isRemote(to)) await uploadOne(from, to, fromPath, toPath, Number(it.size) || 0, progress, opts);
    else await downloadOne(from, fromPath, toPath, Number(it.size) || 0, progress, opts);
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
  xferError,
  listDir, transfer, inspectSource, resolveTargetPath, openSftp, publishLocalFile,
  posixJoin, posixBase, posixDir, fmtSize, fmtTime,
  LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, LIST_MAX_DEPTH, WALK_MAX_FILES,
};
