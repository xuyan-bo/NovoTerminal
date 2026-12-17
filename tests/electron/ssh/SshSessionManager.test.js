import { expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

it('SSH 页签在远端 shell 建立期间换宿主后，将最新尺寸应用到 PTY', async () => {
  const requested = Promise.withResolvers();
  const channel = new EventEmitter();
  channel.setWindow = vi.fn();
  channel.destroy = vi.fn();
  const transport = new EventEmitter();
  transport.close = vi.fn();
  transport.ready = Promise.resolve({ shell: (options, x11, reply) => requested.resolve({ options, reply }) });
  const stub = vi.spyOn(require('../../../electron/ssh/connection'), 'createSshConnection').mockReturnValue(transport);
  let manager;
  try {
    const { SshSessionManager } = require('../../../electron/ssh/SshSessionManager');
    manager = new SshSessionManager({});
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
  } finally {
    manager?.destroyAll();
    stub.mockRestore();
  }
});
