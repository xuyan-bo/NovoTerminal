<template>
  <el-dialog
    v-model="visible"
    width="760px"
    top="5vh"
    :close-on-click-modal="false"
  >
    <template #header>
      <div class="dlg-head">
        <el-icon class="dlg-icon"><component :is="dialogIcon" /></el-icon>
        <span>{{ dialogTitle }}</span>
      </div>
    </template>

    <el-divider content-position="left" class="section-divider">{{ $t('asset.info') }}</el-divider>

    <el-form
      ref="form"
      :model="form"
      :rules="rules"
      :disabled="isView || saving"
      label-width="100px"
      style="margin-bottom:8px"
      @submit.prevent
    >
      <el-form-item :label="$t('asset.iconLabel')">
        <el-tooltip v-for="ic in icons" :key="ic.id" :content="$t(ic.nameKey)" placement="top">
          <div
            class="icon-cell"
            :class="{ on: form.icon === ic.id, disabled: isView }"
            @click="!isView && (form.icon = ic.id)"
          >
            <el-icon v-if="ic.glyph" class="glyph" aria-hidden="true"><component :is="ic.glyph" /></el-icon>
            <span v-else class="slot" :class="ic.id" v-html="iconSvg(ic.id)"></span>
          </div>
        </el-tooltip>
      </el-form-item>
      <el-form-item :label="$t('asset.aiAccess')" prop="aiAccess">
        <el-radio-group v-model="form.aiAccess">
          <el-radio value="allow">{{ $t('asset.aiAllow') }}</el-radio>
          <el-radio value="deny">{{ $t('asset.aiDeny') }}</el-radio>
        </el-radio-group>
      </el-form-item>
      <el-form-item :label="$t('asset.name')" prop="name">
        <el-input v-model="form.name" :placeholder="$t('asset.namePh')" maxlength="128" clearable />
      </el-form-item>
      <el-form-item :label="$t('asset.group')" prop="path">
        <el-cascader
          v-model="form.path"
          :options="folderOptions"
          :props="cascaderProps"
          :placeholder="$t('asset.groupPh')"
          :clearable="false"
          style="width:100%"
          @change="onFolderChange"
        />
      </el-form-item>
      <el-form-item :label="$t('asset.host')" prop="host">
        <el-input v-model="form.host" :placeholder="$t('asset.hostPh')" clearable />
      </el-form-item>
      <!-- 红星只按 label 渲染，所以挂在这段有 label 的行上；不用 el-form-item 的 required 属性——这一段没有 prop，Element 会把它当校验规则塞进去 -->
      <el-form-item :label="$t('asset.mainAuth')" class="auth-row" :class="{ 'is-required': form.auth.mode !== 'none' }">
        <el-radio-group v-model="form.auth.mode" class="auth-modes" @change="onMainModeChange">
          <el-radio value="inline">{{ $t('asset.mainInline') }}</el-radio>
          <el-radio value="credential">{{ $t('asset.mainCredential') }}</el-radio>
          <el-radio value="none">{{ $t('asset.mainNone') }}</el-radio>
        </el-radio-group>
      </el-form-item>
      <!-- 用户名与凭证各占一个 form-item：必填提示才会落在自己那一格下面，而不是整组的最末行 -->
      <el-form-item v-if="form.auth.mode === 'inline'" prop="auth.user">
        <el-input v-model="form.auth.user" :placeholder="$t('asset.userPh')" />
      </el-form-item>
      <el-form-item v-if="form.auth.mode === 'inline'" prop="auth.pass">
        <el-input
          v-model="form.auth.pass"
          :type="passVisible ? 'text' : 'password'"
          :placeholder="$t('asset.passPh')"
        >
          <template #append>
            <button
              type="button"
              class="pass-reveal-btn"
              :disabled="authChecking"
              :title="authChecking ? $t('auth.verifying') : (passVisible ? $t('auth.hidePass') : $t('auth.revealPass'))"
              @click="onTogglePassVisible"
            >
              <svg-icon v-if="authChecking" class="spin-icon" name="spinner" :size="14" />
              <svg-icon v-else-if="!passVisible" name="eye-open" :size="20" />
              <svg-icon v-else name="eye-closed" :size="20" />
            </button>
          </template>
        </el-input>
      </el-form-item>
      <el-form-item v-if="form.auth.mode === 'credential'" prop="auth.credentialId">
        <el-select v-model="form.auth.credentialId" :placeholder="$t('asset.credentialPh')">
          <el-option v-for="c in mainCredentialOptions" :key="c.id" :label="c.name" :value="c.id">
            <span class="opt-name">{{ c.name }}<span v-if="c.user"> · {{ c.user }}</span></span>
            <span class="pill" :class="c.kind === 'key' ? 'cred-kind-key' : 'cred-kind-pass'">
              {{ c.kind === 'key' ? $t('cred.kindKey') : $t('cred.kindPassword') }}
            </span>
          </el-option>
        </el-select>
      </el-form-item>
      <el-form-item :label="$t('asset.note')" prop="note">
        <el-input v-model="form.note" type="textarea" :rows="2" />
      </el-form-item>
      <el-divider content-position="left" class="section-divider">{{ $t('asset.methods') }}</el-divider>
      <el-form-item label="" label-width="0" prop="methods" class="methods-item">
        <MethodConfig
          :draft="draft"
          :main-mode="form.auth.mode"
          :testing="testing"
          :testing-id="testingId"
          :disabled="isView"
          @add="addMethod"
          @remove="removeMethod"
          @port-change="onPortChange"
          @advanced="openAdvanced"
          @auth="openAuth"
          @test="testMethod"
        />
      </el-form-item>
    </el-form>

    <template #footer>
      <el-button @click="visible = false">
        {{ isView ? $t('settings.close') : $t('settings.cancel') }}
      </el-button>
      <el-button type="primary" :loading="saving" @click="save" v-if="!isView">
        {{ $t('asset.save') }}
      </el-button>
    </template>
  </el-dialog>
