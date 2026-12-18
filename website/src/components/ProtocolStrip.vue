<template>
  <div class="strip">
    <div class="wrap strip-in">
      <div class="strip-label">{{ $t('strip.label') }}</div>
      <div class="proto-items">
        <div v-for="(item, index) in items" :key="item.name" class="proto-item">
          <SiteIcon :name="icons[index]" />{{ item.name }} <small>{{ item.note }}</small>
        </div>
      </div>
    </div>
  </div>
</template>

<script>
import SiteIcon from '@/website/src/components/SiteIcon.vue';

const ICONS = ['terminal', 'telnet', 'transfer', 'display', 'vnc'];

export default {
  name: 'ProtocolStrip',
  components: { SiteIcon },
  data() {
    return { icons: ICONS };
  },
  computed: {
    items() {
      return this.$t('strip.items') || [];
    },
  },
};
</script>
