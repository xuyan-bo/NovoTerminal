const crypto = require('crypto');
const { redactToolOutput } = require('@/electron/logs/logStore');
const { FILE_WRITE_TOOLS, contextToolCall, archiveToolMessages } = require('@/electron/ai/turn/messages');

/**
 * 工具这一步的真实结果：被拒、被停止、失败与成功必须区分开，
 * 否则一条报错的命令在折叠头上也显示「已完成」。
 */
function stepState(outcome, exitCode) {
  if (outcome.unknown) return 'unknown';
  // 审批在等待中被停止或会话结束：命令没跑，但不是用户点了拒绝，状态要和审批卡片讲同一个故事
  if (outcome.canceled || (outcome.denied && outcome.denied !== 'deny')) return 'stopped';
  if (outcome.denied) return 'denied';
  if (outcome.channel === 'error' || outcome.failed || (exitCode != null && exitCode !== 0)) return 'failed';
  if (outcome.background) return 'background';
  return 'done';
}

const PARALLEL_READ_TOOLS = new Set(['read_file', 'grep', 'list_assets', 'list_dir', 'read_local_file', 'read_terminal_screen', 'web_search',
  'verify', 'run_checks', 'job_list', 'job_status', 'query_evidence', 'explore']);
const TRANSFER_DESTINATIONS = { upload_file: 'remote_path', download_file: 'local_path', copy_between_hosts: 'target_path' };
const LOCAL_FILE_WRITE_REJECTIONS = new Set(['AI_ARGS', 'AI_TOOL_ARGUMENTS', 'AI_FILE_VERSION',
  'AI_FILE_MATCH', 'AI_FILE_MISSING', 'AI_FILE_REDACTED']);

function distinctDestinations(calls, field) {
  const paths = calls.map((call) => String(call.args?.[field] ?? '').trim().replace(/\\/g, '/').replace(/\/$/, '').toLowerCase());
  return paths.every((file, index) => file && !/(?:^|\/)\.{1,2}(?:\/|$)|\/\//.test(file)
    && !paths.slice(0, index).some((other) => other === file || other.startsWith(file + '/') || file.startsWith(other + '/')));
}

function canRunTogether(calls) {
  if (calls.every((call) => PARALLEL_READ_TOOLS.has(call.name))) return true;
  const name = calls[0]?.name;
  const field = Object.hasOwn(TRANSFER_DESTINATIONS, name) ? TRANSFER_DESTINATIONS[name] : '';
  if (!field || !calls.every((call) => call.name === name && call.args?.recursive !== true)) return false;
  return distinctDestinations(calls, field);
}

/**
 * 传输类工具的卡片标题：直接写成「源 → 目标」，
 * 用户不用展开就知道在搬什么、落到哪台机器——这是它和 run_command 最需要区分的地方。
 */
function xferLabel(call) {
  const a = call.args || {};
  const clip400 = (s) => String(s).trim().slice(0, 400);
  const joinArrow = (parts) => parts
    .filter((x) => typeof x === 'string' && x.trim())
    .map(clip400)
    .join(' → ');
  if (call.name === 'list_dir') {
    return typeof a.path === 'string' ? clip400(a.path) : '';
  }
  if (call.name === 'upload_file') {
    return joinArrow([a.local_path, a.remote_path]);
  }
  if (call.name === 'download_file') {
    return joinArrow([a.remote_path, a.local_path || '(默认下载目录)']);
  }
  if (call.name === 'fetch_url') {
    return joinArrow([a.url, a.filename || '']);
  }
  if (call.name === 'copy_between_hosts') {
    return joinArrow([
      [a.source_host, a.source_path].filter((x) => typeof x === 'string' && x).join(':'),
      [a.target_host, a.target_path].filter((x) => typeof x === 'string' && x).join(':'),
    ]);
  }
  return '';
}

