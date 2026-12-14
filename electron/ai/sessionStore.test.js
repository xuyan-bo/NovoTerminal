import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { AiSessionStore } = require('./sessionStore');

/** 真实落盘往返：走 write/read 而不是直接调 normalizeMessage，确保写盘那一层也不会把卡片洗掉。 */
describe('会话记录落盘往返（重启后卡片还在）', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-sessions-test-'));
  });

  afterEach(() => {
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
    expect(back.task).toHaveLength(8000);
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
});
