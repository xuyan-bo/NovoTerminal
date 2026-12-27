import { connectionErrorMessage, store, reorderCredential } from '@/src/store';

export default {
  onDragStart(row, e) {
    if (this.keyword) return;
    this._dragRow = row;
    this.dragId = row.id;
    this.confirmId = null;
    if (!e.dataTransfer) return;
    e.dataTransfer.effectAllowed = 'move';
    // Chromium 要求拖拽带上数据，否则 dragstart 之后没有后续事件
    e.dataTransfer.setData('text/plain', row.id);
  },
  onDragEnd() {
    this._dragRow = null;
    this.dragId = null;
    this.dropAt = -1;
  },
  /** 落点：光标在卡片上半＝插到该卡前，越过全部卡片（含下方空白）＝末尾追加。 */
  dropIndex(e) {
    const grid = this.$refs.grid;
    if (!grid) return this.rows.length;
    const cards = grid.querySelectorAll('.cred-card');
    for (let i = 0; i < cards.length; i++) {
      const box = cards[i].getBoundingClientRect();
      if (e.clientY < box.top + box.height / 2) return i;
    }
    return cards.length;
  },
  onDragOver(e) {
    if (!this._dragRow) return;
    const from = this.rows.findIndex((r) => r.id === this._dragRow.id);
    const i = this.dropIndex(e);
    // 落回自己原位前后（from / from+1）顺序不会变，不画插入线，否则松手看着像没生效
    this.dropAt = i === from || i === from + 1 ? -1 : i;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  },
  async onDrop(e) {
    e.preventDefault();
    const src = this._dragRow;
    const at = this.dropAt;
    this._dragRow = null;
    this.dragId = null;
    this.dropAt = -1;
    if (!src || at < 0) return;
    const list = store.snapshot.credentials || [];
    const from = list.findIndex((c) => c.id === src.id);
    if (from < 0 || from === at || from + 1 === at) return;
    const before = list[at];
    try {
      await reorderCredential({ fromId: src.id, beforeId: before ? before.id : null });
    } catch (err) {
      this.$message.error(connectionErrorMessage(err));
    }
  },
};
