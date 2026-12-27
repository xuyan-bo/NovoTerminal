import { describe, expect, it } from 'vitest';
import {
  normalizeDashboard, DASH_COLS, boardHeight, compact, metrics, normalizeLayout, placeItem, rectOf, appendItem,
} from '@/src/lib/dashGrid';
import { DASH_DEFAULT_LAYOUT } from '@/src/lib/dashWidgets';

const item = (id, x, y, w, h) => ({ id, x, y, w, h });

/** 合法的布局：没有任何两张卡片重叠 */
function overlaps(layout) {
  for (let i = 0; i < layout.length; i += 1) {
    for (let j = i + 1; j < layout.length; j += 1) {
      const a = layout[i];
      const b = layout[j];
      const hit = !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
      if (hit) return `${a.id} × ${b.id}`;
    }
  }
  return '';
}

describe('dashGrid 像素换算', () => {
  it('按列宽与间距还原矩形，容器高度贴到最后一行', () => {
    const m = metrics(1330);
    // (1330 - 10*11) / 12 = 101.67；步进 = 111.67
    expect(m.colStep).toBeCloseTo(m.colW + 10, 5);
    const box = rectOf(item('a', 1, 2, 4, 3), m);
    expect(box.left).toBeCloseTo(m.colStep, 5);
    expect(box.top).toBeCloseTo(2 * m.rowStep, 5);
    expect(box.width).toBeCloseTo(4 * m.colStep - 10, 5);
    expect(boardHeight([item('a', 0, 0, 12, 3)], m)).toBeCloseTo(3 * m.rowStep - 10, 5);
    expect(boardHeight([], m)).toBe(0);
  });
});

describe('dashGrid 压缩与避让', () => {
  it('缺失或损坏的高度回落组件默认值，不传播 NaN', () => {
    for (const height of [undefined, 'broken', NaN, Infinity]) {
      const layout = normalizeLayout([item('assets', 0, 0, 4, height)]);
      expect(layout).toEqual([item('assets', 0, 0, 4, 7)]);
    }
  });

  it('大坐标的空隙压缩仍保持左右分栏及上下遮挡关系', () => {
    const layout = compact([item('a', 0, 0, 6, 4), item('b', 6, 1e12, 6, 3), item('c', 0, 1e12 + 1, 12, 2)]);
    expect(layout.map(({ id, y }) => [id, y])).toEqual([['a', 0], ['b', 0], ['c', 4]]);
  });

  it('非有限坐标归一后不会卡住压缩，也不保留非法值', () => {
    expect(normalizeLayout([item('assets', 0, Infinity, 4, 7)])).toEqual([item('assets', 0, 0, 4, 7)]);
  });

  it('竖直压缩把下面的卡片顶到没有空洞的位置', () => {
    const out = compact([item('a', 0, 5, 6, 3)]);
    expect(out[0].y).toBe(0);
  });

  it('同一行的两张互不相干，压缩不会把它们叠在一起', () => {
    const out = compact([item('a', 0, 3, 4, 3), item('b', 4, 3, 4, 3)]);
    expect(overlaps(out)).toBe('');
    expect(out.map((it) => it.y)).toEqual([0, 0]);
  });

  it('拖到别人身上时把对方推开，且整版仍然不重叠', () => {
    const layout = [item('aiSummary', 0, 0, 6, 7), item('audit', 0, 7, 6, 7)];
    const out = placeItem(layout, 'audit', { x: 0, y: 0 });
    expect(overlaps(out)).toBe('');
    expect(out.find((it) => it.id === 'audit').y).toBe(0);
    expect(out.find((it) => it.id === 'aiSummary').y).toBe(7);
  });

  it('移动后旧位置留下的空洞被后续压缩填上', () => {
    const layout = [item('aiSummary', 0, 0, 6, 7), item('audit', 0, 7, 6, 7), item('monitor', 6, 0, 6, 7)];
    const out = placeItem(layout, 'audit', { x: 6, y: 14 });
    expect(overlaps(out)).toBe('');
    // monitor 原本在右上角，audit 挪到右下后仍贴到 monitor 下面，不留空洞
    expect(out.find((it) => it.id === 'monitor').y).toBe(0);
    expect(out.find((it) => it.id === 'audit').y).toBe(7);
  });

  it('缩放受卡片的宽高上下限约束，且不越出 12 列', () => {
    const layout = [item('monitor', 0, 0, 12, 7)];
    expect(placeItem(layout, 'monitor', { w: 40, h: 99 })[0]).toMatchObject({ w: 12, h: 16 });
    expect(placeItem(layout, 'monitor', { w: 1, h: 1 })[0]).toMatchObject({ w: 6, h: 5 });
    const small = item('recent', 10, 0, 4, 7);
    const out = placeItem([small], 'recent', { w: 4, x: 11 });
    expect(out[0].x + out[0].w).toBeLessThanOrEqual(DASH_COLS);
  });
});

