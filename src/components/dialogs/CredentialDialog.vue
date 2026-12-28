<template>
  <el-dialog
    v-model="modalVisible"
    width="min(980px, 94vw)"
    :close-on-click-modal="false"
  >
    <template #header>
      <div class="dlg-head">
        <el-icon class="dlg-icon"><Key /></el-icon>
        <span>{{ $t('cred.title') }}</span>
      </div>
    </template>

    <div class="cred-toolbar">
      <el-input
        v-model="keyword"
        class="cred-search"
        :placeholder="$t('cred.searchPh')"
        clearable
        prefix-icon="Search"
      />
      <el-button type="primary" plain class="cred-add" icon="Plus" @click="openCreate">
        {{ $t('cred.new') }}
      </el-button>
    </div>

    <!-- 落点按光标与卡片几何计算，监听挂在整个可视区上：卡片下方的空白也算末尾 -->
    <div v-loading="revealing" :aria-busy="revealing" class="cred-body" @dragover="onDragOver" @drop="onDrop">
      <el-scrollbar class="cred-scroll">
        <div ref="grid" class="cred-grid" @click="confirmId = null">
          <div
            v-for="(row, index) in rows"
            :key="row.id"
            class="cred-card"
            :class="{
              'is-dragging': dragId === row.id,
              'drop-before': dropAt === index,
              'drop-after': dropAt === index + 1 && index === rows.length - 1,
            }"
          >
            <el-tooltip :content="$t('cred.drag')" placement="top" :disabled="!!keyword">
              <span
                class="card-grip"
                :class="{ 'is-off': !!keyword }"
                :draggable="!keyword"
                @dragstart="onDragStart(row, $event)"
                @dragend="onDragEnd"
              >
                <el-icon><Rank /></el-icon>
              </span>
            </el-tooltip>
            <span class="kind-ico" :class="{ 'is-key': row.kind === 'key' }">
              <el-icon><Key /></el-icon>
            </span>

            <div class="card-main">
              <div class="card-line">
                <span class="card-title" :title="row.name" @click="openRow(row, 'view')">
                  {{ row.name }}
                </span>
                <span class="pill" :class="row.kind === 'key' ? 'cred-kind-key' : 'cred-kind-pass'">
                  {{ row.kind === 'key' ? $t('cred.kindKey') : $t('cred.kindPassword') }}
                </span>
              </div>
              <div class="card-sub">
                <span class="card-user">
                  <el-icon><User /></el-icon>
                  <span>{{ row.user || '—' }}</span>
                </span>
                <span class="card-note">{{ row.note || '—' }}</span>
              </div>
            </div>

            <span class="card-time">
              <el-icon><Clock /></el-icon>
              <span>{{ fmtTime(row.updatedAt) }}</span>
            </span>

            <div class="card-acts">
              <el-tooltip :content="$t('cred.view')" placement="top">
                <el-button class="ibtn" icon="View" :aria-label="$t('cred.view')" @click="openRow(row, 'view')" />
              </el-tooltip>
              <el-tooltip :content="$t('cred.edit')" placement="top">
                <el-button class="ibtn is-edit" icon="EditPen" :aria-label="$t('cred.edit')" @click="openRow(row, 'edit')" />
              </el-tooltip>
              <el-tooltip :content="$t('cred.del')" placement="top">
                <el-button class="ibtn is-del" icon="Delete" :aria-label="$t('cred.del')" @click.stop="confirmId = row.id" />
              </el-tooltip>
            </div>

            <!-- 删除确认：叠在卡片下方（最后一条改到上方），行内展开不弹浮层，避免滚动容器裁切 -->
            <div
              v-if="confirmId === row.id"
              class="card-confirm"
              :class="{ 'is-up': index === rows.length - 1 }"
              @click.stop
            >
              <span class="confirm-text">{{ $t('msg.confirmDeleteCredential', { name: row.name }) }}</span>
              <div class="confirm-acts">
                <el-button size="small" @click="confirmId = null">{{ $t('settings.cancel') }}</el-button>
                <el-button size="small" type="danger" @click="confirmRemove(row)">
                  {{ $t('msg.confirm') }}
                </el-button>
              </div>
            </div>
          </div>
        </div>

        <div v-if="!rows.length" class="cred-empty">
          <el-icon><Search /></el-icon>
          <span>{{ keyword ? $t('cred.emptySearch') : $t('cred.empty') }}</span>
        </div>
      </el-scrollbar>
    </div>

    <el-dialog
      :title="formTitle"
      v-model="formOpen"
      width="min(560px, 92vw)"
      append-to-body
      :close-on-click-modal="false"
    >
      <el-form
        ref="form"
        :model="form"
        :rules="rules"
        label-width="100px"
        @submit.prevent
      >
        <el-form-item :label="$t('cred.name')" prop="name">
          <el-input
            v-model="form.name"
            :placeholder="$t('cred.namePh')"
            maxlength="128"
            clearable
            :disabled="readonly"
          />
        </el-form-item>
        <el-form-item :label="$t('cred.kind')" prop="kind">
          <el-select
            v-model="form.kind"
            style="width: 200px"
            :disabled="readonly"
            @change="clearSecretErrors"
          >
            <el-option :label="$t('cred.kindPassword')" value="password" />
            <el-option :label="$t('cred.kindKey')" value="key" />
          </el-select>
        </el-form-item>
        <el-form-item :label="$t('cred.user')" prop="user">
          <el-input
            v-model="form.user"
            :placeholder="$t('cred.userPh')"
            maxlength="256"
            clearable
            :disabled="readonly"
          />
        </el-form-item>
        <el-form-item v-if="form.kind === 'password'" :label="$t('cred.pass')" prop="pass">
          <!-- 秘密字段不写 maxlength：被浏览器静默剪短的内容只会在连接时报解析失败，长度上限由主进程报错 -->
          <!-- 眼睛自绘：Element 的 show-password 在 readonly 下不渲染，查看模式既要锁输入又要能切明文 -->
          <el-input
            v-model="form.pass"
            :type="passVisible ? 'text' : 'password'"
            :placeholder="$t('cred.passPh')"
            :readonly="readonly"
            autocomplete="off"
          >
            <template #append>
              <button
                type="button"
                class="pass-reveal-btn"
                :title="passVisible ? $t('auth.hidePass') : $t('auth.revealPass')"
                @click="passVisible = !passVisible"
              >
                <svg-icon v-if="!passVisible" name="eye-open" :size="20" />
                <svg-icon v-else name="eye-closed" :size="20" />
              </button>
            </template>
          </el-input>
        </el-form-item>
        <template v-else>
          <el-form-item :label="$t('cred.privateKey')" prop="privateKey">
            <el-button
              class="cred-pick"
              icon="FolderOpened"
              :disabled="readonly"
              @click="pickKeyFile"
            >
              {{ $t('cred.pickKey') }}
            </el-button>
            <el-input
              v-model="form.privateKey"
              type="textarea"
              :rows="6"
              :placeholder="$t('cred.privateKeyPh')"
              :disabled="readonly"
            />
          </el-form-item>
          <el-form-item :label="$t('cred.passphrase')" prop="passphrase">
            <el-input
              v-model="form.passphrase"
              :type="passphraseVisible ? 'text' : 'password'"
              :placeholder="$t('cred.passphrasePh')"
              :readonly="readonly"
              autocomplete="off"
            >
              <template #append>
                <button
                  type="button"
                  class="pass-reveal-btn"
                  :title="passphraseVisible ? $t('auth.hidePass') : $t('auth.revealPass')"
                  @click="passphraseVisible = !passphraseVisible"
                >
                  <svg-icon v-if="!passphraseVisible" name="eye-open" :size="20" />
                  <svg-icon v-else name="eye-closed" :size="20" />
                </button>
              </template>
            </el-input>
          </el-form-item>
        </template>
        <el-form-item :label="$t('cred.note')" prop="note">
          <el-input
            v-model="form.note"
            type="textarea"
            :rows="2"
            maxlength="512"
            :disabled="readonly"
          />
        </el-form-item>
      </el-form>

      <template #footer>
        <el-button @click="formOpen = false">
          {{ readonly ? $t('settings.close') : $t('settings.cancel') }}
        </el-button>
        <el-button
          v-if="!readonly"
          type="primary"
          :loading="saving"
          :disabled="revealing"
          @click="save"
        >
          {{ $t('cred.save') }}
        </el-button>
      </template>
    </el-dialog>
  </el-dialog>
