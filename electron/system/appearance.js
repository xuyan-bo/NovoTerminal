const { nativeTheme, BrowserWindow } = require('electron');
const { SETTING_THEMES, SETTING_FONT_SIZES, cleanOpacity, cleanHexColor, sanitizeTerminalTheme } = require('@/electron/store/settings');

/** 广播用的外观快照：三扇窗口都靠它同步主题色、背景与终端配色 */
function appearanceOf(settings) {
  const s = settings || {};
  return {
    theme: SETTING_THEMES.includes(s.theme) ? s.theme : 'system',
    bgPreset: String(s.bgPreset || '').slice(0, 40),
    bgCustom: cleanHexColor(s.bgCustom),
    accentColor: cleanHexColor(s.accentColor),
    accentCustom: cleanHexColor(s.accentCustom),
    bgImage: String(s.bgImage || '').slice(0, 120),
    fontSize: SETTING_FONT_SIZES.includes(s.fontSize) ? s.fontSize : 'normal',
    uiOpacity: cleanOpacity(s.uiOpacity),
    // 终端配色也随外观广播：其它窗口不重新拉设置，只能靠这条同步
    terminalTheme: sanitizeTerminalTheme(s.terminalTheme),
  };
}

module.exports = function createAppearance({ getStore, send }) {
  /** Settings zoom (percent) is applied to every window's webContents, incl. detached/sftp ones */
  function applyZoom() {
    const store = getStore();
    const z = Number(store.getSettings().zoom) || 100;
    const factor = Math.min(2, Math.max(0.5, z / 100));
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.setZoomFactor(factor);
    }
  }

  /** 首帧主题：窗口底色与启动画面都要用同一个值，避免「先深后浅」闪一下。 */
  function resolveInitialTheme() {
    const store = getStore();
    const theme = (store && store.getSettings && store.getSettings().theme) || 'system';
    const light = theme === 'light' || (theme === 'system' && !nativeTheme.shouldUseDarkColors);
    return light ? 'light' : 'dark';
  }

  /**
   * 系统标题栏跟随应用主题：Windows 的标题栏/窗口边框、macOS 的工具条与红绿灯底衬、Linux 的 GTK
   * 标题栏都由 Chromium 按 themeSource 决定明暗，不写这个值就只有「跟随系统」一种行为，应用切深色
   * 时顶上会压着一条浅色栏。必须写设置值（system/light/dark）而不是解析后的 light/dark，写成解析值
   * 会让 system 主题失去跟随系统的能力（shouldUseDarkColors 被自己写死）。
   * theme 传空时取已落盘的设置；返回真正写进去的值。
   */
  function applyNativeTheme(theme) {
    const store = getStore();
    const wanted = theme || (store && store.getSettings && store.getSettings().theme) || 'system';
    const source = SETTING_THEMES.includes(wanted) ? wanted : 'system';
    if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source;
    return source;
  }

  /**
   * 主题变更要落到每个已开窗口：子窗口的 store 不会自己重新读设置，只靠发起方 refresh() 只能刷新
   * 自己那一份。这里只广播主题，不落盘——设置页的预览和保存都走这条，取消时把已保存的值再发一次
   * 就退回去了。
   * preview 是设置页的临时预览：接收方只重贴样式，不能把它当已保存值写进本地快照。
   */
  function publishTheme(theme, appearance, preview) {
    const store = getStore();
    const source = applyNativeTheme(theme);
    const settings = store && store.getSettings ? store.getSettings() : {};
    send('theme:changed', {
      theme: source,
      preview: !!preview,
      // 预览时外观字段来自设置页表单，保存时直接读已落盘的设置
      appearance: appearance || { ...appearanceOf(settings), theme: source },
    });
    return source;
  }

  return { applyZoom, resolveInitialTheme, publishTheme, applyNativeTheme, appearanceOf };
};
