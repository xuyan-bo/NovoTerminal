<template>
  <el-dialog
    :model-value="modelValue"
    width="760px"
    top="6vh"
    class="ai-rules-dlg"
    append-to-body
    :close-on-click-modal="false"
    @update:model-value="onVisibleChange"
  >
    <template #header>
      <div class="dlg-head">
        <svg-icon name="ai" :size="16" class="dlg-icon" />
        <span>{{ $t('settings.ai.rules') }}</span>
      </div>
    </template>

    <div class="rules-toolbar">
      <el-input v-model="search" class="rules-search" clearable :placeholder="$t('settings.ai.rulesSearch')">
        <template #prefix><el-icon><Search /></el-icon></template>
      </el-input>
      <el-button
        :disabled="atLimit"
        :title="atLimit ? $t('settings.ai.rulesLimitReached', { n: maxRules }) : ''"
        @click="startAdd"
      >
        <el-icon><Plus /></el-icon>
        <span>{{ $t('settings.ai.rulesAdd') }}</span>
      </el-button>
    </div>

    <div class="rules-meta">
      <span>{{ $t('settings.ai.rulesMeta', { n: draft.length }) }}</span>
      <span>{{ $t('settings.ai.rulesLimit', { n: maxRules }) }}</span>
    </div>

    <div class="rule-cols">
      <span>{{ $t('settings.ai.ruleColEffect') }}</span>
      <span>{{ $t('settings.ai.ruleColAction') }}</span>
      <span>{{ $t('settings.ai.ruleColResource') }}</span>
      <span></span>
    </div>

    <div class="rule-list">
      <el-form
        v-if="editing"
        ref="editorForm"
        :model="editing"
        :rules="editorRules"
        class="rule-editor"
        label-position="top"
        @submit.prevent
      >
        <div class="editor-title">
          {{ editing.mode === 'add' ? $t('settings.ai.ruleAddTitle') : $t('settings.ai.ruleEditTitle') }}
        </div>
        <div class="editor-grid">
          <el-form-item :label="$t('settings.ai.ruleFieldAction')" prop="action">
            <el-select v-model="editing.action" class="rule-select" @change="onActionChange">
              <el-option v-for="a in actionOptions" :key="a" :label="ruleActionLabel(a)" :value="a" />
            </el-select>
          </el-form-item>
          <el-form-item :label="$t('settings.ai.ruleFieldEffect')" prop="effect">
            <el-radio-group v-model="editing.effect" class="editor-radio" @change="clearEditorValidation">
              <el-radio v-for="e in effectOptions" :key="e" :value="e">{{ ruleEffectLabel(e) }}</el-radio>
            </el-radio-group>
          </el-form-item>
          <el-form-item v-if="pathAction" :label="$t('settings.ai.ruleFieldAsset')" prop="assetId">
            <el-select v-model="editing.assetId" class="rule-select" @change="clearEditorValidation">
              <el-option :label="$t('settings.ai.ruleAssetAll')" value="" />
              <el-option v-for="a in assetOptions" :key="a.id" :label="a.name" :value="a.id" />
            </el-select>
          </el-form-item>
          <el-form-item
            :label="$t('settings.ai.ruleFieldResource')"
            prop="resource"
            :class="{ 'rule-field-wide': !pathAction }"
          >
            <el-input
              ref="resourceInput"
              v-model="editing.resource"
              class="mono"
              maxlength="300"
              :placeholder="resourcePlaceholder"
              @keyup.enter="saveEditor"
            />
          </el-form-item>
        </div>
        <div class="editor-foot">
          <div class="editor-hints">
            <div class="hint">{{ fieldHint }}</div>
            <div v-if="allowWarning" class="hint warn">{{ allowWarning }}</div>
          </div>
          <div class="editor-btns">
            <el-button @click="cancelEdit">{{ $t('settings.cancel') }}</el-button>
            <el-button type="primary" @click="saveEditor">
              {{ editing.mode === 'add' ? $t('settings.ai.ruleAddSubmit') : $t('settings.save') }}
            </el-button>
          </div>
        </div>
      </el-form>

      <div v-if="!draft.length && !editing" class="rule-empty">{{ $t('settings.ai.rulesEmpty') }}</div>
      <div v-else-if="!visibleRules.length && !editing" class="rule-empty">{{ $t('settings.ai.rulesNoMatch') }}</div>

      <div
        v-for="rule in visibleRules"
        :key="rule.id"
        class="rule-row"
        :class="{ 'is-editing': editing && editing.mode === 'edit' && editing.id === rule.id }"
      >
        <span class="rule-eff" :class="'is-' + rule.effect">{{ ruleEffectLabel(rule.effect) }}</span>
        <span class="rule-act">{{ ruleActionLabel(rule.action) }}</span>
        <span class="rule-res" :title="ruleTarget(rule)">
          <span v-if="rule.assetId" class="rule-asset">{{ assetLabel(rule.assetId) }} · </span>
          <span class="mono">{{ rule.resource }}</span>
        </span>
        <span class="rule-ops">
          <el-button link class="op-btn" :title="$t('settings.ai.ruleEdit')" @click="startEdit(rule)">
            <el-icon><EditPen /></el-icon>
          </el-button>
          <el-button link class="op-btn danger" :title="$t('settings.ai.ruleDelete')" @click="removeRule(rule.id)">
            <el-icon><Delete /></el-icon>
          </el-button>
        </span>
      </div>
    </div>

    <div class="builtin" :class="{ open: builtinOpen }">
      <button class="builtin-head" type="button" @click="builtinOpen = !builtinOpen">
        <el-icon class="chev"><ArrowRight /></el-icon>
        <span>{{ $t('settings.ai.rulesBuiltin', { n: builtinRules.length }) }}</span>
        <span class="builtin-note">{{ $t('settings.ai.rulesBuiltinNote') }}</span>
      </button>
      <div v-if="builtinOpen" class="builtin-list">
        <div v-for="(rule, i) in builtinRules" :key="i" class="rule-row is-builtin">
          <span class="rule-eff" :class="'is-' + rule.effect">{{ ruleEffectLabel(rule.effect) }}</span>
          <span class="rule-act">{{ ruleActionLabel(rule.action) }}</span>
          <span class="rule-res" :title="rule.resource"><span class="mono">{{ rule.resource }}</span></span>
          <span></span>
        </div>
      </div>
    </div>

    <template #footer>
      <div class="ft-btns">
        <el-button @click="close">{{ $t('settings.cancel') }}</el-button>
        <el-button type="primary" @click="apply">{{ $t('settings.ai.rulesApply') }}</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<script>
