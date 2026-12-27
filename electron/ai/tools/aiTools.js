const { toolDefinitions, canReadScreen, GREP_MATCH_CAP, FILE_LINE_CAP, JOB_WAIT_DEFAULT_SEC, JOB_WAIT_MAX_SEC } = require('@/electron/ai/tools/toolCatalog');
const { isReadOnly, shellFamily } = require('@/electron/ai/tools/commandPolicy');
const iconv = require('iconv-lite');
const fs = require('fs');
const path = require('path');
const { fetchUrlParts, fetchFileName, openFetchStream, writeFetchStream } = require('@/electron/ai/tools/fetchFile');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { exec, spawn, platformOf } = require('@/electron/ssh/exec');
const { redactToolOutput } = require('@/electron/logs/logStore');
const ops = require('@/electron/ai/tools/aiOps');
const { searchWeb } = require('@/electron/ai/tools/webSearch');
const {
  evaluate: evaluatePermission, shellPattern, urlPattern, pathRule,
} = require('@/electron/ai/tools/aiPermission');
const {
  listDir, transfer, inspectSource, resolveTargetPath, openSftp, fmtSize, posixBase,
} = require('@/electron/ai/tools/aiTransfer');

/** 日志只记命令名与长度：整条命令行常带明文口令（mysql -p…、curl -u…），不能进持久化日志。 */
function commandBrief(text) {
  const raw = String(text || '');
  const first = raw.trim().split(/\s+/)[0] || '';
  return (first.slice(0, 40) || '(empty)') + ' len=' + raw.length;
}

/** 探测平台要在判定之前拿到，但不能把用户等确认的时间拖长。 */
const PLATFORM_PROBE_TIMEOUT_MS = 4000;

const TOOL_OUTPUT_LIMIT = 4000;
const FILE_MAX_BYTES = 80 * 1024;
const GREP_LINE_CLIP = 400;
/**
 * 后台任务：run_command 超时后不销毁通道，命令继续在远端跑，由 wait / cancel 工具接手。
 * 表按会话归并且跨回合保留——部署往往在上一轮超时、下一轮才等到结果；会话结束时统一清掉。
 */
const JOB_MAX = 6;
const jobsBySession = new Map();
const reservedJobSlots = new Map();
let jobSeq = Date.now() * 100 + crypto.randomInt(100);
/** 探针标记：存在与非空各带一个回来，不靠退出码猜——sed/tail 读不到（没权限）和文件不存在都是非零。 */
/** 路径只收安全字符集：引号、反斜杠、`$` 与反引号一律排除，跳不出单引号；空格是安全的。 */
const FILE_PATH_RE = /^[\w./~+:@\- ]+$/;

function aiToolError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * 当前工具调用的局部上下文：并行执行时多个工具同时在跑，不能用闭包变量区分，
 * 这里用 AsyncLocalStorage 把 callId 与落盘函数带进 clip()。
 */
const callScope = new AsyncLocalStorage();
const fileWrites = new Map();

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function serializeFileWrite(host, file, signal, work) {
  const key = JSON.stringify([host.target?.assetId || host.sessionId, path.posix.normalize(String(file ?? '').trim())]);
  const previous = fileWrites.get(key) || Promise.resolve();
  let release;
  const done = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => done);
  fileWrites.set(key, tail);
  tail.then(() => { if (fileWrites.get(key) === tail) fileWrites.delete(key); });
  let cancel;
  try {
    if (signal && !signal.aborted) {
      await Promise.race([previous, new Promise((resolve) => {
        cancel = resolve;
        signal.addEventListener('abort', cancel, { once: true });
      })]);
    } else if (!signal) {
      await previous;
    }
    if (signal?.aborted || callScope.getStore()?.batch?.halted) {
      return { channel: 'file', canceled: true, text: '已停止，文件没有写入。' };
    }
    return await work();
  } finally {
    if (cancel) signal.removeEventListener('abort', cancel);
    release();
  }
}

function remoteWriteLock(host, signal) {
  return async (file, write) => {
    const result = await serializeFileWrite(host, file, signal, write);
    if (result?.canceled) throw aiToolError('AI_XFER_CANCELED', 'transfer stopped before publishing');
    return result;
  };
}
/** 单份转存上限与目录保留份数：工具输出是排障素材，不是用户资料，超量就滚动淘汰。 */
const SPOOL_MAX_BYTES = 20 * 1024 * 1024;
const SPOOL_MAX_FILES = 400;

/** 给模型的输出做长度收敛，头尾保留比只留头部更有用（报错通常在末尾）；完整内容转存本机供后续读取。 */
function clip(text, limit = TOOL_OUTPUT_LIMIT) {
  const s = redactToolOutput(text);
  if (s.length <= limit) return s;
  const head = s.slice(0, Math.floor(limit * 0.6));
  const tail = s.slice(-Math.floor(limit * 0.4));
  const scope = callScope.getStore();
  // 只有大窗口（要整段输出）才值得转存；两百字的摘要裁剪本来就不需要全文
  const file = scope && scope.spool && limit >= 600 ? scope.spool(s) : '';
  const note = '…(已截断 ' + (s.length - limit) + ' 字'
    + (file ? '，完整输出已存到本机文件 ' + file + '，需要时用 read_local_file 读取' : '') + ')…';
  return head + '\n' + note + '\n' + tail;
}

/** 计划状态白名单：模型偶尔会自创状态，脏值统一按待办处理。 */
const TODO_STATUS = ['pending', 'in_progress', 'completed'];

function normalizeTodos(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 12)) {
    if (!item || typeof item !== 'object') continue;
    const content = String(item.content == null ? '' : item.content).trim().slice(0, 200);
    if (!content) continue;
    out.push({ content, status: TODO_STATUS.includes(item.status) ? item.status : 'pending' });
  }
  return out;
}

function summarizeTodos(todos) {
  const done = todos.filter((t) => t.status === 'completed').length;
  const active = todos.filter((t) => t.status === 'in_progress').map((t) => t.content);
  return '计划已更新：' + done + '/' + todos.length + ' 已完成'
    + (active.length ? '，进行中：' + active.join('；') : '');
}

/** 把超长工具输出转存到本机数据目录，返回文件绝对路径；失败时返回空串（调用方退回纯截断）。 */
function spoolToolOutput(ctx, callId, toolName, text) {
  try {
    const base = typeof ctx.dataDir === 'function' ? ctx.dataDir() : '';
    if (!base) return '';
    const dir = path.join(base, 'tool-output');
    fs.mkdirSync(dir, { recursive: true });
    pruneSpool(dir);
    const name = (String(toolName || 'tool') + '-' + String(callId || '')).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80)
      || crypto.randomUUID();
    const file = path.join(dir, name + '-' + crypto.randomUUID() + '.log');
    const bytes = Buffer.from(text, 'utf8');
    fs.writeFileSync(file, bytes.length > SPOOL_MAX_BYTES
      ? Buffer.concat([bytes.subarray(0, SPOOL_MAX_BYTES), Buffer.from('\n[日志达到保留上限]\n')])
      : bytes, { mode: 0o600, flag: 'wx' });
    return file;
  } catch (_) {
    return '';
  }
}

/** 转存目录的滚动淘汰：超过保留份数就按修改时间删掉最老的一半，避免长期使用堆成垃圾场。 */
function pruneSpool(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (_) {
    return;
  }
  if (names.length <= SPOOL_MAX_FILES) return;
  const rows = [];
  for (const name of names) {
    try {
      const st = fs.statSync(path.join(dir, name));
      rows.push({ name, at: st.mtimeMs });
    } catch (_) { /* 并发删除或权限问题都跳过这一个 */ }
  }
  rows.sort((a, b) => a.at - b.at);
  for (const row of rows.slice(0, Math.max(0, rows.length - Math.floor(SPOOL_MAX_FILES / 2)))) {
    try {
      fs.rmSync(path.join(dir, row.name), { force: true });
    } catch (_) { /* 淘汰失败不影响本次调用 */ }
  }
}

/** 超时文案：亚秒级的配置也要说得出数字，不能显示成「超过 0 秒」。 */
const secText = (ms) => {
  const sec = Math.max(0, Number(ms) || 0) / 1000;
  return (sec >= 10 ? Math.round(sec) : sec.toFixed(1)) + ' 秒';
};

/** 会话的后台任务表；工作台没有真实 SSH 会话时统一挂在 ai-workspace 下。 */
function jobsOf(sessionId) {
  const key = sessionId || 'local';
  let map = jobsBySession.get(key);
  if (!map) {
    map = new Map();
    jobsBySession.set(key, map);
  }
  return map;
}

/**
 * 等通道结束、超时或用户停止：停止等同于销毁通道（与旧行为一致，返回 SSH_EXEC_CANCELED），
 * 超时只如实报告，由调用方决定是销毁还是转后台。
 */
function settleOrTimeout(handle, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    handle.started.then(() => {
      if (!settled) timer = setTimeout(() => finish({ timeout: true }), timeoutMs);
    });
    handle.done.then((out) => finish({ out }), (error) => finish({ error }));
  });
}

async function runJobCommand(scope, target, line, timeout, signal, onStart, meta) {
  const map = jobsOf(scope);
  const reserved = reservedJobSlots.get(scope) || 0;
  const active = [...map.values()].filter((job) => !job.finished).length;
  if (active + reserved >= JOB_MAX) {
    return { error: aiToolError('AI_JOB_CAPACITY', '本会话的后台任务名额已满，命令未执行。请先等待现有任务结束。') };
  }
  reservedJobSlots.set(scope, reserved + 1);
  try {
    const handle = spawn(target.client, line, target.charset, signal);
    handle.started.then(() => { if (handle.startedAt) onStart?.(); });
    const raced = await settleOrTimeout(handle, timeout);
    if (!raced.timeout) return raced;
    return { ...raced, handle, job: registerJob(map, handle, meta) };
  } finally {
    const remaining = reservedJobSlots.get(scope) - 1;
    if (remaining) reservedJobSlots.set(scope, remaining);
    else reservedJobSlots.delete(scope);
  }
}

function outputSince(out, stream, offset = 0) {
  const dropped = out[stream + 'Dropped'] || 0;
  const lost = Math.max(0, dropped - offset);
  const tail = String(out[stream] || '').slice(Math.max(0, offset - dropped));
  return (lost ? '[有 ' + lost + ' 字超出 SSH 输出缓冲区，未保留]\n' : '') + tail;
}

function outputCursor(out, stream) {
  return (out[stream + 'Dropped'] || 0) + out[stream].length;
}

function registerJob(map, handle, meta) {
  if (map.size >= JOB_MAX) {
    const oldestFinished = [...map.values()].find((job) => job.finished);
    if (oldestFinished) map.delete(oldestFinished.id);
  }
  const current = handle.output();
  const job = {
    id: 'j' + (jobSeq += 1), handle,
    offset: outputCursor(current, 'stdout'), stderrOffset: outputCursor(current, 'stderr'),
    startedAt: handle.startedAt,
    host: meta.host || '', assetName: meta.assetName || '',
    finished: false, exitCode: null,
  };
  map.set(job.id, job);
  job.remember = () => meta.remember?.({
    id: job.id, target: job.assetName || job.host, started: job.startedAt,
    finished: job.doneAt, exitCode: job.exitCode, exitSignal: job.exitSignal, stopRequested: job.stopRequested,
  });
  job.remember();
  handle.done.then(
    (out) => {
      job.finished = true;
      job.exitCode = out.code;
      job.exitSignal = out.exitSignal;
      job.doneAt = Date.now();
      job.remember();
    },
    () => { job.finished = true; job.doneAt = Date.now(); job.remember(); },
  );
  return job;
}

function cancelSessionJobs(sessionId) {
  const key = sessionId || 'local';
  const map = jobsBySession.get(key);
  if (!map) return;
  for (const job of map.values()) {
    try { job.handle.cancel('SSH_EXEC_CANCELED', 'session closed'); } catch (_) {}
  }
  jobsBySession.delete(key);
}

function hasSessionJobs(sessionId) {
  return (jobsBySession.get(sessionId)?.size || 0) > 0;
}

/**
 * @param {object} ctx { sessionId, target, cwd, settings, requestApproval, requestChoice, readScreen, signal, log, hosts, workspace, listAssets }
 * hosts 是本轮的执行目标（主主机在前，target 为 execTarget 返回值）；单机会话缺省为只有主主机，
 * run_command 多机扇出、审批卡的主机清单与系统提示里的范围说明都以它为准。
 * workspace（AI 工作台）没有宿主 SSH 会话：target 为 null，hosts 只含渲染端选定的后台通道；
 * 一个都没选时执行类工具如实报错（聊天不受影响），list_assets 供模型查看可选择的资产。
 */
