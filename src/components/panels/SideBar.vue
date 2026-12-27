<template>
  <aside class="sidebar">
    <div class="side-search">
      <el-input v-model="filter" :placeholder="$t('sidebar.search')" clearable prefix-icon="Search" />
    </div>
    <el-scrollbar class="tree-scroll" @contextmenu.prevent="onBlankCtx">
      <div class="tree">
        <el-tree
          ref="tree"
          :data="treeData"
          node-key="key"
          :props="treeProps"
          :draggable="canDrag"
          :allow-drag="allowDrag"
          :allow-drop="allowDrop"
          :default-expanded-keys="expandedKeys"
          :auto-expand-parent="false"
          highlight-current
          empty-text=" "
          @node-click="onNodeClick"
          @node-contextmenu="onNodeCtx"
          @node-expand="onNodeExpand"
          @node-collapse="onNodeCollapse"
          @node-drag-start="onNodeDragStart"
          @node-drag-end="onNodeDragEnd"
          @node-drop="onNodeDrop"
        >
          <template #default="{ data }">
            <div v-if="data.kind === 'folder'" class="tn tn-folder">
              <span class="cdot" :style="{ background: data.color }"></span>
              <span class="tn-label">{{ data.name }}</span>
              <span class="pill">{{ data.count }}</span>
            </div>
            <div v-else class="tn tn-asset" @dblclick="onDblAsset(data)">
              <el-icon v-if="iconGlyph(data.raw.icon)" class="os-icon"><component :is="iconGlyph(data.raw.icon)" /></el-icon>
              <span v-else class="os-icon" :class="'os-' + data.raw.icon" v-html="iconSvg(data.raw.icon)"></span>
              <div class="tn-meta">
                <div class="tn-name" :title="data.raw.name">{{ data.raw.name }}</div>
                <div class="tn-pills">
                  <span
                    v-for="m in methodsOf(data.raw)"
                    :key="m.id"
                    class="pill"
                    :class="pillClass(m.id)"
                    :title="$t(m.nameKey)"
                  >{{ shortProto(m.id) }}</span>
                </div>
                <div class="tn-host" :title="hostLabel(data.raw)">{{ hostLabel(data.raw) }}</div>
              </div>
            </div>
          </template>
        </el-tree>
        <div v-if="!treeData.length" class="tree-empty">
          {{ groups.length ? $t('sidebar.noMatch') : $t('sidebar.emptyTree') }}
        </div>
      </div>
    </el-scrollbar>
    <div class="side-footer">
      <button
        type="button"
        class="gear-btn"
        :title="$t('nav.settings')"
        @click="openSettingsDialog"
      >
        <svg-icon name="gear" :size="16" />
      </button>
      <button
        type="button"
        class="gear-btn"
        :title="$t('nav.credentials')"
        @click="openCredentials"
      >
        <el-icon class="gear-icon"><Key /></el-icon>
      </button>
      <button
        type="button"
        class="gear-btn"
        :title="$t('nav.logs')"
        @click="openLog"
      >
        <svg-icon name="doc-log" :size="16" />
      </button>
    </div>
    <ctx-menu ref="contextMenu" @select="handleCtx" />
  </aside>
</template>

<script>
import {
  store,
  openAssetDetail,
  enabledMethods,
  findAsset,
  api,
  connectAsset,
  connectionErrorMessage,
  reorderGroups,
  reorderAsset,
  deleteGroup,
  deleteAsset,
  assetDisplayUser,
} from '@/src/store';
import { assetIcon, assetIconGlyph, methodPillClass } from '@/src/constants';
import { protocolLabel } from '@/src/protocols';
import { buildAssetTree, filterTree, folderKeys, isDescendantOf } from '@/src/lib/assetTree';
import CtxMenu from '@/src/components/common/CtxMenu.vue';
import { t } from '@/src/i18n';

