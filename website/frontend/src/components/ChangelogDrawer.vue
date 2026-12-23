<template>
  <div class="drawer-mask" :class="{ show: open }" @click="$emit('close')"></div>
  <aside
    class="changelog"
    :class="{ show: open }"
    :aria-hidden="open ? 'false' : 'true'"
    :aria-label="$t('changelog.title')"
  >
    <div class="drawer-head">
      <div>
        <h3><SiteIcon name="history" />{{ $t('changelog.title') }}</h3>
      </div>
      <button class="drawer-close" type="button" :aria-label="$t('changelog.close')" @click="$emit('close')">
        <SiteIcon name="close" />
      </button>
    </div>
    <div class="release-list">
      <div v-if="loading" class="release">
        <div class="skeleton" style="width: 45%"></div>
        <div class="skeleton" style="width: 88%"></div>
        <div class="skeleton" style="width: 76%"></div>
        <div class="skeleton" style="width: 82%"></div>
      </div>
      <template v-else>
        <div class="release-note">{{ note }}</div>
        <a v-if="failed" class="release-foot-link" :href="releasesUrl" target="_blank" rel="noopener">
          {{ $t('download.fallbackBtn') }} <SiteIcon name="arrow" />
        </a>
        <article v-for="(release, index) in list" :key="release.tag || index" class="release">
          <div class="release-top">
            <span class="release-tag">{{ release.tag || release.name }}</span>
            <span v-if="index === 0" class="release-new">{{ $t('changelog.latest') }}</span>
            <span class="release-date">{{ formatDate(release.publishedAt) }}</span>
          </div>
          <div class="release-body">{{ bodyText(release.body) }}</div>
          <div class="release-foot">
            <a :href="release.url" target="_blank" rel="noopener">
              {{ $t('changelog.viewRelease') }} <SiteIcon name="arrow" />
            </a>
          </div>
        </article>
      </template>
    </div>
  </aside>
</template>

<script>
import SiteIcon from '@/website/frontend/src/components/SiteIcon.vue';
import { LINKS } from '@/website/frontend/src/config.js';
import { loadReleases } from '@/website/frontend/src/releases.js';

const BODY_LIMIT = 720;

function cleanMarkdown(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .trim();
}

export default {
  name: 'ChangelogDrawer',
  components: { SiteIcon },
  props: {
    open: { type: Boolean, default: false },
  },
  emits: ['close'],
  data() {
    return {
      list: [],
      loading: false,
      failed: false,
      loaded: false,
      releasesUrl: LINKS.githubReleases,
    };
  },
  computed: {
    note() {
      if (this.failed) return this.$t('changelog.offline');
      if (!this.list.length) return this.$t('changelog.empty');
      return this.$t('changelog.count', { count: this.list.length });
    },
  },
  watch: {
    open(value) {
      if (value) this.load();
    },
  },
  mounted() {
    document.addEventListener('keydown', this.handleKeydown);
  },
  beforeUnmount() {
    document.removeEventListener('keydown', this.handleKeydown);
  },
  methods: {
    async load() {
      if (this.loaded || this.loading) return;
      this.loading = true;
      this.failed = false;
      try {
        const data = await loadReleases();
        this.list = data.releases || [];
        this.loaded = true;
      } catch (error) {
        this.failed = true;
      } finally {
        this.loading = false;
      }
    },
    formatDate(value) {
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return '';
      return date.toLocaleDateString(this.$i18n.locale === 'zh' ? 'zh-CN' : 'en-US');
    },
    bodyText(raw) {
      const text = cleanMarkdown(raw);
      if (!text) return this.$t('changelog.emptyBody');
      return text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}\n${this.$t('changelog.truncated')}` : text;
    },
    handleKeydown(event) {
      if (event.key === 'Escape' && this.open) this.$emit('close');
    },
  },
};
</script>

<style scoped>
.release-foot-link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--accent);
  margin-bottom: 12px;
}
.release-foot-link .icon {
  width: 12px;
  height: 12px;
}
</style>
