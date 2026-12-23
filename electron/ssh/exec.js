const iconv = require('iconv-lite');

const DEFAULT_TIMEOUT_CODE = 'SSH_EXEC_TIMEOUT';
const CHANNEL_QUEUE_TIMEOUT_MS = 30000;
const EXEC_OUTPUT_CHARS = 1024 * 1024;
const STOP_GRACE_MS = 3000;
const channelPools = new WeakMap();

function drainChannels(pool) {
  while (pool.waiting.size && (pool.closed || pool.active < 2)) {
    pool.waitingCursor ||= pool.waiting.values();
    const next = pool.waitingCursor.next().value;
    pool.waiting.delete(next);
    if (!pool.waiting.size) pool.waitingCursor = null;
    next();
  }
}

function acquireChannel(client, signal) {
  if (!client) return Promise.reject(execError('SSH_EXEC_UNAVAILABLE', 'no live SSH connection'));
  let pool = channelPools.get(client);
  if (!pool) {
    pool = { active: 0, waiting: new Set(), waitingCursor: null, failedAt: null, closed: false };
    channelPools.set(client, pool);
    client.once?.('close', () => {
      pool.closed = true;
      drainChannels(pool);
    });
  }
  return new Promise((resolve, reject) => {
    let timer;
    const fail = (code, message) => {
      pool.waiting.delete(start);
      if (!pool.waiting.size) pool.waitingCursor = null;
      cleanup();
      reject(execError(code, message));
    };
    const cancel = () => fail('SSH_EXEC_CANCELED', 'remote operation canceled before opening channel');
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    };
    const start = () => {
      cleanup();
      if (pool.closed) {
        reject(execError('SSH_EXEC_UNAVAILABLE', 'SSH connection closed before opening channel'));
        return;
      }
      if (pool.failedAt !== null && Date.now() - pool.failedAt < 1000) {
        reject(execError('SSH_CHANNEL_BACKOFF', 'SSH channel unavailable, retry after a short delay'));
        return;
      }
      pool.active += 1;
      let released = false;
      resolve((opened) => {
        if (released) return;
        released = true;
        if (opened === false) pool.failedAt = Date.now();
        pool.active -= 1;
        drainChannels(pool);
      });
    };
    if (signal?.aborted) return cancel();
    if (pool.active < 2) return start();
    pool.waiting.add(start);
    signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => fail('SSH_CHANNEL_QUEUE_TIMEOUT', 'SSH channel queue timed out before execution'), CHANNEL_QUEUE_TIMEOUT_MS);
  });
}

function channelOpened(client) {
  const pool = channelPools.get(client);
  if (pool) pool.failedAt = null;
}

function channelDegraded(client) {
  return channelPools.get(client)?.failedAt != null;
}

function execError(code, message) {
  return Object.assign(new Error(message), { code });
}

function outputBuffer() {
  let chunks = [];
  let head = 0;
  let size = 0;
  let dropped = 0;
  return {
    append(value) {
      if (!value) return;
      chunks.push(value);
      size += value.length;
      let excess = Math.max(0, size - EXEC_OUTPUT_CHARS);
      size -= excess;
      dropped += excess;
      while (excess && excess >= chunks[head].length) {
        excess -= chunks[head].length;
        chunks[head] = '';
        head += 1;
      }
      if (excess) chunks[head] = chunks[head].slice(excess);
      if (head >= 128 && head * 2 >= chunks.length) {
        chunks = chunks.slice(head);
        head = 0;
      }
    },
    text: () => chunks.slice(head).join(''),
    dropped: () => dropped,
  };
}

/**
 * 开一条 exec 通道，把句柄交出来而不是立刻定生死：
 * `done` 在通道关闭时给出 { stdout, stderr, code }，`cancel` 销毁通道并以带部分输出的错误拒绝它，
 * `output()` 随时取回已累积的文本。超时转后台（run_command 的长任务）就是靠它把通道继续持有。
 */
