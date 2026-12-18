<template>
  <section class="section section-alt" id="security">
    <div class="wrap">
      <div class="sec-head rv">
        <div class="eyebrow">{{ $t('security.eyebrow') }}</div>
        <h2>{{ $t('security.title') }}</h2>
        <p>{{ $t('security.lead') }}</p>
      </div>
      <div class="sec-grid">
        <div v-for="(item, index) in items" :key="item.title" class="sec-card rv">
          <div class="ico"><SiteIcon :name="icons[index]" /></div>
          <h4>{{ item.title }}</h4>
          <p>{{ item.body }}</p>
        </div>
      </div>
      <div class="sec-note rv">{{ $t('security.note') }}</div>
    </div>
  </section>
</template>

<script>
import SiteIcon from '@/website/src/components/SiteIcon.vue';

const ICONS = ['key', 'shield', 'archive', 'log', 'terminal', 'spark'];

export default {
  name: 'SecuritySection',
  components: { SiteIcon },
  data() {
    return { icons: ICONS };
  },
  computed: {
    items() {
      return this.$t('security.items') || [];
    },
  },
};
</script>
