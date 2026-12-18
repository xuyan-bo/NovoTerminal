<template>
  <section class="section" id="features">
    <div class="wrap">
      <div class="sec-head rv">
        <div class="eyebrow">{{ $t('features.eyebrow') }}</div>
        <h2>{{ $t('features.title') }}</h2>
        <p>{{ $t('features.lead') }}</p>
      </div>
      <div class="feature-grid">
        <div v-for="(item, index) in featureItems" :key="item.title" class="feature-card rv">
          <div class="ficon"><SiteIcon :name="icons[index]" /></div>
          <h3>{{ item.title }}</h3>
          <p>{{ item.body }}</p>
          <span class="tag">{{ item.tag }}</span>
        </div>
      </div>

      <div class="mini-grid rv">
        <div v-for="(item, index) in miniItems" :key="item.title" class="mini-card">
          <SiteIcon :name="miniIcons[index]" />
          <div>
            <h4>{{ item.title }}</h4>
            <p>{{ item.body }}</p>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<script>
import SiteIcon from '@/website/src/components/SiteIcon.vue';

const ICONS = ['terminal', 'spark', 'chart', 'grid', 'key', 'tabs'];
const MINI_ICONS = ['transfer', 'palette', 'log', 'archive', 'keyboard', 'refresh'];

export default {
  name: 'FeaturesSection',
  components: { SiteIcon },
  data() {
    return { icons: ICONS, miniIcons: MINI_ICONS };
  },
  computed: {
    featureItems() {
      return this.$t('features.items') || [];
    },
    miniItems() {
      return this.$t('features.mini') || [];
    },
  },
};
</script>
