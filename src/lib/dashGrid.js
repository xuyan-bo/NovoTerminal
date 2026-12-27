import { DASH_WIDGETS, DASH_DEFAULT_LAYOUT } from '@/src/lib/dashWidgets.js';

/** 看板网格：12 列、行高 30、间距 10。布局项存 { id, x, y, w, h }（网格单位），渲染时按列宽换算成像素。 */
export const DASH_COLS = 12;
export const DASH_ROW_H = 30;
export const DASH_GAP = 10;

/** 旧版布局存的是 span 百分比 + 像素高度，迁移时按 40px 一行折算 */
const LEGACY_ROW_STEP = 40;
const MIN_ROWS = 2;
const MAX_ROWS = 40;

const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

/** 容器宽度 → 列宽与行列步进，拖动/缩放时用它把鼠标位移换算成格数 */
export function metrics(width) {
  const usable = Math.max(DASH_COLS * 24, Number(width) || 0);
  const colW = (usable - DASH_GAP * (DASH_COLS - 1)) / DASH_COLS;
  return { colW, colStep: colW + DASH_GAP, rowStep: DASH_ROW_H + DASH_GAP };
}

export function rectOf(item, m) {
  return {
    left: item.x * m.colStep,
    top: item.y * m.rowStep,
    width: item.w * m.colStep - DASH_GAP,
    height: item.h * m.rowStep - DASH_GAP,
  };
}

/** 网格容器高度：最后一行到底为止，不留多余空隙 */
export function boardHeight(items, m) {
  const bottom = items.reduce((n, it) => Math.max(n, it.y + it.h), 0);
  return bottom > 0 ? bottom * m.rowStep - DASH_GAP : 0;
}

export function collides(a, b) {
  if (a.id === b.id) return false;
  return !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
}

/** 竖直压缩：按 y 排序后逐个顶到不能再往上，和 Halo（vue-grid-layout 的 vertical-compact）一致 */
export function compact(items) {
  const placed = [];
  const sorted = items.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x));
  for (const item of sorted) {
    const next = { ...item };
    let y = 0;
    for (const p of placed) {
      // 直接求下降路径上最先碰到的行，避免按空隙高度逐行扫描。
      const candidate = Math.min(next.y - 1, p.y + p.h - 1);
      if (candidate >= 0 && collides({ ...next, y: candidate }, p)) y = Math.max(y, candidate + 1);
    }
    next.y = y;
    placed.push(next);
  }
  return placed;
}

function limitsOf(id) {
  const def = DASH_WIDGETS[id] || {};
  const maxW = clamp(Number(def.maxW) || DASH_COLS, 1, DASH_COLS);
  return {
    minW: clamp(Number(def.minW) || 1, 1, maxW),
    maxW,
    minH: clamp(Number(def.minH) || MIN_ROWS, MIN_ROWS, MAX_ROWS),
    maxH: clamp(Number(def.maxH) || MAX_ROWS, MIN_ROWS, MAX_ROWS),
  };
}

/** 被活动卡片压住的让到它下方；让下去又压住别人的继续往下推，直到没有重叠 */
function pushAside(items, activeId) {
  const maxPass = items.length * 6 + 8;
  for (let pass = 0; pass < maxPass; pass += 1) {
    const active = items.find((it) => it.id === activeId);
    if (!active) return;
    let moved = false;
    for (const it of items.slice().sort((a, b) => a.y - b.y)) {
      if (it.id === activeId || !collides(active, it)) continue;
      it.y = active.y + active.h;
      moved = true;
    }
    // 其余两两重叠：靠上的不动，把靠下的那个继续往下推
    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        const a = items[i];
        const b = items[j];
        if (a.id === activeId || b.id === activeId || !collides(a, b)) continue;
        const lower = a.y > b.y || (a.y === b.y && a.x > b.x) ? a : b;
        const upper = lower === a ? b : a;
        lower.y = upper.y + upper.h;
        moved = true;
      }
    }
    if (!moved) return;
  }
}

/** 两块卡片在某个轴上的重叠长度 */
function overlapLen(aStart, aLen, bStart, bLen) {
  return Math.max(0, Math.min(aStart + aLen, bStart + bLen) - Math.max(aStart, bStart));
}

function anyCollision(items) {
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      if (collides(items[i], items[j])) return true;
    }
  }
  return false;
}