function toolLabel(call) {
  const { name, args } = call;
  const brief = (text) => text.trim().slice(0, 400);
  if ((name === 'read_file' || FILE_WRITE_TOOLS.has(name)) && typeof args?.file_path === 'string') {
    return brief(args.file_path);
  }
  if (name === 'grep' && args) return brief('grep ' + String(args.pattern || '') + ' ' + String(args.path || ''));
  if ((name === 'wait' || name === 'cancel') && args) return brief(String(args.job_id || ''));
  if (['list_dir', 'upload_file', 'download_file', 'copy_between_hosts', 'fetch_url'].includes(name)) {
    return xferLabel(call);
  }
  if (name === 'web_search' && typeof args?.query === 'string') return brief(args.query);
  return typeof args?.command === 'string' ? args.command : '';
}

function toolBatch(turn, result, round) {
  const { conv, context, model, tools, abort, settings, hosts, sessionId, emitHostHealth, emit, record, log } = turn;
  // 正文与 tool_calls 必须在同一条 assistant 消息里：拆成两条会让部分兼容网关
  // 在下一轮直接回空正文，表现为「命令跑完了但 AI 不说话了」。
  const assistantMessage = {
    role: 'assistant',
    content: result.text || null,
    tool_calls: result.toolCalls.map(contextToolCall),
  };
  if (result.piResponse) Object.defineProperty(assistantMessage, 'piResponse', { value: result.piResponse });
  // 仅并行执行独立读取或不同落点的单文件传输。混合批次按返回顺序推进。
  const batch = { halted: false };
  const executeCall = async (call, rejection) => {
    const eventId = crypto.randomUUID();
    const displayCommand = redactToolOutput(toolLabel(call));
    // ask_user 自己发 ask / 落 choice，todowrite 与 explore 各有专属卡片，都不能再套一层命令卡
    const quiet = call.name === 'ask_user' || call.name === 'todowrite' || call.name === 'explore';
    // OpenAI 要求每个 tool_call 都有对应回包，缺一条下一轮请求就会被拒
    if (abort.signal.aborted || batch.halted) {
      const output = abort.signal.aborted ? '未执行：用户已停止本轮。' : '未执行：同批前置操作未成功完成。';
      const step = { name: call.name, command: displayCommand, state: 'stopped', exitCode: null, ms: 0, output };
      if (!quiet) emit({ type: 'tool', ...step, callId: eventId });
      return { call, outcome: { text: output, canceled: true }, steps: quiet ? [] : [{ role: 'step', ...step }] };
    }
    // 「执行中」必须在审批通过、命令真的要跑时才报，否则面板里执行行会排在审批行前面，
    // 而且等待用户点击的时间会被算进命令耗时。
    let began = Date.now();
    let reported = false;
    let queued = false;
    const markRunning = (phase = 'running') => {
      if (reported || (phase === 'queued' && queued)) return;
      if (phase === 'queued') queued = true;
      else {
        reported = true;
        began = Date.now();
      }
      emit({
        type: 'tool', callId: eventId, name: call.name, command: displayCommand,
        // 只有「完全访问」才是真的没问就动手；自动审批下的只读命令不值得打标
        auto: settings.permission === 'full',
        state: phase,
        // 多机时执行中就标出目标（资产名），结果到达后这张占位卡会被逐台卡片替代。
        // 只对 run_command 附带：它是唯一会逐台扇出的工具，其他工具（list_assets、
        // 文件工具等）没有逐台退出码，附了 hosts 前端就会渲染出无意义的「exit ?」行
        hosts: hosts.length > 1 && call.name === 'run_command' && !call.args?.host
          ? hosts.map((h) => ({ sessionId: h.sessionId, host: h.host, assetName: h.assetName || '' }))
          : undefined,
      });
    };
    let outcome;
    try {
      if (call.argumentError) {
        log?.warn('ai', 'ai round returned invalid tool arguments', {
          sessionId, round, callId: call.id, name: call.name, finish: result.finishReason, reason: call.argumentError,
        });
      }
      outcome = rejection ? {
        channel: 'error', failed: true, code: rejection.code,
        text: redactToolOutput(rejection.text),
      } : await tools.invoke({ ...call, eventId }, markRunning, batch);
    } catch (error) {
      outcome = { channel: 'error', text: '工具执行失败：' + redactToolOutput(error.message || error) };
      log && log.error('ai', 'ai tool call failed', { sessionId, name: call.name, code: error.code, message: error.message });
    }
    emitHostHealth();
    if (!reported && !queued && !quiet) markRunning();
    // 被拒绝/被停止过：同批还没轮到审批的调用直接收场，不再打扰用户
    if (outcome.denied || outcome.canceled) batch.halted = true;
    const ms = Date.now() - began;
    const steps = [];
    const output = String(outcome.text || '').slice(0, 4000);
    const exitCode = Number.isInteger(outcome.exitCode) ? outcome.exitCode : null;
    const state = stepState(outcome, exitCode);
    const resultCommand = displayCommand || String(outcome.reference || '').slice(0, 100);
    if (!quiet) {
      const hostStates = Array.isArray(outcome.hosts) ? outcome.hosts : undefined;
      if (hostStates && hostStates.length > 1) {
        // 多机扇出按主机拆成独立命令卡：每台自己的状态、退出码与输出，标签写资产名。
        // 给模型的 tool 消息仍是聚合文本；卡片的逐台展示用每台自己的输出。
        for (const h of hostStates) {
          const rowState = h.state || state;
          const rowExit = Number.isInteger(h.exitCode) ? h.exitCode : null;
          const rowOut = String(h.text != null ? h.text : outcome.text || '').slice(0, 4000);
          const rowHosts = [{ sessionId: h.sessionId, host: h.host, assetName: h.assetName || '', exitCode: rowExit, state: rowState }];
          emit({
            type: 'tool', callId: eventId, name: call.name, command: displayCommand, channel: outcome.channel,
            exitCode: rowExit, state: rowState, ms,
            hostKey: h.sessionId || h.host,
            hosts: rowHosts,
            output: rowOut,
          });
          steps.push({
            role: 'step', name: call.name, command: displayCommand, channel: outcome.channel,
            state: rowState, exitCode: rowExit,
            ms, auto: settings.permission === 'full', hosts: rowHosts, output: rowOut,
          });
        }
      } else {
        emit({
          type: 'tool', callId: eventId, name: call.name, command: resultCommand, channel: outcome.channel,
          exitCode, state, ms,
          hosts: hostStates,
          output,
          rows: outcome.rows,
        });
        steps.push({
          role: 'step', name: call.name, command: resultCommand, channel: outcome.channel,
          state, exitCode,
          ms, auto: settings.permission === 'full', hosts: hostStates, output,
          rows: outcome.rows,
        });
      }
    }
    return { call, outcome, steps };
  };
  const parallel = canRunTogether(result.toolCalls);
  const independentWrites = result.toolCalls.every((call) => FILE_WRITE_TOOLS.has(call.name))
    && distinctDestinations(result.toolCalls, 'file_path');
  return {
    response: result,
    parallel,
    prepare: () => {
      if (result.text) record({ role: 'ai', text: result.text });
    },
    execute: async (call, rejection) => {
      const { outcome, steps } = await executeCall(call, rejection);
      const state = stepState(outcome, outcome.exitCode);
      if (!parallel && state !== 'done' && !(independentWrites && LOCAL_FILE_WRITE_REJECTIONS.has(outcome.code))) {
        batch.halted = true;
      }
      const { code, text } = outcome;
      const output = String(text || '(no output)');
      return { call, steps, failed: state !== 'done' && state !== 'background',
        text: code && !output.startsWith(code) ? code + '：' + output : output };
    },
    record: (results) => {
      const messages = [assistantMessage];
      for (const { call, steps, text, failed } of results) {
        for (const step of steps) record(step);
        messages.push({ role: 'tool', tool_call_id: call.id, content: redactToolOutput(text), isError: failed });
      }
      conv.liveNodes = conv.liveNodes.filter((node) => node.nk !== 'cmd');
      context.appendToolBatch(messages, archiveToolMessages(messages), model);
    },
  };
}

module.exports = { toolBatch };