function spawn(client, command, charset, signal) {
  const stdout = outputBuffer();
  const stderr = outputBuffer();
  let stopTimer;
  let stdoutDecoder;
  let stderrDecoder;
  const opening = new AbortController();
  let settled = false;
  let startedAt = 0;
  let channel;
  let resolveDone;
  let rejectDone;
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const output = () => ({
    stdout: stdout.text(), stderr: stderr.text(), stdoutDropped: stdout.dropped(), stderrDropped: stderr.dropped(),
  });
  const settle = (fn, arg) => {
    if (settled) return;
    settled = true;
    clearTimeout(stopTimer);
    opening.abort();
    fn(arg);
  };
  const cancel = (code, message) => {
    if (settled) return;
    // 先占住 settled：destroy 有可能同步触发 close，不能让它把取消当成正常结束
    settled = true;
    clearTimeout(stopTimer);
    opening.abort();
    try { if (channel) channel.close(); } catch (_) {}
    try { if (channel) channel.destroy(); } catch (_) {}
    // 取消也要带上已收到的输出：调用方要靠它判断命令跑到哪一步
    rejectDone(Object.assign(execError(code, message), output()));
  };
  const requestStop = () => {
    if (settled || stopTimer) return;
    if (!channel && !startedAt) {
      cancel('SSH_EXEC_CANCELED', 'remote command canceled before dispatch');
      return;
    }
    stopTimer = setTimeout(() => cancel('SSH_EXEC_STOP_UNCONFIRMED', 'remote exit was not confirmed'), STOP_GRACE_MS);
    try { channel?.signal('TERM'); } catch (_) {}
  };
  try {
    stdoutDecoder = iconv.getDecoder(charset || 'UTF-8');
    stderrDecoder = iconv.getDecoder(charset || 'UTF-8');
  } catch (_) {
    stdoutDecoder = iconv.getDecoder('UTF-8');
    stderrDecoder = iconv.getDecoder('UTF-8');
  }
  const abortOpen = () => cancel('SSH_EXEC_CANCELED', 'remote command canceled');
  if (signal?.aborted) abortOpen();
  // The caller starts its execution timeout after a slot is assigned.
  const started = acquireChannel(client, opening.signal).then((release) => {
    if (settled) {
      release();
      return;
    }
    const onOpen = (err, chan) => {
      if (err) {
        release(false);
        settle(rejectDone, err);
        return;
      }
      channelOpened(client);
      let released = false;
      const free = () => {
        if (released) return;
        released = true;
        client.removeListener?.('close', onClose);
        release();
      };
      const onClose = () => {
        free();
        settle(rejectDone, Object.assign(execError('SSH_EXEC_UNAVAILABLE', 'SSH connection closed while the command was running'), output()));
      };
      client.once?.('close', onClose);
      chan.once('close', free);
      chan.on('error', (error) => {
        if (settled) return;
        settle(rejectDone, Object.assign(error, output()));
        try { chan.close(); } catch (_) {}
        try { chan.destroy(); } catch (_) {}
      });
      if (settled) {
        try { chan.destroy(); } catch (_) {}
        return;
      }
      channel = chan;
      if (stopTimer) {
        try { chan.signal('TERM'); } catch (_) {}
      }
      chan.on('data', (data) => stdout.append(stdoutDecoder.write(Buffer.from(data))));
      if (chan.stderr) chan.stderr.on('data', (data) => stderr.append(stderrDecoder.write(Buffer.from(data))));
      chan.on('close', (code, exitSignal) => {
        if (settled) return;
        try {
          stdout.append(stdoutDecoder.end());
          stderr.append(stderrDecoder.end());
        } catch (_) {}
        // ssh2 在进程被信号杀死时给出 code=null，归一成 null 让调用方不必区分两种「拿不到退出码」
        settle(resolveDone, { ...output(), code: Number.isInteger(code) ? code : null, exitSignal: exitSignal || null });
      });
    };
    startedAt = Date.now();
    try { client.exec(command, onOpen); }
    catch (error) { onOpen(error); }
  }, (error) => settle(rejectDone, error));
  signal?.addEventListener('abort', abortOpen, { once: true });
  const unbind = () => signal?.removeEventListener('abort', abortOpen);
  done.then(unbind, unbind);
  return { done, started, cancel, requestStop, get startedAt() { return startedAt; }, output };
}

/** Run one command over an ssh2 client and collect its decoded output.
 *  signal 可选：外部中止与超时走同一条销毁路径，都带上已经收到的输出。 */
function exec(client, command, charset, timeoutMs, timeoutCode, signal) {
  const handle = spawn(client, command, charset, signal);
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };
    handle.done.then((out) => finish(resolve, out), (error) => finish(reject, error));
    handle.started.then(() => {
      if (!settled) timer = setTimeout(() => handle.cancel(timeoutCode || DEFAULT_TIMEOUT_CODE, 'remote command timed out'), timeoutMs);
    });
  });
}

/** `ver` is localized ("[Version …]" / "[版本 …]") and the label can be mojibake across codepages,
 *  so match only the stable ASCII parts: the "Microsoft Windows" prefix and a dotted version. */
function looksWindowsVer(text) {
  return /Microsoft Windows.*\d+\.\d+\.\d+/i.test(String(text == null ? '' : text));
}

/** 'linux' | 'darwin' | 'windows' | null，附带原始输出供调用方记日志。 */
async function detectPlatform(client, charset, timeoutMs) {
  let uname = '';
  try {
    uname = (await exec(client, 'uname -s', charset, timeoutMs)).stdout.trim();
  } catch (_) { /* no uname outside unix-ish shells */ }
  if (/linux/i.test(uname)) return { platform: 'linux', uname, ver: '' };
  if (/darwin/i.test(uname)) return { platform: 'darwin', uname, ver: '' };
  // Git-for-Windows uname prints e.g. MINGW64_NT-10.0 — that also means a Windows host.
  if (/NT-|MINGW|CYGWIN/i.test(uname)) return { platform: 'windows', uname, ver: '' };
  let ver = '';
  try {
    // `cmd /c` works whether sshd's DefaultShell is cmd.exe or PowerShell; plain `ver` covers cmd only.
    ver = (await exec(client, 'cmd /c ver', charset, timeoutMs)).stdout;
  } catch (_) { /* fall back to plain ver */ }
  if (!looksWindowsVer(ver)) {
    try {
      ver = (await exec(client, 'ver', charset, timeoutMs)).stdout;
    } catch (_) { /* not windows either */ }
  }
  if (looksWindowsVer(ver)) return { platform: 'windows', uname, ver };
  return { platform: null, uname, ver };
}

/** 同一条会话只探测一次平台，结果挂在 execTarget 给出的 cache 上，随会话一起销毁。 */
async function platformOf(target, timeoutMs) {
  const cache = target && target.cache;
  if (cache && cache.platformInfo) return cache.platformInfo;
  if (!cache) return detectPlatform(target.client, target.charset, timeoutMs);
  if (!cache.platformPending) {
    cache.platformPending = detectPlatform(target.client, target.charset, timeoutMs).then((info) => {
      if (info.platform) cache.platformInfo = info;
      return info;
    }).finally(() => { delete cache.platformPending; });
  }
  return cache.platformPending;
}

module.exports = { exec, spawn, platformOf, acquireChannel, channelOpened, channelDegraded };
