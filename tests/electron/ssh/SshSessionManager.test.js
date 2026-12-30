import { expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

it('输入后的首批输出立即发送，后续输出在同一事件循环合批', () => {
  const TerminalOutput = require('@/electron/session/TerminalOutput');
  const send = vi.fn();
  const output = new TerminalOutput(send);
  vi.useFakeTimers();
  try {
    output.push('pending');
    output.prioritizeNext();
    output.push('echo');
    expect(send).toHaveBeenCalledExactlyOnceWith('pendingecho');
    expect(vi.getTimerCount()).toBe(0);

    output.push('A');
    output.push('B');
    expect(send).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(0);
    expect(send.mock.calls).toEqual([['pendingecho'], ['AB']]);
    expect(output.replay().join('')).toBe('pendingechoAB');
  } finally {
    output.clearPending();
    vi.useRealTimers();
  }
});

it('单次超大输出完整发送，但历史仅保留上限内的尾部且不截断字符', () => {
  const TerminalOutput = require('@/electron/session/TerminalOutput');
  const send = vi.fn();
  const output = new TerminalOutput(send);
  const text = 'old' + '😀' + 'x'.repeat(512 * 1024 - 1);
  output.push(text);
  expect(send.mock.calls[0][0].text).toBe(text);
  expect(output.chars).toBeLessThanOrEqual(512 * 1024);
  expect(output.replay().join('')).toBe('x'.repeat(512 * 1024 - 1));
});

it('终端积压到上限后暂停读取，只在消费确认或换宿主后恢复', () => {
  const TerminalOutput = require('@/electron/session/TerminalOutput');
  const send = vi.fn();
  const flow = vi.fn();
  const output = new TerminalOutput(send, flow);
  const chunk = 'x'.repeat(32 * 1024);
  for (let i = 0; i < 16; i++) output.push(chunk);
  expect(flow.mock.calls).toEqual([[true]]);
  output.acknowledge(output.sent + 1);
  output.acknowledge(64 * 1024);
  expect(flow.mock.calls).toEqual([[true]]);
  const first = send.mock.calls.at(-1)[0].ack;
  output.acknowledge(first);
  expect(flow.mock.calls).toEqual([[true], [false]]);
  for (let i = 0; i < 16; i++) output.push(chunk);
  output.releaseOwner();
  output.acknowledge(first);
  expect(flow.mock.calls).toEqual([[true], [false], [true], [false]]);
  expect(output.replay().join('')).toBe(chunk.repeat(16));
});

it('输出历史按字符限额淘汰最早分片，并按原顺序回放', () => {
  const TerminalOutput = require('@/electron/session/TerminalOutput');
  const output = new TerminalOutput(() => {});
  const chunks = Array.from({ length: 2400 }, (_, index) => String(index).padStart(4, '0').repeat(128));
  try {
    chunks.forEach((chunk) => output.push(chunk));
    const replay = output.replay();
    expect(replay).toHaveLength(16);
    expect(replay.join('')).toBe(chunks.slice(-1024).join(''));
  } finally {
    output.clearPending();
  }
});

it('60 万个短分片合并为少量历史块，未发送的尾部也能正确回放', () => {
  const TerminalOutput = require('@/electron/session/TerminalOutput');
  const output = new TerminalOutput(() => {});
  const cycle = '0123456789abcdefghijklmnopqrstuv';
  const text = cycle.repeat(18750) + '最近😀';
  try {
    for (let i = 0; i < text.length - '最近😀'.length; i++) {
      output.push(text[i]);
      if (i % 32 === 31) output.flush();
    }
    output.push('最近😀');
    const expected = text.slice(-512 * 1024);
    expect(output.chunks.length).toBeLessThan(24);
    expect(output.replay().join('')).toBe(expected);
    output.flush();
    expect(output.replay().join('')).toBe(expected);
  } finally {
    output.clearPending();
  }
});

it('SSH 页签交接保留最新 PTY 尺寸和合批输出顺序', async () => {
  const requested = Promise.withResolvers();
  const channel = new EventEmitter();
  channel.setWindow = vi.fn();
  channel.destroy = vi.fn();
  channel.write = vi.fn();
  const transport = new EventEmitter();
  transport.close = vi.fn();
  transport.ready = Promise.resolve({ shell: (options, x11, reply) => requested.resolve({ options, reply }) });
  const stub = vi.spyOn(require('@/electron/ssh/connection'), 'createSshConnection').mockReturnValue(transport);
  let manager;
  const send = vi.fn();
  vi.useFakeTimers();
  try {
    const { SshSessionManager } = require('@/electron/ssh/SshSessionManager');
    manager = new SshSessionManager({ send });
    const sessionId = 'ssh-fixture';
    const connecting = manager.connect({ requestId: sessionId, ownerId: 1, cols: 120, rows: 32 });
    const { options, reply } = await requested.promise;
    expect(options).toMatchObject({ cols: 120, rows: 32 });
    expect(manager.transferOwner(sessionId, 2)).toBe(true);
    expect(manager.resize(sessionId, 80, 24)).toBe(true);
    expect(channel.setWindow).not.toHaveBeenCalled();

    reply(null, channel);
    await expect(connecting).resolves.toMatchObject({ sessionId });
    expect(channel.setWindow).toHaveBeenCalledExactlyOnceWith(24, 80, 0, 0);
    expect(manager.resize(sessionId, 80, 24)).toBe(true);
    expect(channel.setWindow).toHaveBeenCalledOnce();

    send.mockClear();
    channel.emit('data', Buffer.from('A'));
    channel.emit('data', Buffer.from('B'));
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledExactlyOnceWith('ssh:data:' + sessionId, 'AB', 2);

    channel.emit('data', Buffer.from('C'));
    manager.transferOwner(sessionId, 3);
    expect(send).toHaveBeenLastCalledWith('ssh:data:' + sessionId, 'C', 2);
    expect(manager.tail(sessionId).chunks.join('')).toBe('ABC');

    expect(manager.write(sessionId, 'k')).toBe(true);
    expect(channel.write).toHaveBeenCalledExactlyOnceWith(Buffer.from('k'));
    channel.emit('data', Buffer.from('k'));
    expect(send).toHaveBeenLastCalledWith('ssh:data:' + sessionId, 'k', 3);

    channel.emit('data', Buffer.from('D'));
    manager.disconnect(sessionId);
    expect(send.mock.calls.slice(-2)).toEqual([
      ['ssh:data:' + sessionId, 'D', 3],
      ['ssh:state', { sessionId, type: 'ended' }, 3],
    ]);
    await vi.runAllTimersAsync();
    expect(send).toHaveBeenCalledTimes(5);
  } finally {
    manager?.destroyAll();
    stub.mockRestore();
    vi.useRealTimers();
  }
});
