<template>
  <div class="sc-toolbar">
    <el-input
      v-model="scSearch"
      class="sc-search"
      :placeholder="$t('shortcuts.search')"
      clearable
    />
    <div class="sc-toolbar-right">
      <el-button @click="detectScConflicts">{{ $t('shortcuts.detect') }}</el-button>
      <el-button @click="resetScAll">{{ $t('shortcuts.resetAll') }}</el-button>
    </div>
  </div>
  <div role="status">
    <el-tag v-if="scErrorCount" class="sc-result" type="danger" size="small" effect="dark">
      {{ $t('shortcuts.conflictCount', { n: scErrorCount }) }}
    </el-tag>
    <el-tag v-else-if="scChecked" class="sc-result" size="small" :type="scWarningCount ? 'warning' : 'success'">
      {{ $t(scWarningCount ? 'shortcuts.conflictSoftOnly' : 'shortcuts.conflictNone', { n: scWarningCount }) }}
    </el-tag>
  </div>

  <div v-for="group in scGroups" :key="group.id" class="sc-group">
    <div class="sc-group-head">
      <span class="sc-group-title">{{ $t('shortcuts.group.' + group.id) }}</span>
      <span class="sc-group-count">{{ group.items.length }}</span>
      <span class="sc-group-scope">{{ $t('shortcuts.scope.' + group.id) }}</span>
    </div>

    <div
      v-for="item in group.items"
      :key="item.id"
      class="sc-row"
      :class="scRowClass(item.id)"
    >
      <div class="sc-main">
        <div class="sc-name">{{ $t('shortcuts.' + item.id) }}</div>
        <div
          v-if="scConflictText(item.id)"
          class="sc-conflict-text"
          :class="{ warn: !scHardConflict(item.id) }"
        >{{ scConflictText(item.id) }}</div>
      </div>

      <div class="sc-keys">
        <template v-if="item.grid">
          <button
            type="button"
            class="sc-key-btn"
            :title="$t('shortcuts.recordPrefix')"
            @click="startScRecord(item.id, 'prefix')"
          >
            <span v-if="isScRecording(item.id, 'prefix')" class="sc-rec">{{ $t('shortcuts.recording') }}</span>
            <template v-else>
              <template v-for="(part, i) in scParts(scGridPrefix)" :key="i">
                <span v-if="i" class="sc-plus">+</span>
                <kbd class="sc-kbd">{{ part }}</kbd>
              </template>
            </template>
          </button>
          <span class="sc-grid">
            <span v-for="n in 9" :key="n" class="sc-slot">
              <kbd class="sc-kbd">{{ n }}</kbd>
            </span>
          </span>
        </template>

        <template v-else>
          <button
            v-for="(combo, slot) in shortcuts[item.id]"
            :key="slot"
            type="button"
            class="sc-key-btn"
            :disabled="scLocked(item.id)"
            :title="scLocked(item.id) ? $t('shortcuts.locked') : combo"
            @click="startScRecord(item.id, slot)"
          >
            <span v-if="isScRecording(item.id, slot)" class="sc-rec">{{ $t('shortcuts.recording') }}</span>
            <span v-else-if="!scParts(combo).length" class="sc-unset">{{ $t('shortcuts.unset') }}</span>
            <template v-else>
              <template v-for="(part, i) in scParts(combo)" :key="i">
                <span v-if="i" class="sc-plus">+</span>
                <kbd class="sc-kbd">{{ part }}</kbd>
              </template>
            </template>
          </button>
          <span v-if="item.altKeys && item.altKeys.length" class="sc-alts">
            <span class="sc-alt-label">{{ $t('shortcuts.alt') }}</span>
            <kbd v-for="(alt, i) in item.altKeys" :key="i" class="sc-kbd">{{ alt }}</kbd>
          </span>
        </template>

        <el-button
          link
          class="sc-reset"
          :title="$t('shortcuts.reset')"
          @click="resetScItem(item.id)"
        >↺</el-button>
      </div>
    </div>
  </div>

  <div v-if="!scGroups.length" class="sc-empty">{{ $t('shortcuts.noMatch') }}</div>
</template>

