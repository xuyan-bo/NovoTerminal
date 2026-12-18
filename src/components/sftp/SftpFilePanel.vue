<template>
  <div
    class="sftp-panel"
    :class="{ 'sftp-panel-remote': side === 'remote' }"
    :data-side="side"
    @contextmenu.prevent="$emit('blank-context', $event, side)"
    @dragenter.prevent
    @dragover.prevent="$emit('drag-over', $event, side)"
    @drop.prevent.stop="$emit('zone-drop', $event, side)"
  >
    <div class="panel-head">
      <span class="panel-title">
        {{ $t(side === 'local' ? 'sftp.local' : 'sftp.remote') }}
        <slot name="connection" />
      </span>
      <div class="path-bar">
        <button type="button" class="path-icon-btn" :title="$t('sftp.back')" @click="$emit('up', $event)">
          <svg-icon name="chevron-left" />
        </button>
        <button type="button" class="path-icon-btn" :title="$t('sftp.home')" @click="$emit('home', $event)">
          <svg-icon name="home" />
        </button>
        <el-input
          :model-value="pathInput"
          @input="$emit('path-input', $event)"
          @keyup.enter="$emit('navigate', pathInput, $event)"
        />
        <button
          type="button"
          class="path-icon-btn"
          :class="{ spinning: loading }"
          :title="$t('sftp.refresh')"
          :disabled="loading || refreshDisabled"
          @click="$emit('refresh', $event)"
        >
          <svg-icon name="refresh-cloud" />
        </button>
      </div>
    </div>
    <div class="file-head">
      <span
        v-for="col in columns"
        :key="col.key"
        :class="[col.cls, { 'sort-on': sort.key === col.key }]"
        @click="$emit('sort-change', side, col.key)"
      >{{ $t(col.label) }}<el-icon class="sort-ico"><component :is="sortIcon(col.key)" /></el-icon></span>
    </div>
    <!-- Stop the native drop here so it cannot also reach the panel/root handlers. -->
    <div class="file-body" v-loading="loading">
      <div
        class="file-list"
        :data-side="side"
        @contextmenu.prevent="$emit('blank-context', $event, side)"
        @dragenter.prevent
        @dragover.prevent="$emit('drag-over', $event, side)"
        @drop.prevent.stop="$emit('zone-drop', $event, side)"
        @mousedown="onAreaMouseDown"
      >
        <div
          v-for="f in items"
          :key="(side === 'local' ? 'l-' : 'r-') + f.name"
          class="file-row"
          :class="{ sel: selected.indexOf(f.name) >= 0, 'drop-hi': dropHi === (side === 'local' ? 'l:' : 'r:') + f.name, parent: f.isParent }"
          :data-side="side"
          :data-name="f.name"
          :data-isdir="f.isDir ? '1' : '0'"
          :data-parent="f.isParent ? '1' : '0'"
          :draggable="true"
          @click="$emit('select', side, f.name, $event)"
          @dblclick="$emit('item-dbl', f, $event)"
          @contextmenu.prevent.stop="!f.isParent && $emit('item-context', $event, side, f)"
          @dragstart="$emit('drag-start', $event, side, f)"
          @dragend="$emit('drag-end', $event)"
          @dragover.prevent.stop="$emit('row-over', $event, side, f)"
          @dragleave="$emit('drag-leave', $event)"
        >
          <!-- 图标按文档相对路径取 public/icons，file:// 下同样能解析。 -->
          <span class="c-name"><img class="f-ico" :src="f.isDir ? 'icons/folder.svg' : 'icons/' + fileIcon(f.name) + '.svg'" alt="" />{{ f.name }}</span>
          <span class="c-size">{{ f.sizeText }}</span>
          <span class="c-time">{{ f.mtime }}</span>
        </div>
      </div>
    </div>
    <div v-if="marquee" class="marquee" :style="marqueeStyle"></div>
  </div>
</template>

<script>
import { fileIcon } from '@/src/components/sftp/utils';

