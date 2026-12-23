import { reactive } from 'vue';
import zh from '@/website/frontend/src/i18n/zh.js';
import en from '@/website/frontend/src/i18n/en.js';

const MESSAGES = { zh, en };
const LOCALE_KEY = 'novoterminal-site-locale';

function readLocale() {
  try {
    const saved = localStorage.getItem(LOCALE_KEY);
    if (saved === 'zh' || saved === 'en') return saved;
    return (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
  } catch (error) {
    return 'zh';
  }
}

export const siteState = reactive({ locale: readLocale() });

function resolve(dict, key) {
  return String(key)
    .split('.')
    .reduce((value, part) => (value === undefined || value === null ? value : value[part]), dict);
}

export function t(key, vars) {
  const dict = MESSAGES[siteState.locale] || MESSAGES.zh;
  let value = resolve(dict, key);
  if (value === undefined) value = resolve(MESSAGES.zh, key);
  if (typeof value !== 'string' || !vars) return value;
  return value.replace(/\{(\w+)\}/g, (match, name) => (vars[name] === undefined ? match : vars[name]));
}

export function applyDocumentMeta() {
  const meta = t('meta');
  document.documentElement.lang = siteState.locale === 'zh' ? 'zh-CN' : 'en';
  if (meta && meta.title) document.title = meta.title;
  const description = document.querySelector('meta[name="description"]');
  if (description && meta && meta.description) description.setAttribute('content', meta.description);
}

export function setLocale(code) {
  if (!MESSAGES[code]) return;
  siteState.locale = code;
  try {
    localStorage.setItem(LOCALE_KEY, code);
  } catch (error) {
    /* 隐私模式下写入失败时仅本次生效 */
  }
  applyDocumentMeta();
}

export function toggleLocale() {
  setLocale(siteState.locale === 'zh' ? 'en' : 'zh');
}

applyDocumentMeta();
