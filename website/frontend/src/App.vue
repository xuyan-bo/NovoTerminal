<template>
  <IconSprite />
  <SiteNav :theme="theme" @toggle-theme="toggleTheme" @open-changelog="changelogOpen = true" />
  <main id="top">
    <HeroSection />
    <FeaturesSection />
    <TourSection />
    <SecuritySection />
    <DownloadSection />
    <FaqSection />
    <CtaSection />
  </main>
  <SiteFooter />
  <a class="to-top" :class="{ show: showToTop }" href="#top" :title="$t('footer.backTop')" :aria-label="$t('footer.backTop')">
    <SiteIcon name="arrow" />
  </a>
  <ChangelogDrawer :open="changelogOpen" @close="changelogOpen = false" />
</template>

<script>
import IconSprite from '@/website/frontend/src/components/IconSprite.vue';
import SiteNav from '@/website/frontend/src/components/SiteNav.vue';
import HeroSection from '@/website/frontend/src/components/HeroSection.vue';
import FeaturesSection from '@/website/frontend/src/components/FeaturesSection.vue';
import TourSection from '@/website/frontend/src/components/TourSection.vue';
import SecuritySection from '@/website/frontend/src/components/SecuritySection.vue';
import DownloadSection from '@/website/frontend/src/components/DownloadSection.vue';
import FaqSection from '@/website/frontend/src/components/FaqSection.vue';
import CtaSection from '@/website/frontend/src/components/CtaSection.vue';
import SiteIcon from '@/website/frontend/src/components/SiteIcon.vue';
import SiteFooter from '@/website/frontend/src/components/SiteFooter.vue';
import ChangelogDrawer from '@/website/frontend/src/components/ChangelogDrawer.vue';

const THEME_KEY = 'novoterminal-site-theme';

export default {
  name: 'App',
  components: {
    IconSprite,
    SiteNav,
    HeroSection,
    FeaturesSection,
    TourSection,
    SecuritySection,
    DownloadSection,
    FaqSection,
    CtaSection,
    SiteIcon,
    SiteFooter,
    ChangelogDrawer,
  },
  data() {
    return {
      theme: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark',
      changelogOpen: false,
      showToTop: false,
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
    this._scrollTick = 0;
    this._onScroll = () => {
      if (this._scrollTick) return;
      this._scrollTick = requestAnimationFrame(() => {
        this._scrollTick = 0;
        this.updateToTop();
      });
    };
    this.updateToTop();
    window.addEventListener('scroll', this._onScroll, { passive: true });
    window.addEventListener('resize', this._onScroll, { passive: true });
  },
  beforeUnmount() {
    if (this._revealObserver) this._revealObserver.disconnect();
    if (this._themeMedia && this._themeMedia.removeEventListener) {
      this._themeMedia.removeEventListener('change', this._themeListener);
    }
    if (this._onScroll) {
      window.removeEventListener('scroll', this._onScroll);
      window.removeEventListener('resize', this._onScroll);
    }
    if (this._scrollTick) cancelAnimationFrame(this._scrollTick);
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
      const commit = () => {
        this.theme = theme;
        document.documentElement.dataset.theme = theme;
        this.syncThemeMeta();
      };
      if (!persist) {
        commit();
        return;
      }
      try {
        localStorage.setItem(THEME_KEY, theme);
      } catch (error) {
        /* 隐私模式下写入失败时仅本次生效 */
      }
      const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (reduce || typeof document.startViewTransition !== 'function') {
        commit();
        return;
      }
      document.startViewTransition(async () => {
        commit();
        await this.$nextTick();
      });
    },
    syncThemeMeta() {
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', this.theme === 'light' ? '#f7f9fc' : '#0f1419');
    },
    toggleTheme() {
      this.applyTheme(this.theme === 'light' ? 'dark' : 'light', true);
    },
    updateToTop() {
      const hero = document.querySelector('.hero');
      const limit = hero ? Math.max(hero.offsetHeight - 80, 200) : window.innerHeight * 0.8;
      this.showToTop = window.scrollY > limit;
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
