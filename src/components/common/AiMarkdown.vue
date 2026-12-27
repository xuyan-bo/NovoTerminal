<script>
import { h, markRaw } from 'vue';
import { api } from '@/src/store';
import { t } from '@/src/i18n';
import { parseMarkdown, safeHref } from '@/src/lib/markdown';
import MarkdownWorker from '@/src/lib/markdownWorker.js?worker';

/** 需要按块级元素渲染的 token，其余在列表项里当行内内容处理。 */
const BLOCK_TYPES = ['paragraph', 'heading', 'code', 'blockquote', 'table', 'hr'];
const WORKER_THRESHOLD = 20000;
const queuedParses = new Set();
let parseWorker = null;
let parsingView = null;
let workerIdleTimer = null;

function stopParseWorker() {
  clearTimeout(workerIdleTimer);
  workerIdleTimer = null;
  parseWorker?.terminate();
  parseWorker = null;
}

function finishParse(worker, tokens, failed) {
  if (parseWorker !== worker || !parsingView) return;
  const view = parsingView;
  parsingView = null;
  if (failed) stopParseWorker();
  view.finishWorkerParse(tokens, failed);
  pumpParses();
  if (parsingView || !parseWorker) return;
  if (view.cursor) workerIdleTimer = setTimeout(stopParseWorker, 1000);
  else stopParseWorker();
}

function pumpParses() {
  while (!parsingView && queuedParses.size) {
    clearTimeout(workerIdleTimer);
    workerIdleTimer = null;
    const view = queuedParses.values().next().value;
    queuedParses.delete(view);
    if (view.pendingText !== null) {
      view._parsing = view.pendingText;
      view.pendingText = null;
    }
    parsingView = view;
    try {
      if (!parseWorker) {
        const worker = new MarkdownWorker();
        parseWorker = worker;
        worker.onmessage = ({ data }) => finishParse(worker, data, false);
        worker.onerror = worker.onmessageerror = () => finishParse(worker, null, true);
      }
      parseWorker.postMessage(view._parsing);
    } catch (_) {
      parsingView = null;
      stopParseWorker();
      view.finishWorkerParse(null, true);
    }
  }
}
/**
 * 流式正文每 16ms 追加一次，若每次追加都全量重解析，整段输出就是 O(n²)。
 * 按文本长度分档：短回答直接跟拍（打字机才逐字可见），长文本才拉开间隔控制开销。
 */
function parseGap(len) {
  if (len < 6000) return 0;
  if (len < WORKER_THRESHOLD) return 32;
  return 80;
}
/** 复制按钮的「已复制」提示停留时长。 */
const COPIED_MS = 1200;

