<template>
  <section class="section section-features" id="features">
    <div class="wrap">
      <div class="sec-head rv">
        <div class="eyebrow">{{ $t('features.eyebrow') }}</div>
        <h2>{{ $t('features.title') }}</h2>
      </div>
      <div class="feature-grid">
        <div v-for="(item, index) in featureItems" :key="item.title" class="feature-card rv">
          <div class="fhead">
            <div class="ficon"><SiteIcon :name="icons[index]" /></div>
            <span class="tag">{{ item.tag }}</span>
          </div>
          <h3>{{ item.title }}</h3>
          <p>{{ item.body }}</p>
          <div class="more">{{ item.more }}</div>
        </div>
      </div>
    </div>
  </section>
</template>

<script>
import SiteIcon from '@/website/frontend/src/components/SiteIcon.vue';

const ICONS = ['spark', 'terminal', 'key', 'grid', 'palette', 'transfer', 'tabs', 'keyboard', 'log'];

export default {
  name: 'FeaturesSection',
  components: { SiteIcon },
  data() {
    return { icons: ICONS };
  },
  computed: {
    featureItems() {
      return this.$t('features.items') || [];
    },
  },
};
</script>
