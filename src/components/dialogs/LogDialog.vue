<template>
  <el-dialog
    v-model="modalVisible"
    width="min(1120px, 94vw)"
    top="7vh"
    :close-on-click-modal="false"
    class="log-dialog"
  >
    <template #header>
      <div class="dlg-head">
        <svg-icon name="doc-log" :size="16" class="dlg-icon" />
        <span>{{ $t('log.title') }}</span>
      </div>
    </template>

    <div class="log-toolbar">
      <el-select
        v-model="level"
        style="width: 120px"
        :placeholder="$t('log.allLevels')"
        @change="reload"
      >
        <el-option :label="$t('log.allLevels')" value="" />
        <el-option label="error" value="error" />
        <el-option label="warn" value="warn" />
        <el-option label="info" value="info" />
      </el-select>
      <el-input
        v-model="keyword"
        :placeholder="$t('log.keyword')"
        clearable
        prefix-icon="Search"
        style="width: 240px"
        @keyup.enter="reload"
        @clear="reload"
      />
      <el-button @click="load">{{ $t('log.refresh') }}</el-button>
      <div class="spacer"></div>
      <el-button type="danger" plain icon="Delete" :disabled="!total || clearing" @click="onClear">
        {{ $t('log.clear') }}
      </el-button>
    </div>

    <!-- 300px = 弹窗留白、标题栏、页脚、工具栏与分页行之和；表格吃剩余视口高度并封顶 600px，大屏不顶满、小屏翻页条不被挤出 -->
    <el-table
      v-loading="loading"
      :data="rows"
      border
      stripe
      height="min(600px, calc(100vh - 300px))"
      class="log-table"
      :default-sort="{ prop: 'time', order: 'descending' }"
      @cell-contextmenu="onCellCtx"
      @sort-change="onSortChange"
    >
      <el-table-column
        :label="$t('log.colTime')"
        prop="time"
        width="158"
        sortable="custom"
        :sort-orders="['ascending', 'descending']"
      >
        <template #default="{ row }">{{ fmtTime(row.time) }}</template>
      </el-table-column>
      <el-table-column :label="$t('log.colLevel')" width="80" align="center">
        <template #default="{ row }">
          <span class="log-level" :class="'lv-' + row.level">{{ row.level }}</span>
        </template>
      </el-table-column>
      <el-table-column :label="$t('log.colSource')" width="98">
        <template #default="{ row }">{{ row.source }}</template>
      </el-table-column>
      <el-table-column :label="$t('log.colMessage')" min-width="360" show-overflow-tooltip>
        <template #default="{ row }">
          {{ row.message }}<template v-if="metaText(row)"><span class="log-meta">{{ metaText(row) }}</span></template>
        </template>
      </el-table-column>
    </el-table>

    <div class="log-pager">
      <el-pagination
        layout="total, sizes, prev, pager, next, jumper"
        :total="total"
        :current-page="page"
        :page-size="pageSize"
        :page-sizes="[100, 200, 300, 400]"
        @current-change="onPage"
        @size-change="onSize"
      />
    </div>

    <ctx-menu ref="ctxMenu" @select="onCtxSelect" />

    <template #footer>
      <el-button @click="modalVisible = false">{{ $t('log.close') }}</el-button>
    </template>
  </el-dialog>
</template>

<script>
import { connectionErrorMessage, store, api, unwrap } from '@/src/store';
import { t } from '@/src/i18n';
import CtxMenu from '@/src/components/common/CtxMenu.vue';

const TWO = (n) => String(n).padStart(2, '0');

