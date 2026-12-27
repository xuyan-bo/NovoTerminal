/**
 * 把进行中轮次的可上屏节点累积到 conv.liveNodes，供切回会话时还原最新进展。
 * 结构对齐渲染端 onEvent 产生的节点，切回后直接渲染，不重播打字机、不误判为「处理中」。
 * 只在内存维护；落盘仍由 record 负责，回合收尾时清空。
 */
function accumulateLive(conv, p) {
  if (!Array.isArray(conv.liveNodes)) conv.liveNodes = [];
  const nodes = conv.liveNodes;
  const textOf = (s) => typeof s === 'string' ? s : '';
  if (p.type === 'think' && p.state === 'delta') {
    let n = nodes.findLast((x) => x.nk === 'think');
    if (!n) { n = { nk: 'think', text: '', running: true }; nodes.push(n); }
    n.text += textOf(p.text);
  } else if (p.type === 'delta') {
    let n = nodes.findLast((x) => x.nk === 'say');
    if (!n || n.closed) { n = { nk: 'say', text: '', closed: false }; nodes.push(n); }
    n.text += textOf(p.text);
  } else if (p.type === 'todo') {
    const say = nodes.findLast((x) => x.nk === 'say');
    if (say) say.closed = true;
  } else if (p.type === 'agent') {
    const say = nodes.findLast((x) => x.nk === 'say');
    if (say) say.closed = true;
    // 按 agentId 归并：并行派出的多个子代理各自一张卡，不能互相覆盖
    let n = p.agentId
      ? nodes.findLast((x) => x.nk === 'agent' && x.agentId === p.agentId)
      : nodes.findLast((x) => x.nk === 'agent' && x.state === 'running');
    if (!n) {
      n = {
        nk: 'agent', agentId: p.agentId || '', task: textOf(p.task), steps: 0, entries: [],
        state: 'running', summary: '', ms: null,
      };
      nodes.push(n);
    }
    if (p.task) n.task = textOf(p.task);
    if (Number.isFinite(p.steps)) n.steps = p.steps;
    // 思考/正文按增量拼进同一条，遇到下一步或换类型就另起一段
    if (p.state === 'think' || p.state === 'say') {
      const last = n.entries[n.entries.length - 1];
      if (last && last.k === p.state && !last.closed) {
        last.text = (String(last.text || '') + textOf(p.text)).slice(-8000);
      } else {
        for (const e of n.entries) {
          if (e.k === 'think' && e.running) {
            e.running = false;
            e.ms = e.startedAt ? Date.now() - e.startedAt : 0;
            e.open = false;
          }
        }
        const entry = { k: p.state, text: textOf(p.text).slice(-8000), closed: false };
        if (p.state === 'think') Object.assign(entry, { running: true, startedAt: Date.now(), ms: null, open: true });
        n.entries.push(entry);
        if (n.entries.length > 300) n.entries.shift();
      }
    } else if (p.state === 'step') {
      for (const e of n.entries) {
        if (e.k === 'think' && e.running) {
          e.running = false;
          e.ms = e.startedAt ? Date.now() - e.startedAt : 0;
          e.open = false;
        }
      }
      const last = n.entries[n.entries.length - 1];
      if (last) last.closed = true;
      n.entries.push({ k: 'step', tool: textOf(p.tool), label: textOf(p.label), out: '', failed: false, state: 'running', open: false });
      if (n.entries.length > 300) n.entries.shift();
    } else if (p.state === 'stepOut') {
      // 输出跟在同一步后面：运行中先出命令行，跑完再把结果、耗时与状态贴上去
      const last = n.entries[n.entries.length - 1];
      if (last && last.k === 'step') {
        last.out = textOf(p.out);
        last.failed = !!p.failed;
        last.elapsed = p.elapsed;
        last.exitCode = Number.isInteger(p.exitCode) ? p.exitCode : null;
        last.state = p.done === 'failed' ? 'failed' : 'done';
        // 一步跑完就收起，快照里也是这样，切回会话看到的和实时一致
        last.open = false;
      }
    } else if (p.state === 'done') {
      for (const e of n.entries) {
        if (e.k === 'think' && e.running) {
          e.running = false;
          e.ms = e.startedAt ? Date.now() - e.startedAt : 0;
          e.open = false;
        }
      }
      if (p.dropTailSay) {
        const last = n.entries[n.entries.length - 1];
        if (last && last.k === 'say') n.entries.pop();
      }
      n.state = p.canceled ? 'canceled' : p.failed ? 'failed' : 'done';
      n.summary = textOf(p.summary);
      n.ms = p.ms;
    }
  } else if (p.type === 'toolProgress') {
    const node = nodes.find((item) => item.nk === 'cmd' && item.callId === p.callId && item.state === 'running');
    if (node) node.progress = { done: p.done, total: p.total, bytes: p.bytes, totalBytes: p.totalBytes, name: p.name };
  } else if (p.type === 'tool' || p.type === 'call' || p.type === 'compress') {
    // 正文到此收口：后续正文是新的一段，别再并回旧 say
    const say = nodes.findLast((x) => x.nk === 'say');
    if (say) say.closed = true;
    if (p.type === 'tool') {
      const hostKey = p.hostKey || '';
      if (hostKey) {
        const pending = nodes.findIndex((node) => node.nk === 'cmd' && node.callId === p.callId
          && !node.hostKey && ['queued', 'running'].includes(node.state));
        if (pending >= 0) nodes.splice(pending, 1);
      }
      const node = nodes.find((item) => item.nk === 'cmd' && item.callId === p.callId && item.hostKey === hostKey);
      const next = { nk: 'cmd', callId: p.callId, hostKey, name: p.name || '', command: textOf(p.command),
        channel: p.channel || node?.channel || 'exec', state: p.state || 'done', ms: p.ms, auto: !!p.auto || !!node?.auto,
        exitCode: p.exitCode, output: textOf(p.output), hosts: p.hosts || null, rows: p.rows };
      if (node) Object.assign(node, next, { progress: next.state === 'running' ? node.progress : undefined });
      else nodes.push(next);
    }
  }
}

module.exports = { accumulateLive };
