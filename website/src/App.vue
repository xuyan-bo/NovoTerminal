<template>
  <IconSprite />
  <SiteNav :theme="theme" @toggle-theme="toggleTheme" @open-changelog="changelogOpen = true" />
  <main id="top">
    <HeroSection />
    <ProtocolStrip />
    <FeaturesSection />
    <TourSection />
    <AiSection />
    <SecuritySection />
    <DownloadSection />
    <FaqSection />
    <CtaSection />
  </main>
  <SiteFooter @open-changelog="changelogOpen = true" />
  <ChangelogDrawer :open="changelogOpen" @close="changelogOpen = false" />
</template>

<script>
import IconSprite from '@/website/src/components/IconSprite.vue';
import SiteNav from '@/website/src/components/SiteNav.vue';
import HeroSection from '@/website/src/components/HeroSection.vue';
import ProtocolStrip from '@/website/src/components/ProtocolStrip.vue';
import FeaturesSection from '@/website/src/components/FeaturesSection.vue';
import TourSection from '@/website/src/components/TourSection.vue';
import AiSection from '@/website/src/components/AiSection.vue';
import SecuritySection from '@/website/src/components/SecuritySection.vue';
import DownloadSection from '@/website/src/components/DownloadSection.vue';
import FaqSection from '@/website/src/components/FaqSection.vue';
import CtaSection from '@/website/src/components/CtaSection.vue';
import SiteFooter from '@/website/src/components/SiteFooter.vue';
import ChangelogDrawer from '@/website/src/components/ChangelogDrawer.vue';

const THEME_KEY = 'novoterminal-site-theme';

export default {
  name: 'App',
  components: {
    IconSprite,
    SiteNav,
    HeroSection,
    ProtocolStrip,
    FeaturesSection,
    TourSection,
    AiSection,
    SecuritySection,
    DownloadSection,
    FaqSection,
    CtaSection,
    SiteFooter,
    ChangelogDrawer,
  },
  data() {
    return {
      theme: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark',
      changelogOpen: false,
    };
  },
  created() {
    this._revealObserver = null;
    // 未手动选过主题时实时跟随系统；选过就以用户选择为准
    this._themeMedia = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
    this._themeListener = (event) => {
      if (this.readStoredTheme()) return;
      this.applyTheme(event.matches ? 'light' : 'dark');
    };
    this.syncThemeMeta();
  },
  mounted() {
    this.$nextTick(this.setupReveal);
    if (this._themeMedia && this._themeMedia.addEventListener) {
      this._themeMedia.addEventListener('change', this._themeListener);
    }
  },
  beforeUnmount() {
    if (this._revealObserver) this._revealObserver.disconnect();
    if (this._themeMedia && this._themeMedia.removeEventListener) {
      this._themeMedia.removeEventListener('change', this._themeListener);
    }
  },
  methods: {
    readStoredTheme() {
      try {
        const saved = localStorage.getItem(THEME_KEY);
        return saved === 'light' || saved === 'dark' ? saved : '';
      } catch (error) {
        return '';
      }
    },
    applyTheme(theme, persist = false) {
      this.theme = theme;
      document.documentElement.dataset.theme = theme;
      this.syncThemeMeta();
      if (!persist) return;
      try {
        localStorage.setItem(THEME_KEY, theme);
      } catch (error) {
        /* 隐私模式下写入失败时仅本次生效 */
      }
    },
    syncThemeMeta() {
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', this.theme === 'light' ? '#f7f9fc' : '#0f1419');
    },
    toggleTheme() {
      this.applyTheme(this.theme === 'light' ? 'dark' : 'light', true);
    },
    setupReveal() {
      const elements = document.querySelectorAll('.rv');
      const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (reduce || !('IntersectionObserver' in window)) {
        elements.forEach((element) => element.classList.add('in'));
        return;
      }
      const observer = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          entry.target.classList.add('in');
          observer.unobserve(entry.target);
        });
      }, { threshold: 0.08 });
      elements.forEach((element, index) => {
        element.style.transitionDelay = `${(index % 3) * 60}ms`;
        observer.observe(element);
      });
      this._revealObserver = observer;
    },
  },
};
</script>
