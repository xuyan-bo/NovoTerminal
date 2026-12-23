import { reactive } from 'vue';

let seq = 0;
export const nextKey = () => 'i' + (seq += 1);
export const nextUserId = () => 'u' + Date.now().toString(36) + '-' + (seq += 1);

export const pad2 = (n) => (n < 10 ? '0' + n : String(n));
export const clip = (text, n) => (text.length > n ? text.slice(0, n) + '…' : text);
export const fmtS = (ms) => (Math.max(0, ms) / 1000).toFixed(1) + 's';
export const fmtK = (n) => (n >= 1000 ? Math.round(n / 100) / 10 + 'k' : String(n || 0));
/** 传输进度的体量显示：和 SFTP 面板同一套千进制口径，用户看到的大小才对得上。 */
export const fmtBytes = (n) => {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  if (v < 1048576) return (v / 1024).toFixed(1) + ' KB';
  if (v < 1073741824) return (v / 1048576).toFixed(1) + ' MB';
  return (v / 1073741824).toFixed(2) + ' GB';
};

/** 回退事件按 id 找目标行：插话也是用户消息，和普通提问一起参与匹配。 */
export const isUserRow = (row) => row.kind === 'user' || row.kind === 'steer';
/** 圆环水位的空值：形状与主进程 context 事件一致，五处清零共用一份，避免漏掉某个字段。 */
export const EMPTY_CTX = Object.freeze({ window: 0, used: 0, pct: 0, parts: null, reserve: 0 });

/** startTurn 会把回合返回给调用方继续写字段，必须是响应式代理，否则异步写入不触发重渲染。 */
export function newTurn(turnId) {
  return reactive({
    key: nextKey(), kind: 'turn', turnId, nodes: [], blk: {},
    running: true, ms: null, usage: null, label: '', live: '', liveStart: 0, truncated: false, clipped: false,
  });
}

/**
 * 按时间顺序把节点切成过程段：连续的思考/命令/审批聚成一段可折叠块，正文与压缩提示把它打断。
 * 分段只是视图派生，节点始终留在 turn.nodes 里按原序排列，落盘格式不受影响。
 */
export function splitSegments(turn) {
  const segs = [];
  for (const n of turn.nodes) {
    // 压缩提示、计划卡与子代理卡和正文一样是「用户要直接看到」的信息，不收进折叠块
    if (n.nk === 'zip') { segs.push({ k: n.key, t: 'zip', node: n }); continue; }
    if (n.nk === 'todo') { segs.push({ k: n.key, t: 'todo', node: n }); continue; }
    if (n.nk === 'agent') { segs.push({ k: n.key, t: 'agent', node: n }); continue; }
    if (n.nk === 'say') {
      if (!n.typing && !String(n.text || '').trim()) continue;
      segs.push({ k: n.key, t: 'say', node: n });
      continue;
    }
    const last = segs[segs.length - 1];
    if (last && last.t === 'steps') last.nodes.push(n);
    else segs.push({ k: n.key, t: 'steps', nodes: [n] });
  }
  for (const s of segs) s.tail = false;
  if (segs.length) segs[segs.length - 1].tail = true;
  return segs;
}

/** 命令失败/非零退出/被拒、用户点了拒绝，才算这一段的失败；整轮被停止不算失败。 */
export const isBadStep = (n) => (n.nk === 'cmd' && (n.state === 'denied' || n.state === 'failed'
  || (n.exitCode != null && n.exitCode !== 0)))
  || (n.nk === 'ask' && n.decided === 'deny');

/** 回合收尾：正文已经留在时间线上，只需收掉进行中的状态；整轮没有任何可见内容就删掉这一行。 */
export function closeTurn(turn) {
  turn.running = false;
  turn.live = '';
  // 判空看分段而不是节点数：取消得早会留下只有空白的 say，那种回合照样不该留在面板上
  return !splitSegments(turn).length;
}

