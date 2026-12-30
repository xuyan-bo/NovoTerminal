import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { compileFunction } from 'node:vm';

const require = createRequire(import.meta.url);

const mockToolDefinitions = (...names) => names.map((name) => ({
  type: 'function',
  function: { name, description: name, parameters: { type: 'object', additionalProperties: true } },
}));
const { accumulateLive } = require('@/electron/ai/sessions/aiLiveState');
const { AiManager } = require('@/electron/ai/aiManager');
const { AiSessionStore } = require('@/electron/ai/sessions/sessionStore');
const { stageImages, stagePaths, stageTexts } = require('@/electron/ai/sessions/aiAttachments');
const { AiContext, compactionSettings } = require('@/electron/ai/turn/aiContext');
const { normalize } = require('@/electron/ai/aiSettings');

it.each([['large.txt', 2], ['large.png', 5]])('附件 %s 超过大小上限时不读取文件内容', (name, maxMb) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-attach-limit-'));
  const source = path.join(dir, name);
  const fd = fs.openSync(source, 'w');
  fs.ftruncateSync(fd, maxMb * 1024 * 1024 + 1);
  fs.closeSync(fd);
  const read = vi.spyOn(fs, 'readFileSync');
  const readChunk = vi.spyOn(fs, 'readSync');
  try {
    expect(stagePaths([source], dir)).toEqual({ files: [], failed: [{ name, code: 'AI_ATTACH_TOO_LARGE' }] });
    expect(read).not.toHaveBeenCalled();
    expect(readChunk).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
    readChunk.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('附件在大小检查后增长时，读取仍受上限约束且释放句柄', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-attach-growth-'));
  const source = path.join(dir, 'growing.txt');
  const fd = fs.openSync(source, 'w');
  fs.ftruncateSync(fd, 3 * 1024 * 1024);
  fs.closeSync(fd);
  const stat = vi.spyOn(fs, 'fstatSync').mockReturnValueOnce({ size: 1 });
  const read = vi.spyOn(fs, 'readSync');
  const close = vi.spyOn(fs, 'closeSync');
  try {
    expect(stagePaths([source], dir)).toEqual({ files: [], failed: [{ name: 'growing.txt', code: 'AI_ATTACH_TOO_LARGE' }] });
    expect(read.mock.results.reduce((sum, result) => sum + result.value, 0)).toBe(2 * 1024 * 1024 + 1);
    expect(close).toHaveBeenCalledOnce();
    expect(fs.existsSync(path.join(dir, 'ai-uploads'))).toBe(false);
  } finally {
    stat.mockRestore();
    read.mockRestore();
    close.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('附件分块短读不丢内容，正常文本仍完整暂存', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-attach-read-'));
  const source = path.join(dir, 'fixture.txt');
  fs.writeFileSync(source, '完整文本 fixture');
  const read = fs.readSync;
  const stub = vi.spyOn(fs, 'readSync').mockImplementation((fd, buffer, offset, length, position) =>
    read(fd, buffer, offset, Math.min(length, 3), position));
  try {
    const result = stagePaths([source], dir);
    stub.mockRestore();
    expect(result.failed).toEqual([]);
    expect(result.files).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, 'ai-uploads', result.files[0].storedName), 'utf8')).toBe('完整文本 fixture');
  } finally {
    stub.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each([true, false])('AI 回合跟随原库身份归档（是否切到另一库 %s）', async (switching) => {
  const filename = require.resolve('@/electron/ai/aiManager');
  const localRequire = createRequire(filename);
  const mod = { exports: {} };
  const entered = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const streamChat = vi.fn((options) => {
    entered.resolve(options);
    return reply.promise;
  });
  compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })(
    (id) => id === '@/electron/ai/aiClient' ? { streamChat } : localRequire(id), mod,
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-ai-library-'));
  const original = path.join(root, 'original');
  const next = path.join(root, 'next');
  const store = {
    library: { dataDir: original },
    dataDir() { return this.library.dataDir; },
    getSettings: () => ({ ai: { enabled: true, services: [{
      id: 'svc', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'fixture' }],
    }] } }),
  };
  const sessions = new AiSessionStore({ store });
  const send = vi.fn();
  const manager = new mod.exports.AiManager({ ssh: { execTarget: () => null }, sessions, store, send });
  const running = manager.turn({ sessionId: 'ai-workspace', text: 'Original question', title: 'Fixture' });
  try {
    const request = await entered.promise;
    const old = manager._meta('ai-workspace');
    const originalFile = sessions.fileOf(old.meta.assetId, old.meta.protocol, old.recordId);
    fs.mkdirSync(next);
    if (switching) {
      store.library = { dataDir: next };
      manager.switchLibrary();
      expect(request.signal.aborted).toBe(true);
      expect(manager._meta('ai-workspace').record).toEqual([]);
      expect(send).toHaveBeenCalledWith('ai:event', { type: 'library-changed' });
      send.mockClear();
    } else {
      fs.cpSync(path.join(original, 'ai-sessions'), path.join(next, 'ai-sessions'), { recursive: true });
      store.library.dataDir = next;
      expect(request.signal.aborted).toBe(false);
    }
    reply.resolve({ text: 'Response from the original conversation', toolCalls: [], finishReason: 'stop' });
    await running;
    const newFile = sessions.fileOf(old.meta.assetId, old.meta.protocol, old.recordId);
    if (switching) {
      expect(fs.existsSync(newFile)).toBe(false);
      expect(fs.readFileSync(originalFile, 'utf8')).toContain('Original question');
      expect(send).not.toHaveBeenCalled();
    } else {
      expect(fs.readFileSync(newFile, 'utf8')).toContain('Response from the original conversation');
      expect(fs.readFileSync(originalFile, 'utf8')).not.toContain('Response from the original conversation');
    }
  } finally {
    reply.resolve({ text: '', toolCalls: [], finishReason: 'stop' });
    await running.catch(() => {});
    manager.destroyAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('归档写入失败保留尚未保存的会话', () => {
  const sessions = { write: vi.fn(() => { throw new Error('disk full'); }) };
  const manager = new AiManager({ sessions, ssh: { execTarget: () => null } });
  const req = { sessionId: 'ai-workspace', convId: 'ws:ais-fixture' };
  const conv = manager._meta(req.sessionId, req.convId);
  conv.record = [{ role: 'user', text: 'Unsaved question' }];
  expect(() => manager.archiveSession(req)).toThrow(expect.objectContaining({ code: 'AI_ARCHIVE_FAILED' }));
  expect(conv.record).toEqual([{ role: 'user', text: 'Unsaved question' }]);
});

it('新建会话清空主进程对话状态，已落盘且无新内容时不刷新更新时间', () => {
  const sessions = { write: vi.fn((record) => ({ id: record.id, title: record.title || '', updatedAt: 1 })) };
  const manager = new AiManager({ sessions, ssh: { execTarget: () => null } });
  const req = { sessionId: 'ai-workspace', convId: 'ws:ais-fixture' };
  const conv = manager._meta(req.sessionId, req.convId);
  const slot = manager._convSlot(req.sessionId, req.convId);
  conv.record = [{ role: 'user', text: 'Question' }];
  conv.recordId = 'ais-fixture';
  conv.workspaceSaved = true;
  conv.todos = [{ id: 'todo-1', text: 'step' }];
  manager.overrides.set(slot, { permission: 'full' });
  manager.archiveSession(req);
  expect(sessions.write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ touch: false }), undefined);
  expect(conv.record).toEqual([]);
  expect(conv.recordId).toBe('');
  expect(conv.workspaceSaved).toBe(false);
  expect(conv.todos).toEqual([]);
  expect(manager.overrides.has(slot)).toBe(false);
});

it('手动删除会话后迟到的自动标题不能重新归档', async () => {
  const filename = require.resolve('@/electron/ai/aiManager');
  const localRequire = createRequire(filename);
  const mod = { exports: {} };
  const reply = Promise.withResolvers();
  const completeOnce = vi.fn(() => reply.promise);
  compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })(
    (id) => id === '@/electron/ai/aiClient' ? { completeOnce } : localRequire(id), mod,
  );
  const sessions = { read: () => null, remove: vi.fn(), write: vi.fn() };
  const store = { getSettings: () => ({}) };
  const manager = new mod.exports.AiManager({ store, sessions, ssh: { execTarget: () => null } });
  const req = { sessionId: 'ai-workspace', convId: 'ws:ais-fixture', id: 'ais-fixture' };
  const conv = manager._meta(req.sessionId, req.convId);
  Object.assign(conv, { recordId: req.id, title: 'Original', titleAuto: true, record: [{ role: 'user', text: 'Fixture' }] });
  const pending = manager._aiTitle(conv, {});
  manager.removeSession(req);
  expect(completeOnce.mock.calls[0][0].signal.aborted).toBe(true);
  reply.resolve({ text: 'Late title' });
  await pending;
  expect(sessions.remove).toHaveBeenCalledOnce();
  expect(sessions.write).not.toHaveBeenCalled();
});

it('取消 AI 回合立即清理读屏等待，迟到回包不能再匹配', async () => {
  const send = vi.fn();
  const sessionId = 'ssh-fixture';
  const manager = new AiManager({ ssh: { execTarget: () => ({ ownerId: 1 }) }, send });
  const abort = new AbortController();
  const pending = manager._requestScreen(sessionId, abort.signal);
  const requestId = send.mock.calls[0][1].requestId;
  abort.abort();
  await expect(pending).resolves.toBe('');
  expect(manager.pendingScreens.size).toBe(0);
  expect(manager.screenReply({ sessionId, requestId, text: 'late screen' })).toEqual({ ok: false });
});

it('打开工作台长会话只读一次记录，模型切换只回传上下文用量', () => {
  const recordId = 'ais-fixture';
  const record = { id: recordId, messages: [{ role: 'user', text: 'first question' }], draft: 'unfinished' };
  const sessions = { read: vi.fn(() => record), setOverrides: vi.fn() };
  const manager = new AiManager({ store: { getSettings: () => ({}) }, sessions, ssh: { execTarget: () => null } });
  const request = { sessionId: 'ai-workspace', convId: 'ws:' + recordId, open: true };
  expect(manager.history(request)).toMatchObject({ record: [{ text: 'first question' }], draft: 'unfinished' });
  expect(manager.history({ ...request, contextOnly: true })).toEqual({ ok: true, context: null });
  expect(manager.history(request).draft).toBe('unfinished');
  expect(sessions.read).toHaveBeenCalledOnce();
});

