const iconv = require('iconv-lite');

const DEFAULT_TIMEOUT_CODE = 'SSH_EXEC_TIMEOUT';

function execError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * 开一条 exec 通道，把句柄交出来而不是立刻定生死：
 * `done` 在通道关闭时给出 { stdout, stderr, code }，`cancel` 销毁通道并以带部分输出的错误拒绝它，
 * `output()` 随时取回已累积的文本。超时转后台（run_command 的长任务）就是靠它把通道继续持有。
 */
function spawn(client, command, charset) {
  let stdout = '';
  let stderr = '';
  let decoder;
  let settled = false;
  let channel;
  let resolveDone;
  let rejectDone;
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const settle = (fn, arg) => {
    if (settled) return;
    settled = true;
    fn(arg);
  };
  const cancel = (code, message) => {
    if (settled) return;
    // 先占住 settled：destroy 有可能同步触发 close，不能让它把取消当成正常结束
    settled = true;
    try { if (channel) channel.close(); } catch (_) {}
    try { if (channel) channel.destroy(); } catch (_) {}
    // 取消也要带上已收到的输出：调用方要靠它判断命令跑到哪一步
    rejectDone(Object.assign(execError(code, message), { stdout, stderr }));
  };
  try {
    decoder = iconv.getDecoder(charset || 'UTF-8');
  } catch (_) {
    decoder = iconv.getDecoder('UTF-8');
  }
  try {
    client.exec(command, (err, chan) => {
      if (err) {
        settle(rejectDone, err);
        return;
      }
      if (settled) {
        try { chan.destroy(); } catch (_) {}
        return;
      }
      channel = chan;
      chan.on('data', (data) => { stdout += decoder.write(Buffer.from(data)); });
      if (chan.stderr) chan.stderr.on('data', (data) => { stderr += decoder.write(Buffer.from(data)); });
      chan.on('close', (code) => {
        if (settled) return;
        try {
          stdout += decoder.end();
          stderr += decoder.end();
        } catch (_) {}
        // ssh2 在进程被信号杀死时给出 code=null，归一成 null 让调用方不必区分两种「拿不到退出码」
        settle(resolveDone, { stdout, stderr, code: Number.isInteger(code) ? code : null });
      });
      chan.on('error', (e) => settle(rejectDone, e));
    });
  } catch (e) {
    settle(rejectDone, e);
  }
  return { done, cancel, output: () => ({ stdout, stderr }) };
}

/** Run one command over an ssh2 client and collect its decoded output.
 *  signal 可选：外部中止与超时走同一条销毁路径，都带上已经收到的输出。 */
function exec(client, command, charset, timeoutMs, timeoutCode, signal) {
  // 已经中止的回合不该再把命令发出去：spawn 会立刻建通道，先挡住这一种情况
  if (signal && signal.aborted) return Promise.reject(execError('SSH_EXEC_CANCELED', 'remote command canceled'));
  const handle = spawn(client, command, charset);
  return new Promise((resolve, reject) => {
    let settled = false;
    let onAbort = null;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      fn(arg);
    };
    handle.done.then((out) => finish(resolve, out), (error) => finish(reject, error));
    const timer = setTimeout(() => handle.cancel(timeoutCode || DEFAULT_TIMEOUT_CODE, 'remote command timed out'), timeoutMs);
    if (signal) {
      if (signal.aborted) handle.cancel('SSH_EXEC_CANCELED', 'remote command canceled');
      else {
        onAbort = () => handle.cancel('SSH_EXEC_CANCELED', 'remote command canceled');
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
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
  const info = await detectPlatform(target.client, target.charset, timeoutMs);
  if (cache) cache.platformInfo = info;
  return info;
}

module.exports = { exec, spawn, platformOf };
