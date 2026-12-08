<template>
  <el-dialog
    :model-value="visible"
    :title="title"
    width="520px"
    :close-on-click-modal="false"
    append-to-body
    @update:model-value="$emit('update:visible', $event)"
  >
    <div class="config-head">
      <span>{{ $t('home.w.configList') }}</span>
      <span class="sp"></span>
      <el-button size="small" :icon="Plus" @click="openTree">{{ $t('home.w.addAsset') }}</el-button>
    </div>

    <div v-if="list.length" class="asset-list">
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
    </div>
    <div v-else class="empty-tip">{{ $t('home.w.configEmpty') }}</div>

    <div v-if="showInterval" class="picker-interval">
      {{ $t('home.w.interval') }}
      <el-input-number
        v-model="interval"
        size="small"
        :min="2"
        :max="60"
        :step="1"
        controls-position="right"
        :aria-label="$t('home.w.interval')"
      />
      s
    </div>

    <template #footer>
      <el-button @click="$emit('update:visible', false)">{{ $t('msg.cancel') }}</el-button>
      <el-button type="primary" @click="save">{{ $t('home.w.pickSave') }}</el-button>
    </template>

    <el-dialog
      v-model="treeVisible"
      :title="$t('home.w.pickAssetTitle')"
      width="460px"
      :close-on-click-modal="false"
      append-to-body
    >
      <el-input
        v-model="filterText"
        size="small"
        clearable
        :placeholder="$t('home.w.searchAsset')"
        class="tree-filter"
      />
      <div v-if="treeData.length" class="picker-tree">
        <el-tree
          ref="tree"
          :data="treeData"
          node-key="key"
          show-checkbox
          :default-checked-keys="checkedKeys"
          :default-expanded-keys="[]"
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
      <div v-else class="empty-tip">{{ $t('home.w.pickEmpty') }}</div>
      <template #footer>
        <el-button @click="treeVisible = false">{{ $t('msg.cancel') }}</el-button>
        <el-button type="primary" :disabled="!treeData.length" @click="confirmTree">{{ $t('msg.confirm') }}</el-button>
      </template>
    </el-dialog>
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
  },
  emits: ['update:visible', 'save'],
  data() {
    return {
      Plus,
      list: [],
      interval: this.intervalSec,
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
              .filter((n) => n.methods && n.methods.ssh)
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
  },
  watch: {
    visible(v) {
      if (!v) return;
      this.interval = this.intervalSec;
      this.list = this.selected.slice().map((id) => this.rowOf(id));
      this.dragIndex = -1;
    },
    treeVisible(v) {
      if (!v) return;
      this.filterText = '';
      this.$nextTick(() => {
        if (this.$refs.tree) this.$refs.tree.setCheckedKeys(this.checkedKeys);
      });
    },
    filterText(v) {
      if (this.$refs.tree) this.$refs.tree.filter(v);
    },
  },
  methods: {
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
    confirmTree() {
      const keys = this.$refs.tree ? this.$refs.tree.getCheckedKeys() : [];
      const ids = keys.filter((k) => !String(k).startsWith('g:'));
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
      this.$emit('save', { ids: this.list.map((row) => row.id), intervalSec: this.interval });
      this.$emit('update:visible', false);
    },
  },
};
</script>

<style scoped>
.config-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  font-size: 12px;
  color: var(--text-2);
}

.config-head .sp {
  flex: 1;
}

.asset-list {
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow-y: auto;
  min-height: 140px;
  max-height: 300px;
}

.asset-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-panel);
  cursor: grab;
}

.asset-row:last-child {
  border-bottom: none;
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
  font-size: 11px;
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
  font-size: 12px;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-host {
  font-size: 10.5px;
  color: var(--text-3);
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
  border-radius: 5px;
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
  max-height: 320px;
  overflow-y: auto;
}

.picker-tree :deep(.el-tree-node__content) {
  height: 30px;
}

.picker-node {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  color: var(--text);
}

.p-host {
  color: var(--text-3);
  font-size: 11px;
}

.picker-interval {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 14px;
  font-size: 12px;
  color: var(--text-2);
}

.empty-tip {
  padding: 24px 0;
  text-align: center;
  color: var(--text-3);
  font-size: 12px;
}
</style>
