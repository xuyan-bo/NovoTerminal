import { expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mainWinSize, sizedTo, SESSION_WIN, SFTP_WIN } = require('@/electron/windows/geometry');

it.each([SESSION_WIN, SFTP_WIN])('keeps child windows inside a small work area', (config) => {
  const area = { width: 720, height: 480 };
  expect(sizedTo(mainWinSize(area), config)).toEqual(area);
});

it('uses work area dimensions for the host and host dimensions for child windows', () => {
  const main = mainWinSize({ width: 1920, height: 1080 });
  expect(main).toEqual({ width: 1680, height: 969 });
  expect(sizedTo(main, SESSION_WIN)).toEqual({ width: 1277, height: 814 });
  expect(sizedTo(main, SFTP_WIN)).toEqual({ width: 1378, height: 853 });
});
