import { describe, it, expect } from 'vitest';
import { reactive } from 'vue';
import {
  pad2, clip, fmtS, fmtK, isUserRow, EMPTY_CTX,
  updateAgent, updatePlan, nodesFromLive,
  newTurn, splitSegments, isBadStep, closeTurn, rowsFromRecord,
} from '@/src/lib/ai/aiSession';

const node = (nk, extra = {}) => ({ key: 'k' + Math.random(), nk, ...extra });

describe('格式化与判定纯函数', () => {
  it('pad2 补零', () => {
    expect(pad2(3)).toBe('03');
    expect(pad2(12)).toBe('12');
  });

  it('clip 超长截断', () => {
    expect(clip('abcdef', 3)).toBe('abc…');
    expect(clip('abc', 3)).toBe('abc');
  });

  it('fmtS 与 fmtK 处理边界值', () => {
    expect(fmtS(1500)).toBe('1.5s');
    expect(fmtS(-100)).toBe('0.0s');
    expect(fmtK(999)).toBe('999');
    expect(fmtK(1500)).toBe('1.5k');
    expect(fmtK(0)).toBe('0');
  });

  it('插话与普通提问都算用户行', () => {
    expect(isUserRow({ kind: 'user' })).toBe(true);
    expect(isUserRow({ kind: 'steer' })).toBe(true);
    expect(isUserRow({ kind: 'turn' })).toBe(false);
  });

  it('EMPTY_CTX 冻结且字段齐全', () => {
    expect(Object.isFrozen(EMPTY_CTX)).toBe(true);
    expect(EMPTY_CTX).toMatchObject({ window: 0, used: 0, pct: 0, reserve: 0 });
  });
});

describe('回合分段', () => {
  it('连续思考与命令聚成一段，正文打断，末段标记 tail', () => {
    const turn = { nodes: [
      node('think', { text: '想一想' }),
      node('cmd', { name: 'ls' }),
      node('say', { text: '回答', typing: false }),
      node('cmd', { name: 'cat' }),
    ] };
    const segs = splitSegments(turn);
    expect(segs.map((s) => s.t)).toEqual(['steps', 'say', 'steps']);
    expect(segs[0].nodes).toHaveLength(2);
    expect(segs.map((s) => s.tail)).toEqual([false, false, true]);
  });

  it('空白 say 与压缩提示按规则处理', () => {
    const turn = { nodes: [
      node('say', { text: '  ', typing: false }),
      node('zip', {}),
      node('cmd', { name: 'pwd' }),
    ] };
    const segs = splitSegments(turn);
    expect(segs[0].t).toBe('zip');
    expect(segs[1].t).toBe('steps');
  });

  it('只有空白内容的回合判定为空', () => {
    const turn = newTurn('t1');
    turn.nodes.push(node('say', { text: '', typing: false }));
    expect(closeTurn(turn)).toBe(true);
    expect(turn.running).toBe(false);
    expect(turn.live).toBe('');

    const real = newTurn('t2');
    real.nodes.push(node('say', { text: '有内容', typing: false }));
    expect(closeTurn(real)).toBe(false);
  });
});

describe('失败步骤判定', () => {
  it('拒绝/失败/非零退出/用户点拒才算失败', () => {
    expect(isBadStep(node('cmd', { state: 'denied' }))).toBe(true);
    expect(isBadStep(node('cmd', { state: 'failed' }))).toBe(true);
    expect(isBadStep(node('cmd', { exitCode: 1 }))).toBe(true);
    expect(isBadStep(node('cmd', { state: 'done', exitCode: 0 }))).toBe(false);
    expect(isBadStep(node('ask', { decided: 'deny' }))).toBe(true);
    expect(isBadStep(node('ask', { decided: 'allow' }))).toBe(false);
  });
});

