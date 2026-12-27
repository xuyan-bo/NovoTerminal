const { redactToolOutput } = require('@/electron/logs/logStore');

/** 记录消息转 Markdown 段落；命令与输出收进代码围栏，保持可读可粘贴。 */
function exportMarkdown(rec, en) {
  const L = (zh, en2) => (en ? en2 : zh);
  const fmt = (ts) => {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const stateText = {
    done: L('完成', 'done'), denied: L('被拒绝', 'denied'), failed: L('失败', 'failed'),
    background: L('已转后台', 'in background'), unknown: L('结果未知', 'outcome unknown'),
    stopped: L('已停止', 'stopped'), canceled: L('已取消', 'canceled'), ended: L('未执行', 'not run'),
    allow: L('允许', 'allowed'), deny: L('拒绝', 'denied'),
  };
  const lines = [
    '# ' + (rec.title || L('未命名会话', 'Untitled session')),
    '',
    L('- 资产：', '- Asset: ') + (rec.assetName || rec.host || '-') + ' · `' + (rec.host || '-') + (rec.port ? ':' + rec.port : '') + ' · ' + String(rec.protocol || '').toUpperCase() + '`',
    L('- 创建：', '- Created: ') + fmt(rec.createdAt) + L('　更新：', ' · Updated: ') + fmt(rec.updatedAt),
    '',
    '---',
    '',
  ];
  const fence = (text) => '```\n' + redactToolOutput(text).replace(/```/g, '``\u200b`') + '\n```';
  for (const m of rec.messages || []) {
    if (m.role === 'user') {
      lines.push('## ' + (m.steer ? L('💬 插话', '💬 Steer') : L('🧑 提问', '🧑 User')));
      lines.push('');
      lines.push(m.text || '');
      const atts = (m.attachments || []).map((a) => a.name).filter(Boolean);
      if (atts.length) lines.push('', L('> 附件：', '> Attachments: ') + atts.join('、'));
      lines.push('');
    } else if (m.role === 'think') {
      lines.push('> 💭 ' + L('思考', 'Thinking'), '', '> ' + String(m.text || '').replace(/\n/g, '\n> '), '');
    } else if (m.role === 'ai') {
      lines.push('## ' + L('🤖 回答', '🤖 Assistant'), '', m.text || '', '');
    } else if (m.role === 'step') {
      lines.push('### ⚙️ ' + (m.name || 'run_command') + (m.hosts && m.hosts.length
        ? ' → ' + m.hosts.map((h) => h.assetName || h.host).join('、') : ''));
      lines.push('');
      if (m.command) lines.push(fence('$ ' + m.command), '');
      const bits = [stateText[m.state] || m.state];
      if (Number.isInteger(m.exitCode)) bits.push('exit=' + m.exitCode);
      if (Number.isFinite(m.ms)) bits.push(Math.round(m.ms) + 'ms');
      lines.push('**' + bits.join(' · ') + '**', '');
      if (m.output) lines.push(fence(m.output), '');
    } else if (m.role === 'approval') {
      lines.push('### ✅ ' + L('审批', 'Approval') + '：' + (m.name || 'run_command')
        + ' — ' + (stateText[m.decision] || m.decision), '');
      if (m.command) lines.push(fence('$ ' + m.command), '');
    } else if (m.role === 'choice') {
      lines.push('### ❓ ' + L('反问', 'Question'), '', m.question || '', '');
      for (const o of m.options || []) lines.push('- ' + (o === m.choice ? '**' + o + '** ✓' : o));
      lines.push('');
    } else if (m.role === 'compress') {
      lines.push('> 🗜️ ' + L(`上下文压缩：${m.moved || 0} 条消息（${m.from || 0} → ${m.to || 0}）`, `Context compressed: ${m.moved || 0} messages (${m.from || 0} → ${m.to || 0})`), '');
    } else if (m.role === 'todo') {
      const todos = Array.isArray(m.todos) ? m.todos : [];
      lines.push('### 📋 ' + L('任务计划', 'Plan'), '');
      for (const t of todos) {
        lines.push('- [' + (t.status === 'completed' ? 'x' : ' ') + '] ' + String(t.content || ''));
      }
      lines.push('');
    } else if (m.role === 'agent') {
      const state = m.state === 'canceled' || m.state === 'failed' ? m.state : 'done';
      lines.push('### 🤖 ' + L('子代理', 'Subagent') + ' · ' + (stateText[state] || state)
        + (m.task ? '：' + String(m.task) : ''), '');
      for (const e of Array.isArray(m.entries) ? m.entries : []) {
        if (e.k === 'think') lines.push('> 💭 ' + String(e.text || '').replace(/\n/g, '\n> '), '');
        else if (e.k === 'say') lines.push(String(e.text || ''), '');
        else if (e.k === 'step') {
          lines.push('**⚙️ ' + (e.label || e.tool || 'tool') + '**'
            + (Number.isFinite(e.elapsed) ? ' · ' + Math.round(e.elapsed) + 'ms' : '')
            + (e.failed || e.state === 'failed' ? ' · ' + L('失败', 'failed') : ''), '');
          if (e.out) lines.push(fence(e.out), '');
        }
      }
      if (m.summary) lines.push('**' + L('结论', 'Conclusion') + '：**', '', String(m.summary), '');
    } else if (m.role === 'turn') {
      const bits = [];
      if (Number.isFinite(m.ms)) bits.push(Math.round(m.ms) + 'ms');
      if (m.promptTokens) bits.push('in ' + m.promptTokens + ' tok');
      if (m.completionTokens) bits.push('out ' + m.completionTokens + ' tok');
      if (m.model) bits.push(m.model);
      if (bits.length) lines.push('---', '', '*' + bits.join(' · ') + '*', '');
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

module.exports = { exportMarkdown };
