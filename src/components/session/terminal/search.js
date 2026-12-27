import { searchQuery } from '@/src/components/session/terminal/searchQuery';

export default {
  openFind() {
    this.findOpen = true;
    this.$nextTick(() => {
      const el = this.$refs.findInput;
      if (el) {
        el.focus();
        el.select();
      }
    });
  },
  closeFind() {
    this.findOpen = false;
    if (this._findDebounce) {
      clearTimeout(this._findDebounce);
      this._findDebounce = 0;
    }
    if (this.search) {
      try {
        this.search.clearDecorations();
      } catch (_) {}
    }
    this.findCount = 0;
    this.findIndex = -1;
    try {
      if (this.term) this.term.focus();
    } catch (_) {}
  },
  onFindInput() {
    if (this._findDebounce) clearTimeout(this._findDebounce);
    this._findDebounce = setTimeout(() => {
      this._findDebounce = 0;
      this.runFind(false);
    }, 120);
  },
  toggleFindCase() {
    this.findCase = !this.findCase;
    this.runFind(false);
  },
  toggleFindWord() {
    this.findWord = !this.findWord;
    this.runFind(false);
  },
  toggleFindRegex() {
    this.findRegex = !this.findRegex;
    this.runFind(false);
  },
  runFind(back) {
    const term = this.term;
    const search = this.search;
    if (!term || !search) return;
    const text = this.findText;
    if (!text) {
      this.findCount = 0;
      this.findIndex = -1;
      try {
        search.clearDecorations();
      } catch (_) {}
      return;
    }
    const { pattern, opts } = searchQuery(text, this, this._xtermTheme?.background);
    let ok = false;
    try {
      ok = back ? search.findPrevious(pattern, opts) : search.findNext(pattern, opts);
    } catch (_) {
      ok = false;
    }
    if (!ok) {
      this.findCount = 0;
      this.findIndex = -1;
    }
  },
};