it('打开未保存草稿或失效历史不会占用工作台缓存', () => {
  const sessions = { read: vi.fn(() => null) };
  const manager = new AiManager({ store: { getSettings: () => ({}) }, sessions, ssh: { execTarget: () => null } });
  for (let i = 0; i < 20; i++) {
    const request = { sessionId: 'ai-workspace', convId: 'ws:ais-missing-' + i };
    expect(manager.history({ ...request, open: false }).record).toEqual([]);
    expect(() => manager.history({ ...request, open: true })).toThrow(expect.objectContaining({ code: 'AI_SESSION_GONE' }));
  }
  expect(manager.conversations.size).toBe(0);
});

it('反复打开长历史只缓存最近的空闲会话，重开恢复草稿、模型和完整分支', () => {
  const createRecord = (id) => ({
    id, title: id, draft: 'unfinished ' + id, permission: 'ask', permissionRules: [],
    modelRef: { serviceId: 'fixture', modelId: 'saved' },
    messages: [{ role: 'user', text: 'Question ' + id }],
    context: { pi: [{ type: 'session', id }, { type: 'message', id: 'm1', message: { content: 'History ' + id } }] },
  });
  const sessions = { read: vi.fn((asset, protocol, id) => createRecord(id)) };
  const manager = new AiManager({ store: { getSettings: () => ({}) }, sessions, ssh: { execTarget: () => null } });
  const request = (i) => ({ sessionId: 'ai-workspace', convId: 'ws:ais-fixture-' + i, open: true });
  for (let i = 0; i < 12; i += 1) manager.history(request(i));
  expect(manager.conversations.size).toBe(4);
  expect(manager.overrides.size).toBe(4);
  expect(manager.conversations.has('ai-workspace|' + request(0).convId)).toBe(false);
  expect(manager.history({ ...request(0), open: false })).toMatchObject({
    draft: 'unfinished ais-fixture-0', modelOverride: { modelId: 'saved' },
    record: [{ text: 'Question ais-fixture-0' }],
  });
  const reopened = manager.conversations.get('ai-workspace|' + request(0).convId);
  expect(reopened.savedContext[1].message.content).toBe('History ais-fixture-0');
  expect(manager.conversations.size).toBe(4);
  expect(sessions.read.mock.calls.filter(([, , id]) => id === 'ais-fixture-0')).toHaveLength(2);
});

it('工作台淘汰空闲历史时跳过正在运行、待归档和正在恢复的会话', () => {
  const sessions = { read: vi.fn((asset, protocol, id) => ({ id, messages: [{ role: 'user', text: id }], permission: 'ask', permissionRules: [] })) };
  const manager = new AiManager({ store: { getSettings: () => ({}) }, sessions, ssh: { execTarget: () => null } });
  const request = (i) => ({ sessionId: 'ai-workspace', convId: 'ws:ais-fixture-' + i, open: true });
  const slot = (i) => 'ai-workspace|' + request(i).convId;
  for (let i = 0; i < 3; i += 1) manager.history(request(i));
  manager.conversations.get(slot(0)).running = true;
  manager._record(manager.conversations.get(slot(1)), { role: 'ai', text: 'Unsaved response' });
  manager.conversations.get(slot(2)).restoring = {};
  for (let i = 3; i < 12; i += 1) manager.history(request(i));
  expect([0, 1, 2].every((i) => manager.conversations.has(slot(i)))).toBe(true);
  expect(manager.conversations.size).toBe(7);
  expect(manager.conversations.get(slot(1)).record.at(-1).text).toBe('Unsaved response');
});

it('系统打开附件失败时将错误返回界面', async () => {
  const filename = require.resolve('@/electron/ipc/ai');
  const localRequire = createRequire(filename);
  const mod = { exports: {} };
  const opening = Promise.withResolvers();
  const openPath = vi.fn(() => opening.promise);
  compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })((id) => {
    if (id === 'electron') return { shell: { openPath } };
    if (id === '@/electron/ai/sessions/aiAttachments') return { fileOf: () => filename };
    return localRequire(id);
  }, mod);
  const handlers = new Map();
  mod.exports({
    handle: (name, fn) => handlers.set(name, fn), store: { dataDir: () => 'fixture' },
    logger: { error: vi.fn() },
  });
  const pending = handlers.get('ai:open-attachment')({}, { id: 'a'.repeat(32) });
  const failed = expect(pending).rejects.toMatchObject({ code: 'AI_OPEN' });
  opening.resolve('No associated application');
  await failed;
  expect(openPath).toHaveBeenCalledExactlyOnceWith(filename);
});

it('同一回合回传完整文件调用，归档只保留操作结果', async () => {
  const filename = require.resolve('@/electron/ai/aiManager');
  const localRequire = createRequire(filename);
  const mod = { exports: {} };
  const body = 'FIXTURE_PAYLOAD\n';
  const streamChat = vi.fn()
    .mockResolvedValueOnce({
      toolCalls: [{ id: 'write-1', name: 'write_file', args: { file_path: '/tmp/note', content: body } }],
      finishReason: 'tool_calls',
    })
    .mockResolvedValueOnce({ text: 'Done', toolCalls: [], finishReason: 'stop' });
  compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })((id) => {
    if (id === '@/electron/ai/aiClient') return { streamChat };
    if (id === '@/electron/ai/tools/aiTools') return {
      ...localRequire(id),
      createTools: () => ({ definitions: mockToolDefinitions('write_file'), invoke: async () => ({ text: 'written', exitCode: 0 }) }),
    };
    return localRequire(id);
  }, mod);
  const write = vi.fn(() => ({ id: 'fixture', title: 'test' }));
  const mgr = new mod.exports.AiManager({
    ssh: { execTarget: () => null },
    sessions: { write },
    store: {
      dataDir: () => os.tmpdir(),
      getSettings: () => ({ ai: { enabled: true, services: [{
        id: 'svc', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'fixture' }],
      }] } }),
    },
  });
  expect(await mgr.turn({ sessionId: 'ai-workspace', text: 'Write the fixture', title: 'test' })).toEqual({ ok: true });
  const replay = streamChat.mock.calls[1][0].piMessages.find((m) => m.role === 'assistant');
  expect(replay.content[0]).toMatchObject({ type: 'toolCall', arguments: { file_path: '/tmp/note', content: body } });
  expect(JSON.stringify(write.mock.calls)).not.toContain('FIXTURE_PAYLOAD');
  const archived = write.mock.calls.at(-1)[0].context.pi.filter((entry) => entry.type === 'message').map((entry) => entry.message);
  expect(archived.flatMap((m) => m.content).some((part) => part.type === 'toolCall')).toBe(false);
  expect(archived).toContainEqual(expect.objectContaining({
    role: 'assistant', content: [{ type: 'text', text: 'write_file 历史结果：written' }],
  }));
});

it.each([false, true])('文件校验拒绝后按目标依赖决定是否执行后续项（同路径 %s）', async (samePath) => {
  const filename = require.resolve('@/electron/ai/aiManager');
  const localRequire = createRequire(filename);
  const mod = { exports: {} };
  const calls = ['/tmp/a', '/tmp/existing', samePath ? '/tmp/existing' : '/tmp/b'].map((file, index) => ({
    id: 'write-' + index, name: 'write_file', args: { file_path: file, content: 'fixture' },
  }));
  const streamChat = vi.fn()
    .mockResolvedValueOnce({ toolCalls: calls, finishReason: 'tool_calls' })
    .mockResolvedValueOnce({ text: 'Done', toolCalls: [], finishReason: 'stop' });
  const invoke = vi.fn(async (call) => call.id === 'write-1'
    ? { text: '需要版本', code: 'AI_FILE_VERSION', failed: true }
    : { text: 'written', exitCode: 0 });
  compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })((id) => {
    if (id === '@/electron/ai/aiClient') return { streamChat };
    if (id === '@/electron/ai/tools/aiTools') return { ...localRequire(id), createTools: () => ({ definitions: mockToolDefinitions('write_file'), invoke }) };
    return localRequire(id);
  }, mod);
  const write = vi.fn(() => ({ id: 'fixture', title: 'test' }));
  const mgr = new mod.exports.AiManager({
    ssh: { execTarget: () => null },
    sessions: { write },
    store: {
      dataDir: () => os.tmpdir(),
      getSettings: () => ({ ai: { enabled: true, services: [{
        id: 'svc', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'fixture' }],
      }] } }),
    },
  });
  await expect(mgr.turn({ sessionId: 'ai-workspace', text: 'Run the fixture', title: 'test' })).resolves.toEqual({ ok: true });
  expect(invoke.mock.calls.map(([call]) => call.id)).toEqual(samePath ? ['write-0', 'write-1'] : ['write-0', 'write-1', 'write-2']);
  const steps = write.mock.calls.at(-1)[0].messages.filter((item) => item.role === 'step');
  expect(steps.map((item) => item.state)).toEqual(['done', 'failed', samePath ? 'stopped' : 'done']);
  if (samePath) expect(steps[2].output).toContain('未执行');
});

