import { expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { windowBounds, SESSION_WIN, SFTP_WIN } = require('@/electron/windows/geometry');

it.each([
  [1366, 768, 1], [1920, 1080, 1.25], [1920, 1080, 1.5], [1920, 1080, 2],
  [1280, 720, 1.75], [3840, 2160, 2], [1080, 1920, 1.5], [3440, 1440, 1.25],
])('窗口与最小尺寸适合 %i × %i，系统缩放 %f', (w, h, scale) => {
  const width = Math.round(w / scale);
  const height = Math.round(h / scale) - 48;
  const area = { x: -width, y: -100, width, height };
  for (const config of [undefined, SESSION_WIN, SFTP_WIN]) {
    const bounds = windowBounds(area, config);
    expect(bounds.minWidth).toBeLessThanOrEqual(bounds.width);
    expect(bounds.minHeight).toBeLessThanOrEqual(bounds.height);
    expect(bounds.width).toBeLessThanOrEqual(width);
    expect(bounds.height).toBeLessThanOrEqual(height);
    if (!config) continue;
    expect(bounds.x).toBe(area.x + Math.round((width - bounds.width) / 2));
    expect(bounds.y).toBe(area.y + Math.round((height - bounds.height) / 2));
  }
});

it('拖至副屏边缘时，窗口完整落在副屏工作区内', () => {
  const area = { x: -1920, y: 40, width: 1920, height: 1040 };
  expect(windowBounds(area, SESSION_WIN, { x: -1, y: 41 })).toMatchObject({ x: -1140, y: 40 });
  expect(windowBounds(area, SESSION_WIN, { x: -1919, y: 1079 })).toMatchObject({ x: -1920, y: 307 });
});

it('caps the main window startup size and sizes child windows from that baseline', () => {
  const area = { x: 0, y: 0, width: 2560, height: 1392 };
  expect(windowBounds(area)).toEqual({ width: 1500, height: 920, minWidth: 960, minHeight: 600 });
  expect(windowBounds(area, SESSION_WIN)).toMatchObject({ width: 1140, height: 773 });
  expect(windowBounds(area, SFTP_WIN)).toMatchObject({ width: 1230, height: 810 });
});

it('uses the work area proportions when the startup size is below the cap', () => {
  expect(windowBounds({ width: 1707, height: 912 })).toMatchObject({ width: 1494, height: 848 });
});