export default {
  name: 'AiMarkdown',
  props: {
    text: { type: String, default: '' },
    /** 正文还在流式输出：在最后一个块的末尾画光标，解析按拍节流。 */
    cursor: { type: Boolean, default: false },
  },
  data() {
    const text = this.text || '';
    const deferred = text.length >= WORKER_THRESHOLD && typeof Worker === 'function';
    return {
      // 短消息立即显示，长文本由 Worker 解析后提交。
      source: deferred ? '' : text,
      workerTokens: null,
      copiedKey: null,
      parseTimer: null,
      pendingText: deferred ? text : null,
      parsedAt: 0,
      copyTimer: null,
    };
  },
  computed: {
    tokens() {
      return this.workerTokens ?? parseMarkdown(this.source);
    },
  },
  watch: {
    text(v) {
      this.schedule(v);
    },
    // 打字结束：把还在排队的那一版立刻解析出来，否则光标已收、正文还缺一截
    cursor(v) {
      if (!v) this.commit();
    },
  },
  created() {
    this._parsing = null;
    this._workerFailed = false;
  },
  mounted() {
    if (this.pendingText !== null) this.commit();
  },
  beforeUnmount() {
    if (this.parseTimer) clearTimeout(this.parseTimer);
    if (this.copyTimer) clearTimeout(this.copyTimer);
    queuedParses.delete(this);
    if (parsingView === this) {
      parsingView = null;
      stopParseWorker();
      queueMicrotask(pumpParses);
    }
    this._parsing = null;
  },
  render() {
    return h('div', { class: 'md' }, this.blocks(this.tokens, this.cursorNode()));
  },
  methods: {
    schedule(v) {
      this.pendingText = v;
      this.scheduleParse();
    },
    scheduleParse() {
      if (this._parsing !== null || this.pendingText === null || this.parseTimer) return;
      const gap = this.cursor ? parseGap(this.pendingText.length) : 0;
      const due = this.parsedAt + gap - Date.now();
      if (due <= 0) {
        this.commit();
        return;
      }
      this.parseTimer = setTimeout(() => {
        this.parseTimer = null;
        this.commit();
      }, due);
    },
    commit() {
      if (this.parseTimer) {
        clearTimeout(this.parseTimer);
        this.parseTimer = null;
      }
      if (this._parsing !== null) return;
      const v = this.pendingText;
      this.pendingText = null;
      if (typeof v !== 'string' || v === this.source) return;
      if (v.length < WORKER_THRESHOLD || !this.parseInWorker(v)) this.applyParsed(v);
    },
    parseInWorker(text) {
      if (this._workerFailed || typeof Worker !== 'function') return false;
      this._parsing = text;
      queuedParses.add(this);
      pumpParses();
      return true;
    },
    finishWorkerParse(tokens, failed) {
      const parsed = this._parsing;
      this._parsing = null;
      if (failed) {
        this._workerFailed = true;
        this.pendingText ??= parsed;
        this.commit();
        return;
      }
      if (this.pendingText === null || (this.cursor && this.pendingText.startsWith(parsed))) {
        this.applyParsed(parsed, tokens);
      }
      this.scheduleParse();
    },
    applyParsed(text, tokens = null) {
      this.source = text;
      this.workerTokens = tokens ? markRaw(tokens) : null;
      this.parsedAt = Date.now();
    },
    cursorNode() {
      return this.cursor ? h('span', { key: 'cur', class: 'md-cursor' }) : null;
    },
    blocks(list, tail) {
      const arr = list || [];
      return arr.map((token, i) => this.block(token, i, tail && i === arr.length - 1 ? tail : null));
    },
    block(token, key, tail) {
      const children = () => {
        const kids = this.inline(token.tokens || [{ type: 'text', text: token.text }]);
        if (tail) kids.push(tail);
        return kids;
      };
      switch (token.type) {
        case 'paragraph':
          return h('p', { key, class: 'md-p' }, children());
        case 'heading': {
          const depth = Math.min(Math.max(token.depth || 1, 1), 6);
          return h('h' + depth, { key, class: ['md-h', 'md-h' + depth] }, children());
        }
        case 'code':
          return this.code(token, key, tail);
        case 'blockquote':
          return h('blockquote', { key, class: 'md-quote' }, this.blocks(token.tokens, tail));
        case 'list':
          return this.list(token, key, tail);
        case 'table':
          // 表格/分隔线里塞不进行内光标，把它当兄弟节点接在后面
          return tail ? [this.table(token, key), tail] : this.table(token, key);
        case 'hr':
          return tail ? [h('hr', { key, class: 'md-hr' }), tail] : h('hr', { key, class: 'md-hr' });
        // 模型直接写出的 html 与未识别类型一律当纯文本插值，不解析成元素
        default: {
          const kids = [this.textOf(token)];
          if (tail) kids.push(tail);
          return h('p', { key, class: 'md-p' }, kids);
        }
      }
    },
    /** 代码围栏：右上角标语言，悬停出复制按钮。 */
    code(token, key, tail) {
      const lang = String(token.lang || '').trim().split(/\s+/)[0] || '';
      const copied = this.copiedKey === key;
      const bar = h('div', { class: 'md-code-bar' }, [
        lang ? h('span', { class: 'md-code-lang' }, lang) : null,
        h('button', {
          type: 'button',
          class: ['md-code-copy', copied ? 'is-done' : ''],
          title: t('ai.copyCode'),
          onClick: () => this.copyCode(token.text || '', key),
        }, copied ? t('ai.editCopied') : t('ai.copyCode')),
      ]);
      return h('div', { key, class: 'md-code-wrap' }, [
        bar,
        h('pre', { class: 'md-code' }, token.text),
        tail,
      ]);
    },
    async copyCode(text, key) {
      if (!api.clipboardWriteText) return;
      let copied;
      try {
        copied = await api.clipboardWriteText(text);
      } catch (_) {
        copied = false;
      }
      if (copied !== true) {
        if (this.copiedKey === key) {
          clearTimeout(this.copyTimer);
          this.copiedKey = null;
          this.copyTimer = null;
        }
        this.$message?.error(t('ai.copyFailed'));
        return;
      }
      this.copiedKey = key;
      if (this.copyTimer) clearTimeout(this.copyTimer);
      this.copyTimer = setTimeout(() => {
        this.copiedKey = null;
        this.copyTimer = null;
      }, COPIED_MS);
    },
    list(token, key, tail) {
      // Vue 3 的 h 不再支持嵌套 attrs 字段，起始序号直接作为元素属性传入
      const props = { key, class: ['md-list', token.ordered ? 'md-list-ol' : null] };
      if (token.ordered && token.start > 1) props.start = String(token.start);
      const items = token.items || [];
      return h(token.ordered ? 'ol' : 'ul', props,
        items.map((item, i) => this.listItem(item, i, tail && i === items.length - 1 ? tail : null)));
    },
    listItem(item, key, tail) {
      const kids = [];
      const list = (item.tokens || []).filter((token) => token.type !== 'space');
      for (let i = 0; i < list.length; i++) {
        const token = list[i];
        const last = tail && i === list.length - 1 ? tail : null;
        if (token.type === 'list') kids.push(this.list(token, 'l' + key + kids.length, last));
        else if (token.type === 'text') kids.push(...this.withTail(this.inline(token.tokens || [{ type: 'text', text: token.text }]), last));
        else if (BLOCK_TYPES.includes(token.type)) kids.push(this.block(token, 'b' + key + kids.length, last));
        else kids.push(...this.withTail(this.inline([token]), last));
      }
      return h('li', { key }, kids);
    },
    withTail(list, tail) {
      if (tail) list.push(tail);
      return list;
    },
    table(token, key) {
      const cells = (row, tag) =>
        (row || []).map((cell, i) =>
          h(tag, {
            key: i,
            style: token.align && token.align[i] ? { textAlign: token.align[i] } : null,
          }, this.inline(cell.tokens || [{ type: 'text', text: cell.text }]))
        );
      return h('table', { key, class: 'md-table' }, [
        h('thead', [h('tr', cells(token.header, 'th'))]),
        h('tbody', (token.rows || []).map((row, r) => h('tr', { key: r }, cells(row, 'td')))),
      ]);
    },
    inline(list) {
      return (list || []).map((token, i) => this.inlineToken(token, i));
    },
    inlineToken(token, key) {
      const children = () => this.inline(token.tokens || [{ type: 'text', text: token.text }]);
      switch (token.type) {
        case 'strong':
          return h('b', { key }, children());
        case 'em':
          return h('em', { key }, children());
        case 'del':
          return h('s', { key }, children());
        case 'codespan':
          return h('code', { key, class: 'md-i-code' }, token.text);
        case 'br':
          return h('br', { key });
        case 'checkbox':
          return h('span', { key, class: ['md-box', token.checked ? 'is-checked' : null] });
        case 'link':
          return safeHref(token.href) ? this.link(key, token.href, children()) : h('span', { key }, children());
        // 面板里不为模型给的图片发起网络请求，退化成可点击的文字
        case 'image':
          return safeHref(token.href) ? this.link(key, token.href, [token.text || token.href]) : h('span', { key }, token.text || '');
        default:
          return h('span', { key }, this.textOf(token));
      }
    },
    link(key, href, children) {
      const url = safeHref(href);
      // Vue 3 的事件监听是平铺的 onClick，不再套 on: {}
      return h('a', {
        key,
        class: 'md-link',
        onClick: (e) => {
          e.preventDefault();
          if (api.openExternal) api.openExternal(url);
        },
      }, children);
    },
    textOf(token) {
      return typeof token.text === 'string' ? token.text : '';
    },
  },
};
</script>

