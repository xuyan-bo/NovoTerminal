<template>
  <section class="section cta" id="opensource">
    <div class="wrap cta-in rv">
      <div class="eyebrow">{{ $t('cta.eyebrow') }}</div>
      <h2>{{ $t('cta.title') }}</h2>
      <p>{{ $t('cta.body') }}</p>
      <div class="cta-btns">
        <a class="btn primary" :href="links.github" target="_blank" rel="noopener"><SiteIcon name="github" solid />{{ $t('cta.github') }}</a>
        <a class="btn" :href="links.gitee" target="_blank" rel="noopener"><SiteIcon name="gitee" />{{ $t('cta.gitee') }}</a>
        <a class="btn" :href="links.githubReleases" target="_blank" rel="noopener"><SiteIcon name="history" />{{ $t('cta.releases') }}</a>
      </div>
    </div>
  </section>
</template>

<script>
import SiteIcon from '@/website/frontend/src/components/SiteIcon.vue';
import { LINKS } from '@/website/frontend/src/config.js';

export default {
  name: 'CtaSection',
  components: { SiteIcon },
  data() {
    return { links: LINKS };
  },
};
</script>
