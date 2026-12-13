<template>
  <el-dialog
    :model-value="visible && !treeOnly"
    :title="title"
    width="520px"
    :close-on-click-modal="false"
    append-to-body
    @update:model-value="$emit('update:visible', $event)"
  >
    <div class="config-head">
      <el-button size="small" :icon="Plus" @click="openTree">{{ $t('home.w.addAsset') }}</el-button>
      <span class="sp"></span>
      <template v-if="showInterval">
        <span class="head-interval">
          <span class="hi-lbl">{{ $t('home.w.interval') }}</span>
          <el-input-number
            v-model="interval"
            size="small"
            :min="2"
            :max="60"
            :step="1"
            controls-position="right"
            class="hi-input"
            :aria-label="$t('home.w.interval')"
          />
          <span class="hi-unit">s</span>
        </span>
        <span class="head-interval">
          <span class="hi-lbl">{{ $t('home.w.carousel') }}</span>
          <el-input-number
            v-model="carousel"
            size="small"
            :min="3"
            :max="300"
            :step="5"
            controls-position="right"
            class="hi-input"
            :aria-label="$t('home.w.carousel')"
          />
          <span class="hi-unit">s</span>
        </span>
      </template>
    </div>

    <!-- 列表固定一块可滚动的框：没有资产时也占住同样的高度，弹窗不会因为增删而跳动 -->
    <div class="asset-box">
      <template v-if="list.length">
        <div
          v-for="(row, i) in list"
          :key="row.id"
          class="asset-row"
          :class="{ dragging: dragIndex === i }"
          draggable="true"
          @dragstart="onDragStart($event, i)"
          @dragover="onDragOver($event, i)"
          @drop="onDrop($event, i)"
          @dragend="onDragEnd"
        >
          <el-icon class="row-grip"><Rank /></el-icon>
          <span class="row-index mono">{{ i + 1 }}</span>
          <el-icon v-if="iconGlyph(row.icon)" class="os-icon"><component :is="iconGlyph(row.icon)" /></el-icon>
          <span v-else class="os-icon" :class="'os-' + row.icon" v-html="iconSvg(row.icon)"></span>
          <div class="row-main">
            <div class="row-name">{{ row.name }}</div>
            <div class="row-host mono">{{ row.host }}</div>
          </div>
          <button type="button" class="row-remove" :title="$t('home.dash.remove')" @click="removeAt(i)">
            <el-icon><Close /></el-icon>
          </button>
        </div>
      </template>
      <div v-else class="asset-empty">{{ $t('home.w.configEmpty') }}</div>
    </div>

    <template #footer>
      <el-button @click="$emit('update:visible', false)">{{ $t('msg.cancel') }}</el-button>
      <el-button type="primary" @click="save">{{ $t('home.w.pickSave') }}</el-button>
    </template>
  </el-dialog>

  <!-- 资产树弹窗：与外层列表弹窗平级（treeOnly 时外层不渲染、由 visible 直接驱动它）；
       必须独立挂载，嵌在外层 dialog 插槽里时外层没开过、内容不挂载，treeOnly 会点不出弹窗 -->
  <el-dialog
    :model-value="treeVisible || (treeOnly && visible)"
    :title="treeOnly ? title : $t('home.w.pickAssetTitle')"
    width="460px"
    :close-on-click-modal="false"
    append-to-body
    @opened="onTreeOpened"
    @update:model-value="onTreeModel"
  >
    <el-input
      v-model="filterText"
      size="small"
      clearable
      :placeholder="$t('home.w.searchAsset')"
      class="tree-filter"
    />
    <div v-if="treeData.length" class="picker-tree" :class="{ 'is-only': treeOnly }">
      <el-tree
        ref="tree"
        :data="treeData"
        node-key="key"
        show-checkbox
        check-on-click-node
        :default-checked-keys="checkedKeys"
        :default-expanded-keys="firstLevelKeys"
        :filter-node-method="filterNode"
        :props="treeProps"
      >
        <template #default="{ data }">
          <span class="picker-node">
            <span v-if="data.kind === 'folder'" class="cdot" :style="{ background: data.color }"></span>
            <el-icon v-else-if="iconGlyph(data.icon)" class="os-icon"><component :is="iconGlyph(data.icon)" /></el-icon>
            <span v-else class="os-icon" :class="'os-' + data.icon" v-html="iconSvg(data.icon)"></span>
            <span>{{ data.label }}</span>
            <span v-if="data.host" class="p-host">{{ data.host }}</span>
          </span>
        </template>
      </el-tree>
    </div>
    <div v-else class="empty-tip" :class="{ 'is-only': treeOnly }">{{ $t('home.w.pickEmpty') }}</div>
    <template #footer>
      <el-button @click="onTreeModel(false)">{{ $t('msg.cancel') }}</el-button>
      <el-button type="primary" :disabled="!treeData.length" @click="confirmTree">{{ $t('msg.confirm') }}</el-button>
    </template>
  </el-dialog>