<script>
import { store } from '@/src/store';
import { t } from '@/src/i18n';
import {
  SHORTCUT_GROUPS,
  shortcutItems,
  defaultBindings,
  detectConflicts,
  countConflicts,
  comboFromEvent,
  modifiersFromEvent,
  expandPrefix,
  prefixOfBindings,
  splitCombo,
} from '@/src/lib/shortcuts';

export default {
  name: 'SettingsShortcuts',
  props: {
    shortcuts: { type: Object, required: true },
  },
  emits: ['update:shortcuts'],
  data() {
    return {
      /** 快捷键分区的临时状态：搜索词与「正在录制」的键位位置 */
      scSearch: '',
      scRecorder: null,
      scChecked: false,
    };
  },
  computed: {
    /** 快捷键分组：动作定义来自 lib/shortcuts.js，这里只做按搜索词过滤 */
    scGroups() {
      void store.localeTick;
      const kw = String(this.scSearch || '').trim().toLowerCase();
      return SHORTCUT_GROUPS.map((group) => ({
        id: group.id,
        items: shortcutItems().filter((item) => {
          if (item.group !== group.id) return false;
          if (!kw) return true;
          const keys = (this.shortcuts[item.id] || []).join(' ');
          return (t('shortcuts.' + item.id) + ' ' + keys).toLowerCase().indexOf(kw) >= 0;
        }),
      })).filter((group) => group.items.length);
    },
    scConflicts() {
      return detectConflicts(this.shortcuts);
    },
    scErrorCount() {
      return this.scConflicts.errors;
    },
    scWarningCount() {
      let count = 0;
      this.scConflicts.byItem.forEach((bucket) => {
        count += bucket.warn.length;
      });
      return count;
    },
    /** 「第 N 个页签」只暴露修饰键前缀，数字 1–9 是固定的 */
    scGridPrefix() {
      return prefixOfBindings(this.shortcuts['tab.switchTo']);
    },
  },
  watch: {
    shortcuts() {
      this.scChecked = false;
    },
  },
  beforeUnmount() {
    this.stopScRecord();
  },
  methods: {
    scParts(combo) {
      // 显示层把方向键换回箭头，存的值仍是 ASCII 名字（Up/Down…），只影响展示
      const view = { Up: '↑', Down: '↓', Left: '←', Right: '→' };
      return splitCombo(combo).map((part) => view[part] || part);
    },
    isScRecording(id, slot) {
      return !!this.scRecorder && this.scRecorder.id === id && this.scRecorder.slot === slot;
    },
    /** Esc 无法录制（录制中按 Esc 表示取消），所以这个键位固定不可改 */
    scLocked(id) {
      return id === 'content.dismiss';
    },
    scBucket(id) {
      return this.scConflicts.byItem.get(id) || null;
    },
    scHardConflict(id) {
      const bucket = this.scBucket(id);
      return !!(bucket && bucket.error.length);
    },
    scConflictText(id) {
      void store.localeTick;
      const bucket = this.scBucket(id);
      if (!bucket) return '';
      const list = bucket.error.length ? bucket.error : bucket.warn;
      if (!list.length) return '';
      const names = list[0].others.map((oid) => t('shortcuts.' + oid)).join(t('shortcuts.listSep'));
      return t(bucket.error.length ? 'shortcuts.conflictHard' : 'shortcuts.conflictSoft', {
        key: list[0].combo,
        names,
      });
    },
    scRowClass(id) {
      const bucket = this.scBucket(id);
      if (!bucket) return '';
      if (bucket.error.length) return 'conflict-error';
      if (bucket.warn.length) return 'conflict-warn';
      return '';
    },
    /** 点键位开始录制：窗口捕获阶段拦键，避免落到输入框或终端里 */
    startScRecord(id, slot) {
      if (this.scLocked(id)) return;
      this.stopScRecord();
      this.scRecorder = { id, slot };
      this._scKeyHandler = (e) => this.onScRecordKey(e);
      this._scKeyUpHandler = (e) => this.onScRecordKeyUp(e);
      this._scBlurHandler = () => this.stopScRecord();
      window.addEventListener('keydown', this._scKeyHandler, true);
      window.addEventListener('keyup', this._scKeyUpHandler, true);
      window.addEventListener('blur', this._scBlurHandler);
      // 点到键位以外就放弃录制，否则下一次按键会被录制器吃掉
      this._scClickHandler = (ev) => {
        if (ev.target && ev.target.closest && ev.target.closest('.sc-keys')) return;
        this.stopScRecord();
      };
      document.addEventListener('pointerdown', this._scClickHandler, true);
    },
    stopScRecord() {
      if (this._scKeyHandler) window.removeEventListener('keydown', this._scKeyHandler, true);
      if (this._scKeyUpHandler) window.removeEventListener('keyup', this._scKeyUpHandler, true);
      if (this._scBlurHandler) window.removeEventListener('blur', this._scBlurHandler);
      if (this._scClickHandler) document.removeEventListener('pointerdown', this._scClickHandler, true);
      this._scKeyHandler = null;
      this._scKeyUpHandler = null;
      this._scBlurHandler = null;
      this._scClickHandler = null;
      this._scLastMods = '';
      this.scRecorder = null;
    },
    onScRecordKey(e) {
      if (e.isComposing || e.keyCode === 229 || e.getModifierState?.('AltGraph')) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        this.stopScRecord();
        return;
      }
      if ((e.key === 'Backspace' || e.key === 'Delete') && !e.ctrlKey && !e.altKey && !e.metaKey) {
        this.stopScRecord();
        return;
      }
      const rec = this.scRecorder;
      // 前缀模式：只取修饰键。纯修饰键按下时先不停手，否则 Ctrl 一按就定稿，Alt 永远加不进去
      if (rec && rec.slot === 'prefix') {
        if (['Control', 'Shift', 'Alt', 'Meta'].indexOf(e.key) >= 0) {
          this._scLastMods = modifiersFromEvent(e);
          return;
        }
        const mods = modifiersFromEvent(e) || this._scLastMods;
        if (!mods) {
          this.$message.warning(t('shortcuts.needModifier'));
          return;
        }
        this.applyScPrefix(mods);
        return;
      }
      const combo = comboFromEvent(e);
      if (combo) this.setScCombo(combo);
    },
    applyScPrefix(prefix) {
      const rec = this.scRecorder;
      if (!rec) return;
      const expanded = expandPrefix(prefix);
      if (!expanded.length) return;
      const next = { ...this.shortcuts, [rec.id]: expanded };
      this.$emit('update:shortcuts', next);
      this.stopScRecord();
      if (countConflicts(next)) this.$message.warning(t('shortcuts.conflictWarn'));
    },
    /** 松开最后一个修饰键即确认前缀，这样「按下 Ctrl+Alt 再松手」就能完成录制 */
    onScRecordKeyUp(e) {
      const rec = this.scRecorder;
      if (!rec || rec.slot !== 'prefix') return;
      if (['Control', 'Shift', 'Alt', 'Meta'].indexOf(e.key) < 0) return;
      if (e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;
      const mods = this._scLastMods || modifiersFromEvent(e);
      if (!mods) return;
      e.preventDefault();
      this.applyScPrefix(mods);
    },
    setScCombo(combo) {
      const rec = this.scRecorder;
      if (!rec) return;
      const slots = (this.shortcuts[rec.id] || []).slice();
      slots[rec.slot] = combo;
      const next = { ...this.shortcuts, [rec.id]: slots };
      this.$emit('update:shortcuts', next);
      this.stopScRecord();
      if (countConflicts(next)) this.$message.warning(t('shortcuts.conflictWarn'));
    },
    resetScItem(id) {
      this.stopScRecord();
      const base = defaultBindings();
      this.$emit('update:shortcuts', { ...this.shortcuts, [id]: base[id] });
    },
    resetScAll() {
      this.stopScRecord();
      this.$emit('update:shortcuts', defaultBindings());
      this.$message.success(t('shortcuts.resetDone'));
    },
    detectScConflicts() {
      this.scChecked = true;
    },
    reset() {
      this.stopScRecord();
      this.scSearch = '';
      this.scChecked = false;
    },
  },
};
</script>