/** 落盘记录 → 面板行：与实时事件走同一套节点序列，回放出的分段和实时排版一致。 */
export function rowsFromRecord(record) {
  const rows = [];
  let turn = null;
  let lastSegment = null;
  const useTurn = () => {
    if (!turn) {
      turn = { ...newTurn(''), running: false };
      lastSegment = turn;
      rows.push(turn);
    }
    return turn;
  };
  for (const e of record || []) {
    if (e.role === 'user') {
      turn = null;
      if (!e.steer) lastSegment = null;
      rows.push(e.steer
        ? { key: nextKey(), kind: 'steer', id: e.id || '', text: e.text, state: 'injected', attachments: e.attachments || [] }
        : {
          key: nextKey(), kind: 'user', text: e.text, attachments: e.attachments || [],
          id: e.id || '', at: Number(e.at) || 0,
        });
    } else if (e.role === 'turn') {
      // 插话后可能没有新的输出段，整轮统计仍要落到最后一段上。
      if (lastSegment) {
        lastSegment.ms = e.ms;
        lastSegment.truncated = !!e.truncated;
        lastSegment.clipped = !!e.clipped;
        lastSegment.usage = e.promptTokens || e.completionTokens
          ? { promptTokens: e.promptTokens || 0, completionTokens: e.completionTokens || 0 }
          : null;
      }
      turn = null;
      lastSegment = null;
    } else if (e.role === 'think') {
      useTurn().nodes.push({ key: nextKey(), nk: 'think', text: e.text, ms: e.ms, running: false, startedAt: 0, open: false });
    } else if (e.role === 'ai') {
      useTurn().nodes.push({ key: nextKey(), nk: 'say', text: e.text, typing: false });
    } else if (e.role === 'step') {
      useTurn().nodes.push({
        key: nextKey(), nk: 'cmd', callId: '', name: e.name, command: e.command || '', channel: e.channel || 'exec',
        state: e.state || 'done', auto: !!e.auto, output: e.output || '',
        exitCode: e.exitCode == null ? null : e.exitCode, ms: e.ms, hosts: e.hosts || null, rows: e.rows || null, open: false,
      });
    } else if (e.role === 'approval') {
      useTurn().nodes.push({
        key: nextKey(), nk: 'ask', requestId: '', name: e.name, command: e.command || '', reason: e.reason || '',
        readOnly: !!e.readOnly, decided: e.decision || 'deny', askedAt: 0, hosts: e.hosts || null, open: false,
      });
    } else if (e.role === 'choice') {
      useTurn().nodes.push({
        key: nextKey(), nk: 'choice', requestId: '', question: e.question, options: e.options || [],
        picked: e.choice || '', state: e.state === 'skipped' ? 'skipped' : 'picked', askedAt: 0, open: false,
      });
    } else if (e.role === 'todo') {
      // 同一条提问里的多次计划更新只留一张卡：后面来的覆盖前面的，回放不会出现两排计划
      const row = useTurn();
      const hit = row.nodes.filter((n) => n.nk === 'todo').pop();
      if (hit) hit.todos = e.todos || [];
      else row.nodes.push({ key: nextKey(), nk: 'todo', todos: e.todos || [] });
    } else if (e.role === 'agent') {
      // 子代理是会话的一部分：回放时保留入口行与它当时的过程流，点开仍能看
      useTurn().nodes.push({
        key: nextKey(), nk: 'agent', agentId: e.agentId || '', task: e.task || '', steps: e.steps || 0,
        entries: Array.isArray(e.entries) ? e.entries : [],
        state: e.state === 'running' ? 'running' : (e.state || 'done'),
        summary: e.summary || '', startedAt: 0, ms: e.ms || null,
      });
    } else if (e.role === 'compress') {
      useTurn().nodes.push({ key: nextKey(), nk: 'zip', moved: e.moved, from: e.from, to: e.to });
    }
  }
  return rows;
}
