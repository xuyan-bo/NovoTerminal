import { expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolveAdvanced, mapRdpDisplay } = require('@/electron/session/advanced');

it('isolates defaults and limits persisted options to known protocols and keys', () => {
  const first = resolveAdvanced('RDP', { client: 'mstsc', resolution: ' ', ignored: 1 });
  expect(first).toMatchObject({ client: 'mstsc', resolution: 'auto' });
  expect(first).not.toHaveProperty('ignored');
  expect(resolveAdvanced('rdp').client).toBe('');
  expect(resolveAdvanced('__proto__')).toEqual({});
  expect(resolveAdvanced('unknown', { host: 'unused' })).toEqual({});
});

it('maps fixed and automatic RDP display settings', () => {
  expect(mapRdpDisplay()).toEqual({ mode: 'fullscreen', multimon: false, promptCredentials: false });
  expect(mapRdpDisplay({ resolution: '1440x900', monitors: 'multi', screenMode: 'window' }))
    .toEqual({ mode: 'window', multimon: true, promptCredentials: false, width: 1440, height: 900 });
});
