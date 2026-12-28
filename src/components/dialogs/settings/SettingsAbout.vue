<template>
  <div class="about-hero">
    <div class="about-logo">
      <img src="@/src/assets/logo.svg" alt="Logo" width="30" height="30" />
    </div>
    <div class="about-title">
      NovoTerminal<span class="about-ver">v{{ appVersion }}</span>
    </div>
    <div class="about-desc">{{ $t('settings.aboutDesc') }}</div>
  </div>

  <div class="about-card">
    <div class="about-card-title">{{ $t('settings.aboutInfoTitle') }}</div>
    <dl class="about-info">
      <dt>{{ $t('settings.aboutVersion') }}</dt>
      <dd><span class="about-badge">v{{ appVersion }}</span></dd>
      <dt>{{ $t('settings.aboutLicense') }}</dt>
      <dd>Apache-2.0 License</dd>
      <dt>{{ $t('settings.aboutSource') }}</dt>
      <dd class="about-links">
        <a class="about-link" @click="openUrl(repoUrl)">
          <img class="brand brand-github" :src="'icons/github.svg'" alt="" />GitHub
        </a>
        <a v-if="giteeUrl" class="about-link" @click="openUrl(giteeUrl)">
          <img class="brand" :src="'icons/gitee.svg'" alt="" />Gitee
        </a>
      </dd>
    </dl>
  </div>

  <div class="about-card">
    <div class="about-card-title">{{ $t('settings.aboutStackTitle') }}</div>
    <dl class="about-info">
      <dt>{{ $t('settings.aboutRuntime') }}</dt>
      <dd>Electron · Node.js</dd>
      <dt>{{ $t('settings.aboutFrontend') }}</dt>
      <dd>Vue 3 · Element Plus</dd>
      <dt>{{ $t('settings.aboutBuild') }}</dt>
      <dd>Vite</dd>
      <dt>{{ $t('settings.aboutAi') }}</dt>
      <dd>Pi</dd>
      <dt>{{ $t('settings.aboutSsh') }}</dt>
      <dd>xterm.js · ssh2</dd>
      <dt>{{ $t('settings.aboutRdp') }}</dt>
      <dd>IronRDP (WASM)</dd>
      <dt>{{ $t('settings.aboutVnc') }}</dt>
      <dd>noVNC</dd>
    </dl>
  </div>

  <div class="about-actions">
    <el-button icon="Refresh" :loading="checkingUpdate" @click="checkUpdate">
      {{ $t('settings.aboutCheckUpdate') }}
    </el-button>
    <!-- 发布页给两个源：Gitee 国内直达，GitHub 是主仓库 -->
    <el-dropdown
      split-button
      type="primary"
      @click="openUrl(releasesUrl)"
      @command="openUrl"
    >
      {{ $t('settings.aboutReleases') }}
      <template #dropdown>
        <el-dropdown-menu>
          <el-dropdown-item :command="releasesUrl">
            <span class="menu-src"><img class="brand brand-github" :src="'icons/github.svg'" alt="" />GitHub</span>
          </el-dropdown-item>
          <el-dropdown-item :command="giteeReleases" :disabled="!giteeReleases">
            <span class="menu-src"><img class="brand" :src="'icons/gitee.svg'" alt="" />Gitee</span>
          </el-dropdown-item>
        </el-dropdown-menu>
      </template>
    </el-dropdown>
  </div>

  <div class="about-footer">
    © {{ new Date().getFullYear() }} NovoTerminal
  </div>
</template>

<script>
import { api, checkForUpdates } from '@/src/store';
import { t } from '@/src/i18n';

