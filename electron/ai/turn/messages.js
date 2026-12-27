const { redactToolOutput } = require('@/electron/logs/logStore');

/** 思考增量攒够这个长度才开播，避免把网关的收尾噪声显示成一次思考。 */
const MIN_REASON_CHARS = 12;
const FILE_WRITE_TOOLS = new Set(['write_file', 'edit_file']);

function aiError(code, message) {
  return Object.assign(new Error(message), { code });
}

function contextToolCall(call) {
  const args = { ...call.args };
  if (call.name === 'run_workflow') delete args.steps;
  for (const key of Object.keys(args)) {
    if (typeof args[key] === 'string' && !FILE_WRITE_TOOLS.has(call.name)) args[key] = redactToolOutput(args[key]);
  }
  return { id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(args) } };
}

function archiveToolMessages(messages) {
  const archived = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    const writes = message.tool_calls?.filter((call) => FILE_WRITE_TOOLS.has(call.function.name));
    if (!writes?.length) {
      archived.push(message);
      continue;
    }
    // 保留操作结果，避免把脱敏占位符当作曾经成功写入的参数展示给模型。
    const names = new Map(writes.map((call) => [call.id, call.function.name]));
    const toolCalls = message.tool_calls.filter((call) => !names.has(call.id));
    const text = [message.content];
    const replies = [];
    while (messages[i + 1]?.role === 'tool') {
      const reply = messages[++i];
      const name = names.get(reply.tool_call_id);
      if (name) text.push(name + ' 历史结果：' + redactToolOutput(reply.content));
      else replies.push(reply);
    }
    const content = text.filter(Boolean).join('\n');
    if (toolCalls.length) archived.push({ ...message, content: content || null, tool_calls: toolCalls }, ...replies);
    else if (content) archived.push({ role: 'assistant', content });
  }
  return archived;
}
/** 展示记录只留附件元信息，图片 data URL 与文本内容都随临时文件一起清理。 */
function attachmentMeta(att) {
  return { id: att.id, name: att.name, kind: att.kind, mime: att.mime, size: att.size, fileUrl: att.fileUrl || '', preview: att.preview || '' };
}

/**
 * 图片走多模态 part，文本按文件名标段注入；没有附件时仍保持纯字符串 content。
 * envText 是本轮易变环境块（屏幕快照等）：挂在用户消息末尾而不是 system，
 * system 前缀因此可以跨轮保持字节一致，长会话才能持续命中供应商的前缀缓存。
 */
function userContent(text, attachments, supportImages, envText) {
  const env = typeof envText === 'string' ? envText.trim() : '';
  if (!attachments.length) {
    if (!env) return text;
    return (text ? text + '\n\n' : '') + env;
  }
  const parts = [];
  if (text) parts.push({ type: 'text', text });
  for (const a of attachments) {
    // 面板已按模型门控上传；这里兜住「传图后才切到不支持图片的模型」这种队列竞态
    if (a.kind === 'image' && supportImages === false) continue;
    if (a.kind === 'image') parts.push({ type: 'image_url', image_url: { url: a.data } });
    else parts.push({ type: 'text', text: '--- attachment: ' + a.name + ' ---\n' + a.data });
  }
  if (env) parts.push({ type: 'text', text: env });
  return parts;
}

module.exports = { FILE_WRITE_TOOLS, aiError, MIN_REASON_CHARS, contextToolCall, archiveToolMessages, attachmentMeta, userContent };
