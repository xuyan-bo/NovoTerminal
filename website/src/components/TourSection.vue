<template>
  <section class="section section-alt" id="tour">
    <div class="wrap">
      <div class="sec-head rv">
        <div class="eyebrow">{{ $t('tour.eyebrow') }}</div>
        <h2>{{ $t('tour.title') }}</h2>
        <p>{{ $t('tour.lead') }}</p>
      </div>
      <div class="tour">
        <div class="tour-nav" role="tablist" :aria-label="$t('tour.eyebrow')">
          <button
            v-for="(item, index) in items"
            :key="item.id"
            class="tour-tab"
            :class="{ active: item.id === activeId }"
            type="button"
            role="tab"
            :aria-selected="item.id === activeId ? 'true' : 'false'"
            @click="select(item.id)"
          >
            <span class="idx">{{ pad(index + 1) }}</span>
            <SiteIcon :name="item.icon" /><span>{{ $t('tour.items.' + item.id + '.nav') }}</span>
          </button>
        </div>
        <div class="tour-panel">
          <div class="panel-head">
            <h3>{{ copy.title }}</h3>
            <p>{{ copy.lead }}</p>
          </div>
          <ul class="panel-bullets">
            <li v-for="bullet in copy.bullets" :key="bullet"><SiteIcon name="check" /><span>{{ bullet }}</span></li>
          </ul>
          <div v-if="shots.length > 1" class="media-thumbs">
            <button
              v-for="shot in shots"
              :key="shot.id"
              class="media-thumb"
              :class="{ active: shot.id === activeShotId }"
              type="button"
              @click="activeShotId = shot.id"
            >
              {{ shot.label }}
            </button>
          </div>
          <div class="media-frame">
            <img :src="currentShot.src" :alt="$t('tour.shotAlt', { name: copy.nav, label: currentShot.label })" loading="lazy" />
          </div>
          <div class="media-note">{{ copy.nav }} · {{ currentShot.label }}</div>
        </div>
      </div>
    </div>
  </section>
</template>

<script>
import SiteIcon from '@/website/src/components/SiteIcon.vue';
import { TOUR_ITEMS } from '@/website/src/data/shots.js';

export default {
  name: 'TourSection',
  components: { SiteIcon },
  data() {
    return {
      items: TOUR_ITEMS,
      activeId: TOUR_ITEMS[0].id,
      activeShotId: TOUR_ITEMS[0].shots[0].id,
    };
  },
  computed: {
    activeItem() {
      return this.items.find((item) => item.id === this.activeId) || this.items[0];
    },
    copy() {
      return this.$t('tour.items.' + this.activeItem.id) || {};
    },
    shots() {
      const labels = this.copy.shots || {};
      return this.activeItem.shots.map((shot) => ({ ...shot, label: labels[shot.id] || '' }));
    },
    currentShot() {
      return this.shots.find((shot) => shot.id === this.activeShotId) || this.shots[0];
    },
  },
  methods: {
    pad(value) {
      return String(value).padStart(2, '0');
    },
    select(id) {
      const item = this.items.find((entry) => entry.id === id);
      if (!item) return;
      this.activeId = item.id;
      this.activeShotId = item.shots[0].id;
    },
  },
};
</script>