export default {
  name: 'SettingsAbout',
  data() {
    return {
      checkingUpdate: false,
      repoUrl: import.meta.env.VITE_HOMEPAGE,
      giteeUrl: import.meta.env.VITE_GITEE || '',
      giteeReleases: import.meta.env.VITE_GITEE ? import.meta.env.VITE_GITEE + '/releases' : '',
      releasesUrl: import.meta.env.VITE_HOMEPAGE + '/releases',
      appVersion: import.meta.env.VITE_APP_VERSION || '1.0.0',
    };
  },
  created() {
    this._updateCheckId = 0;
  },
  beforeUnmount() {
    this.reset();
  },
  methods: {
    openUrl(url) {
      if (api.openExternal) api.openExternal(url).catch(() => {});
    },
    async checkUpdate() {
      if (this.checkingUpdate) return;
      const request = ++this._updateCheckId;
      const current = () => request === this._updateCheckId;
      this.checkingUpdate = true;
      try {
        const r = await checkForUpdates();
        if (!current() || !r || r.hasUpdate) return;
        if (r.reason === 'no_release') this.$message.info(t('update.noRelease'));
        else if (r.reason === 'mirror_only') this.$message.warning(t('update.mirrorOnly'));
        else this.$message.success(t('update.latest', { version: r.current }));
      } catch (e) {
        if (current()) {
          this.$message.error(t(e.code === 'UPDATE_SOURCE_BLOCKED' ? 'update.sourceBlocked' : 'update.checkFailed'));
        }
      } finally {
        if (current()) this.checkingUpdate = false;
      }
    },
    reset() {
      this._updateCheckId++;
      this.checkingUpdate = false;
    },
  },
};
</script>

<style scoped>
.about-hero {
  background: var(--bg-elevated);
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-panel);
  box-shadow: var(--shadow-1);
  padding: 22px 20px;
  text-align: center;
}
.about-logo {
  width: 52px;
  height: 52px;
  border-radius: var(--r-panel);
  background: var(--accent-soft);
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 0 auto 14px;
}
.about-logo img {
  width: 30px;
  height: 30px;
}
.about-title {
  font-size: calc(18px * var(--fs-scale));
  font-weight: 600;
  letter-spacing: 0.3px;
  font-family: var(--font-mono);
  color: var(--text);
}
.about-ver {
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
  margin-left: 6px;
  font-weight: 400;
}
.about-desc {
  margin-top: 8px;
  font-size: calc(13px * var(--fs-scale));
  color: var(--text-2);
  line-height: 1.6;
}
.about-card {
  background: var(--bg-panel);
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-panel);
  box-shadow: var(--shadow-1);
  padding: 15px 18px;
  margin-top: 12px;
}
.about-card-title {
  font-size: calc(11px * var(--fs-scale));
  font-weight: 600;
  color: var(--text-3);
  text-transform: uppercase;
  letter-spacing: 1px;
  margin-bottom: 12px;
  display: flex;
  align-items: center;
  gap: 8px;
}
.about-card-title::before {
  content: '';
  width: 3px;
  height: 12px;
  background: var(--accent);
  border-radius: 2px;
}
.about-info {
  display: grid;
  grid-template-columns: 86px 1fr;
  gap: 7px 14px;
  font-size: calc(12px * var(--fs-scale));
}
.about-info dt {
  color: var(--text-3);
  text-align: right;
  white-space: nowrap;
}
.about-info dd {
  color: var(--text-2);
  display: flex;
  align-items: center;
  gap: 6px;
}
.about-badge {
  display: inline-block;
  font-size: calc(11px * var(--fs-scale));
  padding: 1.5px 6px;
  border-radius: 3px;
  background: var(--accent-soft);
  color: var(--accent);
  font-family: var(--font-mono);
}
.about-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--accent);
  text-decoration: none;
  cursor: pointer;
}
.about-links {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
}
.menu-src {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.about-link:hover {
  text-decoration: underline;
}
.about-actions {
  display: flex;
  gap: 10px;
  justify-content: center;
  margin-top: 14px;
}
.brand {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  object-fit: contain;
}
/* GitHub 原色为黑，深色主题反相为白以保证可见 */
.brand-github {
  filter: invert(1);
}
html.theme-light .brand-github {
  filter: none;
}
.about-footer {
  margin-top: 14px;
  text-align: center;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
  line-height: 1.7;
}
</style>
