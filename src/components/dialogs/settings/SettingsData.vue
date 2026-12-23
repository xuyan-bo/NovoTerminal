<template>
  <el-form-item :label="$t('settings.dataPath')">
    <div class="path-row">
      <el-input :model-value="dataPath" readonly />
      <el-button :loading="browsingDataPath" :disabled="saving" @click="$emit('browse-data-path')">{{ $t('settings.browse') }}</el-button>
    </div>
  </el-form-item>
  <el-form-item>
    <template #label>
      {{ $t('settings.fileEditor') }}
      <el-tooltip :content="$t('settings.fileEditorTip')" placement="top">
        <el-icon><InfoFilled /></el-icon>
      </el-tooltip>
    </template>
    <div class="path-row">
      <el-input :model-value="fileEditor" readonly />
      <el-button :loading="pickingEditor" @click="browseEditor">{{ $t('settings.browse') }}</el-button>
    </div>
  </el-form-item>
  <el-form-item :label="$t('settings.backup')">
    <el-button icon="Download" @click="$emit('backup', 'export')">{{ $t('settings.exportCfg') }}</el-button>
    <el-button icon="Upload" @click="$emit('backup', 'import')">{{ $t('settings.importCfg') }}</el-button>
  </el-form-item>
</template>

<script>
import { api, unwrap, connectionErrorMessage } from '@/src/store';
import { t } from '@/src/i18n';

export default {
  name: 'SettingsData',
  props: {
    dataPath: { type: String, default: '' },
    fileEditor: { type: String, default: '' },
    browsingDataPath: Boolean,
    saving: Boolean,
  },
  emits: ['browse-data-path', 'update:file-editor', 'backup'],
  data() {
    return {
      pickingEditor: false,
    };
  },
  created() {
    this._editorPickId = 0;
  },
  beforeUnmount() {
    this.reset();
  },
  methods: {
    /** 浏览只收可执行程序，主进程选完即判；输入框只读，遗留或导入的坏值仍由点「编辑文件」那次如实报错。 */
    async browseEditor() {
      if (this.pickingEditor || this.saving || this.browsingDataPath) return;
      if (!api.browseFileEditor) {
        this.$message.warning(t('msg.needElectron'));
        return;
      }
      const request = ++this._editorPickId;
      const current = () => request === this._editorPickId;
      this.pickingEditor = true;
      try {
        const r = unwrap(await api.browseFileEditor());
        if (r && r.path && current()) this.$emit('update:file-editor', r.path);
      } catch (e) {
        if (current()) this.$message.error(connectionErrorMessage(e));
      } finally {
        if (current()) this.pickingEditor = false;
      }
    },
    reset() {
      this._editorPickId++;
      this.pickingEditor = false;
    },
  },
};
</script>

<style scoped>
.path-row {
  display: flex;
  gap: 8px;
  width: 100%;
  max-width: 560px;
}
.path-row .el-input {
  flex: 1;
}
</style>
