<template>
  <section class="section section-alt" id="tour">
    <div class="wrap">
      <div class="sec-head rv">
        <div class="eyebrow">{{ $t('tour.eyebrow') }}</div>
        <h2>{{ $t('tour.title') }}</h2>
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
          <div class="tour-points" role="tablist">
            <button
              v-for="point in points"
              :key="point.id"
              class="tour-point"
              :class="{ active: point.id === activePointId }"
              type="button"
              role="tab"
              :aria-selected="point.id === activePointId ? 'true' : 'false'"
              @click="activePointId = point.id"
            >
              {{ point.label }}
            </button>
          </div>
          <div class="media-frame">
            <img
              :key="activeItem.id + '-' + currentPoint.id"
              :src="currentPoint.src"
              :alt="$t('tour.shotAlt', { name: copy.nav, label: currentPoint.label })"
              loading="lazy"
              decoding="async"
            />
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<script>
import SiteIcon from '@/website/frontend/src/components/SiteIcon.vue';
import { TOUR_ITEMS } from '@/website/frontend/src/data/shots.js';

export default {
  name: 'TourSection',
  components: { SiteIcon },
  data() {
    return {
      items: TOUR_ITEMS,
      activeId: TOUR_ITEMS[0].id,
      activePointId: TOUR_ITEMS[0].points[0].id,
    };
  },
  computed: {
    activeItem() {
      return this.items.find((item) => item.id === this.activeId) || this.items[0];
    },
    copy() {
      return this.$t('tour.items.' + this.activeItem.id) || {};
    },
    points() {
      const labels = this.copy.points || {};
      return this.activeItem.points.map((point) => ({ ...point, label: labels[point.id] || '' }));
    },
    currentPoint() {
      return this.points.find((point) => point.id === this.activePointId) || this.points[0];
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
      this.activePointId = item.points[0].id;
    },
  },
};
</script>
