import { createApp } from 'vue';
import App from '@/website/src/App.vue';
import { t, siteState, toggleLocale } from '@/website/src/i18n/index.js';
import '@/website/src/styles/main.css';

const app = createApp(App);
app.config.globalProperties.$t = t;
app.config.globalProperties.$i18n = siteState;
app.config.globalProperties.$toggleLocale = toggleLocale;
app.mount('#app');
