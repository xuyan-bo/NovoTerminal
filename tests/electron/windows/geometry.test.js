import { expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mainWinSize, sizedTo, SESSION_WIN, SFTP_WIN } = require('@/electron/windows/geometry');

it.each([SESSION_WIN, SFTP_WIN])('keeps child windows inside a small work area', (config) => {
  const area = { width: 720, height: 480 };
  expect(sizedTo(mainWinSize(area), config)).toEqual(area);
});

it('caps the main window startup size and sizes child windows from that baseline', () => {
  const main = mainWinSize({ width: 2560, height: 1392 });
  expect(main).toEqual({ width: 1500, height: 840 });
  expect(sizedTo(main, SESSION_WIN)).toEqual({ width: 1140, height: 706 });
  expect(sizedTo(main, SFTP_WIN)).toEqual({ width: 1230, height: 739 });
});

it('uses the work area proportions when the startup size is below the cap', () => {
  expect(mainWinSize({ width: 1707, height: 912 })).toEqual({ width: 1494, height: 818 });
});