import { store } from '@/src/store';
import { t } from '@/src/i18n';
import {
  AI_DEFAULT_PERMISSION_RULES,
  AI_RULE_ACTIONS,
  AI_RULE_EFFECTS,
  AI_RULE_MAX,
} from '@/src/constants';

/** 与 electron/ai/tools/aiPermission.js 的 RESOURCE_MAX 一致，主进程保存时同样按此截断。 */
const RESOURCE_MAX = 300;

const cloneRules = (list) => (Array.isArray(list) ? list : []).map((rule) => ({ ...rule }));

export default {
  name: 'AiRulesDialog',
  props: {
    modelValue: { type: Boolean, default: false },
    rules: { type: Array, default: () => [] },
  },
  emits: ['update:modelValue', 'apply'],
  data() {
    return {
      draft: [],
      search: '',
      editing: null,
      builtinOpen: false,
    };
  },
  computed: {
    maxRules() {
      return AI_RULE_MAX;
    },
    builtinRules() {
      return AI_DEFAULT_PERMISSION_RULES;
    },
    atLimit() {
      return this.draft.length >= AI_RULE_MAX;
    },
    pathAction() {
      return !!this.editing && this.isPathAction(this.editing.action);
    },
    assets() {
      const out = [];
      for (const group of store.snapshot.groups || []) {
        for (const node of group.nodes || []) {
          out.push({ id: node.id, name: node.name || node.host || node.id });
        }
      }
      return out;
    },
    assetOptions() {
      const cur = this.editing ? this.editing.assetId : '';
      if (cur && !this.assets.some((a) => a.id === cur)) return [...this.assets, { id: cur, name: cur }];
      return this.assets;
    },
    actionOptions() {
      const cur = this.editing ? this.editing.action : '';
      return cur && !AI_RULE_ACTIONS.includes(cur) ? [...AI_RULE_ACTIONS, cur] : AI_RULE_ACTIONS;
    },
    effectOptions() {
      const cur = this.editing ? this.editing.effect : '';
      return cur && !AI_RULE_EFFECTS.includes(cur) ? [...AI_RULE_EFFECTS, cur] : AI_RULE_EFFECTS;
    },
    visibleRules() {
      const kw = this.search.trim().toLowerCase();
      const list = this.draft.slice().reverse();
      if (!kw) return list;
      return list.filter((rule) => [
        rule.resource,
        this.ruleActionLabel(rule.action),
        this.ruleEffectLabel(rule.effect),
        rule.assetId ? this.assetLabel(rule.assetId) : '',
      ].join(' ').toLowerCase().includes(kw));
    },
    resourcePlaceholder() {
      if (!this.editing) return '';
      const action = this.editing.action;
      if (action === 'shell') return t('settings.ai.rulePhShell');
      if (this.isPathAction(action)) return t(this.editing.assetId ? 'settings.ai.rulePhPathAsset' : 'settings.ai.rulePhPath');
      if (action === 'webfetch') return t('settings.ai.rulePhWebfetch');
      if (action === 'websearch') return t('settings.ai.rulePhWebsearch');
      if (action === 'transfer') return t('settings.ai.rulePhTransfer');
      return t('settings.ai.rulePhAny');
    },
    fieldHint() {
      if (!this.editing) return '';
      const action = this.editing.action;
      if (action === 'shell') return t('settings.ai.ruleHintShell');
      if (this.isPathAction(action)) return t(this.editing.assetId ? 'settings.ai.ruleHintPathAsset' : 'settings.ai.ruleHintPath');
      if (action === 'webfetch') return t('settings.ai.ruleHintWebfetch');
      if (action === 'websearch') return t('settings.ai.ruleHintWebsearch');
      if (action === 'transfer') return t('settings.ai.ruleHintTransfer');
      return t('settings.ai.ruleHintAny');
    },
    allowWarning() {
      if (!this.editing || this.editing.effect !== 'allow') return '';
      if (this.editing.action === '*') return t('settings.ai.ruleWarnAll');
      const resource = String(this.editing.resource || '').trim();
      if (resource.startsWith('*')) return t('settings.ai.ruleWarnBroad');
      return '';
    },
    editorRules() {
      const checkResource = (rule, value, cb) => {
        const text = String(value || '').trim();
        if (!text) return cb(new Error(t('settings.ai.ruleRequired')));
        if (text.length > RESOURCE_MAX) return cb(new Error(t('settings.ai.ruleTooLong', { n: RESOURCE_MAX })));
        return cb();
      };
      const checkDuplicate = (rule, value, cb) => {
        if (!this.editing) return cb();
        const text = String(value || '').trim();
        const assetId = this.isPathAction(this.editing.action) ? (this.editing.assetId || '') : '';
        const dup = this.draft.some((item) => item.id !== this.editing.id
          && item.action === this.editing.action
          && item.resource === text
          && (item.assetId || '') === assetId);
        if (dup) return cb(new Error(t('settings.ai.ruleExists')));
        return cb();
      };
      // 引擎把未绑定资产的绝对路径放行视为旧版遗留并跳过，手动建这类规则必须拦下来
      const checkPathAsset = (rule, value, cb) => {
        if (!this.editing) return cb();
        const action = this.editing.action;
        if (!this.isPathAction(action) || this.editing.effect !== 'allow' || this.editing.assetId) return cb();
        const text = String(value || '').trim();
        if (text.startsWith('/') && !/[*?]/.test(text)) return cb(new Error(t('settings.ai.rulePathNeedsAsset')));
        return cb();
      };
      return {
        resource: [
          { validator: checkResource, trigger: 'blur' },
          { validator: checkDuplicate, trigger: 'blur' },
          { validator: checkPathAsset, trigger: 'blur' },
        ],
      };
    },
  },
  watch: {
    modelValue: {
      immediate: true,
      handler(v) {
        if (v) this.prepare();
        else {
          this.editing = null;
          this._applyToken = null;
        }
      },
    },
  },
  created() {
    this._applyToken = null;
    this._disposed = false;
  },
  beforeUnmount() {
    this._disposed = true;
    this.editing = null;
    this._applyToken = null;
  },
  methods: {
    prepare() {
      this._applyToken = null;
      this.draft = cloneRules(this.rules);
      this.search = '';
      this.editing = null;
      this.builtinOpen = false;
    },
    onVisibleChange(v) {
      if (v) this.$emit('update:modelValue', true);
      else this.close();
    },
    close() {
      this.editing = null;
      this._applyToken = null;
      this.$emit('update:modelValue', false);
    },
    apply() {
      if (this._disposed || !this.modelValue || this._applyToken) return;
      if (this.editing) {
        const token = {};
        this._applyToken = token;
        return this.saveEditor().then((ok) => {
          if (ok && this.modelValue && !this._disposed && this._applyToken === token) {
            this.$emit('apply', cloneRules(this.draft));
            this.close();
          }
        }).finally(() => {
          if (this._applyToken === token) this._applyToken = null;
        });
      }
      this.$emit('apply', cloneRules(this.draft));
      this.close();
    },
    isPathAction(action) {
      return action === 'read' || action === 'edit';
    },
    ruleActionLabel(action) {
      const key = 'settings.ai.ruleAct.' + (action === '*' ? 'all' : action);
      const text = t(key);
      return text === key ? action : text;
    },
    ruleEffectLabel(effect) {
      const key = 'settings.ai.ruleEffect.' + effect;
      const text = t(key);
      return text === key ? effect : text;
    },
    assetLabel(id) {
      const hit = this.assets.find((a) => a.id === id);
      return hit ? hit.name : id;
    },
    ruleTarget(rule) {
      return (rule.assetId ? this.assetLabel(rule.assetId) + ' · ' : '') + rule.resource;
    },
    startAdd() {
      if (this.atLimit) return;
      this.editing = { mode: 'add', id: null, action: 'shell', assetId: '', resource: '', effect: 'ask' };
      this.focusEditor();
    },
    startEdit(rule) {
      this.editing = {
        mode: 'edit',
        id: rule.id,
        action: rule.action,
        assetId: rule.assetId || '',
        resource: rule.resource,
        effect: rule.effect,
      };
      this.focusEditor(String(rule.resource || '').length);
    },
    focusEditor(caret) {
      this.$nextTick(() => {
        if (this.$refs.editorForm && this.$refs.editorForm.$el) {
          this.$refs.editorForm.$el.scrollIntoView({ block: 'nearest' });
        }
        const input = this.$refs.resourceInput;
        if (input && input.focus) {
          input.focus();
          if (typeof caret === 'number' && input.setSelectionRange) input.setSelectionRange(caret, caret);
        }
        if (this.$refs.editorForm) this.$refs.editorForm.clearValidate();
      });
    },
    cancelEdit() {
      this.editing = null;
    },
    clearEditorValidation() {
      this.$nextTick(() => {
        if (this.$refs.editorForm) this.$refs.editorForm.clearValidate();
      });
    },
    onActionChange() {
      if (!this.editing) return;
      if (!this.isPathAction(this.editing.action)) this.editing.assetId = '';
      this.clearEditorValidation();
    },
    removeRule(id) {
      this.draft = this.draft.filter((rule) => rule.id !== id);
      if (this.editing && this.editing.mode === 'edit' && this.editing.id === id) this.editing = null;
    },
    saveEditor() {
      const form = this.$refs.editorForm;
      const editing = this.editing;
      if (!form || !editing) return Promise.resolve(false);
      const values = { ...editing };
      return new Promise((resolve) => {
        form.validate((valid) => {
          if (!valid || this._disposed || !this.modelValue || this.editing !== editing
            || Object.keys(values).some((key) => editing[key] !== values[key])) return resolve(false);
          const resource = String(editing.resource || '').trim();
          const base = { action: editing.action, resource, effect: editing.effect };
          if (this.isPathAction(editing.action) && editing.assetId) base.assetId = editing.assetId;
          if (editing.mode === 'add') {
            this.draft = [...this.draft, { id: 'pr-' + crypto.randomUUID(), ...base }];
            this.search = '';
          } else {
            const idx = this.draft.findIndex((rule) => rule.id === editing.id);
            if (idx >= 0) {
              const next = this.draft.slice();
              const merged = { ...next[idx], action: base.action, resource: base.resource, effect: base.effect };
              if (base.assetId) merged.assetId = base.assetId;
              else delete merged.assetId;
              next[idx] = merged;
              this.draft = next;
            }
          }
          this.editing = null;
          return resolve(true);
        });
      });
    },
  },
};
</script>

