const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { publishLocalFile, fmtSize, xferError } = require('@/electron/ai/tools/aiTransfer');

/** 联网下载是本机唯一「从公网落盘」的入口：只放 http/https，单文件封顶，超时按空闲算。 */
const FETCH_MAX_REDIRECTS = 5;
const FETCH_MAX_BYTES = 512 * 1024 * 1024;
const FETCH_IDLE_TIMEOUT_MS = 30000;
const FETCH_PROGRESS_MS = 250;

/** 只放 http/https：重定向的每一跳都要重新过一遍，否则 302 到 file:// 就绕开了白名单。 */
function fetchUrlParts(raw) {
  let u;
  try {
    u = new URL(String(raw).trim());
  } catch (_) {
    throw xferError('AI_FETCH_URL', '不是合法的 URL：' + String(raw).slice(0, 200));
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw xferError('AI_FETCH_URL', '只支持 http/https 地址，收到 ' + u.protocol);
  }
  return u;
}

/** 落点文件名只取 URL 最后一段（或模型显式给的 filename），去掉目录分隔与控制字符，跳不出下载目录。 */
function fetchFileName(given, u) {
  let raw = typeof given === 'string' ? given.trim() : '';
  if (!raw) {
    const seg = u.pathname.split('/').filter(Boolean).pop() || '';
    try {
      raw = decodeURIComponent(seg);
    } catch (_) {
      raw = seg;
    }
  }
  const name = raw.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '').slice(0, 120);
  if (!name) {
    throw xferError('AI_FETCH_URL', '这个地址里取不到可用的文件名，请用 filename 指定一个。');
  }
  return name;
}

/**
 * 主进程里一律优先用 Electron 的 net：它走 Chromium 网络栈，默认跟随系统代理（梯子），
 * 而 Node 的 http/https 完全不认系统代理——开了代理的用户反而绕不过去、慢在直连上。
 * 单测与脚本里没有 electron 模块，回落 Node 实现。
 */
function electronNet() {
  try {
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.request === 'function') return electron.net;
  } catch (_) { /* 非 Electron 环境 */ }
  return null;
}

/** 发起 GET 并跟随重定向，返回可读的响应流；非 200 与协议不合法都在这里拦下。 */
function openFetchStream(u, signal, redirects = 0) {
  const net = electronNet();
  if (net) return openNetStream(net, u, signal);
  return openNodeStream(u, signal, redirects);
}

/** Electron net 版：重定向交给 Chromium（默认 follow），协议范围也由它保证只有 http/https。 */
function openNetStream(net, u, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const done = (res) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const onAbort = () => {
      req.abort();
      fail(xferError('AI_FETCH_CANCELED', '用户已停止这一轮，下载没有完成'));
    };
    const req = net.request({ url: u.toString(), method: 'GET', redirect: 'follow' });
    req.setHeader('user-agent', 'NovoTerminal');
    req.setHeader('accept', '*/*');
    // Electron 的 ClientRequest 没有 setTimeout，空闲超时自己盯
    timer = setTimeout(() => {
      req.abort();
      fail(xferError('AI_FETCH_TIMEOUT', '连接超过 ' + Math.round(FETCH_IDLE_TIMEOUT_MS / 1000) + ' 秒没有响应'));
    }, FETCH_IDLE_TIMEOUT_MS);
    req.on('response', (res) => {
      const code = Number(res.statusCode) || 0;
      if (code !== 200) {
        if (typeof res.resume === 'function') res.resume();
        return fail(xferError('AI_FETCH_HTTP', 'HTTP ' + code + (res.statusMessage ? ' ' + res.statusMessage : '') + '，这个地址拿不到文件'));
      }
      done(res);
    });
    req.on('error', (error) => {
      if (settled) return;
      fail(xferError('AI_FETCH_HTTP', '请求失败：' + String((error && error.message) || error).slice(0, 200)));
    });
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    req.end();
  });
}

/** 纯 Node 版（单测、脚本）：不认系统代理，只用于没有 Electron net 的场合。 */
function openNodeStream(u, signal, redirects) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const mod = u.protocol === 'https:' ? https : http;
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const done = (res) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const onAbort = () => {
      req.destroy();
      fail(xferError('AI_FETCH_CANCELED', '用户已停止这一轮，下载没有完成'));
    };
    const req = mod.get(u, {
      headers: { 'user-agent': 'NovoTerminal', accept: '*/*' },
      timeout: FETCH_IDLE_TIMEOUT_MS,
    }, (res) => {
      const code = Number(res.statusCode) || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        if (redirects >= FETCH_MAX_REDIRECTS) {
          return fail(xferError('AI_FETCH_HTTP', '重定向超过 ' + FETCH_MAX_REDIRECTS + ' 次，已放弃'));
        }
        let next;
        try {
          next = fetchUrlParts(new URL(res.headers.location, u).toString());
        } catch (error) {
          return fail(error);
        }
        return openNodeStream(next, signal, redirects + 1).then(done, fail);
      }
      if (code !== 200) {
        res.resume();
        return fail(xferError('AI_FETCH_HTTP', 'HTTP ' + code + (res.statusMessage ? ' ' + res.statusMessage : '') + '，这个地址拿不到文件'));
      }
      done(res);
    });
    req.on('timeout', () => {
      req.destroy(xferError('AI_FETCH_TIMEOUT', '连接或传输超过 ' + Math.round(FETCH_IDLE_TIMEOUT_MS / 1000) + ' 秒没有进展'));
    });
    req.on('error', fail);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * 把响应流写成文件：先落 .part，校验通过才改名，失败或中断就删掉——
 * 半截文件一旦留在下载目录里，下一步上传就会把坏包发到服务器上。
 */