</template>

<script>
import { store } from '@/src/store';
import { t } from '@/src/i18n';
import reorderMethods from '@/src/components/dialogs/credentials/reorder';
import editorMethods, { blankForm } from '@/src/components/dialogs/credentials/editor';
import actionsMethods from '@/src/components/dialogs/credentials/actions';

const TWO = (n) => String(n).padStart(2, '0');

export default {
  name: 'CredentialDialog',
  data() {
    return {
      keyword: '',
      formOpen: false,
      formMode: 'edit',
      editId: null,
      revealing: false,
      saving: false,
      passVisible: false,
      passphraseVisible: false,
      dragId: null,
      dropAt: -1,
      confirmId: null,
      form: blankForm(),
      rules: {
        name: [
          {
            required: true,
            validator: (rule, value, cb) =>
              cb(String(value || '').trim() ? undefined : new Error(t('cred.nameRequired'))),
            trigger: 'change',
          },
        ],
        user: [
          {
            required: true,
            validator: (rule, value, cb) =>
              cb(String(value || '').trim() ? undefined : new Error(t('cred.userRequired'))),
            trigger: 'change',
          },
        ],
        pass: [
          {
            required: true,
            validator: (rule, value, cb) =>
              cb(this.form.kind !== 'password' || value ? undefined : new Error(t('cred.passRequired'))),
            trigger: 'change',
          },
        ],
        privateKey: [
          {
            required: true,
            validator: (rule, value, cb) =>
              cb(
                this.form.kind !== 'key' || value.trim() ? undefined : new Error(t('cred.keyRequired'))
              ),
            trigger: 'change',
          },
        ],
      },
    };
  },
  computed: {
    modalVisible: {
      get() {
        return store.credentialDialog;
      },
      set(v) {
        store.credentialDialog = v;
      },
    },
    readonly() {
      return this.formMode === 'view';
    },
    rows() {
      const list = store.snapshot.credentials || [];
      const q = this.keyword.trim().toLowerCase();
      if (!q) return list;
      return list.filter(
        (c) =>
          (c.name || '').toLowerCase().includes(q) || (c.user || '').toLowerCase().includes(q)
      );
    },
    formTitle() {
      if (this.readonly) return t('cred.viewTitle');
      return this.editId ? t('cred.editTitle') : t('cred.createTitle');
    },
  },
  watch: {
    modalVisible(v) {
      if (v) return;
      this.formOpen = false;
      this.resetForm();
      this.keyword = '';
      // keyword 本来就是空时上面的赋值不触发 watcher，删除确认会残留到下次打开
      this.confirmId = null;
      this.dragId = null;
      this.dropAt = -1;
    },
    keyword() {
      // 搜索会打乱列表顺序，拖动与删除确认同时失效
      this.confirmId = null;
      this.dragId = null;
      this.dropAt = -1;
    },
    formOpen(v) {
      if (!v) this.resetForm();
    },
  },
  created() {
    this._revealSeq = 0;
    this._keyPickSeq = 0;
    this._dragRow = null;
  },
  methods: {
    ...reorderMethods,
    ...editorMethods,
    ...actionsMethods,
    fmtTime(ms) {
      if (!ms) return '—';
      const d = new Date(ms);
      return `${d.getFullYear()}-${TWO(d.getMonth() + 1)}-${TWO(d.getDate())} ${TWO(d.getHours())}:${TWO(d.getMinutes())}`;
    },
  },
};
</script>

<style scoped src="@/src/components/dialogs/credentials/dialog.css"></style>
