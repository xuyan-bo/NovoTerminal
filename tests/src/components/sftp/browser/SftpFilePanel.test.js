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