export default {
  name: 'SideBar',
  components: { CtxMenu },
  data() {
    return {
      filter: '',
      appliedFilter: '',
      treeProps: { children: 'children', label: 'name' },
      expandedKeys: [],
      treeRev: 0,
    };
  },
  computed: {
    groups() {
      return store.snapshot.groups || [];
    },
    activeAssetId() {
      return store.activeAssetId;
    },
    /** 选中资产所在的文件夹，其次是用右键菜单选中的文件夹；都没有时由表单强制选择 */
    activeFolderId() {
      const hit = this.activeAssetId ? findAsset(this.activeAssetId) : null;
      if (hit && hit.group) return hit.group.id;
      const active = this.groups.find((g) => g.id === store.activeGroupId);
      return active ? active.id : '';
    },
    canDrag() {
      return !this.appliedFilter.trim();
    },
    searchTree() {
      return buildAssetTree(this.groups);
    },
    credentialsById() {
      const index = new Map();
      for (const credential of store.snapshot.credentials || []) {
        if (!index.has(credential.id)) index.set(credential.id, credential);
      }
      return index;
    },
    treeData() {
      // el-tree 收到新数组引用就会清空 nodesMap 整棵重建，重建后展开状态只来自 default-expanded-keys。
      // refresh() 里对 groups 的去重只保留数组引用，但 snapshot 上的其他字段（credentials）每次都是新引用，
      // 直接在这里读会让树跟着每次刷新重建，把用户刚点开的文件夹打回去。所以按 rev/groups/filter 缓存，
      // 只有真正决定结构的数据变化才重建。el-tree 拖放会就地改写它拿到的那份数组，失败时没有刷新，
      // 靠 treeRev 强制重建回真实数据。搜索态下凭证会影响命中（登录名匹配），credentials 引用变化要重算。
      const rev = this.treeRev;
      const groups = this.groups;
      const filter = this.appliedFilter.trim();
      const cache = this._treeCache;
      if (
        cache &&
        cache.rev === rev &&
        cache.filter === filter &&
        cache.groups === groups &&
        (filter === '' || cache.creds === store.snapshot.credentials)
      ) {
        return cache.data;
      }
      const data = filter
        ? filterTree(this.searchTree, filter, (asset) => assetDisplayUser(asset, this.credentialsById))
        : buildAssetTree(groups);
      this._treeCache = { rev, groups, filter, creds: filter ? store.snapshot.credentials : null, data };
      return data;
    },
  },
  watch: {
    // snapshot 每次刷新都会替换 groups 数组，el-tree 重建节点后不会重放 defaultExpandedKeys
    groups() {
      this.syncExpansion();
    },
    filter() {
      clearTimeout(this._filterTimer);
      this._filterTimer = setTimeout(() => {
        this._filterTimer = null;
        this.appliedFilter = this.filter;
      }, 200);
    },
    appliedFilter() {
      this.syncExpansion();
    },
  },
  created() {
    // el-tree 不给拖拽源加类名，只能自己记住那一行并在 dragend 还原
    this._dragEl = null;
    this._filterTimer = null;
    // treeData 的重建缓存，见 treeData 注释
    this._treeCache = null;
    // persistOpen 是先改本地再异步写主进程，期间的 refresh() 快照仍带旧 open 值，
    // 这里记录尚未被快照确认的本地值，防止刚点的展开/收起被旧快照翻回去
    this._pendingOpen = new Map();
    // 首帧就带上当前展开集合，避免挂载后才由 watcher 展开造成整树闪一下
    this.expandedKeys.push(...this.buildExpandedKeys());
  },
  mounted() {
    this.syncExpansion();
  },
  beforeUnmount() {
    clearTimeout(this._filterTimer);
  },
  methods: {
    openSettingsDialog() {
      store.settingsDialog = true;
    },
    iconSvg(icon) {
      return assetIcon(icon);
    },
    iconGlyph(icon) {
      return assetIconGlyph(icon);
    },
    hostLabel(n) {
      const user = assetDisplayUser(n, this.credentialsById);
      return user ? n.host + ' · ' + user : n.host;
    },
    openLog() {
      store.logDialog = true;
    },
    openCredentials() {
      store.credentialDialog = true;
    },
    methodsOf(n) {
      return enabledMethods(n);
    },
    pillClass(id) {
      return methodPillClass(id);
    },
    shortProto: protocolLabel,

    /** 当前应当展开的分组 key：以持久化的 folder.open 为准，搜索时命中分支全部展开 */
    buildExpandedKeys() {
      const open = this.groups.filter((g) => g.open !== false).map((g) => 'f:' + g.id);
      return this.appliedFilter.trim() ? Array.from(new Set(open.concat(folderKeys(this.treeData)))) : open;
    },

    /**
     * 展开状态以持久化的 folder.open 为唯一来源：搜索时命中分支强制展开，但写回仍只在用户操作时发生。
     */
    syncExpansion() {
      this.reconcilePendingOpen();
      const keys = this.buildExpandedKeys();
      // 原地更新同一条数组：换新引用会触发 el-tree 的 defaultExpandedKeys watcher 在旧节点上重新展开，
      // 整树重建前先弹开一次再收回。重建后的新节点直接读这份数组初始化展开态，最终态由下面兜底。
      const current = this.expandedKeys;
      if (current.length !== keys.length || current.some((key, i) => key !== keys[i])) {
        current.splice(0, current.length, ...keys);
      }
      // el-tree 的 defaultExpandedKeys watcher 会以 autoExpandParent=true 展开命中节点的整条祖先链，
      // 重建时 setCurrentNodeKey 也会展开 currentKey 的父链；两者都会把按 folder.open 收起的分组
      // （包括与被操作资产无关的其他顶级分组）闪一下展开，随后又被下面的循环收回。
      // 模板已关掉 autoExpandParent；这里在重建前清掉 current key，恢复选中时也显式关掉自动展开。
      const currentTree = this.$refs.tree;
      if (currentTree) currentTree.setCurrentKey(null);
      this.$nextTick(() => {
        const tree = this.$refs.tree;
        if (!tree) return;
        const set = new Set(keys);
        folderKeys(this.treeData).forEach((key) => {
          const node = tree.getNode(key);
          if (!node) return;
          if (set.has(key)) node.expand();
          else node.collapse();
        });
        tree.setCurrentKey(this.activeAssetId ? 'a:' + this.activeAssetId : null, false);
      });
    },

    // ---------- drag & drop ----------
    allowDrag() {
      return this.canDrag;
    },
    allowDrop(dragNode, dropNode, type) {
      const d = dragNode.data;
      const t = dropNode.data;
      if (d.kind === 'asset') {
        // 文件夹只接受「放入内部」，整行都是落点；资产之间才是前/后排序；放回自己所在文件夹不算落点
        return t.kind === 'folder' ? type === 'inner' && t.gid !== d.gid : type !== 'inner';
      }
      if (t.kind !== 'folder') return false;
      if (type === 'inner') return t.gid !== d.pid && !isDescendantOf(this.groups, t.gid, d.gid);
      // 文件夹的前后位置只在同一父级内成立，改变从属请拖进文件夹内部
      return t.pid === d.pid;
    },
    /**
     * 落点锚点：before 用目标自身，after 用目标后面那个同类型兄弟，末尾则返回空表示追加。
     * el-tree 在 emit node-drop 前已经把被拖节点插进内部 children，所以要按数据引用把它排除，
     * 否则算出的锚点会是自己。
     */
    siblingAnchor(dropNode, kind, type, dragData) {
      const data = dropNode.data;
      if (data.kind !== kind) return null;
      const idOf = (n) => (kind === 'folder' ? n.gid : n.id);
      if (type === 'before') return idOf(data);
      const siblings = dropNode.parent.childNodes.filter((n) => n.data !== dragData);
      const next = siblings.slice(siblings.indexOf(dropNode) + 1).find((n) => n.data.kind === kind);
      return next ? idOf(next.data) : null;
    },
    async onNodeDrop(dragNode, dropNode, type) {
      const d = dragNode.data;
      const t = dropNode.data;
      try {
        if (d.kind === 'asset') {
          // 文件夹节点的 gid 是自身、资产节点的 gid 是所属文件夹，两者都是落点文件夹
          const toGid = t.gid;
          const beforeAssetId = t.kind === 'asset' && type !== 'inner'
            ? this.siblingAnchor(dropNode, 'asset', type, d)
            : null;
          await reorderAsset({ assetId: d.id, toGid, beforeAssetId });
        } else if (type === 'inner') {
          await reorderGroups({ fromId: d.gid, toGid: t.gid, beforeId: null });
        } else {
          await reorderGroups({
            fromId: d.gid,
            toGid: t.pid,
            beforeId: this.siblingAnchor(dropNode, 'folder', type, d),
          });
        }
      } catch (err) {
        this.treeRev++;
        this.$message.error(connectionErrorMessage(err));
      }
      this.syncExpansion();
    },

    onNodeDragStart(node, event) {
      this._dragEl = event && event.target ? event.target.closest('.el-tree-node') : null;
      if (this._dragEl) this._dragEl.classList.add('is-drag-src');
    },
    onNodeDragEnd() {
      if (this._dragEl) this._dragEl.classList.remove('is-drag-src');
      this._dragEl = null;
    },

    // ---------- 展开状态持久化 ----------
    persistOpen(gid, open) {
      const g = this.groups.find((x) => x.id === gid);
      if (g) g.open = open;
      const entry = { open, done: false };
      this._pendingOpen.set(gid, entry);
      api.updateGroup(gid, { open }).then(() => {
        entry.done = true;
      }).catch((e) => {
        // 写失败时不再坚持本地值，让下一次快照按主进程的真实状态恢复 UI
        this._pendingOpen.delete(gid);
        if (api.logWrite) {
          api.logWrite({
            level: 'warn', source: 'store', message: 'update group open failed',
            meta: { gid, open, message: e.message || String(e) },
          }).catch(() => {});
        }
      });
    },
    /**
     * 快照与 persistOpen 的写入并发时，快照里可能是写之前的旧 open；
     * 未确认（写入完成且快照已带上相同值）前以本地为准，防止刚点的展开/收起被旧快照翻回去。
     */
    reconcilePendingOpen() {
      if (!this._pendingOpen.size) return;
      this._pendingOpen.forEach((entry, gid) => {
        const g = this.groups.find((x) => x.id === gid);
        if (!g) {
          this._pendingOpen.delete(gid);
        } else if (g.open === entry.open) {
          if (entry.done) this._pendingOpen.delete(gid);
        } else {
          g.open = entry.open;
        }
      });
    },
    onNodeExpand(data) {
      if (this.appliedFilter.trim()) return;
      this.persistOpen(data.gid, true);
    },
    onNodeCollapse(data) {
      if (this.appliedFilter.trim()) return;
      this.persistOpen(data.gid, false);
    },

    // ---------- 选择与打开 ----------
    onNodeClick(data) {
      if (data.kind === 'folder') return;
      store.activeAssetId = data.id;
      store.activeGroupId = data.gid;
    },
    onDblAsset(data) {
      openAssetDetail(data.raw);
    },
    onNewAsset(gid) {
      if (!this.groups.length) return;
      store.assetDialog = { visible: true, editId: null, gid: gid || '' };
    },
    onNewFolder(pid) {
      store.groupDialog = { visible: true, editId: null, pid: pid || '' };
    },
    onBlankCtx(e) {
      this.showMenu(e, [
        { label: t('ctx.newAsset'), icon: 'Plus', act: 'new-asset', disabled: !this.groups.length, hint: t('sidebar.needGroup') },
        { label: t('ctx.newGroup'), icon: 'FolderAdd', act: 'new-group' },
      ]);
    },
    onNodeCtx(e, data) {
      if (data.kind === 'folder') {
        this.folderMenu(e, data);
        return;
      }
      store.activeAssetId = data.id;
      const methods = enabledMethods(data.raw);
      const items = [{ label: `${t('ctx.asset')} · ${data.name}`, title: true }];
      methods.forEach((m) => {
        items.push({ label: t('ctx.connectWith', { name: t(m.nameKey) }), icon: 'VideoPlay', act: 'connect', aid: data.id, mid: m.id });
      });
      items.push({ sep: true });
      items.push({ label: t('ctx.edit'), icon: 'Edit', act: 'edit', aid: data.id });
      items.push({ label: t('ctx.clone'), icon: 'DocumentCopy', act: 'clone', aid: data.id });
      items.push({ sep: true });
      items.push({ label: t('ctx.del'), icon: 'Delete', act: 'del', aid: data.id, danger: true });
      this.showMenu(e, items);
    },
    folderMenu(e, data) {
      const occupied = data.count + data.folderCount > 0;
      this.showMenu(e, [
        { label: t('sidebar.groupTitle', { name: data.name }), title: true },
        { label: t('ctx.inGroupNew'), icon: 'Plus', act: 'new-asset-g', gid: data.gid },
        { label: t('ctx.newSubGroup'), icon: 'FolderAdd', act: 'new-group-in', gid: data.gid },
        { label: t('ctx.editGroup'), icon: 'Edit', act: 'edit-group', gid: data.gid },
        { sep: true },
        {
          label: t('ctx.delGroup'),
          icon: 'Delete',
          act: 'del-group',
          gid: data.gid,
          danger: true,
          disabled: occupied,
          hint: t('ctx.delGroupBusy'),
        },
      ]);
    },
    showMenu(e, items) {
      this.$refs.contextMenu.open(e, items);
    },
    async handleCtx(it) {
      try {
        if (it.act === 'new-asset') {
          this.onNewAsset(this.activeFolderId);
        } else if (it.act === 'new-asset-g') {
          this.onNewAsset(it.gid);
        } else if (it.act === 'new-group') {
          this.onNewFolder('');
        } else if (it.act === 'new-group-in') {
          this.onNewFolder(it.gid);
        } else if (it.act === 'edit-group') {
          store.groupDialog = { visible: true, editId: it.gid, pid: null };
        } else if (it.act === 'del-group') {
          await this.$confirm(t('msg.confirmDeleteGroup'), t('msg.confirm'), { type: 'warning' });
          await deleteGroup(it.gid);
          this.syncExpansion();
        } else if (it.act === 'connect') {
          const hit = findAsset(it.aid);
          if (hit) await this.connect(hit.asset, enabledMethods(hit.asset).find((m) => m.id === it.mid));
        } else if (it.act === 'edit') {
          store.assetDialog = { visible: true, editId: it.aid, gid: null };
        } else if (it.act === 'clone') {
          store.assetDialog = { visible: true, editId: null, gid: null, cloneId: it.aid };
        } else if (it.act === 'del') {
          await this.$confirm(t('msg.confirmDeleteAsset'), t('msg.confirm'), { type: 'warning' });
          await deleteAsset(it.aid);
          this.syncExpansion();
        }
      } catch (err) {
        if (err !== 'cancel') this.$message.error(connectionErrorMessage(err));
      }
    },
    async connect(asset, method) {
      if (!method) return;
      try {
        await connectAsset(asset, method);
      } catch (e) {
        this.$message.error(connectionErrorMessage(e));
      }
    },
  },
};
</script>

