import { expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

const require = createRequire(import.meta.url);
const { SshMonitorManager } = require('@/electron/ssh/SshMonitorManager');
const { PowerShellChannel } = require('@/electron/ssh/monitor/PowerShellChannel');

it('PowerShell 通道报错后释放句柄，后续 close 不重复报告错误', async () => {
  const channel = new EventEmitter();
  channel.write = vi.fn();
  channel.close = vi.fn(() => channel.emit('close'));
  channel.destroy = vi.fn();
  const log = { warn: vi.fn() };
  const shell = new PowerShellChannel(channel, 'UTF-8', log);
  const pending = shell.run('fixture', 10000);
  channel.emit('error', new Error('channel failed'));
  await expect(pending).rejects.toMatchObject({ code: 'SSH_MONITOR_CHANNEL_CLOSED' });
  expect(channel.close).toHaveBeenCalledOnce();
  expect(channel.destroy).toHaveBeenCalledOnce();
  expect(log.warn).toHaveBeenCalledOnce();
  expect(shell.alive).toBe(false);
  expect(shell.channel).toBeNull();
  shell.destroy();
  expect(channel.destroy).toHaveBeenCalledOnce();
});

it('停止 Linux 监控时立即取消在途采集并释放通道', async () => {
  const entered = Promise.withResolvers();
  const channel = new EventEmitter();
  channel.close = vi.fn(() => channel.emit('close'));
  channel.destroy = vi.fn();
  const client = new EventEmitter();
  client.exec = (_command, callback) => {
    callback(null, channel);
    entered.resolve();
  };
  const manager = new SshMonitorManager({ ssh: { execTarget: () => ({ host: 'fixture.invalid', client }) } });
  vi.spyOn(manager, 'probe').mockResolvedValue('linux');
  const starting = manager.start('fixture', 5);
  await entered.promise;
  manager.stop('fixture');
  await expect(starting).resolves.toMatchObject({ supported: false, reason: 'not-ready' });
  expect(channel.destroy).toHaveBeenCalledOnce();
  expect(client.listenerCount('close')).toBe(1);
  expect(manager.runners.size).toBe(0);
});

it('取消正在打开的 PowerShell 通道后，迟到通道立即销毁', async () => {
  const abort = new AbortController();
  const client = { exec: vi.fn() };
  const channel = { destroy: vi.fn() };
  const opening = PowerShellChannel.open({ client, signal: abort.signal });
  abort.abort();
  await expect(opening).rejects.toMatchObject({ code: 'SSH_MONITOR_CHANNEL_CLOSED' });
  client.exec.mock.calls[0][1](null, channel);
  expect(channel.destroy).toHaveBeenCalledOnce();
});

it('PowerShell 写入失败时关闭通道，避免在同一通道继续读帧', async () => {
  const channel = new EventEmitter();
  channel.write = vi.fn(() => { throw new Error('write failed'); });
  channel.close = vi.fn();
  channel.destroy = vi.fn();
  const shell = new PowerShellChannel(channel, 'UTF-8');
  await expect(shell.run('fixture', 10000)).rejects.toThrow('write failed');
  expect(channel.destroy).toHaveBeenCalledOnce();
  await expect(shell.run('next', 10000)).rejects.toMatchObject({ code: 'SSH_MONITOR_CHANNEL_CLOSED' });
});

it('Windows 监控重开后首帧不可解析时销毁通道，下次重新初始化', async () => {
  const manager = new SshMonitorManager({ ssh: { execTarget: () => ({ host: 'fixture.invalid' }) } });
  const runner = {
    platform: 'windows', abort: new AbortController(),
    collector: { bootCommand: 'boot', parseBoot: vi.fn().mockReturnValueOnce(null).mockReturnValueOnce({ snapshot: {} }) },
  };
  manager.runners.set('fixture', runner);
  const channels = Array.from({ length: 2 }, () => ({ alive: true, run: vi.fn().mockResolvedValue('fixture'), destroy: vi.fn() }));
  const open = vi.spyOn(PowerShellChannel, 'open').mockResolvedValueOnce(channels[0]).mockResolvedValueOnce(channels[1]);
  try {
    await expect(manager.pollResident('fixture', runner, {})).rejects.toMatchObject({ code: 'SSH_MONITOR_PARSE' });
    expect(runner.shell).toBeNull();
    expect(channels[0].destroy).toHaveBeenCalledOnce();
    await expect(manager.pollResident('fixture', runner, {})).resolves.toMatchObject({ platform: 'windows' });
    expect(channels[1].run).toHaveBeenCalledExactlyOnceWith('boot', 20000);
  } finally {
    open.mockRestore();
    manager.destroyAll();
  }
});

it.each(['partial-line', 'many-lines'])('PowerShell 采集超出帧大小时释放通道与缓冲 (%s)', async (mode) => {
  const channel = new EventEmitter();
  channel.write = vi.fn();
  channel.close = vi.fn();
  channel.destroy = vi.fn();
  const shell = new PowerShellChannel(channel, 'UTF-8');
  const frame = shell.run('fixture', 10000);
  const text = mode === 'partial-line' ? 'x'.repeat(65536) : 'fixture\n'.repeat(8192);
  for (let i = 0; i < 17; i += 1) channel.emit('data', Buffer.from(text));
  await expect(frame).rejects.toMatchObject({ code: 'SSH_MONITOR_OUTPUT_LIMIT' });
  expect(channel.destroy).toHaveBeenCalledOnce();
  expect(shell.tail).toBe('');
  expect(shell.pending).toBeNull();
});

it('停止监控后忽略迟到的探测结果，不发起采集', async () => {
  const probe = Promise.withResolvers();
  const exec = vi.fn((_command, callback) => callback(new Error('unexpected command')));
  const manager = new SshMonitorManager({
    ssh: { execTarget: () => ({ host: 'fixture.invalid', client: { exec } }) },
  });
  vi.spyOn(manager, 'probe').mockReturnValue(probe.promise);
  const start = manager.start('fixture', 5);
  manager.stop('fixture');
  probe.resolve('linux');
  await expect(start).resolves.toMatchObject({ supported: false, reason: 'not-ready' });
  expect(exec).not.toHaveBeenCalled();
  expect(manager.runners.size).toBe(0);
});

it('探测完成但首帧仍在等待时，修改间隔不会启动额外的采集通道', async () => {
  vi.useFakeTimers();
  const manager = new SshMonitorManager({ ssh: { execTarget: () => ({ host: 'fixture.invalid' }) } });
  const entered = Promise.withResolvers();
  const firstFrame = Promise.withResolvers();
  vi.spyOn(manager, 'probe').mockResolvedValue('windows');
  const open = vi.spyOn(manager, 'openResident').mockImplementation(() => {
    entered.resolve();
    return firstFrame.promise;
  });
  const initial = manager.start('fixture', 5);
  try {
    await entered.promise;
    const finished = vi.fn();
    const changed = manager.start('fixture', 1).then(finished);
    await vi.advanceTimersByTimeAsync(1100);
    expect(open).toHaveBeenCalledOnce();
    expect(finished).not.toHaveBeenCalled();
    const snapshot = { cpu: {} };
    firstFrame.resolve(snapshot);
    await expect(initial).resolves.toMatchObject({ snapshot, intervalSec: 1 });
    await changed;
    expect(finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ snapshot, intervalSec: 1 }));
  } finally {
    firstFrame.resolve(null);
    manager.destroyAll();
    vi.useRealTimers();
  }
});
