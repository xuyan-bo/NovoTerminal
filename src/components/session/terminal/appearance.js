import { findAsset, store } from '@/src/store';
import { sshThemeToXterm, resolveTerminalTheme } from '@/src/constants';
import { hexToRgba, UI_OPACITY_MIN } from '@/src/lib/appearance';

export default {
  /** 本资产当前访问方式的 advanced（SSH / Telnet 共用终端配色与回滚行数） */
  methodAdvanced() {
    const hit = findAsset(this.assetId);
    const methods = hit && hit.asset.methods;
    return (methods && methods[this.methodId] && methods[this.methodId].advanced) || {};
  },
  /** 终端配色已统一到设置里，所有会话共用一套（旧资产级配色不再读取） */
  getAssetTheme() {
    return resolveTerminalTheme((store.snapshot.settings || {}).terminalTheme);
  },
  /**
   * 终端实际使用的配色（不含透明度折算）。
   * 背景只由 .ssh-term 画一层（带设置里的不透明度），xterm 自身背景全透明：
   * 否则画布 / viewport / 外层容器会叠出多层半透明，顶部 fit 余量（画布之外）
   * 会比终端主体浅一截，看起来像终端上面空了一块。
   */
  surfaceTheme(colors) {
    const theme = sshThemeToXterm(colors || this.getAssetTheme());
    const rawOpacity = Number((store.snapshot.settings || {}).uiOpacity);
    const base = Math.min(1, Math.max(UI_OPACITY_MIN, Number.isFinite(rawOpacity) ? rawOpacity : 1));
    this._surfaceBg = hexToRgba(theme.background, base);
    return theme;
  },
  /** 交给 xterm 的主题：底色透明，避免和容器背景叠成两层 */
  xtermTheme(theme) {
    return { ...theme, background: 'rgba(0,0,0,0)' };
  },
  /** Sync CSS background + xterm theme so both render surfaces match */
  syncSurface(colors) {
    const theme = this.surfaceTheme(colors);
    this._xtermTheme = theme;
    const bg = this._surfaceBg || '#000000';
    const el = this.$refs.wrapEl;
    if (el) el.style.setProperty('--ssh-bg', bg);
    // 底色层直接写内联色值，不依赖 CSS 变量继承：全屏后变量在个别环境下取不到
    const tint = this.$refs.tintEl;
    if (tint) tint.style.backgroundColor = bg;
    if (this.term) {
      try {
        // xterm 6: assigning options.theme triggers a repaint; setOption('theme') does not
        const xt = this.xtermTheme(theme);
        // 全屏时底色由 xterm 画，这里不能又还原成透明
        if (this.isFullscreen) xt.background = bg;
        this.term.options.theme = xt;
      } catch (_) {}
    }
    if (this.isFullscreen) this.applyFsBackground();
    return theme;
  },
  /**
   * 全屏时把终端底色交给 xterm 自己画：全屏元素进入 top layer 后，
   * 靠外层/兄弟节点铺的底色层在部分环境下不渲染，xterm 一定在渲染树里。
   * 全屏同时让 xterm 铺满整个终端区域，这样 fit 余量与网格区是同一层底色。
   */
  applyTermSurface(on) {
    if (!this.term || !this._xtermTheme) return;
    const theme = this._xtermTheme;
    const bg = on ? (this._surfaceBg || theme.background) : 'rgba(0, 0, 0, 0)';
    try {
      this.term.options.theme = { ...theme, background: bg };
    } catch (_) {}
    if (on) this.applyFsBackground();
    // 进出全屏都会改 .xterm 的高度策略，下一帧重新 fit，否则行数与可见高度对不上
    this.$nextTick(() => {
      try { this.fit && this.fit.fit(); } catch (_) {}
    });
  },
  /**
   * 全屏底层按窗口内的实际叠加链重建：窗口内终端区域下面是
   * 「背景图 → 祖先链各层半透明底色 → 终端底色」，全屏元素脱离页面后这些祖先层都不在了，
   * 只铺一张背景图会少掉几层半透明，看起来比窗口内更透。
   * 这里把祖先链上带背景的层逐个拍成渐变层，按原顺序叠在背景图之上。
   */
  applyFsBackground() {
    const bgEl = this.$refs.fsBgEl;
    const termEl = this.$refs.termEl;
    if (!bgEl || !termEl) return;
    const layers = [];
    let el = termEl.parentElement;
    while (el) {
      const color = getComputedStyle(el).backgroundColor;
      if (color && color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent') layers.push(color);
      if (el === document.body) break;
      el = el.parentElement;
    }
    // 收集顺序是从内到外，background-image 的第一层在最上，正好保持原有的叠放次序
    const images = layers.map((c) => `linear-gradient(${c}, ${c})`);
    images.push('var(--app-bg-image, none)');
    const count = layers.length;
    bgEl.style.backgroundImage = images.join(', ');
    bgEl.style.backgroundSize = [...Array(count).fill('100% 100%'), 'cover'].join(', ');
    bgEl.style.backgroundPosition = [...Array(count).fill('center'), 'center'].join(', ');
    bgEl.style.backgroundRepeat = [...Array(count).fill('no-repeat'), 'no-repeat'].join(', ');
  },
};
