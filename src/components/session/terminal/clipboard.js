import { api, unwrap, connectionErrorMessage } from '@/src/store';
import { t } from '@/src/i18n';

export default {
  /**
   * 快捷键「内容操作」在终端上的实现。返回 false 表示这次没消费该按键，
   * 分发层就不会拦下它，按键继续走 xterm 自己的处理。
   */
  buildContentTarget() {
    return {
      copy: () => {
        const term = this.term;
        if (!term || !term.hasSelection || !term.hasSelection()) return false;
        this.copySelection(term.getSelection());
        return true;
      },
      paste: () => {
        this.pasteFromClipboard();
        return true;
      },
      selectAll: () => {
        if (!this.term) return false;
        this.term.selectAll();
        return true;
      },
      clear: () => {
        if (!this.term) return false;
        this.term.clear();
        return true;
      },
      find: () => {
        this.openFind();
        return true;
      },
      dismiss: () => {
        if (!this.findOpen) return false;
        this.closeFind();
        return true;
      },
    };
  },
  async sendInput(data, binary = false) {
    // 回放历史期间 xterm 会重新解析其中的设备查询（DA/DSR/OSC 颜色、DECRQM），
    // 应答经 onData 回流就成了「凭空输入」，必须在回放窗口内丢掉
    if (this._replayPending > 0) return;
    const sid = this.liveSessionId;
    if (!sid || this.status !== 'ready') return;
    try {
      const write = binary ? api.sshWriteBinary : api.sshWrite;
      unwrap(await write(sid, data));
      if (this.liveSessionId === sid) this.statusDetail = '';
    } catch (error) {
      if (this.liveSessionId === sid && !this._disposed) this.statusDetail = connectionErrorMessage(error);
    }
  },
  async onTermContextmenu(e) {
    e.preventDefault();
    e.stopPropagation();
    const term = this.term;
    if (!term) return;
    const hasSel = !!(term.hasSelection && term.hasSelection());
    this._ctxSel = hasSel ? term.getSelection() : '';
    this._ctxPoint = { x: e.clientX, y: e.clientY };
    const clip = await this.readClipboardText();
    if (this._disposed || !this.$refs.termCtx) return;
    const items = [
      { label: t('term.find'), icon: 'Search', action: 'find' },
      { sep: true },
      { label: t('term.copy'), icon: 'DocumentCopy', action: 'copy', disabled: !hasSel, hint: t('term.copyNoSel') },
      { label: t('term.paste'), icon: 'DocumentAdd', action: 'paste', disabled: clip === '', hint: t('clipboard.empty') },
      { label: t('term.selectAll'), icon: 'Finished', action: 'selectAll' },
      { label: t('term.clear'), icon: 'Delete', action: 'clear' },
    ];
    if (this.aiConfigured) {
      items.push({ sep: true });
      items.push({ label: t('term.aiTranslate'), icon: 'MagicStick', action: 'aiTranslate', ai: true, disabled: !hasSel, hint: t('term.aiNoSel') });
      items.push({ label: t('term.aiExplain'), icon: 'Reading', action: 'aiExplain', ai: true, disabled: !hasSel, hint: t('term.aiNoSel') });
    }
    this.$refs.termCtx.open(e, items);
  },
  onTermCtxSelect(item) {
    const term = this.term;
    if (!term || !item) return;
    if (item.action === 'copy') this.copySelection(term.getSelection());
    else if (item.action === 'paste') this.pasteFromClipboard();
    else if (item.action === 'selectAll') term.selectAll();
    else if (item.action === 'clear') this.clearScreen();
    else if (item.action === 'find') this.openFind();
    else if (item.action === 'aiTranslate' || item.action === 'aiExplain') {
      if (this.temporary) return;
      const text = this._ctxSel || '';
      if (!text.trim()) return;
      const point = this._ctxPoint || { x: 0, y: 0 };
      this.aiPopover = {
        key: Date.now(),
        mode: item.action === 'aiTranslate' ? 'translate' : 'explain',
        text,
        x: point.x,
        y: point.y,
      };
    }
  },
  /** 返回 '' 表示确认剪贴板为空（粘贴置灰）；null 表示读不了或无桥接，不置灰。 */
  async readClipboardText() {
    if (!api.clipboardReadText) return null;
    try {
      const text = await api.clipboardReadText();
      return typeof text === 'string' ? text : '';
    } catch (_) {
      return null;
    }
  },
  /** 只清本地显示（视口 + 回滚缓冲）并把光标拉回首行，不向 shell 发命令。 */
  clearScreen() {
    const term = this.term;
    if (!term) return;
    term.write('\x1b[2J\x1b[3J\x1b[H');
    if (this.findOpen && this.findText) this.runFind(false);
  },
  async copySelection(text) {
    const value = String(text || '');
    if (!value) return;
    try {
      if (api.clipboardWriteText) {
        const ok = await api.clipboardWriteText(value);
        if (ok) {
          this.$message.success(this.$t('clipboard.copied'));
          return;
        }
      }
    } catch (_) {}
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(value);
        this.$message.success(this.$t('clipboard.copied'));
        return;
      }
    } catch (_) {}
    try {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      this.$message.success(this.$t('clipboard.copied'));
    } catch (err) {
      this.$message.error(this.$t('clipboard.copyFail'));
    }
  },
  async pasteFromClipboard() {
    const { term, liveSessionId } = this;
    const version = this._connectVersion;
    const current = () => !this._disposed && this.term === term
      && this.liveSessionId === liveSessionId && this._connectVersion === version;
    if (!term || !liveSessionId) return;
    let text = '';
    try {
      if (api.clipboardReadText) {
        const raw = await api.clipboardReadText();
        // 主进程出错时回包是 { __error, message, code } 对象，真值但不是文本，直接粘贴会变成 "[object Object]"
        text = typeof raw === 'string' ? raw : '';
      }
    } catch (_) {
      text = '';
    }
    if (!current()) return;
    if (!text) {
      try {
        if (navigator.clipboard && navigator.clipboard.readText) {
          text = await navigator.clipboard.readText();
        }
      } catch (_) {
        text = '';
      }
    }
    if (!current()) return;
    if (!text) {
      this.$message.warning(this.$t('clipboard.empty'));
      return;
    }
    // Prefer term.paste (handles \n → CR for shell)
    try {
      if (typeof term.paste === 'function') {
        term.paste(text);
        // term.paste 会把粘贴内容留成选区高亮（原生 Ctrl+V 由 selectionchange 自动清，这里没有），粘贴完即清
        try {
          term.clearSelection();
        } catch (_) {}
      } else {
        await this.sendInput(text.replace(/\r?\n/g, '\r'));
      }
    } catch (err) {
      this.$message.error(this.$t('clipboard.pasteFail'));
    }
  },
};
