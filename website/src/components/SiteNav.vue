<template>
  <nav class="nav">
    <div class="nav-in">
      <a href="#top" class="brand" @click="closeMobile">
        <span class="brand-mark"><SiteIcon name="logo" /></span>NovoTerminal
      </a>
      <div class="nav-links">
        <a href="#features">{{ $t('nav.features') }}</a>
        <a href="#tour">{{ $t('nav.tour') }}</a>
        <a href="#ai">{{ $t('nav.ai') }}</a>
        <a href="#security">{{ $t('nav.security') }}</a>
        <a href="#faq">{{ $t('nav.faq') }}</a>
      </div>
      <div class="nav-actions">
        <button class="nav-act" type="button" :title="$t('nav.changelog')" @click="$emit('open-changelog')">
          <SiteIcon name="history" /><span class="label">{{ $t('nav.changelog') }}</span>
        </button>
        <a class="nav-act" :href="links.github" target="_blank" rel="noopener" :title="$t('nav.github')" :aria-label="$t('nav.github')">
          <SiteIcon name="github" solid /><span class="label">GitHub</span>
        </a>
        <a v-if="giteeEnabled" class="nav-act" :href="links.gitee" target="_blank" rel="noopener" title="Gitee" aria-label="Gitee">
          <SiteIcon name="gitee" /><span class="label">Gitee</span>
        </a>
        <button class="nav-act lang-btn" type="button" :title="$t('nav.language')" :aria-label="$t('nav.language')" @click="$toggleLocale">
          <SiteIcon name="globe" /><span class="label">{{ localeButton }}</span>
        </button>
        <button class="nav-act icon-only theme-btn" type="button" :title="themeLabel" :aria-label="themeLabel" @click="$emit('toggle-theme')">
          <SiteIcon name="sun" class="icon-sun" />
          <SiteIcon name="moon" class="icon-moon" />
        </button>
        <button
          class="nav-act icon-only nav-toggle"
          type="button"
          :aria-label="$t('nav.menu')"
          :aria-expanded="mobileOpen ? 'true' : 'false'"
          @click="mobileOpen = !mobileOpen"
        >
          <SiteIcon name="menu" />
        </button>
      </div>
    </div>
  </nav>

  <div class="mobile-menu" :class="{ show: mobileOpen }" @click="closeMobile">
    <a href="#features">{{ $t('nav.features') }}</a>
    <a href="#tour">{{ $t('nav.tour') }}</a>
    <a href="#ai">{{ $t('nav.ai') }}</a>
    <a href="#security">{{ $t('nav.security') }}</a>
    <a href="#download">{{ $t('nav.download') }}</a>
    <a href="#faq">{{ $t('nav.faq') }}</a>
    <a :href="links.githubDocs" target="_blank" rel="noopener">{{ $t('nav.docs') }}</a>
    <a v-if="giteeEnabled" :href="links.gitee" target="_blank" rel="noopener">Gitee</a>
  </div>
</template>

<script>
import SiteIcon from '@/website/src/components/SiteIcon.vue';
import { SITE, LINKS } from '@/website/src/config.js';

export default {
  name: 'SiteNav',
  components: { SiteIcon },
  props: {
    theme: { type: String, default: 'dark' },
  },
  emits: ['toggle-theme', 'open-changelog'],
  data() {
    return { links: LINKS, mobileOpen: false };
  },
  computed: {
    giteeEnabled() {
      return Boolean(SITE.gitee.enabled && LINKS.gitee);
    },
    localeButton() {
      return this.$i18n.locale === 'zh' ? 'EN' : '中';
    },
    themeLabel() {
      return this.theme === 'light' ? this.$t('nav.themeToDark') : this.$t('nav.themeToLight');
    },
  },
  mounted() {
    document.addEventListener('keydown', this.handleKeydown);
  },
  beforeUnmount() {
    document.removeEventListener('keydown', this.handleKeydown);
  },
  methods: {
    closeMobile(event) {
      if (!event) {
        this.mobileOpen = false;
        return;
      }
      const anchor = event.target && event.target.closest ? event.target.closest('a') : null;
      if (anchor) this.mobileOpen = false;
    },
    handleKeydown(event) {
      if (event.key === 'Escape') this.mobileOpen = false;
    },
  },
};
</script>
