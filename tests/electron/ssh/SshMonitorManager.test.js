import { expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SshMonitorManager } = require('../../../electron/ssh/SshMonitorManager');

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