export default {
  name: 'LogDialog',
  components: { CtxMenu },
  data() {
    return {
      rows: [],
      level: '',
      keyword: '',
      loading: false,
      clearing: false,
      total: 0,
      page: 1,
      pageSize: 100,
      order: 'desc',
    };
  },
  computed: {
    modalVisible: {
      get() {
        return store.logDialog;
      },
      set(v) {
        store.logDialog = v;
      },
    },
  },
  created() {
    this._ctxText = '';
    this._loadId = 0;
    this._query = null;
    this._refreshTimer = null;
    this._refreshNeeded = false;
  },
  watch: {
    modalVisible(v) {
      if (v) this.load();
      else this.invalidateQuery();
    },
  },
  mounted() {
    this._offLog = api.onLog && api.onLog((entries) => this.push(entries));
  },
  beforeUnmount() {
    this.invalidateQuery();
    if (this._offLog) this._offLog();
  },
  methods: {
    onCellCtx(row, column, cell, e) {
      e.preventDefault();
      this._ctxText = (cell.innerText || cell.textContent || '').trim();
      if (!this._ctxText) return;
      this.$refs.ctxMenu.open(e, [{ label: t('log.copy'), action: 'copy' }]);
    },
    async onCtxSelect(item) {
      if (!item || item.action !== 'copy' || !this._ctxText) return;
      const value = this._ctxText;
      try {
        if (api.clipboardWriteText) {
          const ok = unwrap(await api.clipboardWriteText(value));
          if (ok) {
            this.$message.success(t('log.copied'));
            return;
          }
        }
      } catch (_) {}
      try {
        await navigator.clipboard.writeText(value);
        this.$message.success(t('log.copied'));
      } catch (_) {}
    },
    invalidateQuery() {
      this._loadId++;
      this._query = null;
      clearTimeout(this._refreshTimer);
      this._refreshTimer = null;
      this._refreshNeeded = false;
      this.loading = false;
    },
    load() {
      return this.loadQuery({
        level: this.level || undefined,
        keyword: this.keyword.trim() || undefined,
        order: this.order,
        limit: this.pageSize,
        offset: (this.page - 1) * this.pageSize,
      });
    },
    async loadQuery(query) {
      if (this.clearing) return;
      clearTimeout(this._refreshTimer);
      this._refreshTimer = null;
      this._refreshNeeded = false;
      const loadId = ++this._loadId;
      this._query = query;
      if (!api.logList) {
        this.rows = [];
        this.total = 0;
        return;
      }
      this.loading = true;
      try {
        const r = unwrap(await api.logList(query));
        if (loadId !== this._loadId) return;
        this.total = r.total || 0;
        this.rows = r.entries || [];
        const maxPage = Math.max(1, Math.ceil(this.total / query.limit));
        if (this.page > maxPage) {
          this.page = maxPage;
          await this.loadQuery({ ...query, offset: (maxPage - 1) * query.limit });
        }
      } catch (e) {
        if (loadId === this._loadId) this.$message.error(connectionErrorMessage(e));
      } finally {
        if (loadId === this._loadId) {
          this.loading = false;
          if (this._refreshNeeded) this.scheduleRefresh();
        }
      }
    },
    reload() {
      this.page = 1;
      this.load();
    },
    onPage(p) {
      this.page = p;
      this.load();
    },
    onSize(s) {
      this.pageSize = s;
      this.page = 1;
      this.load();
    },
    // sortable="custom"：表格不排本页数据，方向交给主进程，翻页才是全局顺序
    onSortChange({ order }) {
      this.order = order === 'ascending' ? 'asc' : 'desc';
      this.reload();
    },
    push(entries) {
      const query = this._query;
      if (!this.modalVisible || !query || this.clearing || !Array.isArray(entries)) return;
      const needle = query.keyword?.toLowerCase();
      const matches = entries.some((entry) => typeof entry?.time === 'number'
        && (!query.level || entry.level === query.level)
        && (!needle || String(entry.message).toLowerCase().includes(needle)
          || JSON.stringify(entry.meta || {}).toLowerCase().includes(needle)));
      if (!matches) return;
      if (this.loading) this._refreshNeeded = true;
      else this.scheduleRefresh();
    },
    scheduleRefresh() {
      if (this._refreshTimer) return;
      this._refreshTimer = setTimeout(() => {
        if (this.modalVisible && this._query) this.loadQuery(this._query);
      }, 200);
    },
    async onClear() {
      if (this.clearing || !api.logClear) return;
      try {
        await this.$confirm(t('log.clearConfirm'), t('log.clearTitle'), { type: 'warning' });
      } catch (_) {
        return;
      }
      if (this.clearing) return;
      this.clearing = true;
      this.invalidateQuery();
      try {
        unwrap(await api.logClear());
        this.page = 1;
        this.$message.success(t('log.cleared'));
      } catch (e) {
        this.$message.error(connectionErrorMessage(e));
      } finally {
        this.clearing = false;
        if (this.modalVisible) await this.load();
      }
    },
    fmtTime(ms) {
      const d = new Date(ms);
      return `${d.getFullYear()}-${TWO(d.getMonth() + 1)}-${TWO(d.getDate())} ${TWO(d.getHours())}:${TWO(d.getMinutes())}:${TWO(d.getSeconds())}`;
    },
    metaText(e) {
      const m = e && e.meta;
      if (m == null) return '';
      try {
        return ' · ' + JSON.stringify(m);
      } catch (_) {
        return '';
      }
    },
  },
};
</script>

<style scoped>
.log-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}
.log-toolbar .spacer {
  flex: 1;
}
.log-pager {
  display: flex;
  justify-content: flex-end;
  margin-top: 10px;
}
.log-level {
  display: inline-block;
  min-width: 44px;
  padding: 0 4px;
  text-align: center;
  font-weight: 600;
  border-radius: 3px;
  font-size: calc(11px * var(--fs-scale));
  line-height: 16px;
}
.log-level.lv-error {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 14%, transparent);
}
.log-level.lv-warn {
  color: var(--warning);
  background: color-mix(in srgb, var(--warning) 14%, transparent);
}
.log-level.lv-info {
  color: var(--text-2);
  background: color-mix(in srgb, var(--text-3) 14%, transparent);
}
.log-meta {
  color: var(--text-3);
  font-family: var(--font-mono);
}
</style>
