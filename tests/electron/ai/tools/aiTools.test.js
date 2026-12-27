import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn as spawnProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';

const require = createRequire(import.meta.url);
const { isReadOnly } = require('@/electron/ai/tools/commandPolicy');
const { createTools } = require('@/electron/ai/tools/aiTools');
const { spawn, channelDegraded, acquireChannel } = require('@/electron/ssh/exec');
const { runWorkflow } = require('@/electron/ai/tools/aiOps');

describe('SSH 通道限流', () => {
  it('一万个排队请求在通道打开失败后迭代结算，不耗尽调用栈', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(100000);
    const client = new EventEmitter();
    const first = await acquireChannel(client);
    const second = await acquireChannel(client);
    const waiting = Array.from({ length: 10000 }, () => acquireChannel(client).then(() => 'unexpected', (error) => error.code));
    try {
      expect(() => first(false)).not.toThrow();
      expect(new Set(await Promise.all(waiting))).toEqual(new Set(['SSH_CHANNEL_BACKOFF']));
      first(false);
      second();
    } finally {
      client.emit('close');
      await Promise.all(waiting);
      now.mockRestore();
    }
  });

  it('取消后晚到的通道仍处理错误事件并释放资源', async () => {
    let reply;
    const client = new EventEmitter();
    client.exec = (_command, cb) => { reply = cb; };
    const task = spawn(client, 'fixture');
    await task.started;
    task.cancel('SSH_EXEC_CANCELED', 'fixture canceled');
    await expect(task.done).rejects.toMatchObject({ code: 'SSH_EXEC_CANCELED' });
    const channel = new EventEmitter();
    channel.destroy = vi.fn(() => channel.emit('close'));
    reply(null, channel);
    expect(channel.destroy).toHaveBeenCalledOnce();
    expect(() => channel.emit('error', new Error('late channel error'))).not.toThrow();
    client.emit('close');
  });

  it('命令通道报错会关闭它并把槽位交给排队任务', async () => {
    const channels = [];
    const client = new EventEmitter();
    client.exec = (_command, cb) => {
      const channel = new EventEmitter();
      channel.close = vi.fn(() => channel.emit('close', null));
      channel.destroy = vi.fn();
      channels.push(channel);
      cb(null, channel);
    };
    const first = spawn(client, 'first');
    const second = spawn(client, 'second');
    const queued = spawn(client, 'queued');
    const finishing = [first.done, second.done, queued.done].map((done) => done.catch(() => {}));
    try {
      await Promise.all([first.started, second.started]);
      channels[0].emit('error', new Error('channel failed'));
      await expect(first.done).rejects.toThrow('channel failed');
      expect(channels[0].close).toHaveBeenCalledOnce();
      expect(channels[0].destroy).toHaveBeenCalledOnce();
      await queued.started;
      expect(channels).toHaveLength(3);
    } finally {
      client.emit('close');
      await Promise.all(finishing);
    }
  });

  it('同一连接最多打开两个通道，取消排队不会下发命令', async () => {
    const channels = [];
    const client = { exec(command, open) {
      const channel = new EventEmitter();
      channels.push({ command, channel });
      open(null, channel);
    } };
    const controller = new AbortController();
    const first = spawn(client, 'first');
    const second = spawn(client, 'second');
    const canceled = spawn(client, 'canceled', 'UTF-8', controller.signal);
    const last = spawn(client, 'last');
    await Promise.all([first.started, second.started]);
    expect(channels.map((entry) => entry.command)).toEqual(['first', 'second']);
    controller.abort();
    await expect(canceled.done).rejects.toMatchObject({ code: 'SSH_EXEC_CANCELED' });
    channels[0].channel.emit('close', 0);
    await last.started;
    expect(channels.map((entry) => entry.command)).toEqual(['first', 'second', 'last']);
    channels[1].channel.emit('close', 0);
    channels[2].channel.emit('close', 0);
    await Promise.all([first.done, second.done, last.done]);
  });

  it('打开失败后在退避窗口内拒绝重复发起', async () => {
    let opens = 0;
    const client = { exec(command, open) {
      opens += 1;
      open(new Error('Channel open failure'));
    } };
    await expect(spawn(client, 'first').done).rejects.toThrow('Channel open failure');
    expect(channelDegraded(client)).toBe(true);
    await expect(spawn(client, 'retry').done).rejects.toMatchObject({ code: 'SSH_CHANNEL_BACKOFF' });
    expect(opens).toBe(1);
  });
});

