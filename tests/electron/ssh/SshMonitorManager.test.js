import { expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

const require = createRequire(import.meta.url);
const { SshMonitorManager } = require('@/electron/ssh/SshMonitorManager');

it('PowerShell 通道报错后释放句柄，后续 close 不重复报告错误', async () => {
  const { PowerShellChannel } = require('@/electron/ssh/monitor/PowerShellChannel');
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
