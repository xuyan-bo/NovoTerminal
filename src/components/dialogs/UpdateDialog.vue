<template>
  <el-dialog
    v-model="visible"
    width="520px"
    append-to-body
    :close-on-click-modal="false"
    @close="onClose"
  >
    <template #header>
      <div class="dlg-head">
        <el-icon class="dlg-icon"><Refresh /></el-icon>
        <span>{{ $t('update.title') }}</span>
      </div>
    </template>

    <div class="update-line">
      <span class="update-badge">{{ $t('update.newVersion', { version: info.latest }) }}</span>
      <span class="update-current">{{ $t('update.currentVersion', { version: info.current }) }}</span>
    </div>
    <template v-if="info.notes">
      <div class="update-notes-title">{{ $t('update.notes') }}</div>
      <div class="update-notes">{{ info.notes }}</div>
    </template>

    <!-- 下载进度只对 in-app 下载的两个形态有意义；manual 形态没有进度可画 -->
    <div v-if="downloadable && job.state !== 'idle'" class="update-progress">
      <!-- 百分比统一由下方文案给出，进度条本身不画文字，否则右侧留白会把轨道挤短 -->
      <el-progress
        :percentage="Math.round(job.percent)"
        :status="progressStatus"
        :stroke-width="8"
        :show-text="false"
      />
      <div class="update-progress-text">{{ progressText }}</div>
    </div>

    <div class="update-footer">
      <el-checkbox v-if="!busy" v-model="ignoreChecked">{{ $t('update.ignoreVersion') }}</el-checkbox>
      <span v-else />
      <div class="update-footer-actions">
        <el-button :disabled="busy" @click="visible = false">{{ $t('msg.cancel') }}</el-button>
        <!-- 发布页给两个源：Gitee 国内直达，GitHub 是主仓库 -->
        <el-dropdown
          v-if="mode === 'manual'"
          split-button
          type="primary"
          @click="goRelease(githubReleases)"
          @command="goRelease"
        >
          {{ $t('settings.aboutReleases') }}
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item :command="githubReleases">
                <span class="menu-src"><img class="brand brand-github" :src="'icons/github.svg'" alt="" />GitHub</span>
              </el-dropdown-item>
              <el-dropdown-item :command="giteeReleases" :disabled="!giteeReleases">
                <span class="menu-src"><img class="brand" :src="'icons/gitee.svg'" alt="" />Gitee</span>
              </el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <el-button v-else-if="job.state === 'downloaded'" type="primary" @click="install">
          {{ $t('update.installNow') }}
        </el-button>
        <el-button
          v-else-if="job.state === 'dmg-ready'"
          type="primary"
          @click="visible = false"
        >
          {{ $t('update.done') }}
        </el-button>
        <el-button v-else type="primary" :loading="busy" @click="download">
          {{ job.state === 'error' ? $t('update.retry') : mode === 'dmg' ? $t('update.downloadDmg') : $t('update.download') }}
        </el-button>
      </div>
    </div>
  </el-dialog>
</template>

<script>
import { store, api, connectionErrorMessage, ignoreUpdateVersion, downloadUpdate, installUpdate } from '@/src/store';

export default {
  name: 'UpdateDialog',
  data() {
    return {
      ignoreChecked: false,
      errorText: '',
      githubReleases: import.meta.env.VITE_HOMEPAGE + '/releases',
      giteeReleases: import.meta.env.VITE_GITEE ? import.meta.env.VITE_GITEE + '/releases' : '',
    };
  },
  computed: {
    visible: {
      get() {
        return store.updateDialog;
      },
      set(v) {
        store.updateDialog = v;
      },
    },
    info() {
      return store.update || { latest: '', current: '', notes: '' };
    },
    /** auto：整包下载后自行重启安装；dmg：下安装器交给用户；manual：只能去发布页 */
    mode() {
      return (store.update && store.update.mode) || 'manual';
    },
    downloadable() {
      return this.mode === 'auto' || this.mode === 'dmg';
    },
    job() {
      return store.updateJob || { state: 'idle', percent: 0, transferred: 0, total: 0, version: '', file: '', message: '' };
    },
    busy() {
      return this.job.state === 'downloading' || this.job.state === 'starting';
    },
    progressStatus() {
      if (this.job.state === 'error') return 'exception';
      if (this.job.state === 'downloaded' || this.job.state === 'dmg-ready') return 'success';
      return '';
    },
    progressText() {
      if (this.job.state === 'error') {
        return this.$t('update.failed', { message: this.job.message || this.errorText });
      }
      if (this.job.state === 'dmg-ready') return this.$t('update.dmgReady');
      if (this.job.state === 'downloaded') return this.$t('update.readyInstall');
      if (!this.job.percent) {
        // Gitee 的下载响应可能没有 Content-Length，百分比算不出来时退回已下载体积
        if (this.job.transferred) {
          const mb = (this.job.transferred / 1048576).toFixed(1) + ' MB';
          return this.$t('update.downloadedSize', { size: mb });
        }
        return this.$t('update.preparing');
      }
      return this.$t('update.downloading', { percent: Math.round(this.job.percent) });
    },
  },
  methods: {
    goRelease(url) {
      if (url && api.openExternal) api.openExternal(url);
    },
    async download() {
      this.errorText = '';
      try {
        await downloadUpdate();
      } catch (e) {
        this.errorText = e.message || '';
      }
    },
    async install() {
      try {
        await installUpdate();
      } catch (e) {
        this.errorText = e.message || '';
      }
    },
    /** 勾选「忽略此版本」后经任意方式关闭才落盘；同版本下次不再提示。 */
    async onClose() {
      if (!this.ignoreChecked) return;
      const latest = store.update && store.update.latest;
      this.ignoreChecked = false;
      try {
        await ignoreUpdateVersion(latest);
      } catch (error) {
        this.$message.error(connectionErrorMessage(error));
      }
    },
  },
};
</script>

<style scoped>
.update-line {
  display: flex;
  align-items: center;
  gap: 10px;
}
.update-badge {
  padding: 3px 12px;
  border-radius: var(--r-pill);
  background: var(--success);
  color: var(--on-solid);
  font-weight: 700;
  letter-spacing: 0.2px;
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--success) 18%, transparent);
}
.update-current {
  color: var(--text-3);
}
.update-notes-title {
  margin: 14px 0 6px;
  color: var(--text-2);
  font-size: calc(12px * var(--fs-scale));
}
.update-notes {
  max-height: 240px;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-ctl);
  background: var(--bg-elevated);
  color: var(--text);
  line-height: 1.6;
  white-space: pre-line;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.update-progress {
  margin-top: 14px;
}
.update-progress-text {
  margin-top: 6px;
  color: var(--text-3);
  font-size: calc(12px * var(--fs-scale));
  line-height: 1.5;
}
.update-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 16px;
}
.update-footer-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.menu-src {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.brand {
  width: 14px;
  height: 14px;
  object-fit: contain;
}
/* GitHub 原色为黑，深色主题反相为白；Gitee 品牌红两套主题都可见 */
.brand-github {
  filter: invert(1);
}
html.theme-light .brand-github {
  filter: none;
}
</style>