export default {
  name: 'SftpFilePanel',
  // select 与原生同名事件：声明后监听器只走 emit，不再落到根元素上
  emits: [
    'select',
    'blank-click',
    'blank-context',
    'item-dbl',
    'item-context',
    'path-input',
    'navigate',
    'up',
    'home',
    'refresh',
    'sort-change',
    'drag-start',
    'drag-end',
    'drag-over',
    'drag-leave',
    'row-over',
    'zone-drop',
    'marquee',
  ],
  props: {
    side: { type: String, required: true },
    items: { type: Array, default: () => [] },
    pathInput: { type: String, default: '' },
    selected: { type: Array, default: () => [] },
    sort: { type: Object, default: () => ({ key: 'name', dir: 'asc' }) },
    loading: { type: Boolean, default: false },
    dropHi: { type: String, default: '' },
    refreshDisabled: { type: Boolean, default: false },
  },
  data() {
    return {
      marquee: null,
      columns: [
        { key: 'name', cls: 'c-name', label: 'sftp.colName' },
        { key: 'size', cls: 'c-size', label: 'sftp.colSize' },
        { key: 'time', cls: 'c-time', label: 'sftp.colTime' },
      ],
    };
  },
  computed: {
    marqueeStyle() {
      const m = this.marquee;
      return m
        ? { left: m.left + 'px', top: m.top + 'px', width: m.width + 'px', height: m.height + 'px' }
        : {};
    },
  },
  created() {
    // Vue does not proxy data keys beginning with an underscore.
    this._marquee = null;
    this._onMarqueeMove = null;
    this._onMarqueeUp = null;
  },
  beforeUnmount() {
    this.detachMarquee();
  },
  methods: {
    fileIcon,
    sortIcon(key) {
      if (!this.sort || this.sort.key !== key) return 'DCaret';
      return this.sort.dir === 'desc' ? 'CaretBottom' : 'CaretTop';
    },
    // Rubber-band selection starts on empty list space only: rows carry draggable=true,
    // so a press there must stay a drag gesture instead of a selection sweep.
    onAreaMouseDown(e) {
      if (e.button !== 0) return;
      const row = e.target && e.target.closest ? e.target.closest('.file-row') : null;
      if (row) return;
      const list = e.currentTarget.getBoundingClientRect();
      this._marquee = {
        x: e.clientX,
        y: e.clientY,
        list,
        additive: e.ctrlKey || e.metaKey || e.shiftKey,
        started: false,
      };
      e.preventDefault();
      this._onMarqueeMove = (ev) => this.onMarqueeMove(ev);
      this._onMarqueeUp = () => this.onMarqueeUp();
      window.addEventListener('mousemove', this._onMarqueeMove);
      window.addEventListener('mouseup', this._onMarqueeUp);
    },
    onMarqueeMove(e) {
      const m = this._marquee;
      if (!m) return;
      const x = Math.min(Math.max(e.clientX, m.list.left), m.list.right);
      const y = Math.min(Math.max(e.clientY, m.list.top), m.list.bottom);
      if (!m.started) {
        if (Math.abs(x - m.x) < 4 && Math.abs(y - m.y) < 4) return;
        m.started = true;
        this.$emit('marquee', this.side, { phase: 'begin', additive: m.additive });
      }
      const top = Math.min(m.y, y);
      const bottom = Math.max(m.y, y);
      this.marquee = {
        left: Math.min(m.x, x),
        top,
        width: Math.abs(x - m.x),
        height: bottom - top,
      };
      this.$emit('marquee', this.side, { phase: 'move', names: this.namesInBand(top, bottom) });
    },
    namesInBand(top, bottom) {
      const rows = this.$el.querySelectorAll('.file-list .file-row:not(.parent)');
      const names = [];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i].getBoundingClientRect();
        if (r.bottom >= top && r.top <= bottom) names.push(rows[i].getAttribute('data-name'));
      }
      return names;
    },
    onMarqueeUp() {
      const m = this._marquee;
      this._marquee = null;
      this.detachMarquee();
      this.marquee = null;
      if (!m) return;
      if (m.started) this.$emit('marquee', this.side, { phase: 'end' });
      else this.$emit('blank-click', this.side);
    },
    detachMarquee() {
      if (this._onMarqueeMove) window.removeEventListener('mousemove', this._onMarqueeMove);
      if (this._onMarqueeUp) window.removeEventListener('mouseup', this._onMarqueeUp);
      this._onMarqueeMove = null;
      this._onMarqueeUp = null;
    },
  },
};
</script>

