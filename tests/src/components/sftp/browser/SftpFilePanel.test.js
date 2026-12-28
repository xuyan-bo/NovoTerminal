import { expect, it, vi } from 'vitest';
import { computed, reactive } from 'vue';
import SftpFilePanel from '@/src/components/sftp/browser/SftpFilePanel.vue';

it('十万行目录拖拽时保留起手节点，滚动不重复扫描整个目录', () => {
  const view = reactive({
    ...SftpFilePanel.data(),
    items: Array.from({ length: 100000 }, (_, index) => ({ name: `item-${index}` })),
    selected: [], listHeight: 240, dragName: 'item-99999',
  });
  const lookup = vi.spyOn(view.items, 'findIndex');
  for (const [key, getter] of Object.entries(SftpFilePanel.computed)) {
    const value = computed(() => getter.call(view));
    Object.defineProperty(view, key, { get: () => value.value });
  }
  try {
    for (const scrollTop of [0, 2400, 24000, 2399760]) {
      view.scrollTop = scrollTop;
      const rows = view.renderedRows;
      expect(rows.filter(({ file }) => file.name === 'item-99999')).toHaveLength(1);
      expect(rows.length).toBeLessThan(50);
    }
    expect(lookup).toHaveBeenCalledTimes(1);
    view.items = [{ name: 'item-99999' }];
    view.scrollTop = 0;
    expect(view.renderedRows.map(({ index }) => index)).toEqual([0]);
    view.dragName = null;
    expect(view.renderedRows.map(({ index }) => index)).toEqual([0]);
  } finally {
    lookup.mockRestore();
  }
});

it('框选在同一组文件行内移动时只更新画框，跨行和刷新后重新计算选中项', () => {
  const list = { getBoundingClientRect: () => ({ left: 0, top: 0 }), clientWidth: 100, clientHeight: 100, scrollTop: 0 };
  const view = {
    ...SftpFilePanel.methods, $refs: { list }, $emit: vi.fn(), side: 'local', rowHeight: 24,
    _marquee: { x: 0, y: 1, started: true },
    items: [{ isParent: true }, { name: 'a' }, { name: 'b' }],
  };
  view.onMarqueeMove({ clientX: 30, clientY: 26 });
  view.onMarqueeMove({ clientX: 35, clientY: 30 });
  expect(view.marquee.width).toBe(35);
  expect(view.$emit).toHaveBeenCalledExactlyOnceWith('marquee', 'local', { phase: 'move', names: ['a'] });
  view.onMarqueeMove({ clientX: 35, clientY: 49 });
  expect(view.$emit).toHaveBeenLastCalledWith('marquee', 'local', { phase: 'move', names: ['a', 'b'] });
  view.items = [{ isParent: true }, { name: 'c' }, { name: 'b' }];
  view.onMarqueeMove({ clientX: 40, clientY: 50 });
  expect(view.$emit).toHaveBeenLastCalledWith('marquee', 'local', { phase: 'move', names: ['c', 'b'] });
});
