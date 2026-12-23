<template>
  <footer>
    <div class="wrap foot-bar">
      <div class="foot-meta">
        <a class="foot-icp" href="https://beian.miit.gov.cn/" target="_blank" rel="noopener">{{ $t('footer.icp') }}</a>
        <span>{{ $t('footer.copyright', { year }) }}</span>
      </div>
      <div class="foot-side">
        <span class="foot-sign"><span class="foot-logo"><SiteIcon name="logo" /></span>NovoTerminal</span>
        <span class="foot-tag">{{ $t('footer.tagline') }}</span>
      </div>
    </div>
  </footer>
</template>

<script>
import SiteIcon from '@/website/frontend/src/components/SiteIcon.vue';

export default {
  name: 'SiteFooter',
  components: { SiteIcon },
  data() {
    return { year: new Date().getFullYear() };
  },
};
</script>