describe('Pi 会话上下文', () => {
  it('一个网关学到的输出上限不会传给同名的另一个模型服务或改过配置的模型', () => {
    const manager = new AiManager({});
    const conv = manager._conversation('ai-workspace');
    const first = { serviceId: 'first', baseUrl: 'http://127.0.0.1:1/v1', model: 'shared', outputTokens: 8192 };
    expect(manager._stepDown(conv, first, { status: 400, message: 'max_tokens exceeds the maximum' }, 8192)).toBe(4096);
    expect(manager._outputCap(conv, first)).toBe(4096);
    expect(manager._outputCap(conv, { ...first, serviceId: 'second' })).toBe(8192);
    expect(manager._outputCap(conv, { ...first, outputTokens: 12000 })).toBe(12000);
  });

  it('历史图片被网关拒收时，保留当轮和历史文字，并且仍能继续对话', async () => {
    const filename = require.resolve('@/electron/ai/aiManager');
    const localRequire = createRequire(filename);
    const mod = { exports: {} };
    const streamChat = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('image input unsupported'), { code: 'AI_VISION' }))
      .mockResolvedValue({ text: 'Reply', toolCalls: [], finishReason: 'stop' });
    compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })(
      (id) => id === '@/electron/ai/aiClient' ? { streamChat } : localRequire(id), mod,
    );
    const service = { id: 'svc', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture', models: [{ id: 'm' }] };
    const store = { dataDir: () => process.cwd(), getSettings: () => ({ ai: { services: [service] } }) };
    const manager = new mod.exports.AiManager({ store, ssh: { execTarget: () => null } });
    const sessionId = 'ai-workspace';
    const conv = manager._meta(sessionId);
    conv.legacyContext = [{ role: 'user', content: [
      { type: 'text', text: 'Keep historical text' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,Zml4dHVyZQ==' } },
    ] }];
    await expect(manager.turn({ sessionId, title: 'Fixture', text: 'Keep current text' })).resolves.toMatchObject({ code: 'AI_VISION' });
    await expect(manager.turn({ sessionId, title: 'Fixture', text: 'Continue' })).resolves.toEqual({ ok: true });
    const [before, after] = streamChat.mock.calls.map(([request]) => JSON.stringify(request.piMessages));
    expect(before).toContain('"type":"image"');
    expect(after).not.toContain('"type":"image"');
    expect(after).toContain('Keep historical text');
    expect(after).toContain('Keep current text');
  });

  it('配置为文字模型时，排队期间切换过来的纯图片提问直接报错', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-pi-picture-'));
    try {
      const { files } = stageImages([{ name: 'pixel.png',
        dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lWQAAAAASUVORK5CYII=' }], dir);
      expect(files).toHaveLength(1);
      const store = { dataDir: () => dir, getSettings: () => ({ ai: {
        services: [{ id: 'svc', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture', models: [{ id: 'm', supportImages: false }] }],
      } }) };
      const manager = new AiManager({ store, ssh: { execTarget: () => null } });
      const sessionId = 'ai-workspace';
      await expect(manager.turn({ sessionId, attachmentIds: [files[0].id], screen: 'screen fixture' }))
        .rejects.toMatchObject({ code: 'AI_VISION' });
      expect(manager.history({ sessionId })).toMatchObject({ running: false, record: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('按所选窗口把两个百分比转换为 Pi 的 token 配置', () => {
    expect(compactionSettings(100000, { enabled: false, reservePercent: 20, recentPercent: 30 }))
      .toEqual({ enabled: false, reserveTokens: 20000, keepRecentTokens: 30000 });
  });

  it('默认窗口与前端一致，保留已配置的窗口和已知模型的预设', async () => {
    const { AI_CONTEXT_DEFAULT_K, AI_CONTEXT_PRESETS } = await import('@/src/constants.js');
    const models = [
      { id: 'unknown' }, { id: 'other-unknown', contextTokens: null },
      { id: 'gpt-4o' }, { id: 'unknown-configured', contextTokens: 320000 },
      ...AI_CONTEXT_PRESETS.map(([id]) => ({ id: id + '-fixture' })),
    ];
    const normalized = normalize({ services: [{ id: 'svc', baseUrl: 'http://127.0.0.1:1', models }] });
    expect(AI_CONTEXT_DEFAULT_K).toBe(256);
    expect(normalized.services[0].models.map((m) => m.contextTokens)).toEqual([
      256000, 256000, 128000, 320000, ...AI_CONTEXT_PRESETS.map(([, k]) => k * 1000),
    ]);
  });

  it('关闭自动压缩时由 Pi 选择请求窗口，原生会话条目完整保留', async () => {
    const model = { baseUrl: 'http://127.0.0.1:1/v1', model: 'm', contextTokens: 7000 };
    const context = await AiContext.open();
    context.append({ role: 'user', content: 'OLD ' + 'x'.repeat(26000) }, model, 'u-old');
    context.append({ role: 'assistant', content: 'old reply' }, model);
    context.append({ role: 'user', content: 'CURRENT' }, model, 'u-current');
    const batch = [
      { role: 'assistant', tool_calls: [{ id: 'call', function: { name: 'lookup', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call', content: 'found' },
    ];
    context.appendToolBatch(batch, batch, model);
    const state = context.window({
      model, maxTokens: 1024, system: 'SYSTEM',
      settings: { compaction: { enabled: false, reservePercent: 15, recentPercent: 35 } },
    }, true);
    expect(state).toMatchObject({ overflow: false, shouldCompact: false, omitted: 1 });
    expect(state.messages.slice(-3).map((message) => message.role)).toEqual(['user', 'assistant', 'toolResult']);
    expect(state.messages.at(-3).content).toBe('CURRENT');
    expect(state.messages.at(-1)).toMatchObject({ toolCallId: 'call', toolName: 'lookup' });
    expect(context.snapshot().filter((entry) => entry.type === 'message')).toHaveLength(5);
  });

  it('反复编辑旧提问时 Pi 内存只保留当前分支', async () => {
    const model = { baseUrl: 'http://127.0.0.1:1/v1', model: 'm', contextTokens: 7000 };
    const context = await AiContext.open();
    context.append({ role: 'user', content: 'Keep this' }, model, 'u-base');
    for (let i = 0; i < 10; i += 1) {
      context.append({ role: 'user', content: 'Question ' + i }, model, 'u-edited');
      context.append({ role: 'assistant', content: 'x'.repeat(10000) + i }, model);
      expect(context.rewind('u-edited')).toBe(true);
      expect(context.session.getEntryCount()).toBe(1);
    }
    expect(context.session.getEntries()[0].message.content).toBe('Keep this');
  });

  it('输入能放进窗口时，过高的输出上限只在当轮降低', async () => {
    const filename = require.resolve('@/electron/ai/aiManager');
    const localRequire = createRequire(filename);
    const mod = { exports: {} };
    const streamChat = vi.fn(async () => ({ text: 'Reply', toolCalls: [], finishReason: 'stop' }));
    compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })(
      (id) => id === '@/electron/ai/aiClient' ? { streamChat } : localRequire(id), mod,
    );
    const store = { dataDir: () => process.cwd(), getSettings: () => ({ ai: {
      compaction: { enabled: false },
      services: [{ id: 'svc', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture',
        models: [{ id: 'm', contextTokens: 64000, outputTokens: 63000 }] }],
    } }) };
    const manager = new mod.exports.AiManager({ store, ssh: { execTarget: () => null } });
    const sessionId = 'ai-workspace';
    const text = 'x'.repeat(8000);
    await expect(manager.turn({ sessionId, title: 'Fixture', text })).resolves.toEqual({ ok: true });
    const request = streamChat.mock.calls[0][0];
    expect(request.maxTokens).toBeLessThan(63000);
    expect(request.maxTokens).toBeGreaterThanOrEqual(512);
    expect(request.piMessages.at(-1).content).toBe(text);
    expect(manager._meta(sessionId).outputCaps).toEqual({});
  });

  it('已经向面板发出正文后遇到上下文超限，不会重新生成并拼接另一份回答', async () => {
    const filename = require.resolve('@/electron/ai/aiManager');
    const localRequire = createRequire(filename);
    const mod = { exports: {} };
    const streamChat = vi.fn(async ({ onText }) => {
      onText('Partial reply');
      throw Object.assign(new Error('gateway reported context overflow mid-stream'), { code: 'AI_CONTEXT_LIMIT' });
    });
    compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })(
      (id) => id === '@/electron/ai/aiClient' ? { streamChat } : localRequire(id), mod,
    );
    const store = { dataDir: () => process.cwd(), getSettings: () => ({ ai: {
      services: [{ id: 'svc', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture', models: [{ id: 'm' }] }],
    } }) };
    const manager = new mod.exports.AiManager({ store, ssh: { execTarget: () => null } });
    const compress = vi.spyOn(manager, '_compressContext');
    const sessionId = 'ai-workspace';
    await expect(manager.turn({ sessionId, title: 'Fixture', text: 'Current question' }))
      .resolves.toMatchObject({ ok: false, code: 'AI_CONTEXT_LIMIT' });
    expect(streamChat).toHaveBeenCalledOnce();
    expect(compress).not.toHaveBeenCalled();
  });

  it.each(['auto', 'overflow', 'manual', 'cancel'])('真实 Pi 检查点、聊天记录和重开后的消息窗口（%s）', async (mode) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-pi-context-'));
    const bodies = [];
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      bodies.push(body);
      const summary = body.messages.some((message) => /# Conversation|<conversation>/.test(JSON.stringify(message.content)));
      if (mode === 'overflow' && bodies.length === 1 && !summary) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'context_length_exceeded', message: "This model's maximum context length is 48000 tokens." } }));
        return;
      }
      if (summary && mode === 'cancel') {
        entered.resolve();
        await release.promise;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = { id: 'fixture', model: 'm', created: 1, choices: [{
        index: 0, delta: { role: 'assistant', content: summary ? 'PI_CHECKPOINT' : 'REPLY' }, finish_reason: 'stop',
      }] };
      res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const store = {
      dataDir: () => directory,
      getSettings: () => ({ ai: {
        enabled: true, compaction: { enabled: ['auto', 'overflow'].includes(mode), reservePercent: 15, recentPercent: 10 },
        services: [{ id: 'svc', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', apiKey: 'fixture', models: [{ id: 'm', contextTokens: 64000 }] }],
      } }),
    };
    const sessions = new AiSessionStore({ store });
    const createManager = () => new AiManager({ ssh: { execTarget: () => null }, sessions, store });
    const manager = createManager();
    const sessionId = 'ai-workspace';
    const conv = manager._meta(sessionId);
    const archiveId = 'ais-legacy-fixture';
    const legacy = Array.from({ length: mode === 'overflow' ? 16 : 20 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', content: 'history-' + i + ' ' + 'x'.repeat(12000),
    }));
    sessions.write({
      id: archiveId, ...conv.meta, title: 'Fixture', context: { messages: legacy },
      messages: [{ role: 'user', id: 'u-legacy', text: 'OLD_DISPLAY' }, { role: 'ai', text: 'OLD_REPLY' }],
    });
    manager.openSession({ sessionId, id: archiveId });
    try {
      await expect(manager.turn({ sessionId, text: 'CURRENT_QUESTION', id: 'u-current', title: 'Fixture' })).resolves.toEqual({ ok: true });
      if (mode === 'overflow') {
        expect(JSON.stringify(bodies[0].messages)).toContain('CURRENT_QUESTION');
        expect(JSON.stringify(bodies[1].messages)).toContain('<conversation>');
      }
      if (mode === 'manual' || mode === 'cancel') {
        expect(bodies).toHaveLength(1);
        const prior = conv.piContext.snapshot();
        const compacting = manager.compact({ sessionId });
        if (mode === 'cancel') {
          await entered.promise;
          try {
            await expect(manager.compact({ sessionId })).rejects.toMatchObject({ code: 'AI_BUSY' });
            manager.cancel(sessionId);
          } finally {
            release.resolve();
          }
          await expect(compacting).resolves.toEqual({ compacted: false, canceled: true });
          expect(conv.piContext.snapshot()).toEqual(prior);
        } else {
          await expect(compacting).resolves.toEqual({ compacted: true });
        }
      }
      const saved = sessions.read(conv.meta.assetId, conv.meta.protocol, conv.recordId);
      expect(saved.context.pi.some((entry) => entry.type === 'compaction')).toBe(mode !== 'cancel');
      expect(saved.context).not.toHaveProperty('messages');
      expect(saved.messages).toContainEqual(expect.objectContaining({ role: 'user', text: 'OLD_DISPLAY' }));
      expect(saved.messages.some((entry) => entry.role === 'compress')).toBe(mode !== 'cancel');
      const restored = createManager();
      const opened = restored.openSession({ sessionId, id: saved.id });
      expect(opened.session.messages).toEqual(saved.messages);
      await expect(restored.turn({ sessionId, text: 'CONTINUATION', title: 'Fixture' })).resolves.toEqual({ ok: true });
      const actual = bodies.at(-1).messages;
      expect(actual.filter((message) => message.role === 'system')).toHaveLength(1);
      expect(actual.at(-1)).toMatchObject({ role: 'user', content: 'CONTINUATION' });
      expect(JSON.stringify(actual).includes('PI_CHECKPOINT')).toBe(mode !== 'cancel');
      if (mode !== 'cancel') expect(JSON.stringify(actual)).not.toContain('history-0 ');
      await expect(restored.rewrite({ sessionId, id: 'u-current' })).resolves.toEqual({ ok: true });
      const rewound = restored._meta(sessionId);
      expect(JSON.stringify(rewound.piContext.snapshot())).not.toMatch(/CONTINUATION|CURRENT_QUESTION|PI_CHECKPOINT/);
      expect(rewound.record.some((entry) => entry.text === 'OLD_DISPLAY')).toBe(true);
    } finally {
      release.resolve();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 15000);
});

it('并行上传逐个结束，切回会话能看到最新状态，模型回包保持调用顺序', async () => {
  const filename = require.resolve('@/electron/ai/aiManager');
  const localRequire = createRequire(filename);
  const moduleUnderTest = { exports: {} };
  const slow = Promise.withResolvers();
  const finished = [];
  const requests = [];
  const calls = ['slow', 'fast'].map((id) => ({
    id, name: 'upload_file', args: { local_path: id + '.rpm', remote_path: '/tmp/' + id + '.rpm' },
  }));
  const client = { streamChat: async ({ piMessages }) => {
    requests.push(piMessages);
    return requests.length === 1 ? { text: '', toolCalls: calls } : { text: 'Uploaded.', toolCalls: [] };
  } };
  const tools = { ...require('@/electron/ai/tools/aiTools'), createTools: (ctx) => ({
    definitions: mockToolDefinitions('upload_file'),
    async invoke(call, start) {
      start();
      ctx.reportProgress({ callId: call.eventId, done: 1, total: 1 });
      if (call.id === 'slow') await slow.promise;
      return { channel: 'file', exitCode: 0, text: call.id + ' uploaded' };
    },
  }) };
  compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })(
    (id) => id === '@/electron/ai/aiClient' ? client : id === '@/electron/ai/tools/aiTools' ? tools : localRequire(id), moduleUnderTest,
  );
  const sessionId = 'ai-workspace';
  const manager = new moduleUnderTest.exports.AiManager({
    ssh: { execTarget: () => null },
    store: { dataDir: () => path.join(process.cwd(), 'tmp'), getSettings: () => ({
      ai: { enabled: true, services: [{ id: 'svc', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'm' }] }] },
    }) },
    send: (_, event) => {
      if (event.type === 'tool' && event.state === 'done') finished.push(event.output);
    },
  });
  const turn = manager.turn({ sessionId, text: 'Upload both files', title: 'Fixture' });
  try {
    await vi.waitFor(() => expect(finished).toEqual(['fast uploaded']), { timeout: 500 });
    const snapshot = manager.history({ sessionId });
    expect(snapshot.liveNodes.filter(({ nk }) => nk === 'cmd')).toMatchObject([
      { state: 'running', progress: { done: 1 } },
      { state: 'done', output: 'fast uploaded' },
    ]);
    expect(requests).toHaveLength(1);
  } finally {
    slow.resolve();
    await turn;
  }
  expect(requests[1].filter(({ role }) => role === 'toolResult').map(({ toolCallId }) => toolCallId)).toEqual(['slow', 'fast']);
  expect(manager.history({ sessionId }).record.filter(({ role }) => role === 'step').map(({ output }) => output))
    .toEqual(['slow uploaded', 'fast uploaded']);
});

it.each(['success', 'failed', 'denied', 'stopped', 'steer'])('混合批次等待上传并保留审批、停止和插话语义 (%s)', async (state) => {
  const filename = require.resolve('@/electron/ai/aiManager');
  const localRequire = createRequire(filename);
  const mod = { exports: {} };
  const pending = Promise.withResolvers();
  const order = [];
  const calls = [
    { id: 'upload', name: 'upload_file', args: { local_path: 'fixture.rpm', remote_path: '/opt/fixture.rpm' } },
    { id: 'verify', name: 'run_command', args: { command: 'ls /opt/fixture.rpm' } },
  ];
  const streamChat = vi.fn()
    .mockResolvedValueOnce({ text: '', toolCalls: calls })
    .mockResolvedValueOnce({ text: 'Done.', toolCalls: [] });
  const toolModule = { ...require('@/electron/ai/tools/aiTools'), createTools: () => ({
    definitions: mockToolDefinitions('upload_file', 'run_command'),
    async invoke(call) {
      order.push(call.id);
      if (call.id === 'upload') {
        await pending.promise;
        return {
          channel: 'file', text: state === 'failed' ? 'upload failed' : 'uploaded',
          failed: state === 'failed', denied: state === 'denied' ? 'deny' : undefined,
          canceled: state === 'stopped',
        };
      }
      return { channel: 'exec', exitCode: 0, text: 'verified' };
    },
  }) };
  compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })(
    (id) => id === '@/electron/ai/aiClient' ? { streamChat } : id === '@/electron/ai/tools/aiTools' ? toolModule : localRequire(id), mod,
  );
  const manager = new mod.exports.AiManager({
    ssh: { execTarget: () => null },
    store: {
      dataDir: () => path.join(process.cwd(), 'tmp'),
      getSettings: () => ({ ai: { enabled: true, services: [{ id: 'svc', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1/v1',
        models: [{ id: 'm' }] }] } }),
    },
  });
  const turn = manager.turn({ sessionId: 'ai-workspace', text: 'Upload and verify', title: 'Fixture' });
  try {
    await vi.waitFor(() => expect(order).toEqual(['upload']));
    if (state === 'stopped') manager.cancel('ai-workspace');
    if (state === 'steer') expect(manager.steer({ sessionId: 'ai-workspace', text: 'Use read-only verification' }).ok).toBe(true);
  } finally {
    pending.resolve();
    await turn;
  }
  const skipped = ['failed', 'denied', 'stopped'].includes(state);
  expect(order).toEqual(skipped ? ['upload'] : ['upload', 'verify']);
  if (state === 'stopped') {
    expect(streamChat).toHaveBeenCalledTimes(1);
    expect(manager.history({ sessionId: 'ai-workspace' }).record.find((item) => item.state === 'stopped')).toBeDefined();
    return;
  }
  const verification = streamChat.mock.calls[1][0].piMessages.find((message) => message.toolCallId === 'verify');
  expect(verification.content[0].text).toContain(skipped ? '未执行' : 'verified');
  expect(verification.isError).toBe(skipped);
  if (state === 'steer') expect(streamChat.mock.calls[1][0].piMessages.at(-1)).toMatchObject({ role: 'user', content: 'Use read-only verification' });
});

it.each([false, true])('接续插话分别保留气泡身份，启动前停止也能恢复空闲（停止 %s）', async (cancel) => {
  const filename = require.resolve('@/electron/ai/aiManager');
  const localRequire = createRequire(filename);
  const mod = { exports: {} };
  const entered = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const response = { text: 'Reply', toolCalls: [], finishReason: 'stop' };
  const streamChat = vi.fn().mockImplementationOnce(() => {
    entered.resolve();
    return reply.promise;
  }).mockResolvedValue(response);
  compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })(
    (id) => id === '@/electron/ai/aiClient' ? { streamChat } : localRequire(id), mod,
  );
  const store = { dataDir: () => process.cwd(), getSettings: () => ({ ai: {
    services: [{ id: 'svc', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture', models: [{ id: 'm' }] }],
  } }) };
  const sessionId = 'ai-workspace';
  let injected = false;
  const manager = new mod.exports.AiManager({
    store, ssh: { execTarget: () => null },
    send: (_, event) => {
      if (event.type === 'steer' && event.state === 'injected') injected = true;
      if (cancel && injected && event.type === 'state' && event.running) manager.cancel(sessionId);
    },
  });
  const first = manager.turn({ sessionId, text: 'First question', title: 'Fixture' });
  await entered.promise;
  const prompts = ['First follow-up', 'Second follow-up'];
  const queued = prompts.map((text) => manager.steer({ sessionId, text }));
  expect(queued.every((item) => item.ok)).toBe(true);
  reply.resolve(response);
  await first;
  await vi.waitFor(() => expect(manager.history({ sessionId }).running).toBe(false));
  if (!cancel) {
    expect(streamChat).toHaveBeenCalledTimes(2);
    const history = manager.history({ sessionId });
    expect(history.record.filter((item) => item.steer).map(({ id, text }) => ({ id, text })))
      .toEqual(queued.map(({ id }, index) => ({ id, text: prompts[index] })));
    await expect(manager.rewrite({ sessionId, id: queued[1].id })).resolves.toEqual({ ok: true });
    expect(manager.history({ sessionId }).record.filter((item) => item.steer).map((item) => item.id)).toEqual([queued[0].id]);
    return;
  }
  expect(streamChat).toHaveBeenCalledOnce();
  injected = false;
  await expect(manager.turn({ sessionId, text: 'New question', title: 'Fixture' })).resolves.toEqual({ ok: true });
});

it('切换完全访问时放行默认规则等待中的文件读取', async () => {
  const sessionId = 'ssh-read-approval';
  const events = [];
  const manager = new AiManager({ ssh: { execTarget: () => ({ ownerId: 1 }) }, send: (_, event) => events.push(event) });
  const conv = manager._conversation(sessionId);
  const ctx = { action: 'read', resource: '/opt/app/.env', readOnly: true };
  const { evaluate } = require('@/electron/ai/tools/aiPermission');
  conv.running = true;
  conv.turnSettings = { permission: 'auto' };
  const asked = manager._requestApproval(conv, {
    name: 'read_file', command: ctx.resource,
    recheck: () => evaluate({ ...ctx, mode: conv.turnSettings.permission }),
  });
  await vi.waitFor(() => expect(conv.approvals.size).toBe(1));
  manager.setPermission({ sessionId, permission: 'full' });
  await expect(asked).resolves.toEqual({ effect: 'allow' });
  expect(conv.approvals.size).toBe(0);
  expect(events).toContainEqual(expect.objectContaining({ type: 'approval-resolved', decision: 'allow' }));
});

it.each(['canceled', 'deny'])('并行批第一张审批被结束后，后续等待的审批不会重新弹出（%s）', async (decision) => {
  const events = [];
  const manager = new AiManager({ ssh: { execTarget: () => null }, send: (_, event) => events.push(event) });
  const sessionId = 'ai-workspace';
  const convId = 'ws-live-approval';
  const conv = manager._conversation(sessionId, convId);
  conv.running = true;
  conv.abort = new AbortController();
  const batch = { halted: false };
  const first = manager._requestApproval(conv, { name: 'read_file', command: 'first fixture', batch });
  const second = manager._requestApproval(conv, { name: 'read_file', command: 'second fixture', batch });
  await vi.waitFor(() => expect(conv.approvals.size).toBe(1));
  const requestId = [...conv.approvals.keys()][0];
  if (decision === 'canceled') manager.cancel(sessionId, convId);
  else {
    expect(manager.approve({ sessionId, convId: 'ws-live-other', requestId, decision })).toMatchObject({ reason: 'stale' });
    expect(manager.approve({ sessionId, convId, requestId, decision })).toMatchObject({ ok: true });
  }
  await expect(first).resolves.toEqual({ effect: decision });
  await new Promise((resolve) => setImmediate(resolve));
  try {
    expect(conv.approvals.size).toBe(0);
    expect(events.filter((event) => event.type === 'approval')).toHaveLength(1);
    await expect(second).resolves.toEqual({ effect: 'canceled' });
    if (decision === 'canceled') await expect(manager._requestChoice(conv, { question: 'late choice' })).resolves.toBe('');
  } finally {
    manager.cancel(sessionId, convId);
  }
});

it('SSH 宿主切换后审批和回包仅发送给新宿主，旧实例的迟到事件不进入新会话', async () => {
  let owner = 1;
  const send = vi.fn();
  const sessionId = 'ssh-handoff-fixture';
  const manager = new AiManager({ ssh: { execTarget: () => owner ? { ownerId: owner } : null }, send });
  const old = manager._conversation(sessionId);
  old.running = true;
  old.abort = new AbortController();
  const approval = manager._requestApproval(old, { name: 'read_file', command: 'fixture' });
  await vi.waitFor(() => expect(old.approvals.size).toBe(1));
  const [requestId] = old.approvals.keys();
  owner = 2;
  manager.stopOwner(1);
  expect(manager.approve({ sessionId, requestId, decision: 'allow' })).toMatchObject({ ok: true });
  await expect(approval).resolves.toEqual({ effect: 'allow' });
  expect(send).toHaveBeenLastCalledWith('ai:event', expect.objectContaining({ type: 'approval-resolved', requestId }), 2);
  manager.stopSession(sessionId, 'disconnected');
  const current = manager._conversation(sessionId);
  send.mockClear();
  manager.emitTurn(old, { type: 'done' });
  owner = null;
  manager.emitTurn(current, { type: 'tool' });
  expect(send).not.toHaveBeenCalled();
});

it('断开时仍在收尾的会话，不能提前打开同一条记录覆盖迟到的工具结果', async () => {
  const filename = require.resolve('@/electron/ai/aiManager');
  const localRequire = createRequire(filename);
  const mod = { exports: {} };
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const client = { streamChat: async () => ({
    text: '', toolCalls: [{ id: 'read', name: 'list_assets', args: {} }], finishReason: 'tool_calls',
  }) };
  const tools = { ...localRequire('@/electron/ai/tools/aiTools'), createTools: () => ({
    definitions: mockToolDefinitions('list_assets'),
    async invoke() {
      entered.resolve();
      await release.promise;
      return { text: 'Final tool result', exitCode: 0 };
    },
  }) };
  compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })(
    (id) => id === '@/electron/ai/aiClient' ? client : id === '@/electron/ai/tools/aiTools' ? tools : localRequire(id), mod,
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-ai-retiring-'));
  const store = { dataDir: () => dir, getSettings: () => ({ ai: {
    services: [{ id: 'svc', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture', models: [{ id: 'm' }] }],
  } }) };
  const sessions = new AiSessionStore({ store });
  const manager = new mod.exports.AiManager({ store, sessions, ssh: { execTarget: () => null } });
  const sessionId = 'ai-workspace';
  const turn = manager.turn({ sessionId, text: 'Question', title: 'Fixture' });
  try {
    await entered.promise;
    const id = manager.history({ sessionId }).recordId;
    manager.stopSession(sessionId, 'session-ended');
    const request = { sessionId, convId: 'ws:' + id, id };
    expect(() => manager.openSession(request)).toThrow(expect.objectContaining({ code: 'AI_BUSY' }));
    release.resolve();
    await turn;
    expect(manager.openSession(request).session.messages).toContainEqual(expect.objectContaining({
      role: 'step', output: 'Final tool result',
    }));
  } finally {
    release.resolve();
    await turn.catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('连续工具回合复用服务端 ID 时仍有独立的进度和展示节点', async () => {
  const filename = require.resolve('@/electron/ai/aiManager');
  const localRequire = createRequire(filename);
  const mod = { exports: {} };
  const streamChat = vi.fn()
    .mockResolvedValueOnce({ text: '', toolCalls: [{ id: 'call-0', name: 'list_assets', args: { label: 'one' } }] })
    .mockResolvedValueOnce({ text: '', toolCalls: [{ id: 'call-0', name: 'list_assets', args: { label: 'two' } }] })
    .mockResolvedValue({ text: 'Done', toolCalls: [], finishReason: 'stop' });
  const tools = { ...localRequire('@/electron/ai/tools/aiTools'), createTools: (ctx) => ({
    definitions: mockToolDefinitions('list_assets'),
    async invoke(call, start) {
      start();
      ctx.reportProgress({ callId: call.eventId, done: 1 });
      return { text: call.args.label, exitCode: 0 };
    },
  }) };
  compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })(
    (id) => id === '@/electron/ai/aiClient' ? { streamChat } : id === '@/electron/ai/tools/aiTools' ? tools : localRequire(id), mod,
  );
  const store = { dataDir: () => process.cwd(), getSettings: () => ({ ai: {
    services: [{ id: 'svc', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture', models: [{ id: 'm' }] }],
  } }) };
  const events = [];
  const manager = new mod.exports.AiManager({ store, ssh: { execTarget: () => null }, send: (_, event) => events.push(event) });
  await expect(manager.turn({ sessionId: 'ai-workspace', title: 'Fixture', text: 'List assets' })).resolves.toEqual({ ok: true });
  const results = events.filter((event) => event.type === 'tool' && event.state === 'done');
  expect(new Set(results.map((event) => event.callId)).size).toBe(2);
  expect(events.filter((event) => event.type === 'toolProgress').map((event) => event.callId))
    .toEqual(results.map((event) => event.callId));
  expect(streamChat.mock.calls[2][0].piMessages.filter((message) => message.role === 'toolResult').map((message) => message.toolCallId))
    .toEqual(['call-0', 'call-0']);
});

it('工作台用唯一记录 ID 保存各自偏好和草稿，重启后可独立恢复与删除', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workspace-regression-'));
  const a = { sessionId: 'ai-workspace', convId: 'ws:ais-first' };
  const b = { sessionId: 'ai-workspace', convId: 'ws:ais-second' };
  const c = { sessionId: 'ai-workspace', convId: 'ws:ais-third' };
  const services = [{ id: 'svc-a', name: 'Mock', baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'one' }, { id: 'two' }] }];
  let ai = { enabled: true, services, permission: 'ask', defaultRef: { serviceId: 'svc-a', modelId: 'one' } };
  const store = { dataDir: () => dir, getSettings: () => ({ ai }) };
  const manager = () => new AiManager({ store, ssh: { execTarget: () => null }, sessions: new AiSessionStore({ store }) });
  try {
    const first = manager();
    const { files: [file] } = stageTexts([{ name: 'fixture.txt', text: 'draft attachment' }], dir);
    first.saveWorkspaceDraft({ ...a, draft: 'A 的未发送文字\n', draftAttachmentIds: [file.id] });
    first.saveWorkspaceDraft({ ...b, draft: 'B 的未发送文字' });
    first.setPermission({ ...a, permission: 'auto' });
    first.setModel({ ...a, modelRef: { serviceId: 'svc-a', modelId: 'two' } });
    first.updateSessionTargets({ ...a, targetAssets: [{ assetId: 'a-01', assetName: 'Mock' }] });
    const active = first.conversations.get('ai-workspace|' + a.convId);
    first._rememberRules([{ action: 'command', resource: 'uptime', effect: 'allow' }], active);
    active.record.push({ role: 'user', text: 'Question A' });
    active.running = true;
    first._archive(active);
    const running = await first.listSessions(a);
    expect(running.sessions.map(({ id }) => id).sort()).toEqual(['ais-first', 'ais-second']);
    expect(running.runningConvs).toEqual({ [a.convId]: 'ais-first' });
    expect(first.history({ ...a, open: true }).running).toBe(true);
    first.stopOwner(999);
    expect(first.history({ ...a, open: true }).running).toBe(true);

    ai = { ...ai, permission: 'full', defaultRef: { serviceId: 'svc-a', modelId: 'two' } };
    const restarted = manager();
    expect(restarted.history({ ...a, open: true })).toMatchObject({
      draft: 'A 的未发送文字\n', permissionOverride: 'auto', modelOverride: { modelId: 'two' },
      targetAssets: [{ assetId: 'a-01' }], record: [{ role: 'user', text: 'Question A' }], running: false,
      draftAttachments: [{ id: file.id, name: 'fixture.txt', kind: 'text' }],
    });
    expect(restarted.history({ ...b, open: true })).toMatchObject({
      draft: 'B 的未发送文字', permissionOverride: 'ask', modelOverride: { modelId: 'one' }, targetAssets: null, record: [],
    });
    expect(restarted.sessions.read('a-workspace', 'workspace', 'ais-first').permissionRules)
      .toMatchObject([{ action: 'command', resource: 'uptime', effect: 'allow' }]);
    expect(restarted.sessions.read('a-workspace', 'workspace', 'ais-second').permissionRules).toEqual([]);
    restarted.saveWorkspaceDraft({ ...c, draft: '' });
    expect(restarted.history({ ...c, open: true })).toMatchObject({
      draft: '', permissionOverride: 'full', modelOverride: { modelId: 'two' }, targetAssets: null, record: [],
    });
    restarted.saveWorkspaceDraft({ ...a, draft: '', draftAttachmentIds: [] });
    expect(manager().history({ ...a, open: true }).draftAttachments).toEqual([]);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'ai-uploads', file.id + '.json'), 'utf8'));
    expect(meta).not.toHaveProperty('draftOwner');
    restarted.updateSessionTargets({ ...a, targetAssets: [] });
    expect(manager().history({ ...a, open: true }).targetAssets).toBeNull();
    restarted.saveWorkspaceDraft({ ...b, draft: '' });
    expect(manager().history({ ...b, open: true }).draft).toBe('');
    restarted.removeSession({ ...b, id: 'ais-second' });
    expect(() => restarted.saveWorkspaceDraft({ ...b, draft: 'late' })).toThrow();
    expect((await manager().listSessions(a)).sessions.map(({ id }) => id).sort()).toEqual(['ais-first', 'ais-third']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('工作台会话每轮重新合并全局审批规则，并保留会话内「始终允许」追加的规则', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rules-effect-'));
  const filename = require.resolve('@/electron/ai/aiManager');
  const localRequire = createRequire(filename);
  const mod = { exports: {} };
  const seen = [];
  const streamChat = vi.fn(async () => ({ text: 'Done', toolCalls: [], finishReason: 'stop' }));
  const tools = {
    ...require('@/electron/ai/tools/aiTools'),
    createTools: (ctx) => {
      seen.push(ctx.settings.permissionRules.map((r) => ({ action: r.action, resource: r.resource, effect: r.effect })));
      return { definitions: [], invoke: vi.fn() };
    },
  };
  compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename })(
    (id) => id === '@/electron/ai/aiClient' ? { streamChat } : id === '@/electron/ai/tools/aiTools' ? tools : localRequire(id), mod,
  );
  let ai = {
    enabled: true,
    permission: 'ask',
    permissionRules: [{ action: 'shell', resource: 'git status *', effect: 'allow' }],
    services: [{ id: 'svc', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'm' }] }],
    defaultRef: { serviceId: 'svc', modelId: 'm' },
  };
  const store = { dataDir: () => dir, getSettings: () => ({ ai }) };
  const manager = new mod.exports.AiManager({
    store, ssh: { execTarget: () => null }, sessions: new AiSessionStore({ store }), send: () => {},
  });
  const req = { sessionId: 'ai-workspace', convId: 'ws:ais-rules', text: 'check', title: 'Rules' };
  try {
    await manager.turn(req);
    expect(seen[0]).toEqual([{ action: 'shell', resource: 'git status *', effect: 'allow' }]);

    // 会话内「始终允许」只写进会话记录，不改全局设置
    const conv = manager.conversations.get('ai-workspace|' + req.convId);
    manager._rememberRules([{ action: 'shell', resource: 'uptime', effect: 'allow' }], conv);
    expect(ai.permissionRules).toHaveLength(1);

    // 设置页修改全局规则后，已有工作台会话下一轮立即生效，会话追加的规则仍排在后面
    ai = { ...ai, permissionRules: [{ action: 'shell', resource: 'rm *', effect: 'deny' }] };
    await manager.turn({ ...req, text: 'again' });
    expect(seen[1]).toEqual([
      { action: 'shell', resource: 'rm *', effect: 'deny' },
      { action: 'shell', resource: 'uptime', effect: 'allow' },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * aiManager 入口层的 sessionId 校验回归：
 * 工作台伪会话 ai-workspace 必须与普通 ssh- 会话一样放行——
 * 这里用「错误码路径」验证：非法 id 在校验处抛 AI_REQUEST invalid sessionId，
 * 合法 id 走到更深处抛 AI_NO_SERVICE（未配置模型），说明校验已经放行。
 */
function makeMgr(target = null) {
  return new AiManager({
    ssh: { execTarget: () => target },
    store: {
      dataDir: () => '/tmp/nonexistent',
      getSettings: () => ({ ai: { enabled: true, services: [] } }),
      findAsset: () => null,
    },
    sessions: null,
    log: null,
  });
}

const expectCode = (fn, code, msgPart) => {
  try {
    fn();
  } catch (e) {
    expect(e.code).toBe(code);
    if (msgPart) expect(String(e.message)).toContain(msgPart);
    return;
  }
  throw new Error('expected throw ' + code);
};

describe('工作台资产清单限定范围（不允许跨界）', () => {
  const groups = [{ nodes: [
    { id: 'a-1', name: 'web-1', host: '10.0.0.1', aiAccess: 'allow', methods: { ssh: { port: 22 } } },
    { id: 'a-2', name: 'db-1', host: '10.0.0.2', aiAccess: 'allow', methods: { ssh: { port: 22 } } },
    { id: 'a-3', name: 'disabled', host: '10.0.0.3', aiAccess: 'deny', methods: { ssh: { port: 22 } } },
  ] }];

  function listMgr() {
    return new AiManager({
      ssh: { execTarget: () => null, sessions: new Map() },
      store: {
        dataDir: () => '/tmp/nonexistent',
        getSettings: () => ({ ai: { enabled: true, services: [] } }),
        findAsset: () => null,
        getGroups: () => groups,
      },
      sessions: null,
      log: null,
    });
  }

  it('未限定时返回全部已开启 AI 控制的资产', () => {
    expect(listMgr()._sshAssetList().map((r) => r.id)).toEqual(['a-1', 'a-2']);
  });

  it('限定后只返回该批资产，范围外的既看不到也不可达', () => {
    const rows = listMgr()._sshAssetList(new Set(['a-2']));
    expect(rows.map((r) => r.id)).toEqual(['a-2']);
    expect(rows.map((r) => r.name)).toEqual(['db-1']);
  });
});

describe('进行中轮次的现场快照（切回会话不重播/不空白）', () => {
  function mgrWithConv() {
    const mgr = makeMgr();
    const conv = mgr._meta('ai-workspace', 'ws-live:test');
    return { mgr, conv };
  }

  it('think/delta 累积成全文节点，正文与思考分节点', () => {
    const { conv } = mgrWithConv();
    accumulateLive(conv, { type: 'think', state: 'delta', text: '正在检查' });
    accumulateLive(conv, { type: 'think', state: 'delta', text: '磁盘' });
    accumulateLive(conv, { type: 'delta', text: '结果：' });
    accumulateLive(conv, { type: 'delta', text: '正常' });
    expect(conv.liveNodes).toEqual([
      { nk: 'think', text: '正在检查磁盘', running: true },
      { nk: 'say', text: '结果：正常', closed: false },
    ]);
  });

  it('tool 事件收口正文，后续正文另起一段', () => {
    const { conv } = mgrWithConv();
    accumulateLive(conv, { type: 'delta', text: '先看一眼' });
    accumulateLive(conv, { type: 'tool', name: 'run_command', state: 'done', output: 'ok' });
    accumulateLive(conv, { type: 'delta', text: '结论' });
    expect(conv.liveNodes.filter((n) => n.nk === 'say').length).toBe(2);
    expect(conv.liveNodes.find((n) => n.nk === 'cmd').output).toBe('ok');
  });

  it('history 带出 liveNodes 与 turnId，供切回还原', () => {
    const { mgr, conv } = mgrWithConv();
    conv.turnId = 't7';
    accumulateLive(conv, { type: 'delta', text: '进行中正文' });
    const h = mgr.history({ sessionId: 'ai-workspace', convId: 'ws-live:test' });
    expect(h.turnId).toBe('t7');
    expect(h.liveNodes).toEqual([{ nk: 'say', text: '进行中正文', closed: false }]);
  });

  it('切回时，已入记录的正文和压缩检查点不会再出现在现场快照', () => {
    const { mgr, conv } = mgrWithConv();
    mgr.emitTurn(conv, { type: 'delta', text: 'Complete answer' });
    mgr._record(conv, { role: 'ai', text: 'Complete answer' });
    mgr._record(conv, { role: 'compress', moved: 2, from: 100, to: 20 });
    mgr.emitTurn(conv, { type: 'compress', moved: 2, from: 100, to: 20 });
    const history = mgr.history({ sessionId: 'ai-workspace', convId: 'ws-live:test' });
    expect(history.liveNodes).toEqual([]);
    expect(history.record.map((entry) => entry.role)).toEqual(['ai', 'compress']);
  });
});

describe('工作台会话列表的运行中标记', () => {
  it('listSessions 只把正在后台跑的 ws: 会话 id 放进 runningIds', async () => {
    const mgr = new AiManager({
      ssh: { execTarget: () => null },
      store: {
        dataDir: () => '/tmp/nonexistent',
        getSettings: () => ({ ai: { enabled: true, services: [] } }),
        findAsset: () => null,
      },
      sessions: { list: async () => [] },
      log: null,
    });
    mgr._meta('ai-workspace', 'ws:rec-running');
    mgr.conversations.get('ai-workspace|ws:rec-running').running = true;
    mgr._meta('ai-workspace', 'ws:rec-idle');
    const live = mgr._meta('ai-workspace', 'ws-live:temp');
    live.running = true;
    live.recordId = 'rec-multi';
    const r = await mgr.listSessions({ sessionId: 'ai-workspace', convId: 'ws:rec-running' });
    expect(r.runningIds.sort()).toEqual(['rec-multi', 'rec-running']);
    // 多轮会话在 ws-live: 跑，必须把真实槽位映射出来供切回还原现场
    expect(r.runningConvs['ws-live:temp']).toBe('rec-multi');
  });
});

describe('aiManager sessionId 校验（工作台伪会话放行）', () => {
  it('ai-workspace 通过校验进入 _meta 工作台分支', () => {
    const mgr = makeMgr();
    const conv = mgr._meta('ai-workspace');
    expect(conv.meta.assetId).toBe('a-workspace');
    expect(conv.meta.protocol).toBe('workspace');
  });

  it('普通 ssh- 会话仍走 execTarget 解析 meta', () => {
    const mgr = makeMgr({ host: 'h1', port: 22, assetId: 'a-1' });
    const conv = mgr._meta('ssh-abc-123');
    expect(conv.meta.assetId).toBe('a-1');
    expect(conv.meta.protocol).toBe('ssh');
  });

  it('非法 id 一律拒绝', () => {
    const mgr = makeMgr();
    expectCode(() => mgr._meta('bogus'), 'AI_REQUEST', 'invalid sessionId');
    expectCode(() => mgr._meta(''), 'AI_REQUEST', 'invalid sessionId');
    expectCode(() => mgr._meta(123), 'AI_REQUEST', 'invalid sessionId');
  });

  it('工作台按 convKey 分槽：并行会话互不串扰，内嵌 SSH 会话忽略 convKey', () => {
    const mgr = makeMgr();
    const a = mgr._meta('ai-workspace', 'ws-live:a');
    const b = mgr._meta('ai-workspace', 'ws-live:b');
    const c = mgr._meta('ai-workspace', 'ws:r1');
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
    expect(a.convKey).toBe('ws-live:a');
    expect(mgr._meta('ai-workspace', 'ws-live:a')).toBe(a);
    // 不带 convKey 的元数据操作（列表/改名/导出）落到公共槽，不占并行槽
    expect(mgr._meta('ai-workspace')).not.toBe(a);
    // 内嵌会话：sessionId 本身就是身份，convKey 不参与分槽
    expect(mgr._convSlot('ssh-abc', 'ws:1')).toBe('ssh-abc');
    expect(mgr._convSlot('ai-workspace', 'ws:1')).toBe('ai-workspace|ws:1');
    expect(mgr._convSlot('ai-workspace', '')).toBe('ai-workspace');
  });

  it('turn() 放行 ai-workspace：校验通过后因未配置模型抛 AI_NO_SERVICE 而非 invalid sessionId', async () => {
    const mgr = makeMgr();
    await expect(mgr.turn({ sessionId: 'ai-workspace', text: 'hi' })).rejects.toMatchObject({ code: 'AI_NO_SERVICE' });
  });

  it('turn() 对非法 id 仍在入口拒绝', async () => {
    const mgr = makeMgr();
    await expect(mgr.turn({ sessionId: 'nope', text: 'hi' })).rejects.toMatchObject({ code: 'AI_REQUEST' });
  });

  it('steer() 放行 ai-workspace：空消息在更深处抛 empty message', () => {
    const mgr = makeMgr();
    expectCode(() => mgr.steer({ sessionId: 'ai-workspace', text: '' }), 'AI_REQUEST', 'empty message');
  });
});

describe('aiManager 目标范围落盘（工作台 scopeAll 绝不固化）', () => {
  /** turn() 会在模型解析处（AI_NO_SERVICE）停下，正好用来检查停下前 conv.targetAssets 的写法 */
  async function turnAndCatch(req) {
    const mgr = makeMgr();
    let err = null;
    try { await mgr.turn(req); } catch (e) { err = e; }
    expect(err && err.code).toBe('AI_NO_SERVICE');
    return mgr._meta(req.sessionId, req.convId);
  }

  it('工作台「全部资产」范围（scopeAll）不固化 targetAssets——否则切走再切回会被误还原成限定子集', async () => {
    const conv = await turnAndCatch({
      sessionId: 'ai-workspace', convId: 'ws-live:t1', text: 'hi', scopeAll: true,
      targets: ['ssh-a', 'ssh-b'], targetAssets: [],
    });
    expect(conv.targetAssets).toBe(null);
  });

  it.each([false, true])('工作台仅执行已开启 AI 控制的 SSH 目标（scopeAll=%s）', async (scopeAll) => {
    const mgr = makeMgr();
    const assets = [
      { id: 'a-1', aiAccess: 'allow' },
      { id: 'a-2', aiAccess: 'allow' },
      { id: 'a-3', aiAccess: 'deny' },
      { id: 'a-4' },
    ];
    mgr.store.findAsset = (id) => {
      const asset = assets.find((row) => row.id === id);
      return asset ? { asset: { ...asset, methods: { ssh: { port: 22 } } } } : null;
    };
    mgr.ssh.execTarget = (id) => ({ assetId: id.slice(4), host: id });
    mgr.log = { info: vi.fn() };
    const targets = assets.map(({ id }) => 'ssh-' + id);
    const targetAssets = scopeAll ? [] : assets.map(({ id }) => ({ assetId: id }));
    await expect(mgr.turn({
      sessionId: 'ai-workspace', text: 'hi', scopeAll, targets, targetAssets,
    })).rejects.toMatchObject({ code: 'AI_NO_SERVICE' });
    expect(mgr.log.info).toHaveBeenCalledWith('ai', 'ai multi-target turn', expect.objectContaining({
      targets: ['ssh-a-1', 'ssh-a-2'],
    }));
  });

  it('工作台限定子集：按渲染端随请求带来的资产清单落盘', async () => {
    const conv = await turnAndCatch({
      sessionId: 'ai-workspace', convId: 'ws-live:t2', text: 'hi',
      targetAssets: [{ assetId: 'a-1', assetName: '大带宽' }, { assetId: 'a-2', assetName: 'DK' }],
    });
    expect(conv.targetAssets.map((t) => t.assetId)).toEqual(['a-1', 'a-2']);
  });

  it('内嵌单机面板不发 targetAssets：回退用 hosts 推导（slice(1) 剔除宿主）', async () => {
    const mgr = new AiManager({
      ssh: { execTarget: (id) => (id === 'ssh-host' ? { host: 'h0', assetId: 'a-host' } : { host: 'h1', assetId: 'a-1' }) },
      store: { dataDir: () => '/tmp/nonexistent', getSettings: () => ({ ai: { enabled: true, services: [] } }), findAsset: () => null },
      sessions: null, log: null,
    });
    let err = null;
    try { await mgr.turn({ sessionId: 'ssh-host', convId: '', text: 'hi', targets: ['ssh-x1'] }); } catch (e) { err = e; }
    expect(err && err.code).toBe('AI_NO_SERVICE');
    const conv = mgr._meta('ssh-host');
    expect(conv.targetAssets.map((t) => t.assetId)).toEqual(['a-1']);
  });

  it('history() 交出槽位记住的目标范围：切回运行中会话时面板据此还原范围条', () => {
    const mgr = makeMgr();
    const conv = mgr._meta('ai-workspace', 'ws:r9');
    conv.targetAssets = [{ assetId: 'a-1', assetName: '大带宽' }];
    const r = mgr.history({ sessionId: 'ai-workspace', convId: 'ws:r9' });
    expect(r.targetAssets).toEqual([{ assetId: 'a-1', assetName: '大带宽' }]);
    conv.targetAssets = null;
    expect(mgr.history({ sessionId: 'ai-workspace', convId: 'ws:r9' }).targetAssets).toBe(null);
  });

  it('updateSessionTargets：调整范围立即写盘，空清单清空字段（移除后切回不能被旧清单还原）', () => {
    const writes = [];
    const mgr = new AiManager({
      ssh: { execTarget: () => null },
      store: { dataDir: () => '/tmp/nonexistent', getSettings: () => ({ ai: { enabled: true, services: [] } }), findAsset: () => null },
      sessions: {
        setTargetAssets(assetId, protocol, id, targets) {
          writes.push({ assetId, protocol, id, targets });
          return { id };
        },
      },
      log: null,
    });
    // 未落盘的 live 对话：只更新槽位，不写记录
    mgr.updateSessionTargets({ sessionId: 'ai-workspace', convId: 'ws-live:u1', targetAssets: [{ assetId: 'a-1', assetName: '大带宽' }] });
    expect(mgr._meta('ai-workspace', 'ws-live:u1').targetAssets).toEqual([{ assetId: 'a-1', assetName: '大带宽' }]);
    expect(writes).toEqual([]);
    // 已落盘的会话：槽位与记录同步；空清单 = 删除字段
    const conv = mgr._meta('ai-workspace', 'ws:r8');
    conv.recordId = 'ais-r8';
    mgr.updateSessionTargets({ sessionId: 'ai-workspace', convId: 'ws:r8', targetAssets: [{ assetId: 'a-2', assetName: 'DK' }] });
    expect(writes).toEqual([{ assetId: 'a-workspace', protocol: 'workspace', id: 'ais-r8', targets: [{ assetId: 'a-2', assetName: 'DK' }] }]);
    mgr.updateSessionTargets({ sessionId: 'ai-workspace', convId: 'ws:r8', targetAssets: [] });
    expect(conv.targetAssets).toBe(null);
    expect(writes[1].targets).toEqual([]);
  });
});

describe('aiManager 会话侧动作（置顶 / 导出）', () => {
  /** sessions 存根：只实现 pinSession/exportSession 用到的两三个方法 */
  function makeMgrWithSessions() {
    let pinned = false;
    const record = {
      id: 'ais-x', title: '排查磁盘', assetId: 'a-1', assetName: 'web-1', protocol: 'ssh', host: '10.0.0.1', port: 22,
      createdAt: 1700000000000, updatedAt: 1700000100000,
      messages: [
        { role: 'user', text: '磁盘怎么满了？' },
        { role: 'ai', text: '先看占用大户。' },
        { role: 'step', name: 'run_command', command: 'df -h', state: 'done', exitCode: 0, ms: 120, output: '/dev/sda1 90%' },
      ],
    };
    const sessions = {
      pin(assetId, protocol, id, val) {
        expect(assetId).toBe('a-workspace');
        expect(protocol).toBe('workspace');
        expect(id).toBe('ais-x');
        pinned = !!val;
        return { ...record, pinned };
      },
      read(assetId) {
        expect(assetId).toBe('a-workspace');
        return { ...record };
      },
    };
    const mgr = makeMgr();
    mgr.sessions = sessions;
    return { mgr, isPinned: () => pinned };
  }

  it('pinSession 把置顶请求转交给 sessionStore 并回传摘要', () => {
    const { mgr, isPinned } = makeMgrWithSessions();
    const r = mgr.pinSession({ sessionId: 'ai-workspace', id: 'ais-x', pinned: true });
    expect(r.ok).toBe(true);
    expect(isPinned()).toBe(true);
    expect(r.session.pinned).toBe(true);
  });

  it('exportSession 产出 Markdown：标题、命令围栏与退出码都在', () => {
    const { mgr } = makeMgrWithSessions();
    const r = mgr.exportSession({ sessionId: 'ai-workspace', id: 'ais-x' });
    expect(r.title).toBe('排查磁盘');
    expect(r.markdown).toContain('# 排查磁盘');
    expect(r.markdown).toContain('🧑');
    expect(r.markdown).toContain('🤖');
    expect(r.markdown).toContain('df -h');
    expect(r.markdown).toContain('exit=0');
  });

  it('exportSession 把子代理卡与计划卡一并导出，不再静默丢失', () => {
    const { mgr } = makeMgrWithSessions();
    mgr.sessions.read = () => ({
      id: 'ais-x', title: '排查磁盘', assetId: 'a-1', assetName: 'web-1', protocol: 'ssh', host: '10.0.0.1', port: 22,
      createdAt: 1700000000000, updatedAt: 1700000100000,
      messages: [
        { role: 'todo', todos: [{ content: '查占用', status: 'completed' }, { content: '清理', status: 'pending' }] },
        {
          role: 'agent', agentId: 'ag-12345678', task: '查清磁盘占用', steps: 1, state: 'done',
          entries: [
            { k: 'say', text: '范围在 /var' },
            { k: 'step', tool: 'run_command', label: 'df -h', out: '/dev/sda1 90%', elapsed: 120, state: 'done' },
          ],
          summary: '/var 占了九成', ms: 900,
        },
      ],
    });
    const r = mgr.exportSession({ sessionId: 'ai-workspace', id: 'ais-x' });
    expect(r.markdown).toContain('任务计划');
    expect(r.markdown).toContain('- [x] 查占用');
    expect(r.markdown).toContain('- [ ] 清理');
    expect(r.markdown).toContain('子代理');
    expect(r.markdown).toContain('查清磁盘占用');
    expect(r.markdown).toContain('df -h');
    expect(r.markdown).toContain('/dev/sda1 90%');
    expect(r.markdown).toContain('/var 占了九成');
  });

  it('exportSession 记录不存在时抛 AI_SESSION_GONE', () => {
    const { mgr } = makeMgrWithSessions();
    mgr.sessions.read = () => null;
    expectCode(() => mgr.exportSession({ sessionId: 'ai-workspace', id: 'ais-gone' }), 'AI_SESSION_GONE');
  });

  it('历史行操作用行自带的资产身份定位记录，sessionId 为空/非法也能导出', () => {
    const mgr = makeMgr();
    const record = {
      id: 'ais-x', title: '排查磁盘', assetId: 'a-1', assetName: 'web-1', protocol: 'ssh', host: '10.0.0.1', port: 22,
      createdAt: 1700000000000, updatedAt: 1700000100000,
      messages: [{ role: 'user', text: '磁盘怎么满了？' }, { role: 'ai', text: '先看占用大户。' }],
    };
    const seen = [];
    mgr.sessions = {
      read(assetId, protocol, id) { seen.push([assetId, protocol, id]); return { ...record }; },
      pin(assetId, protocol, id) { seen.push([assetId, protocol, id]); return { ...record, pinned: true }; },
      rename(assetId, protocol, id, title) { seen.push([assetId, protocol, id]); return { ...record, title }; },
      remove(assetId, protocol, id) { seen.push([assetId, protocol, id]); },
    };
    const row = { sessionId: '', assetId: 'a-1', protocol: 'ssh', id: 'ais-x' };
    const r = mgr.exportSession(row);
    expect(r.markdown).toContain('# 排查磁盘');
    // 置顶/改名/删除同一套定位，不能因为会话断开就失效
    expect(mgr.pinSession({ ...row, pinned: true }).ok).toBe(true);
    expect(mgr.renameSession({ ...row, title: '新标题' }).ok).toBe(true);
    expect(mgr.removeSession(row).ok).toBe(true);
    expect(seen).toEqual(Array.from({ length: 4 }, () => ['a-1', 'ssh', 'ais-x']));
    // 没有资产身份时仍按 sessionId 回退校验，非法 id 照旧拒绝
    expectCode(() => mgr.exportSession({ sessionId: '', id: 'ais-x' }), 'AI_REQUEST', 'invalid sessionId');
  });

  it('会话级审批级别与模型选择写入记录并在重开会话/重启后恢复', () => {
    const saved = {
      id: 'ais-x', title: '排查磁盘', assetId: 'a-workspace', assetName: 'AI 工作台', protocol: 'workspace',
      host: 'workspace', port: 0, createdAt: 1700000000000, updatedAt: 1700000100000,
      messages: [{ role: 'user', text: '磁盘怎么满了？' }], permission: 'ask', modelRef: { serviceId: 'svc-a', modelId: 'm-1' },
    };
    let writes = 0;
    const calls = [];
    const sessions = {
      read: () => ({ ...saved }),
      write(rec) { writes += 1; return { id: rec.id, title: rec.title }; },
      setOverrides(assetId, protocol, id, patch) {
        calls.push([assetId, protocol, id, patch]);
        if ('permission' in patch) saved.permission = patch.permission;
        if ('modelRef' in patch) saved.modelRef = patch.modelRef;
        return { id, title: saved.title };
      },
    };
    // 新进程：内存里没有任何覆盖，打开记录时应从落盘恢复
    const mgr = makeMgr();
    mgr.sessions = sessions;
    const conv = mgr._meta('ai-workspace', 'ws:ais-x');
    conv.recordId = 'ais-cur';
    conv.record = [{ role: 'user', text: 'x' }];
    const opened = mgr.openSession({ sessionId: 'ai-workspace', convId: 'ws:ais-x', id: 'ais-x' });
    expect(opened.permissionOverride).toBe('ask');
    expect(opened.modelOverride).toEqual({ serviceId: 'svc-a', modelId: 'm-1' });
    expect(writes).toBe(0);
    expect(mgr.history({ sessionId: 'ai-workspace', convId: 'ws:ais-x' })).toMatchObject({
      permissionOverride: 'ask', modelOverride: { serviceId: 'svc-a', modelId: 'm-1' },
    });

    // 改偏好立即写记录，不等下一轮归档
    mgr.setPermission({ sessionId: 'ai-workspace', convId: 'ws:ais-x', permission: 'full' });
    mgr.setModel({ sessionId: 'ai-workspace', convId: 'ws:ais-x', modelRef: { serviceId: 'svc-b', modelId: 'm-2' } });
    expect(calls).toContainEqual(['a-workspace', 'workspace', 'ais-x', { permission: 'full' }]);
    expect(calls).toContainEqual(['a-workspace', 'workspace', 'ais-x', { modelRef: { serviceId: 'svc-b', modelId: 'm-2' } }]);
    expect(saved.permission).toBe('full');
    expect(saved.modelRef).toEqual({ serviceId: 'svc-b', modelId: 'm-2' });

    // 打开一条没有覆盖的旧记录：该槽位不能残留上一条会话的偏好
    saved.permission = undefined;
    saved.modelRef = undefined;
    const plain = mgr.openSession({ sessionId: 'ai-workspace', convId: 'ws:ais-x', id: 'ais-x' });
    expect(plain.permissionOverride).toBe('ask');
    expect(plain.modelOverride).toBeNull();
    expect(mgr.history({ sessionId: 'ai-workspace', convId: 'ws:ais-x' })).toMatchObject({
      permissionOverride: 'ask', modelOverride: null,
    });
  });

  it('openSession 切换会话时不重写已落盘记录：updatedAt 不被刷新，列表顺序稳定', () => {
    const { mgr } = makeMgrWithSessions();
    let writes = 0;
    mgr.sessions.write = () => {
      writes += 1;
      return { id: 'ais-x', title: 't' };
    };
    const conv = mgr._meta('ai-workspace');
    // 当前对话已经落过盘（recordId 非空）：切走时直接读目标记录，不再归档
    conv.recordId = 'ais-cur';
    conv.record = [{ role: 'user', text: 'x' }];
    const r = mgr.openSession({ sessionId: 'ai-workspace', id: 'ais-x' });
    expect(r.ok).toBe(true);
    expect(writes).toBe(0);
    expect(conv.recordId).toBe('ais-x');
  });

  it('openSession 对未落盘的进行中对话仍然就地归档（切换不丢对话）', () => {
    const { mgr } = makeMgrWithSessions();
    const archived = [];
    mgr.sessions.write = (rec) => {
      archived.push(rec.id);
      return { id: rec.id, title: 't' };
    };
    const conv = mgr._meta('ai-workspace');
    conv.recordId = '';
    conv.record = [{ role: 'user', text: '还没落盘的对话' }];
    mgr.openSession({ sessionId: 'ai-workspace', id: 'ais-x' });
    expect(archived).toHaveLength(1);
    expect(conv.recordId).toBe('ais-x');
  });

  it('stopSession 收尾归档不刷新 updatedAt：退出应用不该把所有会话时间刷成关机那一刻', () => {
    const { mgr } = makeMgrWithSessions();
    const touches = [];
    mgr.sessions.write = (rec) => {
      touches.push(rec.touch);
      return { id: 'ais-r9', title: 't' };
    };
    const conv = mgr._meta('ai-workspace', 'ws:r9');
    conv.recordId = 'ais-r9';
    conv.record = [{ role: 'user', text: '早就落过盘的对话' }];
    mgr.stopSession('ai-workspace|ws:r9', 'shutdown');
    expect(touches).toEqual([false]);
  });

  it('_sshAssetList 放行落盘资产节点（节点没有 kind 字段，渲染端的 kind 视图概念不能拿来过滤）', () => {
    const mgr = makeMgr();
    mgr.store.getGroups = () => [{
      id: 'g-1', name: '开发', nodes: [
        { id: 'a-1', name: 'DK本地开发机', host: '10.0.0.5', aiAccess: 'allow', methods: { ssh: { port: 22 } } },
        { id: 'a-2', name: '禁用机', host: '10.0.0.6', aiAccess: 'deny', methods: { ssh: { port: 22 } } },
        { id: 'a-3', name: '无SSH', host: '10.0.0.7', aiAccess: 'allow', methods: {} },
        { id: 'a-4', name: '未设置', host: '10.0.0.8', methods: { ssh: { port: 22 } } },
      ],
    }];
    const rows = mgr._sshAssetList();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: 'a-1', name: 'DK本地开发机', host: '10.0.0.5', ssh: true, sshState: 'unknown' });
    expect(rows[1]).toMatchObject({ id: 'a-3', ssh: false, sshState: 'none' });
  });

  it('scopeAll 提示词：未就绪的资产仍在范围内，明确禁止模型说「不在范围」', () => {
    const mgr = makeMgr();
    mgr.store.getGroups = () => [{
      id: 'g-1', name: '开发', nodes: [
        { id: 'a-1', name: 'web-1', host: '10.0.0.1', aiAccess: 'allow', methods: { ssh: { port: 22 } } },
        { id: 'a-2', name: '模拟服务器11', host: '192.22.3.9', aiAccess: 'allow', methods: { ssh: { port: 22 } } },
      ],
    }];
    const zh = mgr._scopeAllText(false, ['10.0.0.1']);
    expect(zh).toContain('全部');
    expect(zh).toContain('模拟服务器11');
    expect(zh).toContain('在范围');
    const en = mgr._scopeAllText(true, ['10.0.0.1']);
    expect(en).toContain('IN scope');
  });
});