function writeFetchStream(res, dest, opts = {}) {
  const { signal, onBytes, expectSha256 } = opts;
  return new Promise((resolve, reject) => {
    const part = path.join(path.dirname(dest), '.novo-fetch-' + crypto.randomUUID() + '.part');
    const hash = crypto.createHash('sha256');
    const total = Number(res.headers['content-length']) || 0;
    const ws = fs.createWriteStream(part, { flags: 'wx', mode: 0o600 });
    let bytes = 0;
    let last = 0;
    let ended = false;
    let settled = false;
    let publishing = false;
    const onAbort = () => fail(xferError('AI_FETCH_CANCELED', '用户已停止这一轮，下载中断，未完成的文件已删除'));
    // 传输阶段的空闲超时：代理断了或对端不吐数据时不能一直挂着
    let idle = setTimeout(() => fail(xferError('AI_FETCH_TIMEOUT', '传输超过 ' + Math.round(FETCH_IDLE_TIMEOUT_MS / 1000) + ' 秒没有进展')), FETCH_IDLE_TIMEOUT_MS);
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(idle);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(arg);
    };
    const fail = (err) => {
      if (settled || publishing) return;
      settled = true;
      clearTimeout(idle);
      if (signal) signal.removeEventListener('abort', onAbort);
      res.destroy();
      const cleanup = () => {
        try { fs.unlinkSync(part); } catch (_) { /* 没写成就不用删 */ }
        reject(err);
      };
      if (ws.closed) cleanup();
      else ws.once('close', cleanup);
      ws.destroy();
    };
    res.on('data', (chunk) => {
      if (settled) return;
      clearTimeout(idle);
      idle = setTimeout(() => fail(xferError('AI_FETCH_TIMEOUT', '传输超过 ' + Math.round(FETCH_IDLE_TIMEOUT_MS / 1000) + ' 秒没有进展')), FETCH_IDLE_TIMEOUT_MS);
      bytes += chunk.length;
      if (bytes > FETCH_MAX_BYTES) {
        return fail(xferError('AI_FETCH_SIZE', '文件超过单次下载上限 ' + fmtSize(FETCH_MAX_BYTES) + '，已中断'));
      }
      hash.update(chunk);
      // 背压：Electron 的响应流同样是 Readable，但不保证实现了 pause/resume
      if (!ws.write(chunk) && typeof res.pause === 'function') res.pause();
      const now = Date.now();
      if (onBytes && (now - last >= FETCH_PROGRESS_MS || (total > 0 && bytes === total))) {
        last = now;
        onBytes(bytes, total);
      }
    });
    ws.on('drain', () => {
      if (typeof res.resume === 'function') res.resume();
    });
    res.on('error', fail);
    res.on('close', () => {
      if (!ended) fail(xferError('AI_FETCH_INCOMPLETE', '远端在下载完成前关闭了响应'));
    });
    ws.on('error', fail);
    res.on('end', () => {
      ended = true;
      ws.end();
    });
    // 等 fd 真的关掉再改名：Windows 上开着句柄改名的结果不确定
    ws.on('close', async () => {
      if (settled || !ended) return;
      const digest = hash.digest('hex');
      const want = typeof expectSha256 === 'string' ? expectSha256.trim().toLowerCase() : '';
      if (want && digest !== want) {
        try { fs.unlinkSync(part); } catch (_) { /* 删不掉也要如实报错 */ }
        return finish(reject, xferError('AI_FETCH_SHA', 'sha256 不匹配：期望 ' + want + '，实际 ' + digest + '，文件已丢弃'));
      }
      publishing = true;
      clearTimeout(idle);
      signal?.removeEventListener('abort', onAbort);
      try {
        await publishLocalFile(part, dest, opts.overwrite);
      } catch (error) {
        try { fs.unlinkSync(part); } catch (_) { /* 同上 */ }
        return finish(reject, error);
      }
      try { fs.unlinkSync(part); } catch (_) {}
      finish(resolve, { bytes, sha256: digest });
    });
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

module.exports = { fetchUrlParts, fetchFileName, openFetchStream, writeFetchStream };