/**
 * 拖动让位：挡路的卡片往拖动方向的反面让，才谈得上「换位置」。
 * 一律往下推的话，从上往下拖得把卡片拖过整块、对方才被压缩顶上来（表现为「等一会才换」），
 * 横向拖动更糟——同排的卡片会被顶到下一行去。
 * dir 是这一步的格子位移（来自指针，一次一格），只用来判方向，不参与落点计算。
 * 让不开（擦边、顶到网格边、会压到别的卡片）就返回 false，由调用方放弃这次移动，
 * 等指针再走一格——总比把卡片甩到别处强。
 */
function dragAside(items, activeId, dir) {
  const active = items.find((it) => it.id === activeId);
  if (!active) return false;
  const sideway = Math.abs(dir.x) > Math.abs(dir.y);
  const guard = items.length * 8 + 16;
  for (let pass = 0; pass < guard; pass += 1) {
    const blocking = items.filter((it) => it.id !== activeId && collides(active, it));
    if (!blocking.length) return !anyCollision(items);
    for (const it of blocking) {
      // 只和「真压住了」的卡片换位置：擦边而过先不动，否则轻轻一擦就把对方顶走，整版跟着跳
      const cover = sideway
        ? overlapLen(active.x, active.w, it.x, it.w)
        : overlapLen(active.y, active.h, it.y, it.h);
      const shorter = sideway ? Math.min(active.w, it.w) : Math.min(active.h, it.h);
      if (cover * 2 < shorter) return false;
    }

    if (sideway) {
      // 同一排里左右换位：依次让到卡片身边（保持原来的左右次序）
      const rightward = dir.x < 0;
      const sorted = blocking.slice().sort((a, b) => (rightward ? a.x - b.x : b.x - a.x));
      let cursor = rightward ? active.x + active.w : active.x;
      for (const it of sorted) {
        it.x = rightward ? clamp(cursor, 0, DASH_COLS - it.w) : clamp(cursor - it.w, 0, DASH_COLS - it.w);
        cursor = rightward ? it.x + it.w : it.x;
        if (collides(active, it)) return false;
      }
    } else if (dir.y > 0) {
      // 往下拖：挡路的往上顶（离卡片最近的在最下面），卡片再落到它们下面
      const sorted = blocking.slice().sort((a, b) => b.y - a.y);
      let cursor = active.y;
      for (const it of sorted) {
        it.y = Math.max(0, cursor - it.h);
        cursor = it.y;
      }
      // 往上顶不动（已经贴到第 0 行）时由卡片让位，换位置的落点由它决定
      const bottom = blocking.reduce((n, it) => Math.max(n, it.y + it.h), active.y);
      active.y = Math.max(active.y, bottom);
    } else {
      // 往上拖：挡路的往下让（往下推在竖直压缩下总能收敛，压缩会再把它们顶回合理位置），
      // 连锁压到别的卡片时继续往下推，不收手——这是唯一能保证不重叠的让法
      pushAside(items, activeId);
      return true;
    }
  }
  return false;
}

/**
 * 把一条卡片放到目标位置（拖动改 x/y，缩放改 w/h），夹进网格与尺寸上下限，
 * 推开挡路的卡片后整体压缩。返回新数组，调用方自己决定写回草稿还是已保存布局。
 * opts.dir 传了表示这是一次拖动：挡路的卡片按拖动方向换位置，而不是一律往下推。
 */
export function placeItem(items, id, patch, opts = {}) {
  if (!DASH_WIDGETS[id] || !items.some((it) => it.id === id)) return items;
  const limits = limitsOf(id);
  const next = items.map((it) => (it.id === id ? { ...it, ...patch } : { ...it }));
  const active = next.find((it) => it.id === id);
  active.w = clamp(Math.round(active.w), limits.minW, limits.maxW);
  active.h = clamp(Math.round(active.h), limits.minH, limits.maxH);
  active.x = clamp(Math.round(active.x), 0, DASH_COLS - active.w);
  active.y = Math.max(0, Math.round(active.y));
  if (opts.dir && (opts.dir.x || opts.dir.y)) {
    // 拖动：换位置成功才提交，让不开就原地不动（dragAside 已保证没有重叠）
    if (!dragAside(next, id, opts.dir)) return items;
    const out = compact(next);
    const same = out.every((it) => {
      const old = items.find((o) => o.id === it.id);
      return old && old.x === it.x && old.y === it.y && old.w === it.w && old.h === it.h;
    });
    return same ? items : out;
  }
  pushAside(next, id);
  return compact(next);
}

