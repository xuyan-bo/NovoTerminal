<template>
  <header class="hero">
    <div class="hero-grid"></div>
    <div class="wrap hero-in">
      <div class="hero-copy">
        <span class="badge"><i></i>{{ $t('hero.badge', { version: site.version }) }}</span>
        <h1 class="hero-title">
          <span v-for="(parts, index) in titleLines" :key="index" class="hero-title-line" :class="{ active: index === titleIndex }">
            <template v-for="(part, partIndex) in parts" :key="partIndex">
              <em v-if="part.hl">{{ part.text }}</em><template v-else>{{ part.text }}</template>
            </template>
          </span>
        </h1>
        <p class="hero-sub">{{ $t('hero.sub') }}</p>
        <div class="hero-btns">
          <a class="btn primary" href="#download"><SiteIcon name="download" />{{ $t('hero.primary') }}</a>
          <a class="btn ghost" href="#tour"><SiteIcon name="arrow" />{{ $t('hero.tour') }}</a>
        </div>
        <div class="hero-meta">
          <span v-for="item in $t('hero.meta')" :key="item">{{ item }}</span>
        </div>
      </div>

      <figure v-if="slides.length" class="demo" :aria-label="$t('hero.carousel.label')">
        <figcaption class="demo-captions">
          <div v-for="slide in slides" :key="slide.id" class="demo-caption" :class="{ active: slide.position === 'active' }">
            <strong>{{ slide.label }}</strong>
            <p>{{ slide.detail }}</p>
          </div>
        </figcaption>
        <div class="demo-stage">
          <div
            v-for="(slide, index) in slides"
            :key="slide.id"
            class="demo-slide"
            :class="slide.position"
            :aria-hidden="slide.position !== 'active'"
          >
            <img
              :src="slide.src"
              :alt="$t('hero.shotAlt', { alt: slide.alt })"
              :fetchpriority="index === 0 ? 'high' : 'low'"
            />
          </div>
          <template v-if="slides.length > 1">
            <button class="demo-arrow previous" type="button" :aria-label="$t('hero.carousel.previous')" @click="selectSlide(activeIndex - 1)">
              <SiteIcon name="arrow" />
            </button>
            <button class="demo-arrow next" type="button" :aria-label="$t('hero.carousel.next')" @click="selectSlide(activeIndex + 1)">
              <SiteIcon name="arrow" />
            </button>
          </template>
        </div>
        <div v-if="slides.length > 1" class="demo-steps">
          <button
            v-for="(slide, index) in slides"
            :key="slide.id"
            type="button"
            :aria-label="$t('hero.carousel.goTo', { label: slide.label })"
            :aria-current="index === activeIndex ? 'true' : undefined"
            @click="selectSlide(index)"
          ></button>
        </div>
      </figure>
    </div>
  </header>
</template>

<script>
import SiteIcon from '@/website/frontend/src/components/SiteIcon.vue';
import { SITE } from '@/website/frontend/src/config.js';
import { HERO_SHOTS } from '@/website/frontend/src/data/shots.js';

const ROTATE_INTERVAL = 5000;

function splitHighlight(text) {
  return String(text)
    .split(/(\[\[[^\]]+\]\])/)
    .filter(Boolean)
    .map((chunk) => (chunk.startsWith('[[') ? { text: chunk.slice(2, -2), hl: true } : { text: chunk, hl: false }));
}

export default {
  name: 'HeroSection',
  components: { SiteIcon },
  data() {
    return {
      site: SITE,
      activeIndex: 0,
      titleIndex: 0,
      rotateTimer: null,
    };
  },
  computed: {
    titleLines() {
      return this.$t('hero.titles').map(splitHighlight);
    },
    slides() {
      const count = HERO_SHOTS.length;
      return HERO_SHOTS.map((shot, index) => {
        const offset = (index - this.activeIndex + count) % count;
        let position = '';
        if (offset === 0) position = 'active';
        else if (offset === 1) position = 'next';
        else if (offset === count - 1) position = 'previous';
        return { ...shot, ...this.$t('hero.shots.' + shot.id), position };
      });
    },
  },
  mounted() {
    document.addEventListener('visibilitychange', this.startRotate);
    window.addEventListener('focus', this.startRotate);
    window.addEventListener('blur', this.stopRotate);
    this.startRotate();
  },
  beforeUnmount() {
    document.removeEventListener('visibilitychange', this.startRotate);
    window.removeEventListener('focus', this.startRotate);
    window.removeEventListener('blur', this.stopRotate);
    this.stopRotate();
  },
  methods: {
    setActiveSlide(index) {
      const count = HERO_SHOTS.length;
      if (count > 1) this.activeIndex = (index + count) % count;
    },
    selectSlide(index) {
      this.setActiveSlide(index);
      if (this.rotateTimer !== null) this.startRotate();
    },
    startRotate() {
      this.stopRotate();
      if (document.hidden || !document.hasFocus() || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      this.rotateTimer = setTimeout(() => {
        this.rotateTimer = null;
        if (document.hidden || !document.hasFocus()) return;
        this.titleIndex = (this.titleIndex + 1) % this.titleLines.length;
        this.setActiveSlide(this.activeIndex + 1);
        this.startRotate();
      }, ROTATE_INTERVAL);
    },
    stopRotate() {
      if (this.rotateTimer !== null) clearTimeout(this.rotateTimer);
      this.rotateTimer = null;
    },
  },
};
</script>
