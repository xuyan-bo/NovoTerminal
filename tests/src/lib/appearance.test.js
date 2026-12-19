import { beforeEach, describe, expect, it } from 'vitest';
import {
  ACCENT_PRESETS,
  BG_PRESETS,
  FONT_SCALES,
  UI_OPACITY_MIN,
  adaptAccentToMode,
  applyAppearance,
  backgroundImageSrc,
  buildCustomPreset,
  defaultPresetId,
  findBgPreset,
  hexToRgb,
  hexToRgba,
  mixHex,
  reapplyAppearance,
} from '@/src/lib/appearance';

const HEX6 = /^#[0-9a-f]{6}$/;

/**
 * applyAppearance 只碰 documentElement 的 classList 与 style.setProperty，
 * 以及可选的 #app 与 matchMedia；用最小假实现记录写入结果，避免为此引入 jsdom。
 */
function fakeDom(prefersLight) {
  const vars = new Map();
  const classes = new Set();
  const root = {
    classList: {
      toggle: (name, on) => {
        if (on) classes.add(name);
        else classes.delete(name);
      },
    },
    style: { setProperty: (key, value) => vars.set(key, String(value)) },
  };
  globalThis.document = { documentElement: root, getElementById: () => null };
  globalThis.window = { matchMedia: () => ({ matches: !!prefersLight }) };
  return { vars, classes };
}

describe('外观预设表', () => {
  it('背景预设按明暗各 9 套，id 唯一且颜色字段都是 6 位色值', () => {
    const dark = BG_PRESETS.filter((p) => p.mode === 'dark');
    const light = BG_PRESETS.filter((p) => p.mode === 'light');
    expect(dark).toHaveLength(9);
    expect(light).toHaveLength(9);
    expect(new Set(BG_PRESETS.map((p) => p.id)).size).toBe(BG_PRESETS.length);
    for (const p of BG_PRESETS) {
      for (const key of ['accent', 'bgApp', 'bgPanel', 'bgElevated', 'bgHover', 'border']) {
        expect(p[key], `${p.id}.${key}`).toMatch(HEX6);
      }
    }
  });

  it('主题色候选深色与浅色各 8 个，不超过两行色块网格', () => {
    expect(ACCENT_PRESETS.filter((a) => a.mode === 'dark')).toHaveLength(8);
    expect(ACCENT_PRESETS.filter((a) => a.mode === 'light')).toHaveLength(8);
    for (const a of ACCENT_PRESETS) expect(a.hex, a.zh).toMatch(HEX6);
    expect(ACCENT_PRESETS.some((a) => a.zh === '暖灰')).toBe(false);
  });

  it('切换明暗时把内置推荐主题色映射到新明暗的同槽位色值，默认色与自定义色原样保留', () => {
    expect(adaptAccentToMode('', true)).toBe('');
    expect(adaptAccentToMode('#3fb950', true)).toBe('#2f9e44');
    expect(adaptAccentToMode('#2563eb', false)).toBe('#3b82f6');
    expect(adaptAccentToMode('#123456', true)).toBe('#123456');
    expect(adaptAccentToMode('garbage', false)).toBe('garbage');
  });

  it('默认预设与默认明暗归属一致，避免回退时套错主题', () => {
    const darkDefault = findBgPreset(defaultPresetId(false));
    const lightDefault = findBgPreset(defaultPresetId(true));
    expect(darkDefault && darkDefault.mode).toBe('dark');
    expect(lightDefault && lightDefault.mode).toBe('light');
    expect(findBgPreset('no-such-preset')).toBe(null);
  });
});

describe('自定义背景预设', () => {
  it('按底色亮度决定明暗，分界在 140 与 141 之间', () => {
    expect(buildCustomPreset('#8c8c8c').mode).toBe('dark');
    expect(buildCustomPreset('#8d8d8d').mode).toBe('light');
    expect(buildCustomPreset('#ffffff').mode).toBe('light');
    expect(buildCustomPreset('#000000').mode).toBe('dark');
  });

  it('非法色值回落到默认底色而不是抛出', () => {
    const p = buildCustomPreset('not-a-color');
    expect(p.id).toBe('custom');
    expect(p.bgApp).toBe('#131619');
    expect(p.mode).toBe('dark');
  });

  it('三位色值先展开再参与计算', () => {
    expect(buildCustomPreset('#fff').bgApp).toBe('#ffffff');
    expect(buildCustomPreset('#000').bgApp).toBe('#000000');
  });

  it('面板与描边由底色混出来，深色更亮、浅色更亮', () => {
    const dark = buildCustomPreset('#101010');
    expect(dark.bgPanel).not.toBe(dark.bgApp);
    const light = buildCustomPreset('#f0f0f0');
    expect(light.bgHover).not.toBe(light.bgApp);
  });
});

