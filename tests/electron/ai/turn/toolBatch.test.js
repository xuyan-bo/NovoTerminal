import { createRequire } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { runAgentTurns } = require('@/electron/ai/turn/aiRuntime');
const { toolDefinitions } = require('@/electron/ai/tools/toolCatalog');
const { toolBatch } = require('@/electron/ai/turn/toolBatch');

it('starts all four explore calls before any finishes and returns a result for each', async () => {
  const ids = ['a', 'b', 'c', 'd'];
  const started = [];
  const startsAtCompletion = [];
  const turn = {
    conv: { liveNodes: [] },
    context: { appendToolBatch: vi.fn() },
    model: { model: 'fixture' },
    tools: { invoke: async ({ id }) => {
      started.push(id);
      await setImmediate();
      startsAtCompletion.push(started.length);
      return { channel: 'agent', text: 'result ' + id, failed: id === 'a' };
    } },
    abort: new AbortController(),
    emitHostHealth: vi.fn(),
  };
  const toolCalls = ids.map((id) => ({ name: 'explore', id, args: { task: 'inspect host ' + id } }));
  await runAgentTurns({
    model: turn.model,
    definitions: toolDefinitions({ settings: {} }, [], null, () => '').filter(({ function: tool }) => tool.name === 'explore'),
    maxTurns: 1,
    signal: turn.abort.signal,
    request: async () => toolBatch(turn, { toolCalls }, 0),
  });
  expect(started).toEqual(ids);
  expect(startsAtCompletion).toEqual([4, 4, 4, 4]);
  expect(turn.context.appendToolBatch.mock.calls[0][0].slice(1)).toEqual(ids.map((id) => ({
    role: 'tool', tool_call_id: id, content: 'result ' + id, isError: id === 'a',
  })));
});

it('pairs every canceled call with a tool response without invoking the tool', async () => {
  const turn = {
    context: { appendToolBatch: vi.fn() },
    conv: { liveNodes: [] },
    model: {},
    tools: { invoke: vi.fn() },
    abort: new AbortController(),
    settings: { permission: 'ask' },
    hosts: [],
    sessionId: 'fixture',
    emitHostHealth: vi.fn(),
    emit: vi.fn(),
    record: vi.fn(),
  };
  const toolCalls = ['a', 'b'].map((id) => ({ name: 'read_file', id, args: { file_path: '/' + id } }));
  const batch = toolBatch(turn, { text: 'Reading files', toolCalls }, 0);
  turn.abort.abort();
  batch.record(await Promise.all(toolCalls.map((call) => batch.execute(call))));
  expect(turn.tools.invoke).not.toHaveBeenCalled();
  expect(turn.record).toHaveBeenCalledTimes(2);
  expect(turn.record).toHaveBeenCalledWith(expect.objectContaining({ state: 'stopped' }));
  expect(turn.context.appendToolBatch.mock.calls[0][0]).toMatchObject([
    { role: 'assistant', content: 'Reading files' },
    { role: 'tool', tool_call_id: 'a', isError: true },
    { role: 'tool', tool_call_id: 'b', isError: true },
  ]);
});