</template>

<script>
import { Plus, Rank, Close } from '@element-plus/icons-vue';
import { store, findAsset } from '../../store';
import { assetIcon, assetIconGlyph } from '../../constants';

export default {
  name: 'HomeAssetPickerDialog',
  props: {
    visible: { type: Boolean, default: false },
    title: { type: String, default: '' },
    selected: { type: Array, default: () => [] },
    showInterval: { type: Boolean, default: false },
    intervalSec: { type: Number, default: 4 },
    carouselSec: { type: Number, default: 20 },
    /** treeOnly：跳过外层列表，直接弹资产树勾选；确认即把勾选的资产 id 通过 save 交出 */
    treeOnly: { type: Boolean, default: false },
    /** filterAiDenied：过滤掉「AI 工作台访问 = 不允许」的资产（只有 AI 工作台的目标选择用它） */
    filterAiDenied: { type: Boolean, default: false },
  },
  emits: ['update:visible', 'save'],
  data() {
    return {
      Plus,
      list: [],
      interval: this.intervalSec,
      carousel: this.carouselSec,
      treeVisible: false,
      filterText: '',
      dragIndex: -1,
      treeProps: { label: 'label', children: 'children', disabled: 'disabled' },
    };
  },
  computed: {
    selectedIds() {
      const out = new Set();
      this.list.forEach((row) => out.add(row.id));
      this.selected.forEach((id) => out.add(id));
      return out;
    },
    /** 只列配了 SSH 方式的资产；没有可用资产的分组整枝裁掉 */
    treeData() {
      const groups = store.snapshot.groups || [];
      const build = (pid) =>
        groups
          .filter((g) => (g.pid || '') === pid)
          .map((g) => {
            const folders = build(g.id);
            const assets = (g.nodes || [])
              .filter((n) => n.methods && n.methods.ssh && (!this.filterAiDenied || n.aiAccess !== 'deny'))
              .map((n) => ({
                key: n.id,
                kind: 'asset',
                label: n.name || n.host || n.id,
                host: n.host || '',
                icon: n.icon || 'generic',
                color: g.color || '#409eff',
                // 已选资产在树里禁用，避免重复勾选
                disabled: this.selectedIds.has(n.id),
              }));
            const children = folders.concat(assets);
            return children.length
              ? { key: 'g:' + g.id, kind: 'folder', label: g.name || '', color: g.color || '#409eff', children }
              : null;
          })
          .filter(Boolean);
      return build('');
    },
    checkedKeys() {
      return this.list.map((row) => row.id);
    },
    /** 默认展开第一层分组：打开就能看到资产，不用手点箭头 */
    firstLevelKeys() {
      return this.treeData.map((node) => node.key);
    },
  },
  watch: {
    visible(v) {
      if (!v) return;
      this.interval = this.intervalSec;
      this.carousel = this.carouselSec;
      this.list = this.selected.slice().map((id) => this.rowOf(id));
      this.dragIndex = -1;
      // treeOnly 直接开树：清搜索，勾选由树弹窗 @opened 统一设置（首次打开时
      // dialog 内容懒挂载，nextTick 里拿不到 $refs.tree，必须在 opened 后再勾）
      if (this.treeOnly) {
        this.filterText = '';
      }
    },
    filterText(v) {
      if (this.$refs.tree) this.$refs.tree.filter(v);
    },
  },
  methods: {
    /** 树弹窗开完（动画结束、内容已挂载）后按当前已选预勾 */
    onTreeOpened() {
      this.filterText = '';
      if (this.$refs.tree) this.$refs.tree.setCheckedKeys(this.checkedKeys);
    },
    iconSvg(icon) {
      return assetIcon(icon);
    },
    iconGlyph(icon) {
      return assetIconGlyph(icon);
    },
    filterNode(value, data) {
      if (!value) return true;
      const kw = String(value).toLowerCase();
      return String(data.label || '').toLowerCase().includes(kw) || String(data.host || '').toLowerCase().includes(kw);
    },
    rowOf(id) {
      const hit = findAsset(id);
      const asset = hit && hit.asset;
      return {
        id,
        name: (asset && (asset.name || asset.host)) || id,
        host: (asset && asset.host) || '',
        icon: (asset && asset.icon) || 'generic',
      };
    },
    openTree() {
      this.treeVisible = true;
    },
    /** treeOnly 时树弹窗就是本体的唯一弹窗：关它等于关整个选择器 */
    onTreeModel(v) {
      this.treeVisible = v;
      if (!v && this.treeOnly) this.$emit('update:visible', false);
    },
    confirmTree() {
      const keys = this.$refs.tree ? this.$refs.tree.getCheckedKeys() : [];
      const ids = keys.filter((k) => !String(k).startsWith('g:'));
      if (this.treeOnly) {
        this.$emit('save', { ids });
        this.$emit('update:visible', false);
        return;
      }
      const existing = new Set(this.list.map((row) => row.id));
      for (const id of ids) {
        if (existing.has(id)) continue;
        this.list.push(this.rowOf(id));
        existing.add(id);
      }
      this.treeVisible = false;
    },
    removeAt(index) {
      this.list.splice(index, 1);
    },
    onDragStart(event, index) {
      this.dragIndex = index;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', String(index));
    },
    onDragOver(event, index) {
      event.preventDefault();
      if (this.dragIndex < 0 || this.dragIndex === index) return;
      const row = event.currentTarget;
      const before = event.clientY < row.getBoundingClientRect().top + row.offsetHeight / 2;
      const from = this.dragIndex;
      const [moved] = this.list.splice(from, 1);
      let to = index > from ? index - 1 : index;
      if (!before) to += 1;
      this.list.splice(to, 0, moved);
      this.dragIndex = to;
    },
    onDrop(event) {
      event.preventDefault();
    },
    onDragEnd() {
      this.dragIndex = -1;
    },
    save() {
      // 列表顺序即展示顺序：HomeMonitorWidget 的 ids 直接取这个数组
      this.$emit('save', {
        ids: this.list.map((row) => row.id),
        intervalSec: this.interval,
        carouselSec: this.carousel,
      });
      this.$emit('update:visible', false);
    },
  },
};
</script>

