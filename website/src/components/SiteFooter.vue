<template>
  <footer>
    <div class="wrap">
      <div class="foot-grid">
        <div class="foot-brand">
          <a href="#top" class="brand"><span class="brand-mark"><SiteIcon name="logo" /></span>NovoTerminal</a>
          <p>{{ $t('footer.tagline') }}</p>
        </div>
        <div class="foot-col">
          <h5>{{ $t('footer.product') }}</h5>
          <a href="#features">{{ $t('footer.features') }}</a>
          <a href="#tour">{{ $t('footer.tour') }}</a>
          <a href="#ai">{{ $t('footer.ai') }}</a>
          <a href="#security">{{ $t('footer.security') }}</a>
        </div>
        <div class="foot-col">
          <h5>{{ $t('footer.resources') }}</h5>
          <a :href="links.githubDocs" target="_blank" rel="noopener">{{ $t('footer.docs') }}</a>
          <a :href="links.githubReleases" target="_blank" rel="noopener">{{ $t('footer.releases') }}</a>
          <a href="#" @click.prevent="$emit('open-changelog')">{{ $t('footer.changelog') }}</a>
          <a href="#download">{{ $t('footer.download') }}</a>
        </div>
        <div class="foot-col">
          <h5>{{ $t('footer.project') }}</h5>
          <a :href="links.github" target="_blank" rel="noopener">{{ $t('footer.github') }}</a>
          <a :href="links.githubIssues" target="_blank" rel="noopener">{{ $t('footer.issues') }}</a>
          <a :href="links.license" target="_blank" rel="noopener">{{ $t('footer.license') }}</a>
          <a v-if="giteeEnabled" :href="links.gitee" target="_blank" rel="noopener">Gitee</a>
        </div>
      </div>
      <div class="foot-bottom">
        <span>{{ $t('footer.copyright', { year }) }}</span>
        <span class="links">
          <a :href="links.github" target="_blank" rel="noopener">GitHub</a>
          <a :href="links.githubReleases" target="_blank" rel="noopener">Releases</a>
          <a href="#top">{{ $t('footer.backTop') }}</a>
        </span>
      </div>
    </div>
  </footer>
</template>

<script>
import SiteIcon from '@/website/src/components/SiteIcon.vue';
import { SITE, LINKS } from '@/website/src/config.js';

export default {
  name: 'SiteFooter',
  components: { SiteIcon },
  emits: ['open-changelog'],
  data() {
    return { links: LINKS, year: new Date().getFullYear() };
  },
  computed: {
    giteeEnabled() {
      return Boolean(SITE.gitee.enabled && LINKS.gitee);
    },
  },
};
</script>