<style scoped>
.mono { font-family: var(--font-mono); }
.rules-toolbar { flex: none; display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
.rules-search { flex: 1; min-width: 0; }
.rules-meta { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 12px; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); margin-bottom: 5px; }
.rule-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding-right: 2px; }
.rule-cols,
.rule-row {
  display: grid;
  grid-template-columns: calc(52px * var(--fs-scale)) calc(66px * var(--fs-scale)) minmax(0, 1fr) calc(48px * var(--fs-scale));
  align-items: center;
  gap: 8px;
  font-size: calc(12px * var(--fs-scale));
}
.rule-cols {
  flex: none;
  padding: 0 4px 5px;
  border-bottom: 1px solid var(--border);
  font-size: calc(11px * var(--fs-scale));
  letter-spacing: 0.4px;
  color: var(--text-3);
}
.rule-row { padding: 3px 4px; border-radius: var(--r-ctl); transition: background var(--dur-1) var(--ease); }
.rule-row:hover { background: var(--bg-hover); }
.rule-row.is-editing,
.rule-row.is-editing:hover { background: var(--accent-soft); }
.rule-row.is-builtin { padding: 2px 4px; }
.rule-row.is-builtin:hover { background: transparent; }
.rule-row.is-builtin .rule-act { color: var(--text-3); }
.rule-row.is-builtin .rule-res { color: var(--text-2); }
.rule-eff {
  display: inline-block;
  justify-self: start;
  font-size: calc(11px * var(--fs-scale));
  line-height: 18px;
  padding: 0 7px;
  border-radius: var(--r-pill);
  white-space: nowrap;
  border: 1px solid transparent;
  color: var(--text-2);
}
.rule-eff.is-allow { color: var(--accent); background: var(--accent-soft); }
.rule-eff.is-ask { color: var(--text-2); background: var(--bg-hover); border-color: color-mix(in srgb, var(--border) 70%, transparent); }
.rule-eff.is-deny { color: var(--danger); background: color-mix(in srgb, var(--danger) 13%, transparent); }
.rule-act { color: var(--text-2); white-space: nowrap; }
.rule-res { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }
.rule-asset { color: var(--text-2); }
.rule-ops { display: flex; justify-content: flex-end; align-items: center; }
.rule-ops .op-btn { width: 20px; height: 20px; margin: 0; padding: 0; font-size: calc(15px * var(--fs-scale)); color: var(--text-3); }
.rule-ops .op-btn + .op-btn { margin-left: 8px; }
.rule-ops .op-btn :deep(.el-icon) { font-size: calc(15px * var(--fs-scale)); }
.rule-ops .op-btn:hover { color: var(--accent); }
.rule-ops .op-btn.danger:hover { color: var(--danger); }
.rule-empty { font-size: calc(12px * var(--fs-scale)); line-height: 20px; color: var(--text-3); padding: 14px 4px; text-align: center; }
.rule-editor {
  background: var(--bg-elevated);
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-panel);
  box-shadow: var(--shadow-1);
  padding: 10px 12px;
  margin-bottom: 10px;
}
.editor-title { font-size: calc(12px * var(--fs-scale)); font-weight: 600; color: var(--text); margin-bottom: 8px; }
.editor-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 12px; }
.editor-grid :deep(.el-form-item) { margin-bottom: 0; min-width: 0; }
.editor-grid :deep(.el-form-item__label) { height: auto; line-height: 1.4; padding: 0 0 3px; margin-bottom: 0; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); }
.editor-grid :deep(.el-form-item__content) { line-height: 32px; min-height: 32px; flex-wrap: wrap; }
.editor-grid :deep(.el-form-item__error) { position: static; flex-basis: 100%; padding-top: 2px; font-size: calc(11px * var(--fs-scale)); line-height: 1.5; }
.rule-field-wide { grid-column: 1 / -1; }
.rule-select { width: 100%; }
.editor-radio { display: inline-flex; flex-direction: row; align-items: center; gap: 18px; height: 32px; flex-wrap: nowrap; }
.editor-radio :deep(.el-radio) { margin-right: 0; }
.editor-foot { display: flex; align-items: flex-end; gap: 12px; margin-top: 8px; }
.editor-hints { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.hint { font-size: calc(11px * var(--fs-scale)); color: var(--text-3); line-height: 1.55; }
.hint.warn { color: var(--warning); }
.editor-btns { flex: none; display: flex; align-items: center; }
.builtin { flex: none; margin-top: 8px; padding-top: 8px; border-top: 1px solid color-mix(in srgb, var(--border) 70%, transparent); }
.builtin-head {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 4px 0;
  border: none;
  background: transparent;
  color: var(--text-3);
  font-family: inherit;
  font-size: calc(12px * var(--fs-scale));
  cursor: pointer;
  text-align: left;
}
.builtin-head:hover { color: var(--text-2); }
.builtin-head .chev { transition: transform var(--dur-1) var(--ease); }
.builtin.open .builtin-head .chev { transform: rotate(90deg); }
.builtin-note { margin-left: auto; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); }
.builtin-list { padding-top: 2px; }
.ft-btns { flex: none; display: flex; align-items: center; }
</style>

<style>
/* append-to-body 后弹窗骨架不在 scoped 作用域内：这里固定高度，规则列表在正文内部滚动 */
.ai-rules-dlg { height: min(80vh, 740px); }
.ai-rules-dlg .el-dialog__body {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
</style>