function findFixtureBash() {
  try {
    const bash = process.platform === 'win32'
      ? path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../bin/bash.exe')
      : '/bin/bash';
    execFileSync(bash, ['-lc', 'sha256sum --version >/dev/null && mv --version >/dev/null']);
    return bash;
  } catch (_) {
    return '';
  }
}

const fixtureBash = findFixtureBash();

it('在打开远端通道与请求审批之前拒绝无效文件参数', async () => {
  const fail = () => { throw new Error('无效参数不应访问远端或请求审批'); };
  const target = { client: { exec: fail }, cache: { platformInfo: { platform: 'linux' } } };
  const tools = createTools(baseCtx({
    hosts: [{ sessionId: 'a', host: 'one', target }, { sessionId: 'b', host: 'two', target }],
    requestApproval: fail,
  }));
  for (const name of ['read_file', 'grep', 'write_file', 'edit_file']) {
    const { parameters } = tools.definitions.find((d) => d.function.name === name).function;
    expect(parameters.properties.host).toMatchObject({ type: 'string' });
    expect(parameters.required).toContain('host');
  }
  const file = { file_path: '/app/conf', host: 'one' };
  await expect(tools.invoke({ name: 'write_file', args: {}, argumentError: 'invalid_json' }))
    .resolves.toMatchObject({ failed: true, code: 'AI_TOOL_ARGUMENTS' });
  await expect(tools.invoke({ name: 'grep', args: { path: '/app', pattern: 'listen' } }))
    .resolves.toMatchObject({ failed: true, field: 'host' });
  await expect(tools.invoke({ name: 'write_file', args: file }))
    .resolves.toMatchObject({ failed: true, field: 'content' });
  await expect(tools.invoke({ name: 'write_file', args: { ...file, content: 'copied [redacted]' } }))
    .resolves.toMatchObject({ failed: true, code: 'AI_FILE_REDACTED', field: 'content' });
  await expect(tools.invoke({ name: 'edit_file', args: { ...file, mode: 'replace', old_string: 'remove' } }))
    .resolves.toMatchObject({ failed: true, field: 'new_string' });
  await expect(tools.invoke({
    name: 'edit_file',
    args: { ...file, mode: 'replace', replacements: [{ old_string: 'valid', new_string: '' }, { new_string: 'bad' }] },
  })).resolves.toMatchObject({ failed: true, field: 'old_string' });
});