<style scoped>
.sidebar {
  width: 268px;
  flex: 0 0 268px;
  background: color-mix(in srgb, var(--bg-panel) 80%, var(--bg-elevated));
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  min-height: 0;
}

/* 与页签栏行同高（3 + 28 + 3 + 1 = 35px），两条分隔线连成一条 */
.side-search {
  padding: 3px 10px;
  border-bottom: 1px solid var(--border);
}
/* 输入框默认 32px 会把这一行撑到 39px，比页签栏高 4px；收回 28px 保持 3 + 28 + 3 + 1 = 35px */
.side-search :deep(.el-input) {
  --el-input-height: 28px;
}

/* 用内描边区分搜索框，避免聚焦时改变行高。 */
.side-search :deep(.el-input__wrapper) {
  background: var(--bg-sunken);
  box-shadow: inset 0 0 0 1px var(--border);
}

.side-search :deep(.el-input__wrapper.is-focus) {
  box-shadow: inset 0 0 0 1px var(--accent);
}

.tree-scroll {
  flex: 1;
  min-height: 0;
}

.tree-scroll :deep(.el-scrollbar__wrap) {
  overflow-x: hidden;
}

.tree {
  padding: 4px 6px;
}

/* ===== 资产树（el-tree）===== */
.tree :deep(.el-tree-node__content) {
  height: auto;
  min-height: 34px;
  border-radius: var(--r-ctl);
  padding-right: 8px;
}

