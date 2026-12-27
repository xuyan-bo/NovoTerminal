import { store } from '@/src/store';

export default {
  /**
   * 输出到达时如果页签没在显示（切到了别的页签、所在区域未激活），把页签状态点标成「有变动」。
   * 用户切回来、点它即清除；只改点的颜色，不加感叹号。
   */
  markTabActivity() {
    const tab = store.tabs.find((t) => t.id === this.sessionId);
    if (!tab || tab.activity || this.isWatched()) return;
    tab.activity = true;
  },

  /**
   * 判定「正在看」只看这条终端是否真的显示在屏幕上，不看窗口焦点：
   * 页签显示着的时候即使去点了别的软件，屏幕上照样能看到新输出，不该被算成「没看到的内容」。
   * 读 DOM 可见性会打断渲染，按 250ms 缓存结果。
   */
  isWatched() {
    const now = Date.now();
    if (this._watchAt && now - this._watchAt < 250) return this._watched;
    this._watchAt = now;
    const el = this.$el;
    // v-show 隐藏与所在区域未激活时都没有 client rect；fixed 定位的全屏根节点仍有，所以不用 offsetParent
    const shown = !!(el && el.getClientRects && el.getClientRects().length);
    this._watched = shown;
    return this._watched;
  },

  /**
   * 页签点亮只认「真的有新内容」，不认「有字节到达」：窗口尺寸一变，远端 shell 会把提示符
   * 原地重画一遍，字节到了但屏幕上并没有多出任何东西，这时不该点蓝。
   * 记下写入前光标所在行的绝对行号与那一行的文本，写完再比一次。
   */
  activityMark() {
    const buf = this.term && this.term.buffer.active;
    if (!buf) return null;
    const absY = buf.baseY + buf.cursorY;
    return { baseY: buf.baseY, absY, line: this.lineTextAt(absY) };
  },

  lineTextAt(absY) {
    const buf = this.term && this.term.buffer.active;
    const line = buf && buf.getLine(absY);
    return line ? line.translateToString(true) : '';
  },

  commitActivity(mark) {
    if (!mark || this._disposed || !this.term) return;
    const buf = this.term.buffer.active;
    const absY = buf.baseY + buf.cursorY;
    // 只有内容真的滚进回滚区（baseY 增长）或当前行被改写才算新输出；原地重绘两者都不变
    if (buf.baseY <= mark.baseY && absY === mark.absY && this.lineTextAt(absY) === mark.line) return;
    this.markTabActivity();
  },

  clearTabActivity() {
    this._watchAt = 0;
    const tab = store.tabs.find((t) => t.id === this.sessionId);
    if (tab && tab.activity) tab.activity = false;
  },

  /** 窗口重新聚焦时，正在看的这条页签不再算「有变动」。 */
  onWindowFocus() {
    this._watchAt = 0;
    if (this.isWatched()) this.clearTabActivity();
  },
};