/** 依次找第一块放得下的空位：旧布局只有顺序没有坐标，迁移时用它还原成并排的效果 */
function flowPlace(placed, w, h) {
  for (let y = 0; y < 400; y += 1) {
    for (let x = 0; x + w <= DASH_COLS; x += 1) {
      const probe = { id: '\u0000probe', x, y, w, h };
      if (!placed.some((p) => collides(probe, p))) return { x, y };
    }
  }
  return { x: 0, y: placed.length };
}

/**
 * 尺寸下限可能随组件改版而变大（例如卡片要容纳更大的环），把被压住的卡片按 y 顺序往下推开，
 * 直到没有重叠为止；否则旧布局读进来会两张卡片叠在一起。
 */
function separate(items) {
  const out = items.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x));
  const maxPass = out.length * out.length + 4;
  for (let pass = 0; pass < maxPass; pass += 1) {
    let moved = false;
    for (let i = 0; i < out.length; i += 1) {
      for (let j = i + 1; j < out.length; j += 1) {
        if (!collides(out[i], out[j])) continue;
        out[j].y = out[i].y + out[i].h;
        moved = true;
      }
    }
    if (!moved) return out;
    out.sort((a, b) => (a.y - b.y) || (a.x - b.x));
  }
  return out;
}

/**
 * 落盘布局 → 合法网格项：兼容旧版（span 百分比 + 像素高度）、丢掉已下架或重复的组件，
 * 夹紧越界坐标并压缩掉空洞。
 */
export function normalizeLayout(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const id = raw && raw.id;
    // 备份包的布局 id 是外部数据：constructor 这类原型链属性不能被当成合法组件
    if (!Object.prototype.hasOwnProperty.call(DASH_WIDGETS, id) || seen.has(id)) continue;
    seen.add(id);
    const limits = limitsOf(id);
    const legacy = !Number.isFinite(Number(raw.x)) || !Number.isFinite(Number(raw.w));
    if (legacy) {
      const w = clamp(Math.round((Number(raw.span) || 100) * DASH_COLS / 100), limits.minW, limits.maxW);
      const rows = Math.round(Number(raw.height) / LEGACY_ROW_STEP) || DASH_WIDGETS[id].h;
      const h = clamp(rows, limits.minH, limits.maxH);
      const at = flowPlace(out, w, h);
      out.push({ id, x: at.x, y: at.y, w, h });
      continue;
    }
    const w = clamp(Math.round(Number(raw.w)), limits.minW, limits.maxW);
    const height = Number(raw.h);
    const h = clamp(Math.round(Number.isFinite(height) ? height : DASH_WIDGETS[id].h), limits.minH, limits.maxH);
    const y = Number(raw.y);
    out.push({
      id,
      x: clamp(Math.round(Number(raw.x)), 0, DASH_COLS - w),
      y: Math.max(0, Number.isFinite(y) ? Math.round(y) : 0),
      w,
      h,
    });
  }
  return compact(separate(out));
}

/** 追加一张新卡片：放到最底下再压缩，位置与 Halo 的「添加到末尾再滚到底」一致 */
export function appendItem(items, id) {
  const def = DASH_WIDGETS[id];
  if (!def) return items;
  const limits = limitsOf(id);
  const bottom = items.reduce((n, it) => Math.max(n, it.y + it.h), 0);
  const size = { w: clamp(def.w, limits.minW, limits.maxW), h: clamp(def.h, limits.minH, limits.maxH) };
  return placeItem([...items, { id, x: 0, y: bottom, ...size }], id, { x: 0, y: bottom });
}

function normalizeAssetIds(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const id of raw) {
    if (typeof id === 'string' && id && !out.includes(id)) out.push(id);
  }
  return out;
}

export function normalizeDashboard(saved) {
  const layout = Array.isArray(saved && saved.layout)
    ? normalizeLayout(saved.layout)
    : DASH_DEFAULT_LAYOUT.map((w) => ({ ...w }));
  const cfg = saved && saved.cfg && typeof saved.cfg === 'object' ? saved.cfg : {};
  const interval = Number(saved && saved.monitorIntervalSec);
  const carousel = Number(saved && saved.carouselSec);
  return {
    layout,
    cfg: { monitor: normalizeAssetIds(cfg.monitor) },
    monitorIntervalSec: Number.isFinite(interval) && interval >= 2 && interval <= 60 ? Math.round(interval) : 4,
    carouselSec: Number.isFinite(carousel) && carousel >= 3 && carousel <= 300 ? Math.round(carousel) : 20,
  };
}