describe('颜色工具', () => {
  it('hexToRgb 支持三位与六位，非法值按黑色处理', () => {
    expect(hexToRgb('#ff8000')).toEqual({ r: 255, g: 128, b: 0 });
    expect(hexToRgb('#0f0')).toEqual({ r: 0, g: 255, b: 0 });
    expect(hexToRgb('')).toEqual({ r: 0, g: 0, b: 0 });
    expect(hexToRgb('#12345')).toEqual({ r: 0, g: 0, b: 0 });
  });

  it('hexToRgba 把 alpha 夹到 0~1 并保留三位小数', () => {
    expect(hexToRgba('#ff0000', 0.5)).toBe('rgba(255, 0, 0, 0.5)');
    expect(hexToRgba('#ff0000', 2)).toBe('rgba(255, 0, 0, 1)');
    expect(hexToRgba('#ff0000', -1)).toBe('rgba(255, 0, 0, 0)');
    expect(hexToRgba('#ff0000', 0.1234)).toBe('rgba(255, 0, 0, 0.123)');
  });

  it('mixHex 端点精确、比例越界按边界处理', () => {
    expect(mixHex('#000000', '#ffffff', 0)).toBe('#000000');
    expect(mixHex('#000000', '#ffffff', 1)).toBe('#ffffff');
    expect(mixHex('#000000', '#ffffff', 0.5)).toBe('#808080');
    expect(mixHex('#000000', '#ffffff', -1)).toBe('#000000');
    expect(mixHex('#000000', '#ffffff', 2)).toBe('#ffffff');
  });
});

describe('背景图地址', () => {
  it('空值回空串，自定义协议地址对文件名做转义', () => {
    expect(backgroundImageSrc('')).toBe('');
    expect(backgroundImageSrc(null)).toBe('');
    expect(backgroundImageSrc('wall paper.png')).toBe('novo-bg://local/wall%20paper.png');
    expect(backgroundImageSrc('data:image/png;base64,AAA')).toBe('data:image/png;base64,AAA');
  });
});

describe('applyAppearance', () => {
  beforeEach(() => {
    fakeDom(false);
  });

  it('预设明暗与当前主题不一致时回退到同明暗的默认预设', () => {
    const dark = applyAppearance({ theme: 'dark', bgPreset: 'bright' });
    expect(dark.light).toBe(false);
    expect(dark.preset.id).toBe('night');

    fakeDom(false);
    const light = applyAppearance({ theme: 'light', bgPreset: 'night' });
    expect(light.light).toBe(true);
    expect(light.preset.id).toBe('bright');
  });

  it('system 主题跟随系统偏好，未指定预设时用默认预设', () => {
    fakeDom(true);
    const r = applyAppearance({ theme: 'system', bgPreset: '' });
    expect(r.light).toBe(true);
    expect(r.preset.id).toBe('bright');
  });

  it('不透明度 0 是合法值，不能被当成未设置', () => {
    const dom = fakeDom(false);
    applyAppearance({ theme: 'dark', bgPreset: 'night', uiOpacity: 0 });
    expect(UI_OPACITY_MIN).toBe(0);
    expect(dom.vars.get('--bg-app')).toMatch(/, 0\)$/);
    // 浮层不跟随不透明度，始终给不透明底色
    expect(dom.vars.get('--bg-app-solid')).toBe('#0a0b0d');
  });

  it('非法不透明度回落 1，非法主题色回落预设色', () => {
    const dom = fakeDom(false);
    const r = applyAppearance({ theme: 'dark', bgPreset: 'night', uiOpacity: 'abc', accentColor: 'red' });
    expect(dom.vars.get('--bg-app')).toMatch(/, 1\)$/);
    expect(r.accent).toBe('#5b8cff');
    expect(dom.vars.get('--el-color-primary')).toBe('#5b8cff');
  });

  it('自定义背景自己决定明暗，文本色跟着底色走', () => {
    const dom = fakeDom(false);
    const r = applyAppearance({ theme: 'dark', bgPreset: 'custom', bgCustom: '#ffffff' });
    expect(r.preset.id).toBe('custom');
    expect(r.preset.mode).toBe('light');
    expect(dom.vars.get('--text')).toBe('#171a1f');
  });

  it('字体档位写成 CSS 变量，未知档位回落标准', () => {
    const dom = fakeDom(false);
    applyAppearance({ theme: 'dark', fontSize: 'bold' });
    expect(dom.vars.get('--fs-scale')).toBe(String(FONT_SCALES.bold.scale));
    expect(dom.vars.get('--fs-weight')).toBe(String(FONT_SCALES.bold.weight));

    const fallback = fakeDom(false);
    applyAppearance({ theme: 'dark', fontSize: 'huge' });
    expect(fallback.vars.get('--fs-scale')).toBe('1');
    expect(fallback.vars.get('--fs-weight')).toBe('400');
  });

  it('系统明暗翻转后按最近一次设置重贴，跟随系统的背景换成同明暗预设', () => {
    fakeDom(false);
    const dark = applyAppearance({ theme: 'system', bgPreset: 'night' });
    expect(dark.preset.id).toBe('night');

    // 切到「跟随系统」时主进程改完 themeSource 才真正跟随系统，这一刻靠 reapplyAppearance 重贴
    const dom = fakeDom(true);
    reapplyAppearance();
    expect(dom.vars.get('--bg-app-solid')).toBe(findBgPreset('bright').bgApp);
    expect(dom.vars.get('--text')).toBe('#171a1f');
  });
});