describe('dashGrid 拖动换位', () => {
  it('同一排里往左拖：和左边的卡片换位置，而不是把它顶到下一行', () => {
    const layout = [item('assets', 0, 0, 4, 7), item('recent', 4, 0, 4, 7), item('audit', 8, 0, 4, 7)];
    const out = placeItem(layout, 'recent', { x: 0, y: 0 }, { dir: { x: -4, y: 0 } });
    expect(overlaps(out)).toBe('');
    expect(out.find((it) => it.id === 'recent')).toMatchObject({ x: 0, y: 0 });
    expect(out.find((it) => it.id === 'assets')).toMatchObject({ x: 4, y: 0 });
    expect(out.find((it) => it.id === 'audit')).toMatchObject({ x: 8, y: 0 });
  });

  it('同一排里往右拖：和右边的卡片换位置', () => {
    const layout = [item('assets', 0, 0, 4, 7), item('recent', 4, 0, 4, 7), item('audit', 8, 0, 4, 7)];
    const out = placeItem(layout, 'recent', { x: 8, y: 0 }, { dir: { x: 4, y: 0 } });
    expect(overlaps(out)).toBe('');
    expect(out.find((it) => it.id === 'recent').x).toBe(8);
    expect(out.find((it) => it.id === 'audit').x).toBe(4);
  });

  it('往下拖：上面的卡片让到空出来的位置，两块立刻交换', () => {
    const layout = [item('aiSummary', 0, 0, 6, 7), item('audit', 0, 7, 6, 7)];
    const out = placeItem(layout, 'aiSummary', { x: 0, y: 7 }, { dir: { x: 0, y: 7 } });
    expect(overlaps(out)).toBe('');
    expect(out.find((it) => it.id === 'aiSummary').y).toBe(7);
    expect(out.find((it) => it.id === 'audit').y).toBe(0);
  });

  it('往下拖到一排卡片上：整排上移，整宽卡片落到它下面', () => {
    const layout = [
      item('monitor', 0, 0, 12, 9),
      item('assets', 0, 9, 4, 7),
      item('recent', 4, 9, 4, 7),
      item('audit', 8, 9, 4, 7),
    ];
    const out = placeItem(layout, 'monitor', { x: 0, y: 9 }, { dir: { x: 0, y: 9 } });
    expect(overlaps(out)).toBe('');
    const y = (id) => out.find((it) => it.id === id).y;
    expect([y('assets'), y('recent'), y('audit')]).toEqual([0, 0, 0]);
    expect(y('monitor')).toBe(7);
  });

  it('往上拖：把下面的卡片换到上面，版面无重叠', () => {
    const layout = [item('aiSummary', 0, 0, 6, 7), item('audit', 0, 7, 6, 7)];
    const out = placeItem(layout, 'audit', { x: 0, y: 3 }, { dir: { x: 0, y: -4 } });
    expect(overlaps(out)).toBe('');
    expect(out.find((it) => it.id === 'audit').y).toBeLessThan(out.find((it) => it.id === 'aiSummary').y);
  });

  it('默认版面的任意一次拖动都不留重叠', () => {
    let layout = DASH_DEFAULT_LAYOUT.map((it) => ({ ...it }));
    const moves = [
      ['monitor', { x: 0, y: 9 }, { x: 0, y: 9 }],
      ['localinfo', { x: 0, y: 9 }, { x: -8, y: 0 }],
      ['audit', { x: 0, y: 19 }, { x: 0, y: 14 }],
      ['assets', { x: 8, y: 0 }, { x: 4, y: -9 }],
    ];
    for (const [id, patch, dir] of moves) {
      layout = placeItem(layout, id, patch, { dir });
      expect(overlaps(layout)).toBe('');
      expect(layout.every((it) => it.x >= 0 && it.y >= 0 && it.x + it.w <= DASH_COLS)).toBe(true);
    }
  });
});

