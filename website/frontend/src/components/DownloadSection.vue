<template>
  <section class="section" id="download">
    <div class="wrap">
      <div class="sec-head rv">
        <div class="eyebrow">{{ $t('download.eyebrow') }}</div>
        <h2>{{ $t('download.title') }}</h2>
      </div>

      <div class="dl-bar rv">
        <span class="dl-ver">
          <span class="dl-ver-label">{{ $t('download.versionLabel') }}</span>
          <span class="dl-ver-num">v{{ version }}</span>
        </span>
        <span v-if="pending" class="dl-hint">{{ $t('download.loading') }}</span>
        <span v-else-if="failed" class="dl-hint">{{ $t('download.failed') }}</span>
      </div>

      <div class="os-grid">
        <div
          v-for="card in cards"
          :key="card.id"
          class="os-card rv"
          :class="{ 'is-current': card.id === current }"
        >
          <div class="oico" v-html="card.icon"></div>
          <h3>
            {{ card.copy.name }}
            <span v-if="card.id === current" class="cur-badge">{{ $t('download.current') }}</span>
          </h3>
          <a class="btn primary" :href="card.url" @click="trackDownload({ platform: card.id, asset: card.assetName || card.button })">
            <SiteIcon name="download" />{{ card.button }}
          </a>
          <div v-if="card.assets.length" class="asset-list">
            <div class="asset-label">{{ $t('download.assetsLabel') }}</div>
            <a
              v-for="asset in card.assets"
              :key="asset.name"
              class="asset-row"
              :href="assetUrl(asset)"
              :title="asset.name"
              @click="trackDownload({ platform: card.id, asset: asset.name })"
            >
              <span class="asset-name">{{ asset.name }}</span>
              <span class="asset-size">{{ formatSize(asset.size) }}</span>
            </a>
          </div>
          <div v-else class="asset-fallback">
            <a v-if="giteeEnabled" :href="links.giteeReleases" target="_blank" rel="noopener" @click="trackDownload({ platform: 'link', asset: 'Gitee Releases' })">
              {{ $t('download.fallbackGitee') }}
            </a>
            <a :href="links.githubReleases" target="_blank" rel="noopener" @click="trackDownload({ platform: 'link', asset: 'GitHub Releases' })">
              <SiteIcon name="github" solid />{{ $t('download.fallbackGithub') }}
            </a>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<script>
import SiteIcon from '@/website/frontend/src/components/SiteIcon.vue';
import { trackDownload } from '@/website/frontend/src/track.js';
import { SITE, LINKS } from '@/website/frontend/src/config.js';
import {
  loadReleases,
  assetDownloadUrl,
  recommendedAsset,
  detectPlatform,
  detectArch,
  formatSize,
} from '@/website/frontend/src/releases.js';
import winIcon from '@/website/frontend/src/assets/os-win.svg?raw';
import macIcon from '@/website/frontend/src/assets/os-mac.svg?raw';
import linuxIcon from '@/website/frontend/src/assets/os-linux.svg?raw';

const PLATFORMS = [
  { id: 'win', icon: winIcon },
  { id: 'mac', icon: macIcon },
  { id: 'linux', icon: linuxIcon },
];

export default {
  name: 'DownloadSection',
  components: { SiteIcon },
  data() {
    return {
      platforms: PLATFORMS,
      links: LINKS,
      release: null,
      failed: false,
      current: detectPlatform(),
      arch: null,
    };
  },
  computed: {
    giteeEnabled() {
      return Boolean(SITE.gitee.enabled && LINKS.gitee);
    },
    pending() {
      return this.release === null && !this.failed;
    },
    version() {
      return (this.release && this.release.version) || SITE.version;
    },
    source() {
      return this.release && this.release.provider === 'github' ? 'github' : 'gitee';
    },
    releaseUrl() {
      if (this.release) return this.source === 'github' ? LINKS.githubReleases : LINKS.giteeReleases;
      return this.giteeEnabled ? LINKS.giteeReleases : LINKS.githubReleases;
    },
    cards() {
      return this.platforms.map((platform) => {
        const assets = this.assetsFor(platform.id);
        const currentPlatform = platform.id === this.current;
        const recommended = currentPlatform && this.arch === null
          ? null
          : recommendedAsset(assets, platform.id, currentPlatform ? this.arch : '');
        return {
          id: platform.id,
          icon: platform.icon,
          copy: this.$t('download.os.' + platform.id) || {},
          assets,
          url: recommended ? assetDownloadUrl(recommended, this.source) : this.releaseUrl,
          assetName: recommended ? recommended.name : '',
          button: recommended ? this.$t('download.os.' + platform.id + '.button') : this.$t('download.fallbackBtn'),
        };
      });
    },
  },
  created() {
    this.fetchReleases();
    detectArch().then((arch) => { this.arch = arch; });
  },
  methods: {
    trackDownload,
    async fetchReleases() {
      try {
        this.release = await loadReleases();
      } catch (error) {
        this.failed = true;
      }
    },
    assetsFor(platform) {
      const all = this.release ? this.release.assets : [];
      return all.filter((asset) => asset.platform === platform);
    },
    assetUrl(asset) {
      return assetDownloadUrl(asset, this.source);
    },
    formatSize,
  },
};
</script>
