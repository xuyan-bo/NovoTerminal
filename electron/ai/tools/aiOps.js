'use strict';

const crypto = require('crypto');

const MAX_ROWS = 40;
const CHECK_TYPES = ['exists', 'sha256', 'size', 'mode', 'contains', 'service'];
const ROW_STATES = ['passed', 'failed', 'unknown', 'running', 'stopped', 'skipped'];
const string = (description) => ({ type: 'string', description });
const hosts = { type: 'array', items: string('资产名或资产 ID'), maxItems: 8 };
const check = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: CHECK_TYPES },
    target: string('绝对文件路径，service 时为 systemd 服务单元名'),
    expected: string('预期 SHA256、字节数、八进制权限如 0644、字面文本或服务状态 active/inactive'),
  },
  required: ['type', 'target'],
};
const step = {
  type: 'object',
  properties: {
    name: { type: 'string', enum: ['verify', 'run_checks', 'edit_file', 'upload_file', 'download_file'] },
    args: { type: 'object', description: '对应工具的原始参数。编辑需要明确 host 和 file_version，上传和下载单文件需要 expected_sha256。' },
  },
  required: ['name', 'args'],
};
const definitions = [
  ['verify', '在指定资产上核对文件是否存在、SHA256、大小、字面内容或 systemd 服务状态。', {
    host: string('目标资产，只有一个目标时可省略'), check,
  }, ['check']],
  ['run_checks', '在选定资产上批量执行同一组只读断言，每个结果独立返回。省略 hosts 时检查当前执行范围。', {
    hosts, checks: { type: 'array', items: check, minItems: 1, maxItems: 8 },
  }, ['checks']],
  ['job_list', '列出当前对话的后台任务和状态，不等待任务也不消耗输出。', {}, []],
  ['job_status', '查看后台任务状态、退出结果和最近输出，不移动 wait 的游标。', { job_id: string('任务 ID') }, ['job_id']],
  ['query_evidence', '按来源取证。journal 查询 systemd 日志，file 按行读文本，metrics 读取应用正在采集的 SSH 指标，job 查看后台任务。', {
    source: { type: 'string', enum: ['journal', 'file', 'metrics', 'job'] },
    host: string('目标资产'), target: string('日志单元、绝对文件路径或任务 ID'),
    since: string('起始 ISO 8601 时间'), until: string('结束 ISO 8601 时间'),
    priority: { type: 'integer', minimum: 0, maximum: 7, description: 'journal 最低严重程度，0 最严重，7 包含全部' },
    start_line: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1, maximum: MAX_ROWS },
    cursor: string('上一页返回的 journal 游标'),
  }, ['source']],
  ['run_workflow', '按顺序运行可检查点恢复的通用运维流程。遇到失败或未知结果暂停。恢复时提供原步骤与 workflow_id，不自动重放结果不明的变更。', {
    workflow_id: string('已暂停流程的 ID，首次执行不传'),
    steps: { type: 'array', items: step, minItems: 1, maxItems: 12 },
  }, ['steps']],
].map(([name, description, properties, required]) => ({ type: 'function', function: {
  name, description, parameters: { type: 'object', properties, required },
} }));

function normalizeRows(rows, clean = String) {
  return Array.isArray(rows) ? rows.slice(0, MAX_ROWS).filter((row) => row && ROW_STATES.includes(row.state)).map((row) => ({
    label: clean(row.label ?? '').slice(0, 180),
    target: clean(row.target ?? '').slice(0, 120),
    state: row.state,
    detail: clean(row.detail ?? '').slice(0, 500),
  })) : [];
}

function result(rows, text = '', reference = '') {
  const failed = rows.some((row) => row.state === 'failed');
  const unknown = rows.some((row) => row.state === 'unknown');
  const canceled = rows.some((row) => row.state === 'stopped');
  const summary = ROW_STATES.map((state) => [state, rows.filter((row) => row.state === state).length])
    .filter(([, count]) => count).map(([state, count]) => state + '=' + count).join(' ');
  const body = rows.map((row) =>
    [String(row.target || '').slice(0, 48), String(row.label || '').slice(0, 90), '[' + row.state + ']', String(row.detail || '').slice(0, 120)]
      .filter(Boolean).join(' ')).join('\n');
  return { channel: 'ops', failed, unknown, canceled, rows, reference, text: [summary, text, body].filter(Boolean).join('\n') };
}