describe('dashGrid 落盘归一化', () => {
  it('旧格式（span + 像素高度）按顺序并排还原', () => {
    const out = normalizeLayout([
      { id: 'monitor', span: 100 },
      { id: 'assets', span: 33, height: 280 },
      { id: 'recent', span: 33, height: 280 },
      { id: 'localinfo', span: 34, height: 320 },
    ]);
    expect(out.map((it) => [it.id, it.x, it.y, it.w])).toEqual([
      ['monitor', 0, 0, 12],
      ['assets', 0, 9, 4],
      ['recent', 4, 9, 4],
      ['localinfo', 8, 9, 4],
    ]);
    expect(overlaps(out)).toBe('');
  });

  it('尺寸下限变大后把被压住的卡片推开，不留下重叠', () => {
    const out = normalizeLayout([
      { id: 'localinfo', x: 8, y: 7, w: 4, h: 6 },
      { id: 'audit', x: 6, y: 16, w: 6, h: 7 },
    ]);
    expect(out.find((it) => it.id === 'localinfo').h).toBe(10);
    expect(overlaps(out)).toBe('');
  });

  it('丢掉下架/重复的组件，新格式保留坐标并压缩', () => {
    const out = normalizeLayout([
      { id: 'logSearch', x: 0, y: 0, w: 12, h: 4 },
      { id: 'audit', x: 0, y: 9, w: 6, h: 7 },
      { id: 'audit', x: 6, y: 9, w: 6, h: 7 },
      { id: 'nope', x: 0, y: 0, w: 1, h: 1 },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: 'audit', y: 0, w: 6, h: 7 });
  });

  it('备份里的原型链 id 不当作合法组件', () => {
    const out = normalizeLayout([
      { id: 'constructor', x: 0, y: 0, w: 12, h: 5 },
      { id: 'toString', x: 0, y: 5, w: 12, h: 5 },
      item('assets', 0, 0, 4, 7),
    ]);
    expect(out.map((it) => it.id)).toEqual(['assets']);
  });

  it('追加组件落在最底部并滚到可见位置', () => {
    const out = appendItem([item('monitor', 0, 0, 12, 7)], 'assets');
    const added = out.find((it) => it.id === 'assets');
    expect(added).toMatchObject({ x: 0, y: 7, w: 4, h: 7 });
  });
});

it('normalizes dashboard limits and keeps independent copies of defaults', () => {
  const first = normalizeDashboard({ cfg: { monitor: ['a', '', 'a', 3, 'b'] }, monitorIntervalSec: -1, carouselSec: 500 });
  expect(first.cfg.monitor).toEqual(['a', 'b']);
  expect(first.monitorIntervalSec).toBe(4);
  expect(first.carouselSec).toBe(20);
  expect(first.layout[0]).not.toBe(DASH_DEFAULT_LAYOUT[0]);
});
