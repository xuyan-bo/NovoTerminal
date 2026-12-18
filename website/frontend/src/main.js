import { createApp } from 'vue';
import App from '@/website/frontend/src/App.vue';
import { t, siteState, toggleLocale } from '@/website/frontend/src/i18n/index.js';
import { trackVisit } from '@/website/frontend/src/track.js';
import '@/website/frontend/src/styles/main.css';

const app = createApp(App);
app.config.globalProperties.$t = t;
app.config.globalProperties.$i18n = siteState;
app.config.globalProperties.$toggleLocale = toggleLocale;
app.mount('#app');

if (document.readyState === 'complete') {
  trackVisit();
} else {
  window.addEventListener('load', trackVisit, { once: true });
}