it.skipIf(!fixtureBash)('同文件修改保留等长更新，写入拒绝过期版本与错误资产', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-file-'));
  try {
    const file = path.join(root, 'settings.env');
    const remotePath = process.platform === 'win32' ? file.replace(/^([a-z]):/i, '/$1').replaceAll('\\', '/') : file;
    fs.writeFileSync(file, 'first=1\nsecond=2\nmasterauth fixture-only-value\n');
    const client = { exec(command, callback) {
      const child = spawnProcess(fixtureBash, ['-s'], { stdio: ['pipe', 'pipe', 'pipe'] });
      const channel = Object.assign(new EventEmitter(), { stderr: child.stderr, destroy: () => child.kill() });
      callback(null, channel);
      child.stdout.on('data', (bytes) => channel.emit('data', bytes));
      child.on('close', (code) => channel.emit('close', code));
      child.stdin.end(command + '\n');
    } };
    const primary = { sessionId: 'ssh-primary', host: 'one', target: { client, assetId: 'a1', cache: { platformInfo: { platform: 'linux' } } } };
    const other = { sessionId: 'ssh-other', host: 'two', target: { ...primary.target, assetId: 'a2' } };
    const ctx = baseCtx({
      hosts: [primary, other], settings: { permission: 'full', commandTimeoutSec: 10 },
      requestApproval: async () => { throw new Error('完全访问不应弹出默认的文件读取确认'); },
    });
    const first = createTools(ctx);
    const single = { ...ctx, hosts: [primary] };
    const parallel = createTools(single);
    const second = createTools(single);
    const invoke = (tools, name, args) => tools.invoke({ name, args: { file_path: remotePath, host: 'one', ...args } });
    const read = await invoke(first, 'read_file', {});
    expect(read).toMatchObject({ exitCode: 0, text: expect.stringContaining('masterauth [redacted]') });
    const batch = await first.invoke({ name: 'run_checks', args: {
      hosts: ['one', 'missing'],
      checks: [{ type: 'contains', target: remotePath, expected: 'second=2' }],
    } });
    expect(batch.rows.map(({ target, state }) => [target, state])).toEqual([['one', 'passed'], ['missing', 'unknown']]);
    await expect(first.invoke({ name: 'verify', args: {
      host: 'two', check: { type: 'size', target: remotePath, expected: '0' },
    } })).resolves.toMatchObject({ failed: true, rows: [expect.objectContaining({ state: 'failed' })] });
    const grep = (filePath, pattern) => invoke(first, 'grep', { path: filePath, pattern });
    expect((await grep(remotePath, 'second')).text).toContain('second=2');
    expect((await grep(remotePath, 'no-match-here')).text).toContain('没有匹配');
    await expect(grep(remotePath + '.missing', 'second')).resolves.toMatchObject({ failed: true, text: expect.stringContaining('检索失败') });
    const fileVersion = /file_version=([a-f0-9]+)/.exec(read.text)[1];
    const edits = await Promise.all([
      invoke(parallel, 'edit_file', { mode: 'replace', old_string: 'first=1', new_string: 'first=3' }),
      invoke(second, 'edit_file', { mode: 'replace', old_string: 'second=2', new_string: 'second=4' }),
    ]);
    expect(edits).toEqual([expect.objectContaining({ exitCode: 0 }), expect.objectContaining({ exitCode: 0 })]);
    expect(fs.readFileSync(file, 'utf8')).toBe('first=3\nsecond=4\nmasterauth fixture-only-value\n');
    await expect(invoke(first, 'write_file', { content: 'stale', file_version: fileVersion })).resolves.toMatchObject({ failed: true });
    await expect(invoke(first, 'write_file', { content: 'wrong target', host: 'two', file_version: fileVersion })).resolves.toMatchObject({ failed: true });
    await expect(invoke(first, 'edit_file', { host: undefined, mode: 'append', content: 'missing target' })).resolves.toMatchObject({ failed: true });
    await expect(invoke(first, 'edit_file', { mode: 'append', content: 'third=5\n' })).resolves.toMatchObject({ exitCode: 0 });
    expect(fs.readFileSync(file, 'utf8')).toMatch(/third=5\n$/);
    const approvalRace = createTools({
      ...single,
      settings: { ...single.settings, permission: 'ask' },
      requestApproval: async () => {
        fs.appendFileSync(file, 'external=6\n');
        return 'allow';
      },
    });
    await expect(invoke(approvalRace, 'edit_file', { mode: 'append', content: 'stale=7\n' })).resolves.toMatchObject({ failed: true });
    expect(fs.readFileSync(file, 'utf8')).toMatch(/external=6\n$/);
    expect(fs.readdirSync(root)).toEqual(['settings.env']);
    await expect(invoke(second, 'edit_file', { mode: 'replace', old_string: 'external=6\n', new_string: '' }))
      .resolves.toMatchObject({ exitCode: 0 });
    expect(fs.readFileSync(file, 'utf8')).not.toContain('external=6');
    const emptyPath = path.posix.join(path.posix.dirname(remotePath), 'new-dir', 'empty');
    await expect(invoke(second, 'write_file', { file_path: emptyPath, content: '' }))
      .resolves.toMatchObject({ code: 'AI_FILE_STAGE', text: expect.stringContaining('父目录') });
    await expect(invoke(second, 'write_file', { file_path: emptyPath, content: '', mkdir_parent: true }))
      .resolves.toMatchObject({ exitCode: 0 });
    expect(fs.statSync(path.join(root, 'new-dir', 'empty')).size).toBe(0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15000);

it('通用流程从检查点继续，不重跑已成功步骤或结果未知的修改', async () => {
  const records = new Map();
  const executed = [];
  let fail = true;
  const steps = [{ name: 'verify', args: {} }, { name: 'run_checks', args: {} }];
  const context = {
    scope: ['a-fixture'], load: (id) => records.get(id), save: (item) => Boolean(records.set(item.id, structuredClone(item))),
    progress: () => {},
    invoke: async ({ name }) => {
      executed.push(name);
      return { failed: name === 'run_checks' && fail };
    },
  };
  expect((await runWorkflow({ steps }, context)).failed).toBe(true);
  const [id] = records.keys();
  fail = false;
  expect((await runWorkflow({ workflow_id: id, steps }, context)).rows.map((row) => row.state)).toEqual(['passed', 'passed']);
  expect(executed).toEqual(['verify', 'run_checks', 'run_checks']);
  const edits = [{ name: 'edit_file', args: { mode: 'replace', file_version: 'a'.repeat(64), host: 'one' } }];
  const mutation = { ...context, invoke: async () => ({ unknown: true }) };
  await runWorkflow({ steps: edits }, mutation);
  const review = [...records.values()].find((entry) => entry.state === 'review');
  expect(review).toBeTruthy();
  expect((await runWorkflow({ workflow_id: review.id, steps: edits }, {
    ...context, invoke: () => { throw new Error('unexpected replay'); },
  })).unknown).toBe(true);
});

it('任务和监控取证可使用已归档任务及有时间戳的采样', async () => {
  const now = Date.now();
  const target = { host: 'fixture', target: { assetId: 'a-fixture' } };
  const tools = createTools(baseCtx({
    hosts: [target], loadJobs: () => [{ id: 'j123', target: 'fixture', exitCode: null }],
    getMetrics: (id) => id === 'a-fixture' ? [{ ts: now - 2000, values: { cpuPercent: 12 } }] : [],
  }));
  await expect(tools.invoke({ name: 'job_status', args: { job_id: 'j123' } })).resolves.toMatchObject({
    unknown: true, rows: [expect.objectContaining({ state: 'unknown', label: 'j123' })],
  });
  await expect(tools.invoke({ name: 'query_evidence', args: { source: 'metrics', host: 'fixture' } })).resolves.toMatchObject({
    rows: [expect.objectContaining({ target: 'fixture', detail: '{"cpuPercent":12}' })],
  });
});

it('结构化日志取证返回分页锚点，结果会脱敏', async () => {
  const commands = [];
  const target = { host: 'fixture', sessionId: 'ssh-fixture', target: {
    assetId: 'a-fixture', cache: { platformInfo: { platform: 'linux' } }, client: { exec(command, callback) {
      commands.push(command);
      const channel = new EventEmitter();
      callback(null, channel);
      channel.emit('data', Buffer.from([
        JSON.stringify({ MESSAGE: 'masterauth fixture-secret', __CURSOR: 's=abc;i=1', __REALTIME_TIMESTAMP: '1760000000000000' }),
        JSON.stringify({ MESSAGE: 'next log', __CURSOR: 's=abc;i=2' }),
        '@@EVIDENCE:0',
      ].join('\n')));
      channel.emit('close', 0);
    } },
  } };
  const tools = createTools(baseCtx({ hosts: [target], settings: { permission: 'full', commandTimeoutSec: 10 } }));
  const evidence = await tools.invoke({ name: 'query_evidence', args: {
    source: 'journal', target: 'fixture.service', host: 'fixture', limit: 1, priority: 3,
  } });
  expect(commands[0]).toContain('--priority=3');
  expect(evidence.rows).toMatchObject([{ target: 'fixture', detail: 'masterauth [redacted]' }]);
  expect(evidence.text).toContain('cursor=s=abc;i=1');
  expect(evidence.text).not.toContain('fixture-secret');
});

/** 工作台/多机共用的工具上下文：不需要真实 SSH 通道的路径都能在这里覆盖。 */
function baseCtx(over = {}) {
  return {
    sessionId: 'ssh-test-0001',
    target: null,
    hosts: [],
    workspace: true,
    cwd: '',
    settings: { permission: 'ask', commandTimeoutSec: 10, readScreen: false, search: null },
    requestApproval: async () => 'allow',
    requestChoice: async () => '',
    readScreen: async () => '',
    listAssets: () => [
      { id: 'a1', name: 'web-1', host: '10.0.0.1', port: 22, ssh: true, sshState: 'ready' },
      { id: 'a2', name: 'db-1', host: 'db.local', port: 2222, ssh: true, sshState: 'unknown' },
    ],
    ...over,
  };
}

describe('AI 只读命令判定', () => {
  it('纯读命令在多平台都判为只读', () => {
    expect(isReadOnly('ls -la /var/log', 'posix')).toBe(true);
    expect(isReadOnly('cat /etc/hostname && df -h', 'posix')).toBe(true);
    expect(isReadOnly('grep -i error syslog | head -20', 'posix')).toBe(true);
    expect(isReadOnly('Get-Process', 'windows')).toBe(true);
    expect(isReadOnly('dir C:\\logs', 'windows')).toBe(true);
  });

  it('破坏性命令与提权一律要求确认', () => {
    for (const cmd of [
      'rm -rf /tmp/x', 'sudo apt update', 'kill -9 1234', 'chmod 777 /etc/passwd',
      'dd if=/dev/zero of=/dev/sda', 'mv a b', 'echo x > /etc/hosts',
    ]) {
      expect(isReadOnly(cmd, 'posix')).toBe(false);
    }
  });

  it('命令替换、反引号与子 shell 不能绕过', () => {
    expect(isReadOnly('echo $(rm -rf /)', 'posix')).toBe(false);
    expect(isReadOnly('echo `whoami`', 'posix')).toBe(false);
    expect(isReadOnly('cat <(rm -rf /)', 'posix')).toBe(false);
    expect(isReadOnly('true; rm -rf /', 'posix')).toBe(false);
    expect(isReadOnly('ls && curl http://evil', 'posix')).toBe(false);
  });

  it('包装执行类命令不进白名单', () => {
    expect(isReadOnly('env rm -rf /', 'posix')).toBe(false);
    expect(isReadOnly('xargs rm', 'posix')).toBe(false);
    expect(isReadOnly('nohup ./script', 'posix')).toBe(false);
  });

  it('带输出参数的命令要确认，裸用才只读', () => {
    expect(isReadOnly('git branch', 'posix')).toBe(true);
    expect(isReadOnly('git branch -D feature', 'posix')).toBe(false);
    expect(isReadOnly('mount', 'posix')).toBe(true);
    expect(isReadOnly('mount -a', 'posix')).toBe(false);
  });

  it('平台探不出来时 cmd 短开关按写处理', () => {
    expect(isReadOnly('sort /O out.txt', 'unknown')).toBe(false);
  });

  it('空命令与无法可靠断句的语句按写处理', () => {
    expect(isReadOnly('   ', 'posix')).toBe(false);
    expect(isReadOnly('ls "unterminated', 'posix')).toBe(false);
  });
});

it('完全访问也要求多主机写命令声明广播范围', async () => {
  const sent = [];
  const hosts = ['one', 'two'].map((host) => ({
    sessionId: host, host,
    target: { cache: { platformInfo: { platform: 'linux' } }, client: { exec(command, callback) {
      sent.push(host);
      const channel = new EventEmitter();
      callback(null, channel);
      channel.emit('close', 0);
    } } },
  }));
  const tools = createTools(baseCtx({ hosts, settings: { permission: 'full', commandTimeoutSec: 10 } }));
  const run = (args) => tools.invoke({ name: 'run_command', args });
  await expect(run({ command: 'mkdir fixture' })).resolves.toMatchObject({ failed: true });
  expect(sent).toEqual([]);
  await expect(run({ command: 'mkdir fixture', host: 'two' })).resolves.toMatchObject({ exitCode: 0 });
  expect(sent).toEqual(['two']);
  await expect(run({ command: 'mkdir fixture', all_hosts: true })).resolves.toMatchObject({ exitCode: 0 });
  expect(sent).toEqual(['two', 'one', 'two']);
  const review = createTools(baseCtx({
    hosts, settings: { permission: 'ask', commandTimeoutSec: 10 },
    requestApproval: async () => ({ effect: 'allow', command: 'mkdir fixture' }),
  }));
  await expect(review.invoke({ name: 'run_command', args: { command: 'uptime' } }))
    .resolves.toMatchObject({ failed: true });
  expect(sent).toEqual(['two', 'one', 'two']);
});

it('公网并发下载同名文件时只发布一个，其余保留已有文件', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-web-files-'));
  const pending = [];
  const server = createServer((req, res) => {
    pending.push([req.url, res]);
    if (pending.length === 2) {
      for (const [body, response] of pending) response.end(body);
    }
  });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const tools = createTools(baseCtx({ dataDir: () => root, settings: { permission: 'full' } }));
    const download = (suffix) => tools.invoke({ name: 'fetch_url', args: { filename: 'same.txt', url: base + suffix } });
    const results = await Promise.all([download('/one'), download('/two')]);
    expect(results.filter((result) => result.exitCode === 0)).toHaveLength(1);
    expect(results.filter((result) => result.failed)).toHaveLength(1);
    const dir = path.join(root, 'ai-downloads');
    expect(fs.readdirSync(dir)).toEqual(['same.txt']);
    expect(fs.readFileSync(path.join(dir, 'same.txt'), 'utf8')).toMatch(/^\/(?:one|two)$/);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('AI 工作台（无宿主会话）的工具集', () => {
  it('0 目标时执行类工具报引导性错误，不碰 SSH 通道', async () => {
    const tools = createTools(baseCtx());
    const run = await tools.invoke({ name: 'run_command', args: { command: 'uptime' } });
    expect(run.failed).toBe(true);
    expect(run.text).toContain('没有选择任何目标资产');
    const read = await tools.invoke({ name: 'read_file', args: { file_path: '/etc/hosts' } });
    expect(read.failed).toBe(true);
    expect(read.text).toContain('没有选择任何目标资产');
  });

  it('workspace 下发 list_assets、不下发读屏；非 workspace 反之', () => {
    const wsNames = createTools(baseCtx()).definitions.map((d) => d.function.name);
    expect(wsNames).toContain('list_assets');
    expect(wsNames).not.toContain('read_terminal_screen');
    const embNames = createTools(baseCtx({
      workspace: false,
      listAssets: null,
      target: { host: 'h1', port: 22, charset: 'UTF-8', client: {} },
      hosts: [{ sessionId: 'ssh-h1', host: 'h1', target: { host: 'h1', port: 22, charset: 'UTF-8', client: {} } }],
    })).definitions.map((d) => d.function.name);
    expect(embNames).not.toContain('list_assets');
    expect(embNames).toContain('run_command');
  });
  it('applies the screen setting to both discovery and invocation', async () => {
    const readScreen = vi.fn(async () => 'fixture');
    const ctx = baseCtx({ workspace: false, readScreen });
    const call = { name: 'read_terminal_screen', args: {} };
    const off = createTools(ctx);
    expect(off.definitions.map((d) => d.function.name)).not.toContain(call.name);
    await expect(off.invoke(call)).rejects.toMatchObject({ code: 'AI_UNKNOWN_TOOL' });
    expect(readScreen).not.toHaveBeenCalled();
    const on = createTools({ ...ctx, settings: { ...ctx.settings, readScreen: true } });
    expect(on.definitions.map((d) => d.function.name)).toContain(call.name);
    expect((await on.invoke(call)).text).toBe('fixture');
    expect(readScreen).toHaveBeenCalledOnce();
  });


  it('list_assets 返回名称/主机/端口与 SSH 可达状态', async () => {
    const tools = createTools(baseCtx());
    const out = await tools.invoke({ name: 'list_assets', args: {} });
    expect(out.text).toContain('2 台资产');
    expect(out.text).toContain('web-1 · 10.0.0.1');
    expect(out.text).toContain('db.local:2222');
    expect(out.text).toContain('可达(通道已就绪)');
    expect(out.text).toContain('未探测');
    expect(out.text).toContain('全部可见资产与执行范围');
    expect(out.text).toContain('不得对清单外的机器执行');
  });

  it('list_assets 无数据时如实回报', async () => {
    const tools = createTools(baseCtx({ listAssets: () => [] }));
    const out = await tools.invoke({ name: 'list_assets', args: {} });
    expect(out.text).toContain('没有可见资产');
  });

  it('工作台单一目标时 run_command 走该主机（通过扇出路径），不再依赖宿主 target', async () => {
    const fakeTarget = { host: 'h1', port: 22, charset: 'UTF-8' };
    const tools = createTools(baseCtx({
      hosts: [{ sessionId: 'ssh-h1', host: 'h1', assetName: 'web-1', target: fakeTarget }],
      settings: { permission: 'full', commandTimeoutSec: 10, readScreen: false, search: null },
    }));
    // fakeTarget.client 不存在会让 exec 走失败分支，但绝不能报「没有选择目标资产」——
    // 那意味着工作台在有目标时被误判成空范围；真正的执行链路由既有集成路径覆盖。
    const out = await tools.invoke({ name: 'run_command', args: { command: 'uptime' } });
    expect(out.text || '').not.toContain('没有选择任何目标资产');
  });

  it('run_command 的 host 参数支持资产名匹配（用户口中的是资产名不是主机名）', async () => {
    const fakeTarget = { host: 'h1', port: 22, charset: 'UTF-8' };
    const tools = createTools(baseCtx({
      hosts: [
        { sessionId: 'ssh-h1', host: 'h1', assetName: 'DK本地开发机', target: fakeTarget },
        { sessionId: 'ssh-h2', host: 'h2', assetName: 'web-1', target: { host: 'h2', port: 22, charset: 'UTF-8' } },
      ],
      settings: { permission: 'full', commandTimeoutSec: 10, readScreen: false, search: null },
    }));
    // 资产名能命中：不会报「不在本轮目标范围内」（client 缺失走 exec 失败分支，属既有链路）
    const ok = await tools.invoke({ name: 'run_command', args: { command: 'uptime', host: 'DK本地开发机' } });
    expect(ok.text || '').not.toContain('不在本轮目标范围内');
    // 对不上时，可用清单带「资产名(主机)」对照，模型能自行纠正
    const bad = await tools.invoke({ name: 'run_command', args: { command: 'uptime', host: 'nope' } });
    expect(bad.text).toContain('不在本轮目标范围内');
    expect(bad.text).toContain('DK本地开发机(h1)');
    expect(bad.text).toContain('web-1(h2)');
  });

  it('同一调用的两台主机各自转存输出，转存前遮盖认证字段', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-output-'));
    try {
      const hosts = ['one', 'two'].map((host) => ({
        sessionId: 'ssh-' + host, host,
        target: { cache: { platformInfo: { platform: 'linux' } }, client: { exec(command, callback) {
          const channel = new EventEmitter();
          callback(null, channel);
          channel.emit('data', Buffer.from(host + '\nmasterauth fixture-only-value\n' + 'x'.repeat(5000)));
          channel.emit('close', 0);
        } } },
      }));
      const tools = createTools(baseCtx({ hosts, dataDir: () => root }));
      const result = await tools.invoke({ id: 'multiple-outputs', name: 'run_command', args: { command: 'uptime' } });
      expect(result.exitCode).toBe(0);
      const dir = path.join(root, 'tool-output');
      const files = fs.readdirSync(dir);
      expect(files).toHaveLength(2);
      const outputs = files.map((file) => fs.readFileSync(path.join(dir, file), 'utf8')).sort();
      expect(outputs[0]).toMatch(/^one\nmasterauth \[redacted\]/);
      expect(outputs[1]).toMatch(/^two\nmasterauth \[redacted\]/);
      expect(result.text).not.toContain('fixture-only-value');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('请求停止后保留后台任务，通道中断时 wait 不伪报退出确认', async () => {
    const channel = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
    channel.signal = () => {};
    const target = { cache: { platformInfo: { platform: 'linux' } }, client: { exec(command, callback) {
      callback(null, channel);
    } } };
    const tools = createTools(baseCtx({
      sessionId: 'ssh-test-job',
      target,
      hosts: [{ sessionId: 'ssh-test-job', host: 'job-host', target }],
      settings: { permission: 'full', commandTimeoutSec: 0.005 },
    }));
    const result = await tools.invoke({ name: 'run_command', args: { command: 'uptime' } });
    expect(result.background).toBeTruthy();
    const jobId = /job (j\d+)/.exec(result.text)[1];
    const stop = await tools.invoke({ name: 'cancel', args: { job_id: jobId } });
    expect(stop).toMatchObject({ background: jobId, text: expect.stringContaining('已请求停止') });
    channel.emit('data', Buffer.from('last stdout'));
    channel.stderr.emit('data', Buffer.from('last stderr'));
    channel.emit('error', new Error('channel disconnected'));
    channel.emit('close', null);
    const job = await tools.invoke({ name: 'wait', args: { job_id: jobId } });
    expect(job).toMatchObject({ failed: true, unknown: true, exitCode: null, text: expect.stringContaining('last stderr') });
  });

  it('后台任务满额时保留已有任务，第七台不会下发命令', async () => {
    const channels = [];
    const hosts = Array.from({ length: 7 }, (_, index) => ({
      sessionId: 'job-' + index, host: 'host-' + index,
      target: { cache: { platformInfo: { platform: 'linux' } }, client: { exec(command, callback) {
        const channel = new EventEmitter();
        channels.push(channel);
        callback(null, channel);
      } } },
    }));
    const tools = createTools(baseCtx({ sessionId: 'job-capacity', hosts, settings: { permission: 'full', commandTimeoutSec: 0.005 } }));
    try {
      const outcome = await tools.invoke({ name: 'run_command', args: { command: 'uptime' } });
      expect(channels).toHaveLength(6);
      expect(outcome.hosts[6].text).toContain('名额已满');
      const oldest = /后台 (j\d+)/.exec(outcome.text)[1];
      channels[0].emit('close', 0);
      await expect(tools.invoke({ name: 'wait', args: { job_id: oldest } })).resolves.toMatchObject({ exitCode: 0 });
      const next = await tools.invoke({ name: 'run_command', args: { command: 'uptime', host: 'host-6' } });
      expect(next.background).toBeTruthy();
      expect(channels).toHaveLength(7);
    } finally {
      for (const channel of channels) channel.emit('close', 0);
    }
  });

  it('SSH 输出有界且保留尾部和丢弃计数', async () => {
    const chan = new EventEmitter();
    const client = { exec(command, callback) { callback(null, chan); } };
    const handle = spawn(client, 'fixture');
    await handle.started;
    for (let i = 0; i < 65; i += 1) chan.emit('data', Buffer.alloc(32768, 65));
    chan.emit('data', Buffer.from('tail'));
    chan.emit('close', 0);
    const result = await handle.done;
    expect(result.stdout.length).toBe(1024 * 1024);
    expect(result.stdoutDropped).toBe(65 * 32768 + 4 - result.stdout.length);
    expect(result.stdout.endsWith('tail')).toBe(true);
  });
});

describe('文件列举与传输工具', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-aitools-'));
    fs.writeFileSync(path.join(root, 'app.jar'), Buffer.alloc(1024));
    fs.mkdirSync(path.join(root, 'conf'));
    fs.writeFileSync(path.join(root, 'conf', 'app.yml'), 'port: 8080\n');
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('四个工具在单机会话里都下发，且列举/传输带 host 参数', () => {
    const names = createTools(baseCtx({
      workspace: false,
      hosts: [{ sessionId: 'ssh-h1', host: 'h1', assetName: 'web-1', target: { host: 'h1', port: 22, charset: 'UTF-8', client: {} } }],
    })).definitions.map((d) => d.function.name);
    expect(names).toContain('list_dir');
    expect(names).toContain('upload_file');
    expect(names).toContain('download_file');
    expect(names).toContain('copy_between_hosts');

    const defs = createTools(baseCtx({
      workspace: false,
      hosts: [{ sessionId: 'ssh-h1', host: 'h1', assetName: 'web-1', target: { host: 'h1', port: 22, charset: 'UTF-8', client: {} } }],
    })).definitions;
    // 单机也必须能选远端：不传 host 表示本机目录，传 host 才是资产
    for (const name of ['list_dir', 'upload_file', 'download_file']) {
      const def = defs.find((d) => d.function.name === name);
      expect(def.function.parameters.properties.host).toBeTruthy();
      expect(def.function.parameters.properties.host.description).toContain('本机');
    }
  });

  it('list_dir 不带 host 时列举用户本机目录', async () => {
    const tools = createTools(baseCtx({ workspace: false }));
    const out = await tools.invoke({ name: 'list_dir', args: { path: root } });
    expect(out.ok).not.toBe(false);
    expect(out.text).toContain('app.jar');
    expect(out.text).toContain('[目录] conf');
  });

  it('list_dir 拒绝相对路径，避免落到进程 cwd 上', async () => {
    const tools = createTools(baseCtx({ workspace: false }));
    const out = await tools.invoke({ name: 'list_dir', args: { path: 'conf' } });
    expect(out.failed).toBe(true);
    expect(out.text).toContain('绝对路径');
  });

  it('没有目标资产时传输工具如实报错，而不是假装成功', async () => {
    const tools = createTools(baseCtx({ workspace: true, hosts: [] }));
    const out = await tools.invoke({
      name: 'upload_file',
      args: { local_path: path.join(root, 'app.jar'), remote_path: '/opt/app' },
    });
    expect(out.failed).toBe(true);
    expect(out.text).toContain('没有选择任何目标资产');
  });

  it('上传目录没传 recursive 时要求先看清内容，不静默只传空壳', async () => {
    const tools = createTools(baseCtx({
      workspace: false,
      hosts: [{ sessionId: 'ssh-h1', host: 'h1', assetName: 'web-1', target: { host: 'h1', port: 22, charset: 'UTF-8', client: {} } }],
    }));
    const out = await tools.invoke({
      name: 'upload_file',
      args: { local_path: root, remote_path: '/opt/app' },
    });
    expect(out.failed).toBe(true);
    expect(out.text).toContain('list_dir');
    expect(out.text).toContain('recursive=true');
  });

  it('上传的单机通道缺失时给出可操作的说明', async () => {
    const tools = createTools(baseCtx({
      workspace: false,
      hosts: [{ sessionId: 'ssh-h1', host: 'h1', assetName: 'web-1', target: { host: 'h1', port: 22, charset: 'UTF-8' } }],
    }));
    const out = await tools.invoke({
      name: 'upload_file',
      args: { local_path: path.join(root, 'app.jar'), remote_path: '/opt/app' },
    });
    // client 不存在 → 开不了 SFTP，必须是「确认连接就绪」这类可操作提示
    expect(out.failed).toBe(true);
    expect(out.text).toContain('web-1');
    expect(out.text).toContain('SFTP');
  });
});