function createTools(ctx) {
  const { sessionId, target, cwd, settings, requestApproval, requestChoice, readScreen, signal, log } = ctx;
  const jobScope = ctx.jobScope || sessionId;
  /** 子代理模式：只报只读工具，写操作在闸门处直接拦下。 */
  const readOnlyOnly = ctx.subagent === true;
  const hosts = Array.isArray(ctx.hosts)
    ? ctx.hosts
    : (target ? [{ sessionId, host: target.host, target }] : []);
  /** 空范围的统一回话：模型据此引导用户去选资产，而不是对着空气执行。 */
  const noHostOutcome = (channel) => ({
    channel,
    failed: true,
    text: '当前没有选择任何目标资产，无法执行。请让用户在面板下方的资产范围里选择主机（可提示用户点击输入框旁的「+」），或先用 list_assets 帮用户挑选。',
  });
  let family = 'posix';
  let shell = 'posix';
  let shellProbe;

  async function resolveShell() {
    if (!shellProbe) {
      shellProbe = familyOf(hosts[0]).then((result) => {
        family = result;
        shell = family === 'windows' ? 'windows' : 'posix';
        if (family === 'unknown') shellProbe = null;
      });
    }
    await shellProbe;
  }

  /**
   * 统一审批闸门：先按「内置默认规则 + 用户规则」求值，规则放行就静默执行、规则拒绝就直接拦下，
   * 都没命中才落到三档审批级别与只读判定的基础结论，需要询问时才弹卡片。
   * save 是「始终允许」要沉淀的规则建议，由各工具按自己的资源形态给出。
   * 返回 { effect, command? }：用户在卡片里改过命令时 command 是改后的那一版。
   */
  async function gate(input) {
    if (signal?.aborted || callScope.getStore()?.batch?.halted) return { effect: 'canceled' };
    // 子代理只做只读：写操作在本地直接拦下，不占用父会话的审批卡片
    if (readOnlyOnly && input.readOnly !== true) return { effect: 'subagent-deny' };
    const evaluate = () => evaluatePermission({
      action: input.action,
      resource: input.resource,
      readOnly: input.readOnly === true,
      mode: settings.permission,
      rules: settings.permissionRules,
      assetId: input.assetId,
    });
    const verdict = evaluate();
    if (verdict.effect === 'allow') return { effect: 'allow' };
    if (verdict.effect === 'deny') {
      log && log.info('ai', 'ai permission denied by rule', {
        sessionId, action: input.action, resource: commandBrief(input.resource),
      });
      return { effect: 'rule-deny' };
    }
    // 同一批里前面的调用已被拒绝或整轮已停止：后面的调用不再弹卡片，直接按未执行收场
    const batch = (callScope.getStore() || {}).batch;
    if (batch && batch.halted) return { effect: 'canceled' };
    return requestApproval({
      name: input.name,
      command: input.command,
      readOnly: input.readOnly === true,
      reason: input.reason || '',
      hosts: input.hosts,
      save: input.save || [],
      batch,
      recheck: input.action === 'read' ? evaluate : undefined,
    });
  }

  /** 结论既兼容字符串（历史调用）也接受 { effect }：老分支不必逐处改写。 */
  const effectOf = (decision) => (decision && decision.effect) || decision;
  /** 用户拒绝与规则拒绝对模型的要求一致：不要重试；分开只为文案能说清来源。 */
  const refusedByUser = (decision) => effectOf(decision) === 'deny';
  const isRefusal = (decision) => ['deny', 'rule-deny', 'subagent-deny'].includes(effectOf(decision));

  async function runCommand(command, opts = {}) {
    // 没有宿主会话（工作台）或目标多于一台：统一走扇出路径，逐台探测、逐台执行；
    // opts.host（invoke 已按参数解析出的主机对象）把范围收窄到其中一台
    if (hosts.length > 1 || !target) return runCommandMulti(command, opts.host ? [opts.host] : hosts, opts);
    await resolveShell();
    const readOnly = isReadOnly(command, family);
    const pattern = shellPattern(command);
    const decision = await gate({
      action: 'shell',
      resource: command,
      readOnly,
      name: 'run_command',
      command,
      reason: opts.rationale || '',
      save: pattern ? [{ action: 'shell', resource: pattern, effect: 'allow' }] : [],
    });
    if (effectOf(decision) !== 'allow') {
      return isRefusal(decision)
        ? {
          channel: 'exec',
          denied: 'deny',
          text: (refusedByUser(decision) ? '用户拒绝执行这条命令。' : '这条命令被审批规则拒绝。')
            + '不要重试同一条命令，改用只读方式获取信息或直接说明无法完成。',
        }
        : { channel: 'exec', denied: decision, text: '这一轮已经结束，这条命令没有执行。' };
    }
    // 用户在审批卡里改过命令：以改后的版本为准，日志与记录都按真正执行的那一条
    const runLine = (decision && decision.command) || command;
    // exec 通道不继承交互 shell 的目录，所以默认落到渲染端报上来的终端 cwd。
    // 模型自带的 cwd 与终端上报的 cwd 用同一把尺子：正则排除了单引号与反斜杠，
    // 不匹配就干脆不注入，宁可让命令在 exec 通道的默认目录里跑，也不能跳出 `cd '…'` 的引号。
    // Windows 的 DefaultShell 可能是 cmd 也可能是 PowerShell，两种 `cd` 写法互不兼容，
    // 只能让模型用绝对路径或自己 cd。
    const wanted = (typeof opts.cwd === 'string' ? opts.cwd.trim() : '') || String(cwd || '').trim();
    const dir = /^[\w./~ -]+$/.test(wanted) ? wanted : '';
    const line = dir && shell === 'posix' ? "cd '" + dir + "' && " + runLine : runLine;
    const started = Date.now();
    const timeoutMs = settings.commandTimeoutSec * 1000;
    // 回合已被停止：命令不能发出去（spawn 会立刻建通道，先挡在这里）
    if (signal && signal.aborted) {
      return { channel: 'exec', canceled: true, text: '用户已停止这一轮，命令没有执行。' };
    }
    // 超时不再一刀切地销毁通道：部署、升级、编译这类命令往往还在正常推进，
    // 转成后台任务交给 wait / cancel，比「超时即失败、过程全丢」有用得多
    opts.onStart?.('queued');
    const raced = await runJobCommand(jobScope, target, line, timeoutMs, signal, opts.onStart, {
      host: target.host, assetName: hosts[0]?.assetName || '', remember: ctx.saveJob,
    });
    if (raced.timeout) {
      const { job, handle } = raced;
      const out = handle.output();
      const stdout = outputSince(out, 'stdout');
      const stderr = outputSince(out, 'stderr');
      const partial = stdout + (stderr ? '\n[stderr]\n' + stderr : '');
      log && log.info('ai', 'ai exec command backgrounded', {
        sessionId, host: target.host, job: job.id, ms: Date.now() - started, command: commandBrief(runLine),
      });
      return {
        channel: 'exec',
        background: job.id,
        text: '命令超过 ' + secText(timeoutMs) + ' 仍在运行，已转入后台（job ' + job.id + '）。\n'
          + (partial.trim() ? '已收到的输出：\n' + clip(partial) + '\n' : '')
          + '用 wait(job_id="' + job.id + '") 取新输出与退出码；cancel(job_id="' + job.id + '") 可请求停止，之后用 wait 核对退出状态。',
      };
    }
    if (raced.error) {
      const error = raced.error;
      const partial = outputSince(error, 'stdout') + (error.stderr ? '\n[stderr]\n' + outputSince(error, 'stderr') : '');
      // 用户点了停止：命令通道被销毁，把这一条当成「没跑成」如实回报，而不是失败报错
      if (error.code === 'SSH_EXEC_CANCELED') {
        log && log.info('ai', 'ai exec command canceled', { sessionId, host: target.host, ms: Date.now() - started, command: commandBrief(runLine) });
        return { channel: 'exec', canceled: true, text: '用户已停止这一轮，命令通道被销毁。' + (partial.trim() ? '已取得的输出：\n' + clip(partial) : '') };
      }
      log && log.warn('ai', 'ai exec command failed', { sessionId, host: target.host, message: error.message, code: error.code });
      return { channel: 'exec', failed: true, text: '命令执行失败：' + error.message + (partial.trim() ? '\n已取得的输出：\n' + clip(partial) : '') };
    }
    const out = raced.out;
    // 非零退出必须让模型看见：过去只回正文，`'(no output)'` 把失败伪装成成功
    const code = Number.isInteger(out.code) ? out.code : null;
    log && log.info('ai', 'ai exec command finished', { sessionId, host: target.host, ms: Date.now() - started, exitCode: code, command: commandBrief(runLine) });
    const body = clip(outputSince(out, 'stdout')) + (out.stderr ? '\n[stderr]\n' + clip(outputSince(out, 'stderr'), 2000) : '');
    return { channel: 'exec', exitCode: code, failed: code == null, text: code === 0 ? body : body + (body ? '\n' : '') + '[exit ' + (code ?? '?') + ']' };
  }

  /**
   * 多机扇出：每台先探测平台族（结果缓存在各自 target 上），同一命令并行执行。
   * 只读判定取各台的交集——任何一台的判定表认为是写操作，整条就按写处理；
   * 审批一次覆盖全部主机，主机清单随审批卡展示给用户。
   */
  async function runCommandMulti(command, hostsList, opts = {}) {
    const probed = [];
    for (const h of hostsList) {
      // 复用 familyOf 的按主机缓存：同一条命令里文件工具已探测过的主机不再发探针
      const fam = await familyOf(h);
      probed.push({ ...h, family: fam, shell: fam === 'windows' ? 'windows' : 'posix' });
    }
    const readOnly = probed.every((h) => isReadOnly(command, h.family));
    const requiresScope = hostsList.length > 1 && opts.allHosts !== true;
    if (requiresScope && !readOnly) {
      return { channel: 'exec', failed: true, text: '多主机写命令必须指定 host。用户明确指定全部目标时可用 all_hosts=true。' };
    }
    const pattern = shellPattern(command);
    const decision = await gate({
      action: 'shell',
      resource: command,
      readOnly,
      name: 'run_command',
      command,
      reason: opts.rationale || '',
      hosts: hostsList.map((h) => ({ sessionId: h.sessionId, host: h.host, assetName: h.assetName })),
      save: pattern ? [{ action: 'shell', resource: pattern, effect: 'allow' }] : [],
    });
    if (effectOf(decision) !== 'allow') {
      return isRefusal(decision)
        ? {
          channel: 'exec',
          denied: 'deny',
          text: (refusedByUser(decision) ? '用户拒绝在这批主机上执行这条命令。' : '这条命令被审批规则拒绝。')
            + '不要重试同一条命令，改用只读方式获取信息或直接说明无法完成。',
        }
        : { channel: 'exec', denied: decision, text: '这一轮已经结束，这条命令没有执行。' };
    }
    // 用户在审批卡里改过命令：整批主机都按改后的这一条执行
    const runLine = (decision && decision.command) || command;
    if (requiresScope && !probed.every((h) => isReadOnly(runLine, h.family))) {
      return { channel: 'exec', failed: true, text: '审批后的命令含写操作，请显式指定执行目标。' };
    }
    opts.onStart?.('queued');
    // 与单机同一条尺子：正则排除单引号与反斜杠，不匹配就不注入 cwd；
    // POSIX 主机注入，Windows 主机的 cmd/PowerShell 的 cd 互不兼容，让模型用绝对路径。
    const wanted = (typeof opts.cwd === 'string' ? opts.cwd.trim() : '') || String(cwd || '').trim();
    const dir = /^[\w./~ -]+$/.test(wanted) ? wanted : '';
    const perHost = Math.max(600, Math.floor(TOOL_OUTPUT_LIMIT / hostsList.length));
    const started = Date.now();
    const results = await Promise.all(probed.map(async (h) => {
      // 终端 cwd 是主会话的：只在主主机注入 cd，其他主机目录未必存在，注入反而整条失败；
      // 非主主机让模型用绝对路径，与系统提示「当前目录只作用于主主机」一致。
      const line = dir && h.shell === 'posix' && h.sessionId === sessionId ? "cd '" + dir + "' && " + runLine : runLine;
      if (signal && signal.aborted) {
        return { host: h.host, exitCode: null, canceled: true, failed: false, text: '这一轮已停止，命令没有执行。' };
      }
      const raced = await runJobCommand(jobScope, h.target, line, settings.commandTimeoutSec * 1000, signal, opts.onStart, {
        host: h.host, assetName: h.assetName || '', remember: ctx.saveJob,
      });
      if (raced.timeout) {
        const { job, handle } = raced;
        const out = handle.output();
        const stdout = outputSince(out, 'stdout');
        const stderr = outputSince(out, 'stderr');
        const body = clip(stdout, perHost) + (stderr ? '\n[stderr]\n' + clip(stderr, Math.min(1000, perHost)) : '');
        return {
          host: h.host, exitCode: null, canceled: false, failed: false, job: job.id,
          text: body + (body ? '\n' : '') + '[超过 ' + secText(settings.commandTimeoutSec * 1000) + ' 仍在运行，已转入后台 job ' + job.id + '，用 wait 继续]',
        };
      }
      if (raced.error) {
        const error = raced.error;
        const partial = outputSince(error, 'stdout') + (error.stderr ? '\n[stderr]\n' + outputSince(error, 'stderr') : '');
        if (error.code === 'SSH_EXEC_CANCELED') {
          return { host: h.host, exitCode: null, canceled: true, failed: false, text: '这一轮已停止' + (partial.trim() ? '，已取得的输出：\n' + clip(partial, perHost) : '') };
        }
        log && log.warn('ai', 'ai exec command failed', { sessionId: h.sessionId, host: h.host, message: error.message, code: error.code });
        return { host: h.host, exitCode: null, canceled: false, failed: true, text: '执行失败：' + error.message + (partial.trim() ? '\n已取得的输出：\n' + clip(partial, perHost) : '') };
      }
      const out = raced.out;
      const code = Number.isInteger(out.code) ? out.code : null;
      const body = clip(outputSince(out, 'stdout'), perHost) + (out.stderr ? '\n[stderr]\n' + clip(outputSince(out, 'stderr'), Math.min(1000, perHost)) : '');
      return { host: h.host, exitCode: code, canceled: false, failed: code == null, text: body };
    }));
    const failedCount = results.filter((r) => r.failed || (Number.isInteger(r.exitCode) && r.exitCode !== 0)).length;
    log && log.info('ai', 'ai exec command finished', {
      sessionId, hosts: hostsList.map((h) => h.host), ms: Date.now() - started,
      failed: failedCount, command: commandBrief(runLine),
    });
    const sections = results.map((r, i) => {
      const head = r.canceled ? '[已停止] '
        : r.failed ? '[失败] '
          : r.job ? '[后台 ' + r.job + '] '
            : '[exit ' + (r.exitCode == null ? '?' : r.exitCode) + '] ';
      // 用用户命名的资产名作前缀，模型才不会照抄裸主机名/IP 去汇报
      return '[' + (probed[i].assetName || r.host) + '] ' + head + '\n' + (r.text || '(no output)');
    });
    const outcome = {
      channel: 'exec',
      // 每台带 assetName（命令卡标签用）、sessionId（拆条去重键）与各自的输出文本（逐台独立展示用）；
      // text 仍是按主机分节的聚合文本，给模型看
      hosts: results.map((r, i) => ({
        sessionId: probed[i].sessionId,
        host: r.host,
        assetName: probed[i].assetName || '',
        exitCode: r.exitCode,
        state: r.canceled ? 'stopped' : r.job ? 'background' : r.failed || r.exitCode !== 0 ? 'failed' : 'done',
        text: r.text || '',
      })),
      text: sections.join('\n\n'),
      background: results.some((r) => r.job) && !failedCount,
    };
    // 用户点了停止：所有在跑的通道都会被掐断，按单机的口径收场，别把停止当成部分失败继续跑
    if (results.some((r) => r.canceled)) outcome.canceled = true;
    else if (failedCount) {
      outcome.failed = true;
      const bad = results.find((r) => Number.isInteger(r.exitCode) && r.exitCode !== 0);
      outcome.exitCode = bad ? bad.exitCode : null;
    } else if (results.every((r) => r.exitCode === 0)) outcome.exitCode = 0;
    return outcome;
  }

  function runExec(line, host) {
    const tgt = host && host.target ? host.target : target;
    return exec(tgt.client, line, tgt.charset, settings.commandTimeoutSec * 1000, 'AI_EXEC_TIMEOUT', signal);
  }

  /** 按调用参数解析目标主机：缺省主主机，找不到就给 null（由调用方回报可用清单）。
   *  资产名也算合法取值——用户说的是「DK本地开发机」这类资产名，不是 SSH 主机名。 */
  function pickHost(hostArg) {
    if (hostArg == null || hostArg === '') return hosts[0];
    const want = String(hostArg).trim();
    const matches = hosts.filter((h) => h.host === want || h.sessionId === want
      || h.target?.assetId === want || h.assetName === want);
    return matches.length === 1 ? matches[0] : null;
  }
  /** 可用目标的说明文本：带上资产名，模型才能把用户口中的资产对应到主机。 */
  function hostListText() {
    return hosts.map((h) => (h.assetName ? h.assetName + '(' + h.host + ')' : h.host)).join('、');
  }
  function hostRows(host) {
    return [{ sessionId: host.sessionId, host: host.host, assetName: host.assetName || '' }];
  }
  /** 多机模式给文件工具结果补上 per-host 状态，命令卡与落盘记录复用 run_command 的逐台展示。 */
  function tagHosts(outcome, host) {
    if (!outcome) return outcome;
    const failed = !!(outcome.failed || (Number.isInteger(outcome.exitCode) && outcome.exitCode !== 0));
    // 用户拒绝/已停止都没执行：标 stopped（黄），别伪装成成功
    const state = outcome.unknown ? 'unknown' : outcome.canceled || outcome.denied ? 'stopped' : failed ? 'failed' : 'done';
    return {
      ...outcome,
      hosts: [{ sessionId: host.sessionId, host: host.host, assetName: host.assetName || '', state }],
    };
  }

  /** 文件工具的公共前置：校验路径、探测所在主机平台，非纯 POSIX shell 直接给出如实的不可用说明。 */
  async function fileGuard(file, host) {
    if (typeof file !== 'string' || !file.trim()) throw aiToolError('AI_ARGS', 'path required');
    if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(file)) {
      return { channel: 'file', failed: true, text: '检测到 Windows 路径。读取本机文件请用 read_local_file，查看本机目录请用不带 host 的 list_dir。' };
    }
    if (!FILE_PATH_RE.test(file)) {
      return { channel: 'file', failed: true, text: '路径包含引号或特殊字符，文件工具不支持，请改用 run_command。' };
    }
    // exec 通道不继承终端当前目录，相对路径会落在 SSH 用户主目录下，读到的根本不是同一个文件
    if (file[0] !== '/') {
      return { channel: 'file', failed: true, text: '文件工具只接受绝对路径（以 / 开头），先确认目标文件的完整路径。' };
    }
    // /dev 下的设备与 FIFO 要么无限产出（zero、urandom）要么永久挂着（kmsg、tty），只能按普通文件排除
    const normalized = path.posix.normalize(file);
    if (normalized === '/dev' || normalized.startsWith('/dev/')) {
      return { channel: 'file', failed: true, text: '文件工具不支持 /dev 下的设备与特殊文件，请改用 run_command。' };
    }
    const fam = await familyOf(host);
    if (fam !== 'posix') {
      return { channel: 'file', failed: true, text: '文件工具只支持 POSIX 主机（' + host.host + ' 不是），请改用 run_command。' };
    }
    return null;
  }

  /** 每台主机的平台族探测结果缓存：文件工具与命令扇出共用同一份，不重复发探针。 */
  const familyCache = new Map();
  async function familyOf(host) {
    const key = host.sessionId || host.host;
    if (!familyCache.has(key)) {
      const pending = platformOf(host.target, PLATFORM_PROBE_TIMEOUT_MS).then(shellFamily, (error) => {
        log?.warn('ai', 'ai platform probe failed', { sessionId: host.sessionId, host: host.host, code: error.code });
        return 'unknown';
      }).then((result) => {
        if (result === 'unknown') familyCache.delete(key);
        return result;
      });
      familyCache.set(key, pending);
    }
    return familyCache.get(key);
  }

  async function readFile(rawPath, opts = {}) {
    const path = typeof rawPath === 'string' ? rawPath.trim() : rawPath;
    const host = opts.host || hosts[0];
    const blocked = await fileGuard(path, host);
    if (blocked) return blocked;
    const from = Math.max(1, Math.floor(Number(opts.startLine) || 1));
    const count = Math.min(FILE_LINE_CAP, Math.max(1, Math.floor(Number(opts.lines) || 200)));
    // 读取也要过规则：.env、私钥这类默认规则会要求确认，其余情况由审批级别决定；守卫先行，不支持的主机不该先弹确认
    const decision = await gate({
      action: 'read',
      resource: path,
      readOnly: true,
      name: 'read_file',
      command: path,
      hosts: hostRows(host),
      assetId: host.target?.assetId,
      save: pathRule('read', path, host.target?.assetId),
    });
    if (effectOf(decision) !== 'allow') {
      return isRefusal(decision)
        ? {
          channel: 'file',
          denied: 'deny',
          text: (refusedByUser(decision) ? '用户拒绝读取这个文件。' : '读取这个文件被审批规则拒绝。')
            + '不要重试同一次读取，直接说明无法完成。',
        }
        : { channel: 'file', denied: decision, text: '这一轮已经结束，文件没有读取。' };
    }
    const started = Date.now();
    let out;
    try {
      // awk 一次遍历同时交出窗口与总行数：sed+wc 在文件不存在时会把两条命令的失败搅在一起。
      // 行首按 cat -n 的样式补行号，模型引用与拼接 old_string 时能对齐到具体行
      out = await runExec(digestFn + 'dst=' + sq(path) + '; test -f "$dst" && before=$(digest "$dst") && '
        + "awk '/-----BEGIN .*PRIVATE KEY-----/{key=1} {line=key ? \"[redacted]\" : $0} /-----END .*PRIVATE KEY-----/{key=0} "
        + "NR>=" + from + " && NR<" + (from + count) + "{printf \"%6d\\t%s\\n\", NR, line} END{printf \"@@LINES:%d\\n\", NR}' \"$dst\""
        + ' && after=$(digest "$dst") && test "$before" = "$after" && printf "@@DIGEST:%s\\n" "$after"', host);
    } catch (error) {
      if (error.code === 'SSH_EXEC_CANCELED') return { channel: 'file', canceled: true, text: '用户已停止这一轮，读取没有完成。' };
      log && log.warn('ai', 'ai read_file failed', { sessionId: host.sessionId, host: host.host, path, message: error.message, code: error.code });
      return { channel: 'file', failed: true, text: '读取失败：' + error.message };
    }
    const code = Number.isInteger(out.code) ? out.code : null;
    const version = /@@LINES:(\d+)\r?\n@@DIGEST:([0-9a-f]{64})\s*$/.exec(out.stdout);
    if (code !== 0 || !version) {
      log?.warn('ai', 'ai read_file unexpected output', { sessionId: host.sessionId, host: host.host, path, exitCode: code });
      return { channel: 'file', failed: true, text: '读取失败：文件不可读、读取期间发生变化，或主机缺少 awk / sha256sum。'
        + (out.stderr ? '\n[stderr]\n' + clip(out.stderr, 1000) : '') };
    }
    const body = clip(out.stdout.slice(0, version.index).replace(/\n$/, ''));
    const total = Number(version[1]);
    log?.info('ai', 'ai read_file finished', { sessionId: host.sessionId, host: host.host, path, ms: Date.now() - started, exitCode: code, total });
    const readTo = from + count - 1;
    const more = total > readTo ? '；还有内容没读完，用 start_line=' + (readTo + 1) + ' 继续' : '';
    return {
      channel: 'file',
      exitCode: code,
      text: '[host=' + (host.target?.assetId || host.assetName || host.host) + ' · file_version=' + fileVersion(host, path, version[2]) + ']\n'
        + body + (body ? '\n' : '') + '[共 ' + total + ' 行，本次读了第 ' + from + ' 到 ' + Math.min(readTo, total) + ' 行' + more + ']',
    };
  }

  /**
   * 远端文本检索：按正则找「哪个文件的哪一行写了什么」，输出 grep -rn 的 file:line:text。
   * 模型要定位配置项、函数名、报错文本时不必自己拼管道，也就不会把整个大文件一次性拖回上下文。
   */
  async function grepFile(opts = {}) {
    const host = opts.host || hosts[0];
    const pattern = typeof opts.pattern === 'string' ? opts.pattern.trim() : '';
    if (!pattern) throw aiToolError('AI_ARGS', 'pattern required');
    const raw = typeof opts.path === 'string' ? opts.path.trim() : '';
    const blocked = await fileGuard(raw, host);
    if (blocked) return blocked;
    const limit = Math.min(GREP_MATCH_CAP, Math.max(1, Math.floor(Number(opts.maxResults) || 100)));
    const include = typeof opts.include === 'string' ? opts.include.trim() : '';
    const decision = await gate({
      action: 'read',
      resource: raw,
      readOnly: true,
      name: 'grep',
      command: pattern + ' → ' + raw,
      hosts: hostRows(host),
      assetId: host.target?.assetId,
      save: pathRule('read', raw, host.target?.assetId),
    });
    if (effectOf(decision) !== 'allow') {
      return isRefusal(decision)
        ? {
          channel: 'file',
          denied: 'deny',
          text: (refusedByUser(decision) ? '用户拒绝在这台主机上检索。' : '检索被审批规则拒绝。')
            + '不要重试同一次检索，直接说明无法完成。',
        }
        : { channel: 'file', denied: decision, text: '这一轮已经结束，没有执行检索。' };
    }
    const started = Date.now();
    // 正则与路径都可能带单引号，统一按 shell 单引号规则转义，不能套用只校验过字符集的 sq()
    const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
    const bits = ['grep', '-rnI', '--binary-files=without-match', '-E'];
    if (opts.caseSensitive !== true) bits.push('-i');
    if (include) bits.push('--include=' + q(include));
    bits.push('-e', q(pattern), q(raw));
    // 过滤显示条数时仍读到管道结束，保留 grep 的退出状态。
    const line = '{ ' + bits.join(' ') + '; result=$?; printf "\\n@@NOVO_GREP:%s\\n" "$result"; }'
      + " | awk '/^@@NOVO_GREP:[0-9]+$/ {print; next} NF && count++ < " + (limit + 1) + " {print}'";
    let out;
    try {
      out = await runExec(line, host);
    } catch (error) {
      if (error.code === 'SSH_EXEC_CANCELED') return { channel: 'file', canceled: true, text: '用户已停止这一轮，检索没有完成。' };
      log && log.warn('ai', 'ai grep failed', { sessionId: host.sessionId, host: host.host, path: raw, message: error.message, code: error.code });
      return { channel: 'file', failed: true, text: '检索失败：' + error.message };
    }
    const status = /(?:^|\n)@@NOVO_GREP:(\d+)\s*$/.exec(out.stdout);
    const stdout = redactToolOutput(status ? out.stdout.slice(0, status.index) : out.stdout);
    const rows = stdout.replace(/\n$/, '').split('\n').filter((t) => t !== '');
    const more = rows.length > limit;
    const shown = (more ? rows.slice(0, limit) : rows)
      .map((t) => (t.length > GREP_LINE_CLIP ? t.slice(0, GREP_LINE_CLIP) + '…' : t));
    log && log.info('ai', 'ai grep finished', {
      sessionId: host.sessionId, host: host.host, path: raw, ms: Date.now() - started, matches: shown.length,
    });
    const stderr = String(out.stderr || '').trim();
    if (out.code !== 0 || !status || !['0', '1'].includes(status[1]) || stderr) {
      log?.warn('ai', 'ai grep returned incomplete results', { sessionId: host.sessionId, host: host.host, path: raw, exitCode: status ? Number(status[1]) : out.code });
      return { channel: 'file', failed: true, text: (shown.length ? '检索只取得部分结果：\n' + shown.join('\n') : '检索失败。')
        + (stderr ? '\n[stderr]\n' + clip(stderr, 1000) : '') };
    }
    if (!shown.length) {
      return {
        channel: 'file',
        text: '没有匹配（已在 ' + raw + ' 下按 ' + (include || '全部文件') + ' 检索）。'
          + (stderr ? '\n[stderr]\n' + clip(stderr, 1000) : ''),
      };
    }
    return {
      channel: 'file',
      text: shown.join('\n')
        + (more ? '\n[只显示了前 ' + limit + ' 条匹配，缩小 path 或用更精确的 pattern 再查]' : '')
        + (stderr ? '\n[stderr]\n' + clip(stderr, 1000) : ''),
    };
  }

  /** 后台任务只在本会话内可见：id 由我们来发，模型照抄即可。 */
  function findJob(rawId) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id) return null;
    return jobsOf(jobScope).get(id) || null;
  }

  async function waitJob(args = {}) {
    const job = findJob(args.job_id);
    if (!job) {
      const saved = savedJobRows().find((row) => row.label === args.job_id);
      if (saved) return ops.result([saved]);
      return {
        channel: 'job',
        failed: true,
        text: '没有找到后台任务「' + String(args.job_id || '') + '」：可能 id 记错了，或它所在的会话已经结束。不要臆测它的输出，按已知信息作答或说明任务已不可追踪。',
      };
    }
    const sec = Math.min(JOB_WAIT_MAX_SEC, Math.max(5, Math.floor(Number(args.timeout_sec) || JOB_WAIT_DEFAULT_SEC)));
    // 小步轮询而不是干等一次性 Promise：用户点「停止」时最多 250ms 就能退出，不会把回合卡到超时
    const deadline = Date.now() + sec * 1000;
    while (!job.finished && Date.now() < deadline) {
      if (signal && signal.aborted) {
        return { channel: 'job', canceled: true, text: '用户已停止这一轮，停止等待后台任务 ' + job.id + '。' };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const output = job.handle.output();
    const delta = outputSince(output, 'stdout', job.offset);
    const errorDelta = outputSince(output, 'stderr', job.stderrOffset);
    job.offset = outputCursor(output, 'stdout');
    job.stderrOffset = outputCursor(output, 'stderr');
    const total = Math.round(((job.doneAt || Date.now()) - job.startedAt) / 1000);
    const body = delta.trim() ? '新输出：\n' + clip(delta) : '（这段时间没有新的输出）';
    const err = errorDelta ? '\n[stderr]\n' + clip(errorDelta, 1000) : '';
    if (job.finished) {
      const status = jobStatus(job);
      return { ...status, text: status.text + '\n' + body + err };
    }
    return {
      channel: 'job', background: job.id,
      text: '后台任务 ' + job.id + (job.stopRequested ? ' 已请求停止，等待远端退出确认' : ' 仍在运行')
        + '（已 ' + total + 's）。\n' + body + err,
    };
  }

  function jobStatus(job) {
    const known = job.exitCode !== null || !!job.exitSignal;
    const result = job.exitSignal ? 'signal ' + job.exitSignal : 'exit ' + (job.exitCode ?? '?');
    return {
      channel: 'job', exitCode: job.exitCode, unknown: job.stopRequested === true && !known,
      canceled: job.stopRequested === true && !!job.exitSignal, failed: !known || !!job.exitSignal,
      text: known ? '后台任务 ' + job.id + ' 已结束（' + result + '，共 '
        + Math.round((job.doneAt - job.startedAt) / 1000) + 's）。'
        : '后台任务 ' + job.id + ' 的通道已结束，但远端退出未确认。请先核对远端状态。',
    };
  }

  function cancelJob(args = {}) {
    const job = findJob(args.job_id);
    if (!job) {
      const saved = savedJobRows().find((row) => row.label === args.job_id);
      return saved ? ops.result([saved]) : { channel: 'job', failed: true, text: '没有找到指定的后台任务。' };
    }
    if (job.finished) return jobStatus(job);
    if (!job.stopRequested) {
      job.stopRequested = true;
      job.remember();
      job.handle.requestStop();
      log?.info('ai', 'ai background stop requested', { sessionId, job: job.id, host: job.host });
    }
    return { channel: 'job', background: job.id, text: '已请求停止后台任务 ' + job.id + '。请用 wait 查询远端退出状态。' };
  }

  /** exec 通道按目标主机的 charset 解码读回的字节，写入必须用同一套编码，否则 GBK 主机上的中文读回来再写回去就成乱码。 */
  function charsetOf(host) {
    const tgt = host && host.target ? host.target : target;
    return tgt.charset || 'UTF-8';
  }
  function encodeText(text, host) {
    try {
      return iconv.encode(text, charsetOf(host));
    } catch (_) {
      return Buffer.from(text, 'utf8');
    }
  }
  function decodeBytes(buf, host) {
    try {
      return iconv.decode(buf, charsetOf(host));
    } catch (_) {
      return buf.toString('utf8');
    }
  }
  /** 路径已过 FILE_PATH_RE（不含单引号与反斜杠），包进单引号就是安全的。 */
  function sq(path) {
    return "'" + path + "'";
  }

  function fileVersion(host, file, digest) {
    return sha256(JSON.stringify([host.target?.assetId || host.sessionId, path.posix.normalize(file), digest]));
  }

  const digestFn = 'digest() { result=$(sha256sum < "$1") || return; printf "%s" "$result" | cut -d " " -f 1; }; ';
  const regularFile = 'test ! -L "$dst" && test -f "$dst" && test -n "$(find "$dst" -prune -type f -links 1 -print)"';

  async function fileSnapshot(file, host) {
    const line = digestFn + 'dst=' + sq(file)
      + '; if test -L "$dst" || test -e "$dst"; then ' + regularFile
      + ' || exit 41; hash=$(digest "$dst") && size=$(wc -c < "$dst") && printf "\\n@@VERSION:%s:%s\\n" "$hash" "$size";'
      + ' else parent=' + sq(path.posix.dirname(file))
      + '; while test ! -e "$parent" && test ! -L "$parent"; do parent=$(dirname "$parent") || exit 41; done;'
      + ' test -d "$parent" && test -x "$parent" && printf "\\n@@MISSING\\n"; fi';
    const out = await runExec(line, host);
    if (out.code === 0 && /(?:^|\n)@@MISSING\s*$/.test(out.stdout)) return { digest: null, size: 0 };
    const match = /(?:^|\n)@@VERSION:([0-9a-f]{64}):\s*(\d+)\s*$/.exec(out.stdout);
    if (out.code === 0 && match) return { digest: match[1], size: Number(match[2]) };
    throw aiToolError('AI_FILE_STAT', out.code === 41
      ? '文件工具仅支持普通文件，无法替换符号链接、硬链接或设备。'
      : '无法确认文件状态。请检查目录权限及主机是否支持 sha256sum。');
  }

  async function commitFile(file, host, snapshot, buf, mode, mkdirParent) {
    const parent = path.posix.dirname(file);
    const existing = snapshot.digest !== null;
    const check = existing
      ? regularFile + ' && current=$(digest "$dst") && test "$current" = ' + sq(snapshot.digest)
      : 'test ! -e "$dst" && test ! -L "$dst"';
    const preserve = existing
      ? 'case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) cp -p "$dst" "$tmp";; *) cp --preserve=mode,ownership,xattr "$dst" "$tmp";; esac || exit 46; '
      : '';
    const separator = existing && mode === 'append'
      ? 'last=$(tail -c 1 "$tmp" | od -An -tu1 | tr -d " "); if test -n "$last" && test "$last" != 10; then printf "\\n" >> "$tmp" || exit 42; fi; '
      : '';
    const publish = existing ? 'mv -fT "$tmp" "$dst"' : 'ln -T "$tmp" "$dst"';
    // 新建用无覆盖发布，已有文件在原子替换前复核当前版本。
    const line = digestFn + 'dst=' + sq(file) + '; '
      + (mkdirParent && !existing ? 'mkdir -p ' + sq(parent) + ' || exit 45; ' : '')
      + check + ' || exit 43; tmp=$(mktemp ' + sq(path.posix.join(parent, '.novo-tmp.XXXXXXXX')) + ') || exit 48; '
      + 'trap \'rm -f "$tmp"\' EXIT; trap \'exit 44\' HUP INT TERM; '
      + preserve + separator
      + 'printf %s \'' + buf.toString('base64') + '\' | base64 -d ' + (mode === 'append' ? '>>' : '>') + ' "$tmp" || exit 42; '
      + 'next=$(digest "$tmp") || exit 47; '
      + (mode !== 'append' ? 'test "$next" = ' + sq(sha256(buf)) + ' || exit 47; ' : '')
      + check + ' || exit 43; ' + publish + ' || exit 43; '
      + 'published=$(digest "$dst") || exit 44; test "$published" = "$next" || exit 44; printf "\\n@@COMMITTED:%s\\n" "$published"';
    const out = await runExec(line, host);
    const match = /(?:^|\n)@@COMMITTED:([0-9a-f]{64})\s*$/.exec(out.stdout);
    const stage = {
      42: '写入暂存文件',
      45: '创建父目录',
      46: '复制原文件属性',
      47: '校验暂存内容',
      48: '创建暂存文件',
    }[out.code];
    log?.info('ai', 'ai file commit finished', {
      callId: callScope.getStore()?.callId, sessionId: host.sessionId, host: host.host, path: file, mode,
      stage, exitCode: out.code, verified: out.code === 0 && !!match,
    });
    if (out.code === 0 && match) return match[1];
    if (out.code === 43) throw aiToolError('AI_FILE_CONFLICT', '目标已变化或无法替换，请先重新读取同一资产上的文件。');
    if (stage) throw aiToolError('AI_FILE_STAGE', stage + '失败，文件没有发布。'
      + (out.code === 48 && !existing && !mkdirParent ? '请检查父目录、权限和空间。如需创建父目录，可指定 mkdir_parent。' : '请检查目录权限、空间和主机工具。'));
    throw aiToolError('AI_FILE_UNVERIFIED', '文件写入结果未知。');
  }

  async function modifyFile(rawPath, opts, host, mode, changes, name, onStart) {
    const file = typeof rawPath === 'string' ? rawPath.trim() : rawPath;
    const blocked = await fileGuard(file, host);
    if (blocked) return blocked;
    const assetId = host.target?.assetId;
    let committing = false;
    try {
      const snapshot = await fileSnapshot(file, host);
      const existing = snapshot.digest !== null;
      if (opts.file_version && (!existing || opts.file_version !== fileVersion(host, file, snapshot.digest))) {
        throw aiToolError('AI_FILE_CONFLICT', '文件版本与当前目标不匹配，请在同一资产上重新读取。');
      }
      if (mode === 'write' && existing && !opts.file_version) {
        throw aiToolError('AI_FILE_VERSION', '覆盖已有文件需要 read_file 返回的 file_version。局部修改请用 edit_file。');
      }
      if (mode === 'replace' && !existing) throw aiToolError('AI_FILE_MISSING', '当前目标资产上没有这个文件。');
      if (mode === 'replace' && hosts.length > 1 && !opts.file_version) {
        throw aiToolError('AI_FILE_VERSION', '多主机局部替换需要在同一资产上读取并传入 file_version。');
      }
      const action = mode === 'replace' ? '局部替换' : mode === 'append' ? '末尾追加' : existing ? '整份覆盖' : '新建';
      const decision = await gate({
        action: 'edit', assetId, resource: file, readOnly: false, name,
        command: file, reason: [String(opts.rationale ?? '').slice(0, 200), action].filter(Boolean).join(' · '),
        hosts: hostRows(host), save: pathRule('edit', file, assetId),
      });
      if (effectOf(decision) !== 'allow') {
        return { ...deniedOutcome(decision, '修改文件'), channel: 'file' };
      }
      let buf;
      if (mode === 'replace') {
        if (snapshot.size > FILE_MAX_BYTES) throw aiToolError('AI_FILE_SIZE', '文件超过局部编辑的大小上限。');
        const out = await runExec('base64 ' + sq(file), host);
        const source = Buffer.from(out.stdout.replace(/\s+/g, ''), 'base64');
        if (out.code !== 0 || sha256(source) !== snapshot.digest) {
          throw aiToolError('AI_FILE_CONFLICT', '读取期间文件发生变化，或无法读取完整文件。');
        }
        const original = decodeBytes(source, host);
        if (source.includes(0) || !source.equals(encodeText(original, host))) {
          throw aiToolError('AI_FILE_ENCODING', '无法无损解码这个文本文件。');
        }
        let next = original;
        for (const { old_string: needle, new_string: replacement, replace_all: replaceAll } of changes) {
          const parts = next.split(needle);
          if (parts.length === 1) throw aiToolError('AI_FILE_MATCH', 'old_string 在当前文件中找不到，请重新读取原文。');
          if (parts.length > 2 && replaceAll !== true) {
            throw aiToolError('AI_FILE_MATCH', 'old_string 命中多处，请补充上下文或明确使用 replace_all。');
          }
          next = parts.join(replacement);
        }
        if (next === original) return { channel: 'file', exitCode: 0, text: '内容一致，无需写入。' };
        buf = encodeText(next, host);
      } else {
        buf = encodeText(opts.content, host);
      }
      if (buf.length > FILE_MAX_BYTES) throw aiToolError('AI_FILE_SIZE', '写入内容超过 ' + FILE_MAX_BYTES + ' 字节。');
      if (signal?.aborted || callScope.getStore()?.batch?.halted) {
        return { channel: 'file', canceled: true, text: '已停止，文件没有写入。' };
      }
      onStart?.();
      committing = true;
      const digest = await commitFile(file, host, snapshot, buf, mode, opts.mkdir_parent === true);
      return { channel: 'file', exitCode: 0, text: action + '已提交并校验：' + file + '（file_version=' + fileVersion(host, file, digest) + '）。' };
    } catch (error) {
      log?.warn('ai', 'ai file modification failed', { callId: callScope.getStore()?.callId, sessionId: host.sessionId, host: host.host, path: file, mode, code: error.code, committing });
      const canceled = error.code === 'SSH_EXEC_CANCELED';
      const unknown = committing && !['AI_FILE_STAGE', 'AI_FILE_CONFLICT'].includes(error.code);
      return {
        channel: 'file', failed: !canceled, canceled, unknown, code: error.code,
        text: unknown ? '写入结果未知。请先回读同一资产上的文件，再决定是否重试。'
          : canceled ? '已停止，文件没有写入。' : error.message,
      };
    }
  }

  async function webSearchTool(query, opts = {}) {
    const cfg = settings.search;
    if (!cfg || !cfg.enabled || !cfg.apiKey) {
      return { channel: 'search', failed: true, text: '联网搜索未启用或未配置 API Key，请到设置里开启后重试。' };
    }
    const decision = await gate({
      action: 'websearch',
      resource: query,
      readOnly: true,
      name: 'web_search',
      command: query,
      save: [{ action: 'websearch', resource: query, effect: 'allow' }],
    });
    if (effectOf(decision) !== 'allow') {
      return isRefusal(decision)
        ? {
          channel: 'search',
          denied: 'deny',
          text: (refusedByUser(decision) ? '用户拒绝了这次联网搜索。' : '这次联网搜索被审批规则拒绝。')
            + '不要用同一个关键词重试，直接说明无法获取联网信息。',
        }
        : { channel: 'search', denied: decision, text: '这一轮已经结束，搜索没有执行。' };
    }
    if (opts.onStart) opts.onStart();
    const started = Date.now();
    try {
      const text = await searchWeb(query, cfg, { signal });
      log && log.info('ai', 'ai web_search finished', { sessionId, provider: cfg.provider, query: query.slice(0, 200), ms: Date.now() - started });
      return { channel: 'search', text: clip(text) };
    } catch (error) {
      if (error.code === 'AI_SEARCH_CANCELED') {
        return { channel: 'search', canceled: true, text: '用户已停止这一轮，搜索没有完成。' };
      }
      log && log.warn('ai', 'ai web_search failed', { sessionId, provider: cfg.provider, query: query.slice(0, 200), code: error.code, message: error.message });
      const hint = error.code === 'AI_SEARCH_AUTH' ? '请检查搜索服务商的 API Key。' : '';
      return { channel: 'search', failed: true, text: '搜索失败：' + error.message + (hint ? ' ' + hint : '') };
    }
  }

  /** 卡片与确认文案里的主机称呼：用户认得资产名，不认得裸 IP。 */
  function hostLabel(host) {
    return (host && (host.assetName || host.host)) || '';
  }

  /** 下载默认落点：应用数据目录下的 ai-downloads，与 ai-uploads 并列，不污染桌面与其他目录。 */
  function downloadDir() {
    const base = typeof ctx.dataDir === 'function' ? ctx.dataDir() : '';
    if (!base) return '';
    const dir = path.join(base, 'ai-downloads');
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (_) { /* 建不出来就让后续写入报错，这里不吞 */ }
    return dir;
  }

  function localPathError(raw, label) {
    const p = typeof raw === 'string' ? raw.trim() : '';
    if (!p) return label + ' required';
    if (!path.isAbsolute(p)) return label + ' 必须是本机绝对路径（Windows 形如 C:\\dir\\file，Linux 形如 /home/you/file），收到的是：' + p;
    return '';
  }

  function remotePathError(raw) {
    const p = typeof raw === 'string' ? raw.trim() : '';
    if (!p) return '远端路径 required';
    if (p[0] !== '/') return '远端路径必须是绝对路径（以 / 开头），收到的是：' + p;
    return '';
  }

  /** 打开某台资产的 SFTP 子系统；失败时给一句能指导下一步的话，而不是裸错误码。 */
  async function sftpOf(host) {
    try {
      const lease = await openSftp(host, signal, log);
      callScope.getStore().leases.push(lease);
      return { sftp: lease.sftp };
    } catch (err) {
      if (signal?.aborted) return { error: '已停止等待 SFTP 通道。', canceled: true };
      log?.warn('ai', 'ai sftp open failed', { sessionId: host.sessionId, host: host.host, code: err.code, message: err.message });
      return { error: '拿不到 ' + hostLabel(host) + ' 的 SFTP 通道（' + err.message + '）。先确认这台资产的 SSH 连接是就绪状态。' };
    }
  }

  /**
   * 三个传输工具共用的审批口径：写远端或写本地都必须让用户看到源、目标、体量。
   * 传输不提供「始终允许」：一次批准的形状（源目录、目标目录、体量）很难用一条规则概括。
   */
  async function approveTransfer(name, command, reason, host, hostList) {
    return gate({
      action: 'transfer',
      resource: command,
      readOnly: false,
      name,
      command,
      reason,
      hosts: hostList || hostRows(host),
      save: [],
    });
  }

  function deniedOutcome(decision, what) {
    if (isRefusal(decision)) {
      return {
        channel: 'file',
        denied: 'deny',
        text: (refusedByUser(decision) ? '用户拒绝了这次' + what : '这次' + what + '被审批规则拒绝')
          + '。不要重试同一操作，先说明为什么需要它。',
      };
    }
    return { channel: 'file', denied: decision, text: '这一轮已经结束，' + what + '没有执行。' };
  }

  async function listDirTool(args, opts = {}) {
    if (opts.onStart) opts.onStart();
    const raw = typeof args.path === 'string' ? args.path.trim() : '';
    if (!raw) return { channel: 'file', failed: true, text: 'path required' };
    const wantHost = args.host != null && args.host !== '';
    const listOpts = { depth: args.depth, pattern: args.pattern, limit: args.limit };

    if (!wantHost) {
      const bad = localPathError(raw, 'path');
      if (bad) return { channel: 'file', failed: true, text: bad };
      try {
        const out = await listDir({ kind: 'local', path: raw }, listOpts);
        return { channel: 'file', exitCode: out.ok ? 0 : 1, text: out.text };
      } catch (error) {
        return { channel: 'file', failed: true, text: '列举本地目录失败：' + error.message };
      }
    }

    if (!hosts.length) return noHostOutcome('file');
    const host = pickHost(args.host);
    if (!host) return { channel: 'file', failed: true, text: 'host 不在本轮目标范围内（可用主机：' + hostListText() + '）。' };
    const bad = remotePathError(raw);
    if (bad) return { channel: 'file', failed: true, text: bad };
    const open = await sftpOf(host);
    if (open.error) return { channel: 'file', failed: !open.canceled, canceled: open.canceled, text: open.error };
    try {
      const out = await listDir({ kind: 'remote', sftp: open.sftp, path: raw }, listOpts);
      return tagHosts({ channel: 'file', exitCode: out.ok ? 0 : 1, text: out.text }, host);
    } catch (error) {
      return tagHosts({ channel: 'file', failed: true, text: '列举远端目录失败：' + error.message }, host);
    }
  }

  async function uploadTool(args, opts = {}) {
    if (hosts.length > 1 && !args.host) return { channel: 'file', failed: true, text: '多主机上传必须指定唯一的 host。' };
    if (!hosts.length) return noHostOutcome('file');
    const host = pickHost(args.host);
    if (!host) return { channel: 'file', failed: true, text: 'host 不在本轮目标范围内（可用主机：' + hostListText() + '）。' };
    const badLocal = localPathError(args.local_path, 'local_path');
    if (badLocal) return { channel: 'file', failed: true, text: badLocal };
    const badRemote = remotePathError(args.remote_path);
    if (badRemote) return { channel: 'file', failed: true, text: badRemote };

    const localPath = String(args.local_path).trim();
    const remotePath = String(args.remote_path).trim();
    const recursive = args.recursive === true;
    const from = { kind: 'local', path: localPath };
    let info;
    try {
      info = await inspectSource(from, localPath, recursive);
    } catch (error) {
      return { channel: 'file', failed: true, text: error.message };
    }
    if (info.needRecursive) {
      return { channel: 'file', failed: true, text: localPath + ' 是目录。先用 list_dir 看清里面有什么，再传 recursive=true 整目录上传。' };
    }
    if (info.truncated) {
      return { channel: 'file', failed: true, text: '目录里文件数超过单次上限，请用 list_dir 缩小范围后分批上传。' };
    }
    const expectedSha256 = String(args.expected_sha256 ?? '').trim().toLowerCase();
    if (expectedSha256 && (info.isDir || !/^[a-f0-9]{64}$/.test(expectedSha256))) {
      return { channel: 'file', failed: true, text: 'expected_sha256 必须是单个文件的 64 位十六进制 SHA256。' };
    }
    if (!info.files) {
      return { channel: 'file', failed: true, text: localPath + ' 里没有可上传的文件（空目录或全部被过滤）。' };
    }

    const reason = [(typeof args.rationale === 'string' ? args.rationale.slice(0, 200) : ''),
      info.files + ' 个文件 · ' + fmtSize(info.bytes)].filter(Boolean).join(' · ');
    const decision = await approveTransfer('upload_file',
      localPath + ' → ' + hostLabel(host) + ':' + remotePath, reason, host);
    if (effectOf(decision) !== 'allow') return deniedOutcome(decision, '上传');

    if (opts.onStart) opts.onStart();
    const open = await sftpOf(host);
    if (open.error) return { channel: 'file', failed: !open.canceled, canceled: open.canceled, text: open.error };
    const to = { kind: 'remote', sftp: open.sftp, path: remotePath, withWriteLock: remoteWriteLock(host, signal) };
    const started = Date.now();
    try {
      const dst = await resolveTargetPath(from, to, localPath);
      const res = await transfer(from, { ...to, path: dst }, {
        recursive, signal, expectedSha256, onProgress: opts.onProgress,
      });
      log && log.info('ai', 'ai upload finished', {
        sessionId: host.sessionId, host: host.host, from: localPath, to: dst,
        files: res.files, bytes: res.bytes, ms: Date.now() - started,
      });
      return tagHosts({
        channel: 'file', exitCode: 0,
        text: '已上传 ' + localPath + ' → ' + hostLabel(host) + ':' + dst
          + '（' + res.files + ' 个文件，' + fmtSize(res.bytes) + (expectedSha256 ? '，SHA256 已校验' : '')
          + '，耗时 ' + ((Date.now() - started) / 1000).toFixed(1) + ' 秒）。',
      }, host);
    } catch (error) {
      if (error.code === 'AI_XFER_CANCELED') {
        return { channel: 'file', canceled: true, text: '上传已停止。目录传输中，已校验发布的文件可能已保留在目标端。' };
      }
      log && log.error('ai', 'ai upload failed', {
        sessionId: host.sessionId, host: host.host, from: localPath, to: remotePath,
        code: error.code, message: error.message,
      });
      const unknown = error.code === 'AI_XFER_UNVERIFIED';
      return tagHosts({ channel: 'file', failed: !unknown, unknown, text: unknown ? error.message : '上传失败：' + error.message }, host);
    }
  }

  async function downloadTool(args, opts = {}) {
    if (!hosts.length) return noHostOutcome('file');
    if (hosts.length > 1 && !args.host) return { channel: 'file', failed: true, text: '多主机下载必须指定唯一的 host。' };
    const host = pickHost(args.host);
    if (!host) return { channel: 'file', failed: true, text: 'host 不在本轮目标范围内（可用主机：' + hostListText() + '）。' };
    const badRemote = remotePathError(args.remote_path);
    if (badRemote) return { channel: 'file', failed: true, text: badRemote };
    const remotePath = String(args.remote_path).trim();
    const recursive = args.recursive === true;

    const open = await sftpOf(host);
    if (open.error) return { channel: 'file', failed: !open.canceled, canceled: open.canceled, text: open.error };
    const from = { kind: 'remote', sftp: open.sftp, path: remotePath };
    let info;
    try {
      info = await inspectSource(from, remotePath, recursive);
    } catch (error) {
      return tagHosts({ channel: 'file', failed: true, text: '读不到源：' + error.message }, host);
    }
    if (info.needRecursive) {
      return { channel: 'file', failed: true, text: remotePath + ' 是目录。先用 list_dir 看清里面有什么，再传 recursive=true 整目录下载。' };
    }
    if (info.truncated) {
      return { channel: 'file', failed: true, text: '目录里文件数超过单次上限，请先用 list_dir 缩小范围后分批下载。' };
    }
    const expectedSha256 = String(args.expected_sha256 ?? '').trim().toLowerCase();
    if (expectedSha256 && (info.isDir || !/^[a-f0-9]{64}$/.test(expectedSha256))) {
      return { channel: 'file', failed: true, text: 'expected_sha256 必须是单个文件的 64 位十六进制 SHA256。' };
    }

    let localPath = typeof args.local_path === 'string' ? args.local_path.trim() : '';
    if (!localPath) {
      const dir = downloadDir();
      if (!dir) return { channel: 'file', failed: true, text: '拿不到应用数据目录，无法确定默认下载位置；请显式给 local_path。' };
      localPath = path.join(dir, posixBase(remotePath));
    } else {
      const badLocal = localPathError(localPath, 'local_path');
      if (badLocal) return { channel: 'file', failed: true, text: badLocal };
    }
    const to = { kind: 'local', path: localPath };
    const dst = await resolveTargetPath(from, to, remotePath);
    if (!info.isDir && args.overwrite !== true && fs.existsSync(dst)) {
      return { channel: 'file', failed: true, text: '本地已存在 ' + dst + '，未覆盖。' };
    }
    const reason = [(typeof args.rationale === 'string' ? args.rationale.slice(0, 200) : ''),
      info.files + ' 个文件 · ' + fmtSize(info.bytes)].filter(Boolean).join(' · ');
    const decision = await approveTransfer('download_file',
      hostLabel(host) + ':' + remotePath + ' → ' + dst, reason, host);
    if (effectOf(decision) !== 'allow') return deniedOutcome(decision, '下载');

    if (opts.onStart) opts.onStart();
    const started = Date.now();
    try {
      const res = await transfer(from, { ...to, path: dst }, {
        recursive, signal, overwrite: args.overwrite === true, expectedSha256, onProgress: opts.onProgress,
      });
      log && log.info('ai', 'ai download finished', {
        sessionId: host.sessionId, host: host.host, from: remotePath, to: dst,
        files: res.files, bytes: res.bytes, ms: Date.now() - started,
      });
      return tagHosts({
        channel: 'file', exitCode: 0,
        text: '已下载 ' + hostLabel(host) + ':' + remotePath + ' → ' + dst
          + '（' + res.files + ' 个文件，' + fmtSize(res.bytes) + (expectedSha256 ? '，SHA256 已校验' : '')
          + '，耗时 ' + ((Date.now() - started) / 1000).toFixed(1) + ' 秒）。',
      }, host);
    } catch (error) {
      if (error.code === 'AI_XFER_CANCELED' || signal?.aborted) {
        return { channel: 'file', canceled: true, text: '下载已停止。目录中可能已有此前完成校验的单个文件。' };
      }
      log && log.error('ai', 'ai download failed', {
        sessionId: host.sessionId, host: host.host, from: remotePath, to: localPath,
        code: error.code, message: error.message,
      });
      return tagHosts({ channel: 'file', failed: true, text: '下载失败：' + error.message }, host);
    }
  }

  /**
   * 本机联网下载：唯一能在这台机器上凭空生成文件的能力，也是「服务器不通外网」时
   * 正规的取材路径。审批口径按对外请求 + 写本地算：默认要确认，完全访问模式才静默。
   */
  async function fetchUrlTool(args, opts = {}) {
    const raw = typeof args.url === 'string' ? args.url.trim() : '';
    if (!raw) return { channel: 'file', failed: true, text: 'url required' };
    let target;
    try {
      target = path.join(downloadDir(), fetchFileName(args.filename, fetchUrlParts(raw)));
    } catch (error) {
      return { channel: 'file', failed: true, text: error.message };
    }
    if (!path.isAbsolute(target)) {
      return { channel: 'file', failed: true, text: '拿不到应用数据目录，无法确定下载落点。' };
    }
    if (args.overwrite !== true && fs.existsSync(target)) {
      return {
        channel: 'file', failed: true,
        text: '本地已存在 ' + target + '。确认要覆盖时传 overwrite=true，或用一个不同的 filename。',
      };
    }

    const reason = (typeof args.rationale === 'string' ? args.rationale.slice(0, 200) : '') + ' · 从公网下载到本机';
    const decision = await gate({
      action: 'webfetch',
      resource: raw,
      readOnly: false,
      name: 'fetch_url',
      command: raw + ' → ' + target,
      reason,
      save: urlPattern(raw).map((resource) => ({ action: 'webfetch', resource, effect: 'allow' })),
    });
    if (effectOf(decision) !== 'allow') return deniedOutcome(decision, '下载');

    if (opts.onStart) opts.onStart();
    const started = Date.now();
    let res;
    try {
      res = await openFetchStream(fetchUrlParts(raw), signal);
    } catch (error) {
      if (error.code === 'AI_FETCH_CANCELED') return { channel: 'file', canceled: true, text: error.message };
      log && log.warn('ai', 'ai fetch_url open failed', { sessionId, url: raw.slice(0, 200), code: error.code, message: error.message });
      return {
        channel: 'file', failed: true,
        text: '下载失败：' + error.message + '。先确认这台电脑能访问该地址，或换一个镜像地址再试；如果本机需要代理才能访问它，请确认代理已开启（应用跟随系统代理）。',
      };
    }
    try {
      const got = await writeFetchStream(res, target, {
        signal,
        overwrite: args.overwrite === true,
        expectSha256: args.sha256,
        onBytes: (bytes, total) => {
          if (typeof opts.onProgress === 'function') {
            opts.onProgress({ files: 1, done: 1, total: 1, bytes, totalBytes: total });
          }
        },
      });
      log && log.info('ai', 'ai fetch_url finished', {
        sessionId, url: raw.slice(0, 200), to: target, bytes: got.bytes, sha256: got.sha256, ms: Date.now() - started,
      });
      return {
        channel: 'file', exitCode: 0,
        text: '已下载 ' + raw + ' → ' + target + '（' + fmtSize(got.bytes) + '，sha256 ' + got.sha256
          + '，耗时 ' + ((Date.now() - started) / 1000).toFixed(1) + ' 秒）。这是用户本机上的文件，可以直接用 upload_file 传到资产。',
      };
    } catch (error) {
      if (error.code === 'AI_FETCH_CANCELED') return { channel: 'file', canceled: true, text: error.message };
      log && log.warn('ai', 'ai fetch_url failed', { sessionId, url: raw.slice(0, 200), code: error.code, message: error.message });
      return { channel: 'file', failed: true, text: '下载失败：' + error.message };
    }
  }

  async function copyHostsTool(args, opts = {}) {
    if (!hosts.length) return noHostOutcome('file');
    const srcHost = pickHost(args.source_host);
    if (!srcHost) return { channel: 'file', failed: true, text: 'source_host 不在本轮目标范围内（可用主机：' + hostListText() + '）。' };
    const dstHost = pickHost(args.target_host);
    if (!dstHost) return { channel: 'file', failed: true, text: 'target_host 不在本轮目标范围内（可用主机：' + hostListText() + '）。' };
    const badSrc = remotePathError(args.source_path);
    if (badSrc) return { channel: 'file', failed: true, text: badSrc };
    const badDst = remotePathError(args.target_path);
    if (badDst) return { channel: 'file', failed: true, text: badDst };
    const srcPath = String(args.source_path).trim();
    const dstPathRaw = String(args.target_path).trim();
    const recursive = args.recursive === true;

    const srcOpen = await sftpOf(srcHost);
    if (srcOpen.error) return { channel: 'file', failed: !srcOpen.canceled, canceled: srcOpen.canceled, text: srcOpen.error };
    const dstOpen = await sftpOf(dstHost);
    if (dstOpen.error) return { channel: 'file', failed: !dstOpen.canceled, canceled: dstOpen.canceled, text: dstOpen.error };

    const from = { kind: 'remote', sftp: srcOpen.sftp, path: srcPath };
    let info;
    try {
      info = await inspectSource(from, srcPath, recursive);
    } catch (error) {
      return { channel: 'file', failed: true, text: '读不到源：' + error.message };
    }
    if (info.needRecursive) {
      return { channel: 'file', failed: true, text: srcPath + ' 是目录。先用 list_dir 看清里面有什么，再传 recursive=true。' };
    }
    if (info.truncated) {
      return { channel: 'file', failed: true, text: '目录里文件数超过单次上限，请先用 list_dir 缩小范围后分批搬运。' };
    }

    const to = { kind: 'remote', sftp: dstOpen.sftp, path: dstPathRaw, withWriteLock: remoteWriteLock(dstHost, signal) };
    const dstPath = await resolveTargetPath(from, to, srcPath);
    if (srcHost.sessionId === dstHost.sessionId && srcPath === dstPath) {
      return { channel: 'file', failed: true, text: '源和目标指向同一个文件（' + srcPath + '），不会对自己做无意义的复制。' };
    }

    const labels = hostLabel(srcHost) + ':' + srcPath + ' → ' + hostLabel(dstHost) + ':' + dstPath;
    const reason = [(typeof args.rationale === 'string' ? args.rationale.slice(0, 200) : ''),
      info.files + ' 个文件 · ' + fmtSize(info.bytes)].filter(Boolean).join(' · ');
    const decision = await approveTransfer('copy_between_hosts', labels, reason, dstHost, [
      { sessionId: srcHost.sessionId, host: srcHost.host, assetName: srcHost.assetName || '' },
      { sessionId: dstHost.sessionId, host: dstHost.host, assetName: dstHost.assetName || '' },
    ]);
    if (effectOf(decision) !== 'allow') return deniedOutcome(decision, '跨机复制');

    if (opts.onStart) opts.onStart();
    const started = Date.now();
    try {
      const res = await transfer(from, { ...to, path: dstPath }, {
        recursive, signal, onProgress: opts.onProgress,
      });
      log && log.info('ai', 'ai host-to-host copy finished', {
        sessionId: srcHost.sessionId, src: srcPath,
        targetSession: dstHost.sessionId, target: dstPath,
        files: res.files, bytes: res.bytes, ms: Date.now() - started,
      });
      return {
        channel: 'file', exitCode: 0,
        text: '已复制 ' + hostLabel(srcHost) + ':' + srcPath + ' → ' + hostLabel(dstHost) + ':' + dstPath
          + '（' + res.files + ' 个文件，' + fmtSize(res.bytes) + '，流式直传未落本地磁盘，耗时 '
          + ((Date.now() - started) / 1000).toFixed(1) + ' 秒）。',
      };
    } catch (error) {
      if (error.code === 'AI_XFER_CANCELED') {
        return { channel: 'file', canceled: true, text: '复制已停止。目录传输中，已校验发布的文件可能已保留在目标端。' };
      }
      log && log.error('ai', 'ai host-to-host copy failed', {
        src: srcPath, target: dstPath, code: error.code, message: error.message,
      });
      const unknown = error.code === 'AI_XFER_UNVERIFIED';
      return { channel: 'file', failed: !unknown, unknown, text: unknown ? error.message : '跨机复制失败：' + error.message };
    }
  }

  /**
   * 本机文件的行窗口读取：只给本机路径，不接受 host（远端用 read_file）。
   * 工具输出转存的大文件也走这里，所以单次读取上限放宽到 16MB，并且只读到窗口够用为止。
   */
  async function readLocalFile(args) {
    const raw = typeof args.path === 'string' ? args.path.trim() : '';
    if (!raw) throw aiToolError('AI_ARGS', 'path required');
    if (!path.isAbsolute(raw)) throw aiToolError('AI_ARGS', 'path must be absolute');
    if (typeof signal === 'object' && signal && signal.aborted) {
      return { channel: 'file', canceled: true, text: '用户已停止这一轮，读取没有执行。' };
    }
    const from = Math.max(1, Math.floor(Number(args.start_line) || 1));
    const count = Math.min(FILE_LINE_CAP, Math.max(1, Math.floor(Number(args.lines) || 200)));
    let stat;
    try {
      stat = fs.statSync(raw);
    } catch (_) {
      return { channel: 'file', failed: true, text: '读取失败：本机文件不存在或不可访问：' + raw };
    }
    if (!stat.isFile()) return { channel: 'file', failed: true, text: '读取失败：不是普通文件：' + raw };
    const cap = SPOOL_MAX_BYTES + 1024;
    let buf;
    try {
      const fd = fs.openSync(raw, 'r');
      try {
        buf = Buffer.alloc(Math.min(stat.size, cap));
        if (buf.length) fs.readSync(fd, buf, 0, buf.length, 0);
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      return { channel: 'file', failed: true, text: '读取失败：' + (error.message || String(error)) };
    }
    // 含 NUL 的按二进制处理：把乱码塞进上下文既浪费又容易让模型误判
    if (buf.includes(0)) return { channel: 'file', failed: true, text: '读取失败：这是二进制文件，不是文本文件。' };
    const lines = redactToolOutput(buf.toString('utf8')).split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const total = lines.length;
    const body = lines.slice(from - 1, from - 1 + count).join('\n').replace(/\r$/, '');
    const readTo = Math.min(total, from + count - 1);
    const more = total > readTo ? '；还有内容没读完，用 start_line=' + (readTo + 1) + ' 继续' : '';
    const clipped = stat.size > cap ? '（文件共 ' + stat.size + ' 字节，本次只读了前 ' + cap + ' 字节）' : '';
    return {
      channel: 'file',
      text: (body || '(空)') + '\n[本机文件共 ' + total + ' 行，本次读了第 ' + Math.min(from, total) + ' 到 ' + readTo + ' 行' + more + ']' + clipped,
    };
  }

  /**
   * 一次工具调用：并行执行时多个调用同时进行，callId、所属批次与落盘函数都挂在
   * AsyncLocalStorage 上，clip() 才能把各自的完整输出存成不同文件。
   */
  function invoke(call, onStart, batch) {
    const callId = String(call?.eventId || call?.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || crypto.randomUUID();
    const name = String(call && call.name ? call.name : 'tool');
    const scope = {
      callId,
      batch: batch || null,
      leases: [],
      spool: (text) => spoolToolOutput(ctx, callId, name, text),
    };
    return callScope.run(scope, async () => {
      try {
        if (call.argumentError) {
          const reason = {
            empty: '没有收到参数',
            not_object: '参数必须是 JSON 对象',
            ambiguous_fragment: '无法确定流式参数分片属于哪次调用',
            invalid_json: '参数 JSON 无效或不完整',
          }[call.argumentError];
          return invalidToolArgs(call, 'AI_TOOL_ARGUMENTS', reason + '。请重新提交一次完整调用。');
        }
        const result = await invokeTool(call, onStart);
        const rows = result.rows ? ops.normalizeRows(result.rows, redactToolOutput) : undefined;
        return { ...result, ...(rows ? { rows } : {}), text: rows ? redactToolOutput(result.text).slice(0, 12000) : redactToolOutput(result.text) };
      } finally {
        for (const lease of scope.leases) lease.release();
      }
    });
  }

  function invalidToolArgs(call, code, message, field) {
    const args = call.args || {};
    log?.warn('ai', 'ai tool arguments rejected', {
      callId: callScope.getStore()?.callId, name: call.name, code, field, reason: call.argumentError,
      argKeys: Object.keys(args).slice(0, 20),
      contentType: typeof args.content, contentLength: typeof args.content === 'string' ? args.content.length : undefined,
    });
    return { channel: 'error', failed: true, code, field, text: code + '：' + message };
  }

  function opsTargets(requested) {
    if (!Array.isArray(requested) || !requested.length) {
      return hosts.map((host) => ({ name: hostLabel(host), host }));
    }
    return [...new Set(requested)].map((name) => ({ name: String(name), host: pickHost(name) }));
  }

  const quote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";

  async function opsCheck(target, check, onStart) {
    const file = typeof check?.target === 'string' ? check.target.trim() : '';
    const type = check?.type;
    const expected = typeof check?.expected === 'string' ? check.expected : '';
    const row = { label: (type || 'check') + ' ' + file, target: target.name };
    if (!target.host) return { ...row, state: 'unknown', detail: '目标不在当前可用资产范围内，或名称不唯一。' };
    if (!file || !ops.CHECK_TYPES.includes(type)) return { ...row, state: 'failed', detail: '断言参数无效。' };
    if (signal?.aborted) return { ...row, state: 'stopped' };
    const host = target.host;
    let command;
    if (type === 'service') {
      if (!/^[a-zA-Z0-9_@.:-]+$/.test(file) || (expected && !['active', 'inactive'].includes(expected))) {
        return { ...row, state: 'failed', detail: '服务单元不合法，或预期状态不是 active/inactive。' };
      }
      if (await familyOf(host) !== 'posix') return { ...row, state: 'unknown', detail: '该目标不支持这项 systemd 检查。' };
      command = 'systemctl is-active -- ' + quote(file);
    } else {
      const blocked = await fileGuard(file, host);
      if (blocked) return { ...row, state: 'unknown', detail: blocked.text };
      if ((type === 'sha256' && !/^[0-9a-f]{64}$/i.test(expected))
        || (type === 'size' && !/^\d+$/.test(expected))
        || (type === 'mode' && !/^[0-7]{3,4}$/.test(expected))
        || (type === 'contains' && (!expected || expected.length > 512 || /[\r\n\x00]/.test(expected)))) {
        return { ...row, state: 'failed', detail: '预期值的格式不正确。' };
      }
      const dst = sq(file);
      if (type === 'exists') {
        command = 'test -e ' + dst + ' && exit 0; test -d ' + sq(path.posix.dirname(file))
          + ' && test -x ' + sq(path.posix.dirname(file)) + ' && exit 1; exit 2';
      } else if (type === 'contains') command = 'test -f ' + dst + ' || exit 2; grep -Fq -e ' + quote(expected) + ' -- ' + dst + ';';
      else if (type === 'mode') command = 'test -e ' + dst + ' || exit 2; stat -c %a -- ' + dst;
      else command = 'test -f ' + dst + ' || exit 2; ' + (type === 'sha256' ? 'sha256sum < ' : 'wc -c < ') + dst;
    }
    const decision = await gate({
      action: 'read', resource: type === 'service' ? 'service:' + file : file,
      assetId: host.target?.assetId, readOnly: true, name: 'verify',
      command: row.label, hosts: hostRows(host),
    });
    if (effectOf(decision) !== 'allow') return { ...row, state: 'stopped', detail: '读取未获授权或已停止。' };
    onStart?.();
    try {
      const out = await runExec(command, host);
      const observed = String(out.stdout || '').trim().split(/\s+/)[0] || '';
      if (type === 'service' && ['active', 'inactive', 'failed', 'activating', 'deactivating'].includes(observed)
        && [0, 3].includes(out.code) && !out.stderr) {
        return { ...row, state: observed === (expected || 'active') ? 'passed' : 'failed', detail: observed };
      }
      if (['exists', 'contains'].includes(type) && [0, 1].includes(out.code) && !out.stderr) {
        return { ...row, state: out.code === 0 ? 'passed' : 'failed', detail: out.code === 0 ? '符合预期' : '未找到' };
      }
      if (['size', 'sha256'].includes(type) && out.code === 0
        && (type === 'size' ? /^\d+$/.test(observed) : /^[a-f0-9]{64}$/i.test(observed))) {
        return { ...row, state: observed.toLowerCase() === expected.toLowerCase() ? 'passed' : 'failed', detail: observed };
      }
      if (type === 'mode' && out.code === 0 && /^[0-7]{3,4}$/.test(observed)) {
        return { ...row, state: parseInt(observed, 8) === parseInt(expected, 8) ? 'passed' : 'failed', detail: observed };
      }
      return { ...row, state: 'unknown', detail: clip(out.stderr || '没有可用于验证的退出结果。', 400) };
    } catch (error) {
      return { ...row, state: signal?.aborted ? 'stopped' : 'unknown', detail: error.message };
    }
  }

  async function checkBatch(args, single, onStart) {
    if (single && hosts.length > 1 && !args.host) {
      return ops.result([{ label: 'verify', state: 'failed', detail: '多主机会话需要明确指定 host。' }]);
    }
    if ((single && args.host !== undefined && (typeof args.host !== 'string' || !args.host.trim()))
      || (!single && args.hosts !== undefined && (!Array.isArray(args.hosts) || !args.hosts.length
        || args.hosts.some((item) => typeof item !== 'string' || !item.trim())))) {
      return ops.result([{ label: '资产范围', state: 'failed', detail: '目标资产格式不合法。' }]);
    }
    const targets = opsTargets(single && args.host ? [args.host] : args.hosts);
    const checks = single ? [args.check] : args.checks;
    if (!targets.length || targets.length > 8 || !Array.isArray(checks) || !checks.length
      || checks.length > 8 || checks.length * targets.length > ops.MAX_ROWS) {
      return ops.result([{ label: '检查范围', state: 'failed', detail: '请选择 1–8 台可用资产，每次最多 8 项检查和 40 条结果。' }]);
    }
    const rows = (await Promise.all(targets.map(async (target) => {
      const checked = [];
      for (const check of checks) checked.push(await opsCheck(target, check, onStart));
      return checked;
    }))).flat();
    log?.info('ai', 'ai operations checks finished', { sessionId, checks: rows.length, states: rows.map((row) => row.state) });
    return ops.result(rows);
  }

  function jobRow(job) {
    const state = !job.finished ? 'running' : job.exitCode === 0 ? 'passed'
      : job.exitSignal || job.exitCode !== null ? 'failed' : 'unknown';
    return {
      label: job.id, target: job.assetName || job.host, state,
      detail: !job.finished ? (job.stopRequested ? '已请求停止' : new Date(job.startedAt).toISOString())
        : jobStatus(job).text,
    };
  }

  function savedJobRows() {
    return (ctx.loadJobs?.() || []).map((entry) => ({
      label: entry.id, target: entry.target,
      state: entry.exitCode === 0 ? 'passed' : entry.exitCode !== null || entry.exitSignal ? 'failed' : 'unknown',
      detail: entry.exitSignal ? 'signal ' + entry.exitSignal : entry.exitCode !== null ? 'exit ' + entry.exitCode
        : (entry.stopRequested ? '曾请求停止。' : '') + '对话记录中没有远端退出结果，实时任务通道已不可用。请先核对目标。',
    }));
  }

  async function queryEvidence(args, onStart) {
    const limit = Math.min(ops.MAX_ROWS, Math.max(1, Math.floor(Number(args.limit) || 12)));
    if (args.source === 'job') {
      const job = findJob(args.target);
      if (!job) return ops.result([savedJobRows().find((row) => row.label === args.target)
        || { label: String(args.target || 'job'), state: 'unknown', detail: '当前对话没有该任务。' }]);
      return ops.result([jobRow(job)], clip(outputSince(job.handle.output(), 'stdout')
        + '\n' + outputSince(job.handle.output(), 'stderr'), 2400));
    }
    const target = { host: args.host ? pickHost(args.host) : hosts.length === 1 ? hosts[0] : null };
    if (target.host) target.name = hostLabel(target.host);
    if (!target.host || (!args.host && hosts.length !== 1)) return ops.result([{ label: 'query_evidence', state: 'unknown', detail: '请选择唯一的可用资产。' }]);
    if (args.source === 'file') return tagHosts(await readFile(args.target, { startLine: args.start_line, lines: limit, host: target.host }), target.host);
    const from = args.since ? Date.parse(args.since) : Date.now() - 15 * 60 * 1000;
    const until = args.until ? Date.parse(args.until) : Date.now();
    if (!Number.isFinite(from) || !Number.isFinite(until) || from > until || until - from > 7 * 86400000) {
      return ops.result([{ label: '证据时间范围', state: 'failed', detail: '请输入不超过七天的有效 ISO 时间范围。' }]);
    }
    if (args.source === 'metrics') {
      const samples = (ctx.getMetrics?.(target.host.target?.assetId) || []).filter((m) => m.ts >= from && m.ts <= until).slice(-limit);
      return ops.result(samples.length ? samples.map((m) => ({
        label: new Date(m.ts).toISOString(), target: target.name, state: 'passed',
        detail: JSON.stringify(m.values).slice(0, 450),
      })) : [{ label: 'metrics', target: target.name, state: 'unknown', detail: '请求时间内没有已采集指标。' }]);
    }
    if (args.source !== 'journal' || await familyOf(target.host) !== 'posix') {
      return ops.result([{ label: String(args.source || 'journal'), target: target.name, state: 'unknown', detail: '该资产不支持请求的证据来源。' }]);
    }
    const unit = typeof args.target === 'string' ? args.target : '';
    if ((unit && !/^[a-zA-Z0-9_@.:-]+$/.test(unit))
      || (args.priority !== undefined && (!Number.isInteger(args.priority) || args.priority < 0 || args.priority > 7))
      || (args.cursor && !/^[a-zA-Z0-9;=:_-]{1,240}$/.test(args.cursor))) {
      return ops.result([{ label: 'journal', state: 'failed', detail: '服务单元或分页游标格式错误。' }]);
    }
    const decision = await gate({ action: 'read', resource: 'journal:' + unit,
      assetId: target.host.target?.assetId, readOnly: true, name: 'query_evidence', command: 'journal ' + unit, hosts: hostRows(target.host) });
    if (effectOf(decision) !== 'allow') return ops.result([{ label: 'journal', state: 'stopped', detail: '读取未获授权或已停止。' }]);
    onStart?.();
    const command = 'journalctl --no-pager -o json --output-fields=MESSAGE,PRIORITY'
      + ' --since=@' + Math.floor(from / 1000) + ' --until=@' + Math.floor(until / 1000)
      + (unit ? ' --unit=' + quote(unit) : '') + (args.cursor ? ' --after-cursor=' + quote(args.cursor) : '')
      + (args.priority !== undefined ? ' --priority=' + args.priority : '');
    const capped = '{ ' + command + '; status=$?; printf "\\n@@EVIDENCE:%s\\n" "$status"; }'
      + " | awk '/^@@EVIDENCE:[0-9]+$/ {print; next} NF && n++ < " + (limit + 1) + " {print}'";
    const out = await runExec(capped, target.host);
    const mark = /(?:^|\n)@@EVIDENCE:0\s*$/.exec(out.stdout);
    if (out.code !== 0 || !mark || out.stdoutDropped) {
      return ops.result([{ label: 'journal', target: target.name, state: 'unknown', detail: clip(out.stderr || '未能读取完整的日志页。', 400) }]);
    }
    const entries = out.stdout.slice(0, mark.index).split('\n').flatMap((line) => {
      try { return [JSON.parse(line)]; } catch (_) { return []; }
    });
    const page = entries.slice(0, limit);
    const rows = page.map((entry) => {
      const time = Number(entry.__REALTIME_TIMESTAMP) / 1000;
      return { label: Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : 'journal',
        target: target.name, state: 'passed', detail: String(entry.MESSAGE || '').slice(0, 500) };
    });
    if (!rows.length) return ops.result([], '指定时间范围内没有日志记录。');
    const cursor = page.at(-1).__CURSOR;
    return ops.result(rows, entries.length > limit && cursor
      ? '下一页 cursor=' + cursor + ' since=' + new Date(from).toISOString() + ' until=' + new Date(until).toISOString() : '');
  }

  async function invokeTool(call, onStart) {
    const args = call.args || {};
    const onProgress = (info) => {
      if (typeof ctx.reportProgress !== 'function') return;
      ctx.reportProgress({ ...info, callId: call.eventId || call.id, name: call.name });
    };
    if (call.name === 'verify' || call.name === 'run_checks') return checkBatch(args, call.name === 'verify', onStart);
    if (call.name === 'job_list') {
      const active = jobsOf(jobScope);
      const rows = [...active.values()].map(jobRow).concat(savedJobRows().filter((row) => !active.has(row.label)));
      return ops.result(rows, rows.length ? '当前对话的后台任务' : '当前对话没有后台任务。');
    }
    if (call.name === 'job_status') return queryEvidence({ source: 'job', target: args.job_id }, onStart);
    if (call.name === 'query_evidence') return queryEvidence(args, onStart);
    if (call.name === 'run_workflow' && !readOnlyOnly) {
      if (!ctx.loadWorkflow || !ctx.saveWorkflow) return ops.result([{ label: '流程', state: 'unknown', detail: '当前对话无法保存检查点。' }]);
      onStart?.();
      return ops.runWorkflow(args, {
        scope: hosts.map((host) => host.target?.assetId || host.sessionId).sort(),
        load: ctx.loadWorkflow, save: ctx.saveWorkflow, signal, progress: onProgress,
        invoke: (step) => invoke(step, null, callScope.getStore()?.batch),
      });
    }
    if (call.name === 'run_command') {
      if (typeof args.command !== 'string' || !args.command.trim()) throw aiToolError('AI_ARGS', 'command required');
      if (!hosts.length) return noHostOutcome('exec');
      // 未指定目标时，扇出路径会验证只读或显式广播。
      if (args.host != null && args.host !== '') {
        if (args.all_hosts === true) return { channel: 'exec', failed: true, text: 'host 与 all_hosts 只能指定一个。' };
        const host = pickHost(args.host);
        if (!host) {
          return { channel: 'exec', failed: true, text: 'host 不在本轮目标范围内（可用主机：' + hostListText() + '）。' };
        }
        return runCommand(args.command.trim(), {
          cwd: args.cwd,
          rationale: typeof args.rationale === 'string' ? args.rationale.slice(0, 200) : '',
          onStart,
          host,
        });
      }
      return runCommand(args.command.trim(), {
        cwd: args.cwd,
        rationale: typeof args.rationale === 'string' ? args.rationale.slice(0, 200) : '',
        onStart,
        allHosts: args.all_hosts === true,
      });
    }
    if (call.name === 'read_file' || call.name === 'grep' || call.name === 'write_file' || call.name === 'edit_file') {
      if (!hosts.length) return noHostOutcome('file');
      if ((args.host != null && typeof args.host !== 'string') || (hosts.length > 1 && !args.host?.trim())) {
        return invalidToolArgs(call, 'AI_ARGS', '请用 host 指定唯一的目标资产。可用资产：' + hostListText() + '。', 'host');
      }
      const host = pickHost(args.host);
      if (!host) {
        return { channel: 'file', failed: true, text: 'host 不在本轮目标范围内（可用主机：' + hostListText() + '）。' };
      }
      const requiredText = call.name === 'grep' ? ['pattern', 'path'] : ['file_path'];
      const missingText = requiredText.find((field) => typeof args[field] !== 'string' || !args[field].trim());
      if (missingText) return invalidToolArgs(call, 'AI_ARGS', '请提供非空的 ' + missingText + '。', missingText);
      if (call.name === 'read_file') {
        return tagHosts(await readFile(args.file_path, { startLine: args.start_line, lines: args.lines, host }), host);
      }
      if (call.name === 'grep') {
        return tagHosts(await grepFile({
          pattern: args.pattern,
          path: args.path,
          include: args.include,
          caseSensitive: args.case_sensitive === true,
          maxResults: args.max_results,
          host,
        }), host);
      }
      const mode = call.name === 'write_file' ? 'write' : String(args.mode || '').trim().toLowerCase();
      if (!['write', 'append', 'replace'].includes(mode) || (call.name === 'edit_file' && mode === 'write')) {
        return invalidToolArgs(call, 'AI_ARGS', 'mode 必须是 append 或 replace。', 'mode');
      }
      let changes;
      if (mode === 'replace') {
        changes = args.replacements === undefined ? [args] : args.replacements;
        if (!Array.isArray(changes) || !changes.length || changes.length > 20) {
          return invalidToolArgs(call, 'AI_ARGS', 'replacements 必须包含 1–20 项替换。', 'replacements');
        }
        for (const change of changes) {
          if (typeof change?.old_string !== 'string' || !change.old_string.length) {
            return invalidToolArgs(call, 'AI_ARGS', '请提供从当前文件逐字复制的 old_string。', 'old_string');
          }
          if (typeof change.new_string !== 'string') {
            return invalidToolArgs(call, 'AI_ARGS', '请提供字符串 new_string。删除原文时请显式传入空字符串。', 'new_string');
          }
        }
      } else if (typeof args.content !== 'string' || (mode === 'append' && !args.content)) {
        const message = mode === 'append' ? '请通过 content 提供非空的追加内容。' : '请通过 content 提供要写入的字符串。';
        return invalidToolArgs(call, 'AI_ARGS', message, 'content');
      }
      const hasPlaceholder = mode === 'replace'
        ? changes.some((change) => change.new_string.includes('[redacted]'))
        : args.content.includes('[redacted]');
      if (hasPlaceholder) {
        return invalidToolArgs(call, 'AI_FILE_REDACTED', '待写入文本含有 [redacted] 脱敏占位符。请根据原始需求重新生成该文本；修改现有文件时，只替换需要改动的原文。', mode === 'replace' ? 'new_string' : 'content');
      }
      return tagHosts(await serializeFileWrite(host, args.file_path, signal,
        () => modifyFile(args.file_path, args, host, mode, changes, call.name, onStart)), host);
    }
    if (call.name === 'wait') return waitJob(args);
    if (call.name === 'cancel') return cancelJob(args);
    if (call.name === 'read_terminal_screen' && canReadScreen(ctx)) {
      if (onStart) onStart();
      const screen = await readScreen();
      return { channel: 'screen', text: screen ? clip(screen, 8000) : '（当前拿不到终端屏幕内容，可能面板未打开或会话已断开）' };
    }
    if (call.name === 'ask_user') {
      const question = typeof args.question === 'string' ? args.question.trim().slice(0, 400) : '';
      if (!question) throw aiToolError('AI_ARGS', 'question required');
      const options = (Array.isArray(args.options) ? args.options : [])
        .map((o) => String(o == null ? '' : o).trim().slice(0, 200))
        .filter(Boolean)
        // 面板用选项文本作行 key，主进程也按文本校验回包，重复项会同时打乱这两处
        .filter((o, i, arr) => arr.indexOf(o) === i)
        .slice(0, 6);
      if (!options.length) throw aiToolError('AI_ARGS', 'options required');
      const picked = await requestChoice({ question, options });
      if (!picked) {
        return { channel: 'ask', text: '用户没有做出选择（这一轮已被停止）。不要重复同一个问题，按已知信息给出结论，或直接说明还缺什么。' };
      }
      return { channel: 'ask', text: '用户选择：' + picked };
    }
    if (call.name === 'web_search') {
      const query = typeof args.query === 'string' ? args.query.trim().slice(0, 400) : '';
      if (!query) throw aiToolError('AI_ARGS', 'query required');
      return webSearchTool(query, { onStart });
    }
    if (call.name === 'list_dir') return listDirTool(args, { onStart });
    if (call.name === 'upload_file') return uploadTool(args, { onStart, onProgress });
    if (call.name === 'download_file') return downloadTool(args, { onStart, onProgress });
    if (call.name === 'fetch_url') return fetchUrlTool(args, { onStart, onProgress });
    if (call.name === 'copy_between_hosts') return copyHostsTool(args, { onStart, onProgress });
    if (call.name === 'list_assets') {
      if (onStart) onStart();
      const rows = typeof ctx.listAssets === 'function' ? ctx.listAssets() : [];
      if (!rows.length) return { channel: 'assets', text: '本会话范围内没有可见资产。' };
      const stateText = { ready: '可达(通道已就绪)', connecting: '连接中', failed: '最近连接失败', unknown: '未探测', none: '未配置SSH' };
      const text = '共 ' + rows.length + ' 台资产：\n' + rows.map((r) => '- ' + r.name
        + ' · ' + r.host + (r.ssh && r.port && r.port !== 22 ? ':' + r.port : '')
        + ' · ' + (stateText[r.sshState] || r.sshState)).join('\n')
        + '\n以上即本会话的全部可见资产与执行范围：ready 状态的资产可直接执行（不可达的会被跳过并说明）。'
        + '不得对清单外的机器执行或声称其在范围内；只有用户明确要求扩大范围时才引导其点「+」追加资产。';
      return { channel: 'assets', text };
    }
    if (call.name === 'read_local_file') return readLocalFile(args);
    if (call.name === 'todowrite') {
      // 计划有专属卡片，不再额外发一张命令卡
      const todos = normalizeTodos(args.todos);
      if (!todos.length) throw aiToolError('AI_ARGS', 'todos required');
      const text = typeof ctx.updateTodos === 'function' ? ctx.updateTodos(todos) : '';
      return { channel: 'todo', text: text || summarizeTodos(todos) };
    }
    if (call.name === 'skill') {
      if (onStart) onStart();
      const id = typeof args.id === 'string' ? args.id.trim().slice(0, 80) : '';
      if (!id) throw aiToolError('AI_ARGS', 'id required');
      const body = typeof ctx.loadSkill === 'function' ? ctx.loadSkill(id) : '';
      if (!body) return { channel: 'skill', failed: true, text: '没有找到技能「' + id + '」。可用的技能以系统提示里的清单为准，不要臆造。' };
      return { channel: 'skill', text: clip(body, 8000) };
    }
    if (call.name === 'explore') {
      // 子代理有专属卡片（任务、步数、结论），不再额外发命令卡
      const task = typeof args.task === 'string' ? args.task.trim().slice(0, 4000) : '';
      if (!task) throw aiToolError('AI_ARGS', 'task required');
      if (typeof ctx.runExplore !== 'function') return { channel: 'agent', failed: true, text: '当前环境不支持子代理。' };
      return ctx.runExplore(task);
    }
    throw aiToolError('AI_UNKNOWN_TOOL', 'unknown tool: ' + String(call.name).slice(0, 60));
  }

  const definitions = toolDefinitions(ctx, hosts, hostLabel, hostListText);
  return { definitions, invoke };
}

module.exports = { createTools, cancelSessionJobs, hasSessionJobs, commandBrief };