</template>

<script>
import { isHost, emptyMainAuth } from '@/src/components/dialogs/assets/draft';
import { store } from '@/src/store';
import { ASSET_ICONS, AUTH_LIMITS, assetIcon } from '@/src/constants';
import { getProtocol } from '@/src/protocols';
import { cascaderOptions } from '@/src/lib/assetTree';
import { t } from '@/src/i18n';
import MethodConfig from '@/src/components/common/MethodConfig.vue';
import probeMethods from '@/src/components/dialogs/assets/probe';
import methodEditing from '@/src/components/dialogs/assets/methodsEditor';
import editorMethods from '@/src/components/dialogs/assets/editor';

export default {
  name: 'AssetDialog',
  components: { MethodConfig },
  data() {
    return {
      saving: false,
      testing: false,
      testingId: null,
      icons: ASSET_ICONS,
      form: {
        name: '',
        icon: 'linux',
        gid: '',
        path: [],
        host: '',
        note: '',
        aiAccess: 'allow',
        auth: emptyMainAuth(),
      },
      cascaderProps: {
        checkStrictly: true,
        emitPath: true,
        value: 'value',
        label: 'label',
        children: 'children',
      },
      /** 已添加的访问方式：{ [methodId]: { port, advanced?, auth? } }，键序即展示顺序 */
      draft: {},
      passVisible: false,
      authChecking: false,
      rules: {
        name: [
          {
            required: true,
            validator(rule, value, cb) {
              if (!String(value || '').trim()) cb(new Error(t('msg.nameRequired')));
              else cb();
            },
            trigger: 'blur',
          },
          {
            validator(rule, value, cb) {
              const n = String(value || '').trim().length;
              if (n && n > 128) cb(new Error(t('asset.len128')));
              else cb();
            },
            trigger: 'blur',
          },
        ],
        // 校验级联自身绑定的 path，避免依赖 change 与表单校验的先后顺序
        path: [
          {
            required: true,
            validator(rule, value, cb) {
              if (!Array.isArray(value) || !value.length) cb(new Error(t('msg.groupSelect')));
              else cb();
            },
            trigger: 'change',
          },
        ],
        aiAccess: [
          {
            required: true,
            validator(rule, value, cb) {
              if (value === 'allow' || value === 'deny') cb();
              else cb(new Error(t('asset.aiAccessRequired')));
            },
            trigger: 'change',
          },
        ],
        host: [
          {
            required: true,
            validator(rule, value, cb) {
              const v = String(value || '').trim();
              if (!v) cb(new Error(t('msg.hostRequired')));
              else if (!isHost(v)) cb(new Error(t('msg.hostInvalid')));
              else cb();
            },
            trigger: 'blur',
          },
        ],
        'auth.user': [
          {
            validator: (rule, value, cb) => {
              if (this.form.auth.mode === 'inline' && !String(value || '').trim()) cb(new Error(t('msg.userRequired')));
              else if (this.form.auth.mode === 'inline' && value.length > AUTH_LIMITS.user) {
                cb(new Error(t('msg.authTooLong', { n: AUTH_LIMITS.user })));
              } else cb();
            },
            trigger: 'blur',
          },
        ],
        'auth.pass': [
          {
            validator: (rule, value, cb) => {
              if (this.form.auth.mode === 'inline' && !String(value || '').trim()) cb(new Error(t('msg.passRequired')));
              else if (this.form.auth.mode === 'inline' && value.length > AUTH_LIMITS.pass) {
                cb(new Error(t('msg.authTooLong', { n: AUTH_LIMITS.pass })));
              } else cb();
            },
            trigger: 'blur',
          },
        ],
        'auth.credentialId': [
          {
            validator: (rule, value, cb) => {
              if (this.form.auth.mode === 'credential' && !value) cb(new Error(t('asset.credentialSelect')));
              else cb();
            },
            trigger: 'change',
          },
        ],
        methods: [
          {
            required: true,
            validator: (rule, value, cb) => {
              if (Object.keys(this.draft).length) cb();
              else cb(new Error(t('msg.methodsRequired')));
            },
            trigger: 'change',
          },
        ],
      },
    };
  },
  computed: {
    visible: {
      get() {
        return store.assetDialog.visible;
      },
      set(v) {
        store.assetDialog = {
          ...store.assetDialog,
          visible: v,
          ...(v ? {} : { viewId: null }),
        };
        if (!v && this.$refs.form) {
          this.$nextTick(() => this.$refs.form.clearValidate());
        }
      },
    },
    isEdit() {
      return !!store.assetDialog.editId;
    },
    isClone() {
      return !store.assetDialog.editId && !!store.assetDialog.cloneId;
    },
    isView() {
      return !!store.assetDialog.viewId;
    },
    dialogTitle() {
      if (this.isView) return this.$t('asset.dialogView');
      if (this.isEdit) return this.$t('asset.dialogEdit');
      return this.isClone ? this.$t('asset.dialogClone') : this.$t('asset.dialogNew');
    },
    dialogIcon() {
      if (this.isView) return 'View';
      if (this.isEdit) return 'Edit';
      return this.isClone ? 'DocumentCopy' : 'Plus';
    },
    groups() {
      return store.snapshot.groups || [];
    },
    folderOptions() {
      return cascaderOptions(this.groups);
    },
    credentials() {
      return store.snapshot.credentials || [];
    },
    /** 主凭证只能选当前已配方式吃得下的类型；已选中的那条始终留在列表里，否则下拉会显示成裸 id */
    mainCredentialOptions() {
      const ids = Object.keys(this.draft);
      if (!ids.length) return this.credentials;
      const kinds = new Set();
      ids.forEach((id) => {
        const protocol = getProtocol(id);
        (protocol && protocol.authKinds ? protocol.authKinds : []).forEach((kind) => kinds.add(kind));
      });
      return this.credentials.filter(
        (c) => kinds.has(c.kind) || c.id === this.form.auth.credentialId
      );
    },
    /** 主凭证的真实类型：引用凭证时取库里的 kind，手填口令恒为 password */
    mainKind() {
      if (this.form.auth.mode !== 'credential') {
        return this.form.auth.mode === 'inline' ? 'password' : '';
      }
      const hit = this.credentials.find((c) => c.id === this.form.auth.credentialId);
      return hit ? hit.kind : '';
    },
    methodAdvancedResult() {
      return store.methodAdvancedResult;
    },
    methodAuthResult() {
      return store.methodAuthResult;
    },
  },
  watch: {
    visible(v) {
      if (v) this.load();
      else {
        this.passVisible = false;
        this.authChecking = false;
        this.testing = false;
        this.testingId = null;
      }
    },
    methodAdvancedResult(r) {
      if (!r || !this.visible) return;
      const row = this.draft[r.methodId];
      if (row) {
        row.advanced = r.advanced;
        this.draft = { ...this.draft };
      }
    },
    methodAuthResult(r) {
      if (!r || !this.visible) return;
      const row = this.draft[r.methodId];
      if (row) {
        row.auth = r.auth;
        this.draft = { ...this.draft };
      }
    },
  },
  methods: {
    ...probeMethods,
    ...methodEditing,
    ...editorMethods,
    iconSvg(id) {
      return assetIcon(id);
    },
  },
};
</script>