describe('落盘记录回放', () => {
  it('插话后请求失败且无新输出时，上一处理段仍显示整轮耗时和用量', () => {
    const history = rowsFromRecord([
      { role: 'user', text: '巡检' },
      { role: 'ai', text: '已找到主机' },
      { role: 'user', steer: true, text: '增加磁盘检查' },
      { role: 'turn', ms: 2200, promptTokens: 31, completionTokens: 5, error: 'NETWORK' },
      { role: 'user', steer: true, text: '另一轮插话' },
      { role: 'turn', ms: 100, promptTokens: 1, error: 'NETWORK' },
    ]);
    expect(history.map(({ kind }) => kind)).toEqual(['user', 'turn', 'steer', 'steer']);
    expect(history[1]).toMatchObject({ ms: 2200, usage: { promptTokens: 31, completionTokens: 5 } });
  });

  it('把记录还原为行序列并保留对话结构', () => {
    const rows = rowsFromRecord([
      { role: 'user', text: '查下磁盘', at: 1000 },
      { role: 'think', text: '先看看 df', ms: 120 },
      { role: 'step', name: 'run_command', command: 'df -h', state: 'done', exitCode: 0 },
      { role: 'ai', text: '磁盘充足' },
      { role: 'turn', ms: 900, promptTokens: 10, completionTokens: 5 },
      { role: 'user', text: '插一句', steer: true },
    ]);
    expect(rows).toHaveLength(3);
    expect(rows[0].kind).toBe('user');
    expect(rows[1].kind).toBe('turn');
    expect(rows[1].running).toBe(false);
    expect(rows[1].usage).toEqual({ promptTokens: 10, completionTokens: 5 });
    expect(rows[1].nodes.map((n) => n.nk)).toEqual(['think', 'cmd', 'say']);
    expect(rows[1].nodes[1].command).toBe('df -h');
    expect(rows[2].kind).toBe('steer');
    expect(rows[2].state).toBe('injected');
  });

  it('计划记录还原成独立的计划段，不折进过程块', () => {
    const rows = rowsFromRecord([
      { role: 'user', text: '升级并巡检', at: 1000 },
      { role: 'todo', todos: [{ content: '升级 nginx', status: 'completed' }, { content: '巡检', status: 'pending' }] },
      { role: 'ai', text: '开始' },
      { role: 'turn', ms: 100, promptTokens: 1, completionTokens: 1 },
    ]);
    const turn = rows.find((r) => r.kind === 'turn');
    expect(turn.nodes.map((n) => n.nk)).toEqual(['todo', 'say']);
    const segs = splitSegments(turn);
    expect(segs.map((s) => s.t)).toEqual(['todo', 'say']);
    expect(segs[0].node.todos).toHaveLength(2);
  });

  it('空记录返回空行', () => {
    expect(rowsFromRecord([])).toEqual([]);
    expect(rowsFromRecord(null)).toEqual([]);
  });

  it('巡检过程重开对话后仍保留结构化结果', () => {
    const rows = [{ label: 'exists /etc/app.conf', target: 'web-1', state: 'unknown', detail: '目标不可用' }];
    const history = rowsFromRecord([
      { role: 'user', text: '检查资产' },
      { role: 'step', name: 'run_checks', channel: 'ops', state: 'unknown', rows },
    ]);
    expect(history.find((item) => item.kind === 'turn').nodes[0]).toMatchObject({ nk: 'cmd', rows, state: 'unknown' });
  });
});

it('keeps live agent entries reactive and isolates simultaneous agents', () => {
  const turn = reactive(newTurn('turn'));
  const send = (agentId, state, extra) => updateAgent(turn, { agentId, state, ...extra });
  const first = send('a', 'say').typing;
  send('b', 'think');
  expect(send('a', 'say').typing).toBe(first);
  first.text = 'done';
  expect(turn.nodes[0].entries[0].text).toBe('done');
  expect(send('a', 'done', { dropTailSay: true }).discarded).toBe(first);
  expect(turn.nodes[0].entries).toHaveLength(0);
  expect(turn.nodes[1].entries[0].running).toBe(true);
});

it('resumes only unclosed text and updates one plan per question across turns', () => {
  const a = newTurn('a');
  a.nodes = nodesFromLive([{ nk: 'say', text: 'a', closed: true }, { nk: 'say', text: 'b' }, { nk: 'todo' }]);
  expect(a.nodes.slice(0, 2).map((n) => n.typing)).toEqual([false, true]);
  const b = newTurn('b');
  const plan = [{ status: 'completed' }];
  updatePlan([a, b], b, plan);
  expect(a.nodes.at(-1).todos).toEqual(plan);
  expect(b.nodes).toHaveLength(0);
  updatePlan([a, { kind: 'user' }, b], b, []);
  expect(b.nodes[0].nk).toBe('todo');
  expect(a.nodes.at(-1).todos).toEqual(plan);
});
