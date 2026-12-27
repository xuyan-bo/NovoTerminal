function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
/** 高亮色按当前终端底色亮度分深浅两套；registerDecoration 只收 #RRGGBB。 */
function findDecorations(background) {
  const light = isLightColor(background);
  return light
    ? {
      matchBackground: '#e8eef6',
      matchBorder: '#909399',
      matchOverviewRuler: '#409eff',
      activeMatchBackground: '#f3b33d',
      activeMatchBorder: '#e6a23c',
      activeMatchColorOverviewRuler: '#e6a23c',
    }
    : {
      matchBackground: '#243041',
      matchBorder: '#5c6b80',
      matchOverviewRuler: '#409eff',
      activeMatchBackground: '#e6a23c',
      activeMatchBorder: '#e6a23c',
      activeMatchColorOverviewRuler: '#e6a23c',
    };
}
function isLightColor(hex) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return false;
  let s = m[1];
  if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
  const r = parseInt(s.slice(0, 2), 16);
  const g = parseInt(s.slice(2, 4), 16);
  const b = parseInt(s.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.6;
}

export function searchQuery(text, { findRegex, findWord, findCase }, background) {
  // addon 0.15 的 wholeWord 有缺陷（一行只查首个出现位置），全词改用零宽边界正则自实现，
  // 计数与跳转走同一条 regex 路径才一致；词边界按 \w（字母数字下划线）判定。
  const useRegex = findRegex || findWord;
  let pattern = text;
  if (useRegex) {
    pattern = findRegex ? text : escapeRegExp(text);
    if (findWord) pattern = '(?<![A-Za-z0-9_])' + pattern + '(?![A-Za-z0-9_])';
  }
  const opts = { caseSensitive: findCase, regex: useRegex, decorations: findDecorations(background) };
  return { pattern, opts };
}