<style scoped>
/* Element 把分隔线与标题底写成死浅色（#DCDFE6 / #FFF），深色主题下会是一块白底，全部换回主题变量 */
.section-divider {
  margin: 4px 0 16px;
  background-color: var(--border);
}
.section-divider :deep(.el-divider__text) {
  background: var(--bg-panel);
  color: var(--text);
  font-size: calc(13px * var(--fs-scale));
  font-weight: 600;
}
/* 图标格正方形、不带文字，名称走悬停 tooltip；tooltip 不额外包一层元素，格子仍是表单内容的直接子节点 */
.icon-cell {
  width: 38px;
  height: 38px;
  display: inline-grid;
  place-items: center;
  vertical-align: top;
  margin-right: 8px;
  border: 1px solid var(--border);
  border-radius: var(--r-ctl);
  background: var(--bg-panel);
  cursor: pointer;
  transition: border-color var(--dur-1) var(--ease), background var(--dur-1) var(--ease);
}
.icon-cell .slot {
  line-height: 0;
  display: grid;
  place-items: center;
}
.icon-cell .slot :deep(svg) {
  width: 20px;
  height: 20px;
  display: block;
}
.icon-cell .slot.win {
  color: var(--win);
}
.icon-cell .slot.mac {
  color: var(--mac);
}
.icon-cell .slot.linux {
  /* Tux 自带配色，不让 CSS 覆盖路径颜色 */
  color: inherit;
}
.icon-cell .glyph {
  font-size: calc(20px * var(--fs-scale));
  line-height: 20px;
  color: var(--text-2);
}
.icon-cell:hover:not(.disabled) {
  background: var(--bg-hover);
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
}
.icon-cell.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}
.icon-cell.on .nm {
  color: var(--text);
}
.icon-cell.disabled {
  cursor: default;
  opacity: 0.5;
}
/* radio-group 在 Element Plus 是 inline-flex，横排靠 flex-wrap；radio 自带 32px 行高 */
.auth-modes {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
}
/* 单选这行自己没有报错位，收紧到 6px；下面几格保留 Element Plus 默认 18px，那正是必填提示那一行的位置 */
.auth-row {
  margin-bottom: 6px;
}
.opt-name {
  margin-right: 8px;
}
.methods-item {
  width: 100%;
}
.methods-item :deep(.el-form-item__label) {
  display: none;
  width: 0;
  padding: 0;
  margin: 0;
}
.methods-item :deep(.el-form-item__content) {
  line-height: normal;
}
.methods-item :deep(.el-form-item__error) {
  position: static;
  margin-top: 6px;
  padding-top: 0;
}
.pass-reveal-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 40px;
  height: 100%;
  padding: 0 8px;
  border: none;
  background: transparent;
  color: var(--text-2);
  cursor: pointer;
}
.pass-reveal-btn:hover:not(:disabled) {
  color: var(--accent);
}
.pass-reveal-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>
