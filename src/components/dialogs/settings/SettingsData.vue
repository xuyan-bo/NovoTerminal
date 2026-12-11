<template>
  <el-form-item :label="$t('settings.dataPath')">
    <div class="path-row">
      <el-input :model-value="dataPath" readonly />
      <el-button :loading="browsing" @click="browse">{{ $t('settings.browse') }}</el-button>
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
import { api, unwrap, refresh, connectionErrorMessage } from '../../../store';
import { t } from '../../../i18n';

export default {
  name: 'SettingsData',
  props: {
    dataPath: { type: String, default: '' },
    fileEditor: { type: String, default: '' },
  },
  emits: ['update:data-path', 'update:file-editor', 'backup'],
  data() {
    return {
      browsing: false,
      pickingEditor: false,
    };
  },
  methods: {
    async browse() {
      if (!api.browseDataPath) {
        this.$message.warning(t('msg.needElectron'));
        return;
      }
      this.browsing = true;
      try {
        const s = unwrap(await api.browseDataPath());
        if (s && s.dataPath) this.$emit('update:data-path', s.dataPath);
        await refresh();
      } catch (e) {
        this.$message.error(connectionErrorMessage(e));
      } finally {
        this.browsing = false;
      }
    },
    /** 浏览只收可执行程序，主进程选完即判；输入框只读，遗留或导入的坏值仍由点「编辑文件」那次如实报错。 */
    async browseEditor() {
      if (!api.browseFileEditor) {
        this.$message.warning(t('msg.needElectron'));
        return;
      }
      this.pickingEditor = true;
      try {
        const r = unwrap(await api.browseFileEditor());
        if (r && r.path) this.$emit('update:file-editor', r.path);
      } catch (e) {
        this.$message.error(connectionErrorMessage(e));
      } finally {
        this.pickingEditor = false;
      }
    },
    reset() {
      this.browsing = false;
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
