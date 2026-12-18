<template>
  <section class="section" id="ai">
    <div class="wrap spotlight">
      <div class="spotlight-copy rv">
        <div class="eyebrow">{{ $t('ai.eyebrow') }}</div>
        <h2>{{ $t('ai.title') }}</h2>
        <p>{{ $t('ai.body') }}</p>
        <div class="perm-list">
          <div v-for="perm in perms" :key="perm.k" class="perm">
            <span class="k">{{ perm.k }}</span>
            <div>
              <h4>{{ perm.h }}</h4>
              <p>{{ perm.p }}</p>
            </div>
          </div>
        </div>
      </div>
      <div class="spotlight-shot rv">
        <img :src="shot" :alt="$t('hero.shots.ai.alt')" loading="lazy" />
      </div>
    </div>
  </section>
</template>

<script>
import { AI_SHOT } from '@/website/src/data/shots.js';

export default {
  name: 'AiSection',
  data() {
    return { shot: AI_SHOT };
  },
  computed: {
    perms() {
      return this.$t('ai.perms') || [];
    },
  },
};
</script>