<style scoped>
/* ---------- 快捷键分区 ---------- */
.sc-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-bottom: 8px;
  border-bottom: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
}
.sc-search {
  max-width: 260px;
}
.sc-result {
  margin-top: 8px;
}
/* 相邻按钮沿用 Element Plus 默认的 12px 间距，不再叠加 gap */
.sc-toolbar-right {
  margin-left: auto;
  display: flex;
  align-items: center;
}
.sc-group-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 14px 0 2px;
  padding: 0 4px;
}
.sc-group-title {
  font-size: calc(12px * var(--fs-scale));
  font-weight: 600;
  color: var(--text-2);
}
.sc-group-count {
  min-width: 16px;
  padding: 0 5px;
  border-radius: var(--r-pill);
  background: var(--bg-elevated);
  color: var(--text-3);
  font-family: var(--font-mono);
  font-size: calc(11px * var(--fs-scale));
  line-height: 16px;
  text-align: center;
}
.sc-group-scope {
  margin-left: auto;
  padding: 1px 6px;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-ctl);
  color: var(--text-3);
  font-size: calc(11px * var(--fs-scale));
}
.sc-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 7px 8px;
  border-radius: var(--r-ctl);
  min-height: 44px;
}
.sc-row:hover {
  background: var(--bg-hover);
}
.sc-row.conflict-error {
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--danger) 50%, transparent);
}
.sc-row.conflict-warn {
  background: color-mix(in srgb, var(--warning) 10%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--warning) 42%, transparent);
}
.sc-main {
  flex: 1;
  min-width: 0;
}
.sc-name {
  font-size: calc(13px * var(--fs-scale));
  color: var(--text);
}
.sc-conflict-text {
  margin-top: 2px;
  font-size: calc(11px * var(--fs-scale));
  color: var(--danger);
}
.sc-conflict-text.warn {
  color: var(--warning);
}
.sc-keys {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 4px;
  max-width: 420px;
}
.sc-key-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 4px;
  background: none;
  border: 1px solid transparent;
  border-radius: var(--r-ctl);
  cursor: pointer;
  transition: border-color var(--dur-1) var(--ease), background var(--dur-1) var(--ease);
}
.sc-key-btn:hover {
  border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
  background: var(--bg-elevated);
}
.sc-key-btn:disabled {
  cursor: default;
}
.sc-kbd {
  min-width: 20px;
  padding: 2px 5px;
  background: var(--bg-elevated);
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-bottom-width: 2px;
  border-radius: var(--r-ctl);
  color: var(--text-2);
  font-family: var(--font-mono);
  font-size: calc(11px * var(--fs-scale));
  line-height: 14px;
  text-align: center;
}
.sc-plus {
  color: var(--text-3);
  font-size: calc(11px * var(--fs-scale));
}
.sc-unset {
  padding: 2px 8px;
  border: 1px dashed var(--border);
  border-radius: 4px;
  color: var(--text-3);
  font-size: calc(11px * var(--fs-scale));
}
.sc-rec {
  min-width: 108px;
  padding: 3px 10px;
  border: 1px dashed var(--accent);
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: calc(11px * var(--fs-scale));
  text-align: center;
}
.sc-alts {
  display: flex;
  align-items: center;
  gap: 4px;
  padding-left: 6px;
  margin-left: 2px;
  border-left: 1px dashed var(--border);
}
.sc-alt-label {
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
}
.sc-grid {
  display: grid;
  grid-template-columns: repeat(5, auto);
  gap: 4px;
}
.sc-grid .sc-key-btn {
  padding: 1px 3px;
}
.sc-slot {
  display: inline-flex;
  align-items: center;
}
.sc-slot .sc-kbd {
  color: var(--text-3);
}
.sc-grid .sc-kbd {
  min-width: 18px;
  padding: 1px 4px;
  font-size: calc(11px * var(--fs-scale));
}
.sc-reset {
  margin-left: 2px;
  color: var(--text-3);
}
.sc-empty {
  padding: 32px 0;
  text-align: center;
  color: var(--text-3);
  font-size: calc(12px * var(--fs-scale));
}
/* el-button 的 type="text" 在 Element Plus 3.0 移除，按官方说明改用 link 属性（配 type 指定主题色）。
   link 默认高度自适应、上下左右内边距 2px，与旧 text 按钮（32px 行高、左右无内边距）不同，
   这里补回旧尺寸，免得这一屏的操作按钮换行、错位。 */
.el-button.is-link {
  height: 32px;
  padding: 8px 0;
  --el-button-hover-link-text-color: var(--el-color-primary-light-3);
}
</style>