<style scoped>
.sftp-panel {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-panel);
  background: var(--bg-panel, #151b24);
  box-shadow: var(--shadow-1);
  overflow: hidden;
  box-sizing: border-box;
}
.panel-head {
  padding: 8px;
  border-bottom: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: 0 0 auto;
}
.panel-title {
  font-size: calc(12px * var(--fs-scale));
  font-weight: 600;
  color: var(--text-2);
}
.path-bar {
  display: flex;
  gap: 4px;
  align-items: center;
}
.path-icon-btn {
  width: 26px;
  height: 26px;
  border-radius: var(--r-ctl);
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  background: var(--bg-elevated);
  color: var(--text-2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  padding: 0;
  transition: color var(--dur-1) var(--ease), border-color var(--dur-1) var(--ease),
    background var(--dur-1) var(--ease);
}
.path-icon-btn:hover:not(:disabled) {
  color: var(--accent);
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
  background: var(--accent-soft);
}
.path-icon-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.path-icon-btn.spinning .svg-icon {
  animation: sftp-spin 0.8s linear infinite;
}
@keyframes sftp-spin {
  to {
    transform: rotate(360deg);
  }
}
.file-head,
.file-row {
  display: grid;
  grid-template-columns: 1fr 90px 150px;
  gap: 6px;
  padding: 4px 8px;
  font-size: calc(11px * var(--fs-scale));
  align-items: center;
}
.file-head {
  color: var(--text-3);
  border-bottom: 1px solid var(--border-strong);
  flex: 0 0 auto;
}
.file-head span {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
}
.file-head span:hover {
  color: var(--text-2);
}
.file-head span.sort-on {
  color: var(--accent);
}
.sort-ico {
  font-size: calc(11px * var(--fs-scale));
  opacity: 0.45;
}
.file-head span.sort-on .sort-ico {
  opacity: 1;
}
/* v-loading 挂在滚动容器外层：遮罩不随列表滚动、始终盖住可视区。 */
.file-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  position: relative;
}
.file-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  position: relative;
}
/* 全局把遮罩底色设为透明；文件列表这里要「挡住旧目录」的遮罩感，
   深浅各给一层半透明面板色（半透明叠加，两套主题下都看得清）。 */
.file-body :deep(.el-loading-mask) {
  background-color: rgba(21, 27, 36, 0.55);
}
html.theme-light .file-body :deep(.el-loading-mask) {
  background-color: rgba(255, 255, 255, 0.6);
}
.file-row {
  cursor: default;
  color: var(--text-2);
  font-family: var(--font-mono);
}
.file-row:not(.parent) {
  cursor: grab;
  -webkit-user-drag: element;
  user-select: none;
}
.file-row:hover {
  background: var(--bg-hover);
}
.file-row.sel {
  background: var(--accent-soft);
  color: var(--accent);
}
.file-row.drop-hi {
  outline: 1px dashed var(--accent);
  background: var(--accent-soft);
}
.file-row.parent {
  color: var(--text-3);
  font-style: italic;
}
.c-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.f-ico {
  width: 13px;
  height: 13px;
  margin-right: 4px;
  vertical-align: -2px;
  object-fit: contain;
}
.marquee {
  position: fixed;
  z-index: 20;
  border: 1px solid var(--accent);
  background: var(--accent-soft);
  border-radius: 2px;
  pointer-events: none;
}
</style>