<style scoped>
.config-head {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 10px;
  font-size: calc(12px * var(--fs-scale));
  color: var(--text-2);
}

.config-head .sp {
  flex: 1;
}

/* 采样/轮播间隔并排在右上角：只有监控组件用得到，没有它时「新增资产」仍然贴左 */
.head-interval {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: calc(12px * var(--fs-scale));
  color: var(--text-2);
}

.head-interval .hi-lbl,
.head-interval .hi-unit {
  color: var(--text-3);
}

.head-interval .hi-input {
  width: 88px;
}

.asset-box {
  display: flex;
  flex-direction: column;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-panel);
  box-shadow: var(--shadow-1);
  /* 六行资产起步，增删不会让弹窗跳动；再多就在框里滚 */
  min-height: 288px;
  max-height: 440px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.asset-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
  background: var(--bg-panel);
  cursor: grab;
  /* 超出上限时整行滚动，不能被 flex 压扁 */
  flex: none;
}

.asset-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-3);
  font-size: calc(12px * var(--fs-scale));
}

/* 行尾也画线：列表比框短时，最后一行下面还有一块空白，没有这条线看着像被截断 */
.asset-row:last-child {
  border-bottom: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
}

.asset-row:hover {
  background: var(--bg-hover);
}

.asset-row.dragging {
  opacity: 0.45;
}

.row-grip {
  color: var(--text-3);
  flex-shrink: 0;
}

.row-index {
  width: 18px;
  flex-shrink: 0;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
}

.os-icon {
  display: inline-flex;
  width: 15px;
  height: 15px;
  flex-shrink: 0;
  color: var(--text-2);
}

.os-icon :deep(svg) {
  width: 100%;
  height: 100%;
  fill: currentColor;
}

.cdot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}

.row-main {
  flex: 1;
  min-width: 0;
}

.row-name {
  font-size: calc(12px * var(--fs-scale));
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-host {
  font-size: calc(10.5px * var(--fs-scale));
  color: var(--text-3);
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex-shrink: 0;
  padding: 0;
  border: none;
  border-radius: var(--r-ctl);
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
}

.row-remove:hover {
  background: var(--bg-hover);
  color: var(--danger);
}

.tree-filter {
  margin-bottom: 10px;
}

.picker-tree {
  /* 资产树固定一块高度：树很小的时候弹窗也不会缩成一条 */
  min-height: 340px;
  max-height: 420px;
  overflow-y: auto;
}

/* treeOnly（AI 目标选择）定高：树多高弹窗就多高，不再撑出大片空白 */
.picker-tree.is-only {
  height: 320px;
  min-height: 0;
  max-height: none;
}

.picker-tree :deep(.el-tree-node__content) {
  height: 30px;
}

.picker-node {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: calc(12px * var(--fs-scale));
  color: var(--text);
}

.p-host {
  color: var(--text-3);
  font-size: calc(11px * var(--fs-scale));
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}

.empty-tip {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 340px;
  color: var(--text-3);
  font-size: calc(12px * var(--fs-scale));
}

.empty-tip.is-only {
  min-height: 320px;
}
</style>
