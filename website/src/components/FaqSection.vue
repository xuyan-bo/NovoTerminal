<template>
  <section class="section section-alt" id="faq">
    <div class="wrap">
      <div class="sec-head rv">
        <div class="eyebrow">{{ $t('faq.eyebrow') }}</div>
        <h2>{{ $t('faq.title') }}</h2>
        <p>{{ $t('faq.lead') }}</p>
      </div>
      <div class="faq">
        <details v-for="item in items" :key="item.q" class="rv">
          <summary>{{ item.q }}</summary>
          <div class="ans">{{ item.a }}</div>
        </details>
      </div>
    </div>
  </section>
</template>

<script>
export default {
  name: 'FaqSection',
  computed: {
    items() {
      return this.$t('faq.items') || [];
    },
  },
};
</script>
