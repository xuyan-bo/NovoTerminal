import { createApp } from 'vue';
import App from './App.vue';
import { t, siteState, toggleLocale } from './i18n/index.js';
import './styles/main.css';

const app = createApp(App);
app.config.globalProperties.$t = t;
app.config.globalProperties.$i18n = siteState;
app.config.globalProperties.$toggleLocale = toggleLocale;
app.mount('#app');
