<template>
  <section class="cta" id="opensource">
    <div class="wrap cta-in rv">
      <div class="eyebrow">{{ $t('cta.eyebrow') }}</div>
      <h2>{{ $t('cta.title') }}</h2>
      <p>{{ $t('cta.body') }}</p>
      <div class="cta-btns">
        <a class="btn primary" :href="links.github" target="_blank" rel="noopener"><SiteIcon name="github" solid />{{ $t('cta.github') }}</a>
        <a class="btn" :href="links.githubDocs" target="_blank" rel="noopener"><SiteIcon name="doc" />{{ $t('cta.docs') }}</a>
        <a class="btn ghost" :href="links.githubReleases" target="_blank" rel="noopener"><SiteIcon name="history" />{{ $t('cta.releases') }}</a>
      </div>
    </div>
  </section>
</template>

<script>
import SiteIcon from '@/website/src/components/SiteIcon.vue';
import { LINKS } from '@/website/src/config.js';

export default {
  name: 'CtaSection',
  components: { SiteIcon },
  data() {
    return { links: LINKS };
  },
};
</script>
