<template>
  <header class="hero">
    <div class="hero-grid"></div>
    <div class="wrap hero-in">
      <div class="hero-copy">
        <span class="badge"><i></i>{{ $t('hero.badge', { version: site.version }) }}</span>
        <h1>
          <span class="h1-rot">
            <span
              v-for="(line, index) in rotLines"
              :key="line.raw"
              class="rot-item"
              :class="{ active: index === rotIndex }"
            >
              <template v-for="part in line.parts" :key="part.text">
                <em v-if="part.hl">{{ part.text }}</em>
                <span v-else>{{ part.text }}</span>
              </template>
            </span>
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

      <div class="demo">
        <div class="demo-bar">
          <div class="dots"><i></i><i></i><i></i></div>
          <div class="demo-tabs">
            <button
              v-for="shot in tabs"
              :key="shot.id"
              class="demo-tab"
              :class="{ active: shot.id === activeShot }"
              type="button"
              :aria-pressed="shot.id === activeShot ? 'true' : 'false'"
              @click="activeShot = shot.id"
            >
              {{ shot.label }}
            </button>
          </div>
        </div>
        <div class="demo-stage">
          <img :src="current.src" :alt="$t('hero.shotAlt', { alt: current.alt })" fetchpriority="high" />
        </div>
      </div>
    </div>
  </header>
</template>

<script>
import SiteIcon from '@/website/frontend/src/components/SiteIcon.vue';
import { SITE } from '@/website/frontend/src/config.js';
import { HERO_SHOTS } from '@/website/frontend/src/data/shots.js';

const ROTATE_INTERVAL = 4200;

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
      shots: HERO_SHOTS,
      activeShot: HERO_SHOTS[0].id,
      rotIndex: 0,
      rotateTimer: null,
    };
  },
  computed: {
    rotLines() {
      return (this.$t('hero.rot') || []).map((raw) => ({ raw, parts: splitHighlight(raw) }));
    },
    tabs() {
      return this.shots.map((shot) => {
        const copy = this.$t('hero.shots.' + shot.id) || {};
        return { ...shot, label: copy.label || '' };
      });
    },
    current() {
      const shot = this.shots.find((item) => item.id === this.activeShot) || this.shots[0];
      const copy = this.$t('hero.shots.' + shot.id) || {};
      return { ...shot, alt: copy.alt || '' };
    },
  },
  mounted() {
    this.startRotate();
  },
  beforeUnmount() {
    this.stopRotate();
  },
  methods: {
    startRotate() {
      const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (reduce || this.rotLines.length < 2) return;
      this.rotateTimer = setInterval(() => {
        this.rotIndex = (this.rotIndex + 1) % this.rotLines.length;
      }, ROTATE_INTERVAL);
    },
    stopRotate() {
      if (this.rotateTimer) clearInterval(this.rotateTimer);
      this.rotateTimer = null;
    },
  },
};
</script>
