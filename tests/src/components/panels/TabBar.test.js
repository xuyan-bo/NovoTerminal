import { expect, it, vi } from 'vitest';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import TabBar from '@/src/components/panels/TabBar.vue';
import { TAB_DRAG_TYPE } from '@/src/constants';

it('跨窗口拖拽移过栏内元素时保留占位，离开整条栏才清除', () => {
  const row = {
    getBoundingClientRect: () => ({ left: 20, right: 400, top: 8, bottom: 44 }),
  };
  const bar = {
    ...TabBar.methods,
    $el: row,
    dockGhostIndex: 0,
    _tabScrollFrame: 0,
  };

  bar.onRowDragLeave({ currentTarget: row, relatedTarget: null, clientX: 180, clientY: 20 });
  expect(bar.dockGhostIndex).toBe(0);
  bar.onRowDragLeave({ currentTarget: row, relatedTarget: null, clientX: 180, clientY: 50 });
  expect(bar.dockGhostIndex).toBe(-1);
});

it('没有 dragover 时按主进程的光标位置显示占位，在离开对应页签栏后收回', () => {
  const bar = {
    ...TabBar.methods,
    $el: { getBoundingClientRect: () => ({ left: 20, right: 400, top: 8, bottom: 44 }) },
    visible: true,
    docking: true,
    dockGhostIndex: -1,
    updateDockGhost: vi.fn(function () { this.dockGhostIndex = 0; }),
  };

  bar.onDockHover({ clientX: 180, clientY: 20 });
  expect(bar.updateDockGhost).toHaveBeenCalledExactlyOnceWith(180);
  const over = { dataTransfer: { types: [] }, clientX: 180, preventDefault: vi.fn() };
  bar.onTabDragOver(over);
  expect(over.preventDefault).toHaveBeenCalledOnce();
  bar.onRowDragLeave({ relatedTarget: null, clientX: 0, clientY: 0 });
  expect(bar.dockGhostIndex).toBe(0);
  bar.onDockHover({ clientX: 450, clientY: 20 });
  expect(bar.dockGhostIndex).toBe(-1);
  bar.onDockHover({ clientX: 180, clientY: 20 });
  bar.onDockHover(null);
  expect(bar.dockGhostIndex).toBe(-1);
});

it('跨窗拖入时无需等待光标轮询或 MIME 可读才画占位', () => {
  const bar = { ...TabBar.methods, docking: false, updateDockGhost: vi.fn() };
  const over = { dataTransfer: { types: [] }, clientX: 180, preventDefault: vi.fn() };

  bar.onTabDragOver(over);
  expect(bar.updateDockGhost).not.toHaveBeenCalled();
  bar.docking = true;
  bar.onTabDragOver(over);
  expect(over.preventDefault).toHaveBeenCalledOnce();
  expect(bar.updateDockGhost).toHaveBeenCalledExactlyOnceWith(180);
});

it('沿用光标下的占位作为投放位置，避免页签被推开后重新判定', () => {
  const ghost = { getBoundingClientRect: () => ({ left: 130, right: 226 }) };
  const tab = { getBoundingClientRect: () => ({ left: 25, width: 100 }) };
  const wrap = {
    querySelector: () => ghost,
    querySelectorAll: () => [tab],
  };
  const bar = {
    ...TabBar.methods,
    tabs: [{ id: 'a', closable: true }],
    $refs: { tabbarWrap: wrap },
    dockGhostIndex: -1,
  };
  const event = {
    dataTransfer: { types: [TAB_DRAG_TYPE] },
    clientX: 180,
    preventDefault: vi.fn(),
  };

  bar.onTabDragOver(event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(bar.dockGhostIndex).toBe(1);
  expect(bar.updateDockGhost(160)).toBeNull();
  expect(bar.dockGhostIndex).toBe(1);
  expect(bar.updateDockGhost(35)).toBe('a');
  expect(bar.dockGhostIndex).toBe(0);
});

it('标题栏右侧空白对应末尾，即使滚动区还有未显示的页签', () => {
  const bar = {
    ...TabBar.methods,
    titlebar: true,
    tabs: [{ id: 'a', closable: true }, { id: 'b', closable: true }],
    $refs: { tabbarWrap: { getBoundingClientRect: () => ({ right: 150 }) } },
    dockGhostIndex: -1,
  };

  expect(bar.updateDockGhost(180)).toBeNull();
  expect(bar.dockGhostIndex).toBe(2);
});

it.each([true, false])('空页签栏也渲染占位（标题栏：%s）', async (titlebar) => {
  const app = createSSRApp({
    ...TabBar,
    data: () => ({ ...TabBar.data(), dockGhostIndex: 0 }),
  }, { node: { tabs: [] }, titlebar });
  app.config.globalProperties.$t = (key) => key;
  for (const name of ['el-icon', 'ArrowLeft', 'ArrowRight']) {
    app.component(name, { render: () => null });
  }

  const html = await renderToString(app);
  expect(html).toContain('class="tab tab-dock-ghost"');
  if (titlebar) expect(html).toContain('class="tabbar-tail" aria-hidden="true"><div class="tab tab-dock-ghost"');
});
