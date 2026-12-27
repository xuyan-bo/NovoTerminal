import { createRequire } from 'node:module';
import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { resolveTargets } = require('@/electron/ai/turn/targets');

it('keeps a revoked workspace scope empty even when another connected host allows AI', () => {
  const result = resolveTargets({
    sessionId: 'ai-workspace',
    workspace: true,
    savedWorkspace: { targetAssets: [{ assetId: 'a' }] },
    req: { targets: ['ssh-a', 'ssh-b'] },
    ssh: { execTarget: (id) => ({ host: id, assetId: id.slice(4) }) },
    store: {
      findAsset: (id) => ({ asset: { name: id, aiAccess: id === 'a' ? 'deny' : 'allow', methods: { ssh: {} } } }),
    },
    limit: 16,
  });
  expect(result.allowedWorkspaceScope).toEqual([]);
  expect(result.hosts).toEqual([]);
});
