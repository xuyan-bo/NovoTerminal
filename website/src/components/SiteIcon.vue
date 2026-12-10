<template>
  <svg class="icon" :class="{ solid }" aria-hidden="true"><use :href="`#i-${name}`" /></svg>
</template>

<script>
export default {
  name: 'SiteIcon',
  props: {
    name: { type: String, required: true },
    solid: { type: Boolean, default: false },
  },
};
</script>
