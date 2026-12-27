import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { toolBatch } = require('@/electron/ai/turn/toolBatch');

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
