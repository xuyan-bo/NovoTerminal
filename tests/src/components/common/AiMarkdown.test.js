/**
 * AiMarkdown 是纯 render 函数组件，AI 面板的正文全靠它出字。
 * 这里用 SSR 把它渲染成字符串：只要 render 的 h 用错（例如迁回 Vue 2 的 render(h) 写法），
 * 组件会渲染成空标签而不报错，正文就在界面上静默消失——正是这个测试要盯住的东西。
 */
import { describe, it, expect, vi } from 'vitest';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import AiMarkdown from '@/src/components/common/AiMarkdown.vue';
import { api } from '@/src/store';

vi.mock('@/src/store', () => ({ api: { clipboardWriteText: vi.fn() } }));
const { worker } = vi.hoisted(() => ({ worker: { postMessage: vi.fn(), terminate: vi.fn() } }));
vi.mock('@/src/lib/markdownWorker.js?worker', () => ({ default: function MarkdownWorker() { return worker; } }));

/** scoped 样式会给每个元素加 data-v-xxx，断言只关心结构，先抹掉。 */
const render = async (text) =>
  (await renderToString(createSSRApp({ render: () => h(AiMarkdown, { text }) })))
    .replace(/ data-v-[0-9a-z]+/g, '');

describe('AiMarkdown', () => {
  it('段落与行内强调', async () => {
    const html = await render('你好，**世界**');
    expect(html).toContain('<p class="md-p">');
    expect(html).toContain('<b><span>世界</span></b>');
    expect(html).toContain('你好，');
  });

  it('代码块保留原文', async () => {
    expect(await render('```\nls -l\n```')).toContain('<pre class="md-code">ls -l</pre>');
  });

  it.each([false, true])('初次载入长历史正文也使用 Worker，失败时同步回落 (%s)', (failed) => {
    vi.stubGlobal('Worker', function Worker() {});
    worker.postMessage.mockReset();
    if (failed) worker.postMessage.mockImplementationOnce(() => { throw new Error('worker unavailable'); });
    const text = 'history '.repeat(3000);
    const view = { ...AiMarkdown.data.call({ text }), ...AiMarkdown.methods, cursor: false };
    AiMarkdown.created.call(view);
    try {
      expect(view.source.length).toBe(0);
      AiMarkdown.mounted.call(view);
      expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith(text);
      if (!failed) worker.onmessage({ data: [{ type: 'paragraph', text }] });
      expect(view.source).toBe(text);
    } finally {
      AiMarkdown.beforeUnmount.call(view);
      worker.postMessage.mockReset();
      vi.unstubAllGlobals();
    }
  });

  it('长回复只保留一个正在解析的版本，结束后提交最后一版', () => {
    vi.stubGlobal('Worker', function Worker() {});
    worker.postMessage.mockClear();
    worker.terminate.mockClear();
    const view = { ...AiMarkdown.data.call({ text: '' }), ...AiMarkdown.methods, cursor: true };
    AiMarkdown.created.call(view);
    try {
      const first = 'm'.repeat(20000);
      const last = first + 'final';
      view.schedule(first);
      view.schedule(first + 'intermediate');
      view.schedule(last);
      expect(worker.postMessage.mock.calls).toEqual([[first]]);
      view.cursor = false;
      view.commit();
      worker.onmessage({ data: [{ type: 'paragraph', text: first }] });
      expect(view.source).toBe('');
      expect(worker.postMessage.mock.calls).toEqual([[first], [last]]);
      worker.onmessage({ data: [{ type: 'paragraph', text: last }] });
      expect(view.source).toBe(last);
      expect(view.workerTokens[0].text).toBe(last);
      expect(worker.terminate).toHaveBeenCalledOnce();
    } finally {
      AiMarkdown.beforeUnmount.call(view);
      vi.unstubAllGlobals();
    }
  });

  it('长历史只提交一个在途解析，切换会话时撤销排队的正文', () => {
    vi.stubGlobal('Worker', function Worker() {});
    worker.postMessage.mockClear();
    const texts = ['first', 'discarded', 'third'].map((word) => word.repeat(5000));
    const views = texts.map((text) => {
      const view = { ...AiMarkdown.data.call({ text }), ...AiMarkdown.methods, cursor: false };
      AiMarkdown.created.call(view);
      AiMarkdown.mounted.call(view);
      return view;
    });
    try {
      expect(worker.postMessage.mock.calls).toEqual([[texts[0]]]);
      AiMarkdown.beforeUnmount.call(views[1]);
      worker.onmessage({ data: [{ type: 'paragraph', text: texts[0] }] });
      expect(worker.postMessage.mock.calls).toEqual([[texts[0]], [texts[2]]]);
      worker.onmessage({ data: [{ type: 'paragraph', text: texts[2] }] });
      expect(views.map(({ source }) => source)).toEqual([texts[0], '', texts[2]]);
    } finally {
      for (const view of views) AiMarkdown.beforeUnmount.call(view);
      vi.unstubAllGlobals();
    }
  });

  it('剪贴板返回失败时提示错误，重新复制成功后才显示已复制', async () => {
    vi.useFakeTimers();
    try {
      api.clipboardWriteText.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const view = { ...AiMarkdown.data(), $message: { error: vi.fn() } };
      await AiMarkdown.methods.copyCode.call(view, 'sample', 'code');
      expect(view.copiedKey).toBeNull();
      expect(view.$message.error).toHaveBeenCalledTimes(1);
      await AiMarkdown.methods.copyCode.call(view, 'sample', 'code');
      expect(view.copiedKey).toBe('code');
      expect(view.$message.error).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('有序列表带 start 属性', async () => {
    const html = await render('3. 三\n4. 四');
    expect(html).toContain('<ol');
    expect(html).toContain('start="3"');
    expect(html).not.toContain('[object Object]');
  });

  it('链接只放行 http(s)', async () => {
    expect(await render('[文档](https://example.com/a)')).toContain('<a class="md-link"><span>文档</span></a>');
    const bad = await render('[坏链](javascript:alert(1))');
    expect(bad).not.toContain('md-link');
    expect(bad).toContain('坏链');
  });

  it('空文本渲染空容器', async () => {
    expect(await render('')).toBe('<div class="md"></div>');
  });
});
