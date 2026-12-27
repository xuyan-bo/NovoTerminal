import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { AiSessionStore } = require('@/electron/ai/sessions/sessionStore');

/** 真实落盘往返：走 write/read 而不是直接调 normalizeMessage，确保写盘那一层也不会把卡片洗掉。 */
describe('会话记录落盘往返（重启后卡片还在）', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-sessions-test-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const store = () => new AiSessionStore({
    store: { dataDir: () => dir },
    log: null,
  });

  const write = (messages, s = store()) => s.write({
    id: 'ais-test', assetId: 'a-1', assetName: 'web-1', protocol: 'ssh', host: '10.0.0.1', port: 22,
    title: '子代理回归', messages,
  });

  it.each(['constructor', '__proto__', 'toString'])('用量统计把模型 %s 当作普通键，不污染原型', async (model) => {
    const s = store();
    const prototype = Object.getOwnPropertyDescriptors(Object.prototype);
    const ctor = Object.getOwnPropertyDescriptors(Object);
    try {
      write([{ role: 'user', text: 'fixture', at: Date.now() },
        { role: 'turn', model, promptTokens: 12, completionTokens: 3 }], s);
      const usage = await s.usageStats();
      expect(usage.models).toMatchObject([{ model, promptTokens: 12, completionTokens: 3 }]);
      expect(Object.hasOwn(usage.days[0].models, model)).toBe(true);
      expect(usage.days[0].models[model]).toEqual({ tin: 12, tout: 3 });
      const transported = structuredClone(usage);
      expect(Object.hasOwn(transported.days[0].models, model)).toBe(true);
      expect(transported.days[0].models[model]).toEqual({ tin: 12, tout: 3 });
      expect(Object.getOwnPropertyDescriptors(Object.prototype)).toEqual(prototype);
      expect(Object.getOwnPropertyDescriptors(Object)).toEqual(ctor);
    } finally {
      for (const key of ['tin', 'tout']) {
        if (!Object.hasOwn(prototype, key)) delete Object.prototype[key];
        if (!Object.hasOwn(ctor, key)) delete Object[key];
        delete Object.prototype.toString[key];
      }
    }
  });

  it('删除会话后立即释放用量缓存，统计不再保留该会话', async () => {
    const s = store();
    write([{ role: 'user', text: 'fixture', at: Date.now() }, { role: 'turn', model: 'fixture', promptTokens: 10 }], s);
    await s.usageStats();
    const file = s.fileOf('a-1', 'ssh', 'ais-test');
    expect(s.usageCache.has(file)).toBe(true);
    s.remove('a-1', 'ssh', 'ais-test');
    expect(s.usageCache.has(file)).toBe(false);
    expect((await s.usageStats()).sessions).toBe(0);
  });

  it('用量统计复用未变化的记录摘要，覆盖保存后更新', async () => {
    const s = store();
    const file = s.fileOf('a-1', 'ssh', 'ais-test');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const statSync = fs.statSync;
    const stat = fs.promises.stat;
    vi.spyOn(fs, 'statSync').mockImplementation((target, options) => {
      const result = statSync(target, options);
      if (target === file && !options?.bigint) Object.assign(result, { mtimeMs: 1, ctimeMs: 1 });
      return result;
    });
    vi.spyOn(fs.promises, 'stat').mockImplementation(async (target, options) => {
      const result = await stat(target, options);
      if (target === file && !options?.bigint) Object.assign(result, { mtimeMs: 1, ctimeMs: 1 });
      return result;
    });
    const messages = (promptTokens) => [
      { role: 'user', text: 'fixture', at: Date.now() },
      { role: 'turn', ms: 100, model: 'fixture-model', promptTokens, completionTokens: 7 },
    ];
    write(messages(10), s);
    const read = vi.spyOn(s, '_readFileAsync');
    await expect(s.usageStats()).resolves.toMatchObject({ models: [{ promptTokens: 10 }] });
    expect(read).toHaveBeenCalledOnce();
    await expect(s.usageStats()).resolves.toMatchObject({ models: [{ promptTokens: 10 }] });
    expect(read).toHaveBeenCalledOnce();
    write(messages(25), s);
    await expect(s.usageStats()).resolves.toMatchObject({ models: [{ promptTokens: 25 }] });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('损坏的 Pi 分支不影响读取聊天记录', () => {
    const s = store();
    write([{ role: 'user', text: 'recover this history' }], s);
    const file = s.fileOf('a-1', 'ssh', 'ais-test');
    const damaged = JSON.parse(fs.readFileSync(file, 'utf8'));
    damaged.context = { window: 64000, used: 200, pi: [
      { type: 'session', id: 'fixture', version: 3 },
      { type: 'message', id: 'u1', parentId: 'missing', message: { role: 'user', content: 'broken context' } },
    ] };
    fs.writeFileSync(file, JSON.stringify(damaged));
    expect(s.read('a-1', 'ssh', 'ais-test')).toMatchObject({
      context: null, messages: [{ role: 'user', text: 'recover this history' }],
    });
  });

  it('结构化证据、流程检查点与后台任务一起恢复，且证据会脱敏', () => {
    const row = { label: 'contains /etc/app.conf', target: 'web-1', state: 'failed', detail: 'masterauth fixture-secret' };
    const step = { role: 'step', channel: 'ops', name: 'verify', rows: [row], state: 'failed' };
    const workflow = { id: 'wf-00000000-0000-4000-a000-000000000000', digest: 'a'.repeat(64), next: 0, state: 'review', rows: [row] };
    const job = { id: 'j123', target: 'web-1', started: 100, exitCode: null };
    store().write({ id: 'ais-test', assetId: 'a-1', protocol: 'ssh', title: 'Ops',
      messages: [step], workflows: [workflow], jobs: [job] });
    const loaded = store().read('a-1', 'ssh', 'ais-test');
    expect(loaded.messages[0].rows[0]).toMatchObject({ target: 'web-1', state: 'failed', detail: 'masterauth [redacted]' });
    expect(loaded.workflows[0]).toMatchObject({ id: workflow.id, state: 'review', rows: [expect.objectContaining({ detail: 'masterauth [redacted]' })] });
    expect(loaded.jobs[0]).toMatchObject({ ...job, finished: null });
  });

  it('手动停止的回合不产生失败标记，真实失败仍保留错误码', async () => {
    const s = store();
    const base = { id: 'ais-test', assetId: 'a-1', assetName: 'web-1', protocol: 'ssh', host: '10.0.0.1', port: 22, title: '停止回归' };
    s.write({ ...base, messages: [{ role: 'user', text: '跑个长命令' }, { role: 'turn', ms: 100, error: 'AI_CANCELED' }] });
    let rows = await s.list('a-1', 'ssh');
    expect(rows.find((r) => r.id === 'ais-test').lastError).toBe('');

    s.write({ ...base, messages: [{ role: 'user', text: '再试一次' }, { role: 'turn', ms: 100, error: 'AI_REQUEST' }] });
    rows = await s.list('a-1', 'ssh');
    expect(rows.find((r) => r.id === 'ais-test').lastError).toBe('AI_REQUEST');
  });

  it('子代理卡整条往返保留：任务、步骤、过程流、结论与耗时', () => {
    const agent = {
      role: 'agent', agentId: 'ag-12345678', task: '查清磁盘占用', steps: 2,
      entries: [
        { k: 'think', text: '先看大盘', running: false, ms: 30, open: false },
        { k: 'say', text: '初步范围是 /var' },
        { k: 'step', tool: 'run_command', label: 'df -h', out: '/dev/sda1 90%', failed: false, elapsed: 120, exitCode: 0, state: 'done', open: false },
      ],
      state: 'done', summary: '/var 占了九成', ms: 900,
    };
    write([
      { role: 'user', text: '磁盘满了？' },
      agent,
      { role: 'ai', text: '/var 需要清理。' },
    ]);

    const rec = store().read('a-1', 'ssh', 'ais-test');
    const back = rec.messages.find((m) => m.role === 'agent');
    expect(back).toBeDefined();
    expect(back).toMatchObject({
      agentId: 'ag-12345678', task: '查清磁盘占用', steps: 2, state: 'done',
      summary: '/var 占了九成', ms: 900,
    });
    expect(back.entries).toHaveLength(3);
    expect(back.entries[0]).toMatchObject({ k: 'think', text: '先看大盘', ms: 30, running: false });
    expect(back.entries[2]).toMatchObject({ k: 'step', tool: 'run_command', out: '/dev/sda1 90%', elapsed: 120, exitCode: 0 });
  });

  it('并行子代理各自独立落盘，按 agentId 区分不被覆盖', () => {
    const mk = (id, task) => ({ role: 'agent', agentId: id, task, steps: 0, entries: [], state: 'done', summary: task, ms: 10 });
    write([mk('ag-aaaaaaaa', '查 A 机'), mk('ag-bbbbbbbb', '查 B 机'), { role: 'ai', text: '都看过了' }]);
    const agents = store().read('a-1', 'ssh', 'ais-test').messages.filter((m) => m.role === 'agent');
    expect(agents.map((a) => a.agentId)).toEqual(['ag-aaaaaaaa', 'ag-bbbbbbbb']);
  });

  it('脏字段按白名单清洗：未知过程条目丢掉、状态非法回退、条目数封顶', () => {
    const entries = Array.from({ length: 320 }, (_, i) => ({ k: 'say', text: '第' + i + '段' }));
    entries.push({ k: 'unknown', text: '不该出现' });
    entries.push({ k: 'step', tool: 'run_command', state: 'bogus', out: 'x'.repeat(9000) });
    write([{
      role: 'agent', agentId: 'ag-dirty', task: 'x'.repeat(9000), steps: -3, entries,
      state: 'bogus', summary: 'ok', ms: NaN,
    }]);
    const back = store().read('a-1', 'ssh', 'ais-test').messages.find((m) => m.role === 'agent');
    expect(back.state).toBe('done');
    expect(back.steps).toBe(0);
    expect(back.ms).toBeNull();
    expect(back.task).toHaveLength(9000);
    expect(back.entries).toHaveLength(300);
    expect(back.entries.some((e) => e.k === 'unknown')).toBe(false);
    const step = back.entries.find((e) => e.k === 'step');
    expect(step.state).toBe('done');
    expect(step.out.length).toBeLessThanOrEqual(4000);
  });

  it('其它卡片类型仍照常往返（计划卡、命令卡）', () => {
    write([
      { role: 'todo', todos: [{ content: '查占用', status: 'completed' }, { content: '清理', status: 'pending' }] },
      { role: 'step', name: 'run_command', command: 'du -sh /var', state: 'done', exitCode: 0, output: '9G /var' },
      { role: 'ai', text: '完成' },
    ]);
    const msgs = store().read('a-1', 'ssh', 'ais-test').messages;
    expect(msgs.find((m) => m.role === 'todo').todos).toHaveLength(2);
    expect(msgs.find((m) => m.role === 'step').command).toBe('du -sh /var');
  });

  it('会话级审批级别与模型选择随记录落盘，局部更新不互相覆盖', () => {
    const s = store();
    s.write({
      id: 'ais-test', assetId: 'a-1', assetName: 'web-1', protocol: 'ssh', host: '10.0.0.1', port: 22,
      title: '偏好落盘', messages: [{ role: 'user', text: '你好' }],
      permission: 'full', modelRef: { serviceId: 'svc-a', modelId: 'm-1' },
    });
    expect(s.read('a-1', 'ssh', 'ais-test')).toMatchObject({
      permission: 'full', modelRef: { serviceId: 'svc-a', modelId: 'm-1' },
    });

    // 只改模型：审批级别保留
    s.setOverrides('a-1', 'ssh', 'ais-test', { modelRef: { serviceId: 'svc-b', modelId: 'm-2' } });
    expect(s.read('a-1', 'ssh', 'ais-test')).toMatchObject({
      permission: 'full', modelRef: { serviceId: 'svc-b', modelId: 'm-2' },
    });

    // 只改审批级别：模型保留
    s.setOverrides('a-1', 'ssh', 'ais-test', { permission: 'ask' });
    expect(s.read('a-1', 'ssh', 'ais-test')).toMatchObject({
      permission: 'ask', modelRef: { serviceId: 'svc-b', modelId: 'm-2' },
    });

    // 改名 / 置顶只动自己的字段，不把覆盖洗掉
    s.rename('a-1', 'ssh', 'ais-test', '新名字');
    s.pin('a-1', 'ssh', 'ais-test', true);
    expect(s.read('a-1', 'ssh', 'ais-test')).toMatchObject({
      title: '新名字', pinned: true, permission: 'ask', modelRef: { serviceId: 'svc-b', modelId: 'm-2' },
    });

    // 归档只携带审批级别时，沿用磁盘上的模型
    s.write({
      id: 'ais-test', assetId: 'a-1', assetName: 'web-1', protocol: 'ssh', host: '10.0.0.1', port: 22,
      title: '新名字', messages: [{ role: 'user', text: '你好' }, { role: 'ai', text: '在的' }], permission: 'auto',
    });
    expect(s.read('a-1', 'ssh', 'ais-test')).toMatchObject({
      pinned: true, permission: 'auto', modelRef: { serviceId: 'svc-b', modelId: 'm-2' },
    });

    // 脏值按白名单丢弃
    s.setOverrides('a-1', 'ssh', 'ais-test', { permission: 'bogus', modelRef: { serviceId: '', modelId: 'x' } });
    const clean = s.read('a-1', 'ssh', 'ais-test');
    expect(clean.permission).toBeUndefined();
    expect(clean.modelRef).toBeUndefined();
  });
});