.tree :deep(.el-tree-node:focus > .el-tree-node__content) {
  background: var(--bg-hover);
}

.tree :deep(.el-tree-node:focus-visible > .el-tree-node__content) {
  outline: 1px solid var(--accent);
  outline-offset: -1px;
}

.tree :deep(.el-tree--highlight-current .el-tree-node.is-current > .el-tree-node__content) {
  background: color-mix(in srgb, var(--accent) 12%, var(--bg-hover));
  box-shadow: inset 2px 0 0 var(--accent);
}

.tree :deep(.el-tree-node__expand-icon) {
  color: var(--text-3);
}

.tree :deep(.el-tree-node__expand-icon.is-leaf) {
  color: transparent;
}

/* 拖放反馈：Element 的内联高亮是给浅色主题写的，暗色下几乎看不见 */
.tree :deep(.el-tree-node.is-drop-inner > .el-tree-node__content) {
  outline: 1px dashed var(--accent);
  outline-offset: -1px;
  background: var(--accent-soft) !important;
  border-radius: var(--r-ctl);
}

.tree :deep(.el-tree__drop-indicator) {
  background-color: var(--accent);
}

.tn {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 0;
}

.tn-folder {
  color: var(--text-2);
  font-weight: 600;
  font-size: calc(13px * var(--fs-scale));
}

.tn-folder .tn-label {
  color: var(--text);
}

.tn-asset {
  font-size: calc(13px * var(--fs-scale));
}

.cdot {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  flex: 0 0 auto;
}

.tn-label {
  flex: 0 1 auto;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tn-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.tn-name {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tn-host {
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-2);
  font-family: var(--font-mono);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 名称、标签、主机各占一行；只有窄到装不下一排标签时标签才自己换行 */
.tn-pills {
  flex: 0 0 auto;
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
}

.tn-pills .pill {
  flex: 0 0 auto;
  font-size: calc(11px * var(--fs-scale));
  padding: 0 6px;
  border-radius: var(--r-pill);
  line-height: 15px;
}

.tree-empty {
  padding: 24px 12px;
  text-align: center;
  color: var(--text-3);
  font-size: calc(12px * var(--fs-scale));
  line-height: 1.7;
}

/* 双击资产仍然打开详情页，单击只负责选中 */
.tn-asset {
  cursor: pointer;
}
.gear-icon {
  font-size: calc(16px * var(--fs-scale));
}
</style>
