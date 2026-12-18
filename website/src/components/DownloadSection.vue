<template>
  <section class="section" id="download">
    <div class="wrap">
      <div class="sec-head rv">
        <div class="eyebrow">{{ $t('download.eyebrow') }}</div>
        <h2>{{ $t('download.title') }}</h2>
      </div>

      <div class="dl-bar rv">
        <span class="dl-ver">{{ $t('download.version', { version }) }}</span>
        <span v-if="pending" class="dl-hint">{{ $t('download.loading') }}</span>
        <span v-else-if="failed" class="dl-hint">{{ $t('download.failed') }}</span>
        <div v-if="giteeEnabled" class="dl-source">
          <span class="label">{{ $t('download.sourceLabel') }}</span>
          <button type="button" :class="{ active: source === 'github' }" @click="source = 'github'">GitHub</button>
          <button type="button" :class="{ active: source === 'gitee' }" @click="source = 'gitee'">Gitee</button>
        </div>
      </div>

      <div class="os-grid">
        <div
          v-for="card in cards"
          :key="card.id"
          class="os-card rv"
          :class="{ 'is-current': card.id === current }"
        >
          <div class="oico"><SiteIcon :name="card.icon" /></div>
          <h3>
            {{ card.copy.name }}
            <span v-if="card.id === current" class="cur-badge">{{ $t('download.current') }}</span>
          </h3>
          <div class="meta">
            <span v-for="line in card.copy.meta" :key="line">{{ line }}</span>
          </div>
          <div class="arch">{{ card.copy.arch }}</div>
          <a class="btn primary" :href="card.url">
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
            >
              <span class="asset-name">{{ asset.name }}</span>
              <span v-if="card.recommended && asset.name === card.recommended.name" class="asset-flag">{{ $t('download.recommend') }}</span>
              <span class="asset-size">{{ formatSize(asset.size) }}</span>
            </a>
          </div>
          <div v-else class="asset-fallback">
            <a :href="links.githubReleases" target="_blank" rel="noopener">
              <SiteIcon name="github" solid />{{ $t('download.fallbackGithub') }}
            </a>
            <a v-if="giteeEnabled" :href="links.giteeReleases" target="_blank" rel="noopener">
              {{ $t('download.fallbackGitee') }}
            </a>
          </div>
        </div>
      </div>

      <div class="req rv">
        <table>
          <thead>
            <tr><th v-for="head in $t('download.table.head')" :key="head">{{ head }}</th></tr>
          </thead>
          <tbody>
            <tr v-for="row in $t('download.table.rows')" :key="row[0]">
              <td v-for="(cell, index) in row" :key="index">{{ cell }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="req-foot rv">{{ $t('download.foot') }}</p>
      <div class="stack-row rv">
        <span class="label">{{ $t('download.stackLabel') }}</span>
        <code v-for="tech in $t('download.stack')" :key="tech">{{ tech }}</code>
      </div>
    </div>
  </section>
</template>

<script>
import SiteIcon from '@/website/src/components/SiteIcon.vue';
import { SITE, LINKS } from '@/website/src/config.js';
import {
  loadReleases,
  assetDownloadUrl,
  recommendedAsset,
  detectPlatform,
  detectArch,
  formatSize,
} from '@/website/src/releases.js';

const PLATFORMS = [
  { id: 'win', icon: 'win' },
  { id: 'mac', icon: 'apple' },
  { id: 'linux', icon: 'linux' },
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
      source: SITE.gitee.enabled && LINKS.gitee ? 'gitee' : 'github',
      current: detectPlatform(),
      arch: '',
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
    releaseUrl() {
      return this.source === 'gitee' && this.giteeEnabled ? LINKS.giteeReleases : LINKS.githubReleases;
    },
    cards() {
      return this.platforms.map((platform) => {
        const assets = this.assetsFor(platform.id);
        const recommended = recommendedAsset(assets, platform.id, this.arch);
        return {
          id: platform.id,
          icon: platform.icon,
          copy: this.$t('download.os.' + platform.id) || {},
          assets,
          recommended,
          url: recommended ? assetDownloadUrl(recommended, this.source) : this.releaseUrl,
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