function normalizeWorkflow(entry, clean) {
  if (!entry || !/^wf-[a-f0-9-]{36}$/.test(entry.id) || !/^[a-f0-9]{64}$/.test(entry.digest)
    || !Number.isInteger(entry.next) || entry.next < 0 || entry.next > 12
    || !['running', 'paused', 'review', 'done'].includes(entry.state)) return null;
  return { id: entry.id, digest: entry.digest, next: entry.next, state: entry.state, rows: normalizeRows(entry.rows, clean).slice(0, 12) };
}

function normalizeJob(entry, clean) {
  if (!entry || !/^j\d{1,20}$/.test(entry.id) || !Number.isFinite(entry.started)) return null;
  return {
    id: entry.id, target: clean(entry.target ?? '').slice(0, 120), started: entry.started,
    finished: Number.isFinite(entry.finished) ? entry.finished : null,
    exitCode: Number.isInteger(entry.exitCode) ? entry.exitCode : null,
    exitSignal: clean(entry.exitSignal ?? '').slice(0, 30), stopRequested: entry.stopRequested === true,
  };
}

function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function validStep(step) {
  if (!step || !step.args || typeof step.args !== 'object' || Array.isArray(step.args)) return false;
  if (step.name === 'verify' || step.name === 'run_checks') return true;
  const args = step.args;
  if (typeof args.host !== 'string' || !args.host.trim()) return false;
  if (step.name === 'edit_file') return args.mode === 'replace' && /^[a-f0-9]{64}$/.test(args.file_version || '');
  return ['upload_file', 'download_file'].includes(step.name) && args.recursive !== true && /^[a-fA-F0-9]{64}$/.test(args.expected_sha256 || '');
}

async function runWorkflow(args, { scope, load, save, invoke, signal, progress }) {
  const steps = args.steps;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 12 || !steps.every(validStep)) {
    return result([{ label: '流程参数', state: 'failed', detail: '请提供 1–12 个受支持的步骤。编辑需指定资产与版本，下载需指定资产与 SHA256。' }]);
  }
  const digest = crypto.createHash('sha256').update(stableJson({ steps, scope })).digest('hex');
  const previous = args.workflow_id ? load(args.workflow_id) : null;
  if (args.workflow_id && (!previous || previous.digest !== digest)) {
    return result([{ label: '恢复流程', state: 'failed', detail: '检查点不存在，或提交的步骤、资产范围已改变。' }]);
  }
  if (previous?.state === 'review'
    || (previous?.state === 'running' && ['edit_file', 'upload_file', 'download_file'].includes(steps[previous.next]?.name))) {
    return result(previous.rows.concat({ label: previous.id, state: 'unknown', detail: '上次变更结果需要核对，已暂停。请检查目标状态后制定后续步骤。' }), '', previous.id);
  }
  const id = previous?.id || 'wf-' + crypto.randomUUID();
  const rows = previous?.rows.slice(0, previous.next) || [];
  const checkpoint = (next, state) => save({ id, digest, next, state, rows });
  for (let index = previous?.next || 0; index < steps.length; index++) {
    const entry = steps[index];
    if (signal?.aborted) return result(rows.concat({ label: entry.name, state: 'stopped' }), id, id);
    if (!checkpoint(index, 'running')) {
      return result(rows.concat({ label: entry.name, state: 'unknown', detail: '检查点写入失败，未开始本步骤。' }), id, id);
    }
    progress({ done: index, total: steps.length, name: entry.name });
    let outcome;
    try {
      outcome = await invoke(entry);
    } catch (error) {
      outcome = { unknown: true, text: error.message };
    }
    const wrote = ['edit_file', 'upload_file', 'download_file'].includes(entry.name);
    const state = outcome.unknown || outcome.background ? 'unknown' : outcome.canceled ? 'stopped'
      : outcome.failed || outcome.denied || (Number.isInteger(outcome.exitCode) && outcome.exitCode !== 0) ? 'failed' : 'passed';
    rows.push({ label: entry.name, target: entry.args.host || '', state, detail: String(outcome.text || '').slice(0, 380) });
    if (state !== 'passed') {
      checkpoint(index, wrote && !outcome.denied ? 'review' : 'paused');
      for (const after of steps.slice(index + 1)) rows.push({ label: after.name, state: 'skipped' });
      return result(rows, id + ' 已暂停', id);
    }
    if (!checkpoint(index + 1, index + 1 === steps.length ? 'done' : 'paused')) {
      return result(rows.concat({ label: id, state: 'unknown', detail: '结果已返回，检查点未能保存。请核对目标后再继续。' }), '', id);
    }
    progress({ done: index + 1, total: steps.length });
  }
  return result(rows, id, id);
}

module.exports = { definitions, CHECK_TYPES, MAX_ROWS, normalizeRows, normalizeWorkflow, normalizeJob, result, runWorkflow };