<style scoped>
.md {
  display: block;
}
.md-p {
  margin: 0 0 10px;
  line-height: 1.85;
  word-break: break-word;
}
.md-p:last-child {
  margin-bottom: 0;
}
.md-h {
  margin: 18px 0 8px;
  font-weight: 600;
  line-height: 1.5;
}
.md-h1 {
  font-size: calc(16px * var(--fs-scale));
}
.md-h2 {
  font-size: calc(15px * var(--fs-scale));
}
.md-h3,
.md-h4,
.md-h5,
.md-h6 {
  font-size: calc(14px * var(--fs-scale));
}
.md:first-child .md-h:first-child {
  margin-top: 0;
}
.md-list {
  margin: 0 0 10px;
  padding-left: 18px;
  line-height: 1.85;
}
.md-list li {
  margin: 3px 0;
}
.md-list li > .md-p {
  margin: 0;
}
.md-quote {
  margin: 0 0 6px;
  padding: 2px 0 2px 10px;
  border-left: 2px solid color-mix(in srgb, var(--border) 90%, transparent);
  color: var(--text-2);
  line-height: 1.7;
}
.md-hr {
  border: none;
  border-top: 1px solid color-mix(in srgb, var(--border) 80%, transparent);
  margin: 8px 0;
}
/* 代码块外壳只负责定位语言标签与复制按钮，滚动仍在内层 pre 上 */
.md-code-wrap {
  position: relative;
  margin: 0 0 12px;
}
.md-code-wrap .md-code {
  margin: 0;
}
.md-code-bar {
  position: absolute;
  top: 5px;
  right: 6px;
  display: flex;
  align-items: center;
  gap: 6px;
}
.md-code-lang {
  font-family: var(--font-mono);
  font-size: calc(10px * var(--fs-scale));
  color: var(--text-3);
  letter-spacing: 0.3px;
  text-transform: lowercase;
}
.md-code-copy {
  padding: 1px 6px;
  border: 1px solid var(--border);
  border-radius: var(--r-ctl);
  background: var(--bg-app);
  color: var(--text-2);
  font-size: calc(10px * var(--fs-scale));
  line-height: 1.6;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s;
}
.md-code-wrap:hover .md-code-copy,
.md-code-copy.is-done,
.md-code-copy:focus-visible {
  opacity: 1;
}
.md-code-copy:hover {
  color: var(--text);
  border-color: var(--border-strong);
}
.md-code {
  margin: 0 0 12px;
  padding: 12px 14px;
  background: var(--bg-app);
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  font-family: var(--font-mono);
  font-size: calc(12px * var(--fs-scale));
  line-height: 1.75;
  white-space: pre;
  overflow-x: auto;
  color: var(--text);
}
.md-code::-webkit-scrollbar {
  height: 6px;
}
.md-code::-webkit-scrollbar-track {
  background: transparent;
}
.md-code::-webkit-scrollbar-thumb {
  background: var(--border);
  border-radius: 3px;
}
.md-code::-webkit-scrollbar-thumb:hover {
  background: var(--text-3);
}
.md-cursor {
  display: inline-block;
  width: 6px;
  height: 12px;
  margin-left: 2px;
  background: var(--accent);
  vertical-align: -1px;
  animation: md-blink 1s steps(1) infinite;
}
@keyframes md-blink {
  50% {
    opacity: 0;
  }
}
.md-table {
  width: 100%;
  margin: 0 0 7px;
  border-collapse: collapse;
  font-size: calc(12px * var(--fs-scale));
  table-layout: auto;
}
.md-table th,
.md-table td {
  padding: 3px 7px;
  border: 1px solid color-mix(in srgb, var(--border) 90%, transparent);
  text-align: left;
  word-break: break-word;
}
.md-table th {
  background: var(--bg-app);
  border-bottom-color: var(--border-strong);
  font-weight: 700;
  color: var(--text-2);
}
.md-box {
  display: inline-block;
  width: 10px;
  height: 10px;
  margin-right: 5px;
  border: 1px solid var(--text-3);
  border-radius: 2px;
  vertical-align: -1px;
}
.md-box.is-checked {
  background: var(--accent);
  border-color: var(--accent);
}
.md b {
  font-weight: 700;
}
.md em {
  font-style: italic;
}
.md s {
  text-decoration: line-through;
  color: var(--text-2);
}
.md code.md-i-code {
  font-family: var(--font-mono);
  font-size: calc(12px * var(--fs-scale));
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--bg-sunken);
  white-space: pre-wrap;
}
.md a.md-link {
  color: var(--accent);
  text-decoration: none;
  cursor: pointer;
}
.md a.md-link:hover {
  text-decoration: underline;
}
</style>
