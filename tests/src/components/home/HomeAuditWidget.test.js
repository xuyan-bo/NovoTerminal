import { beforeEach, expect, it, vi } from 'vitest';
import { api } from '@/src/store';
import HomeAuditWidget from '@/src/components/home/HomeAuditWidget.vue';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';

vi.mock('@/src/store', () => ({ api: { logList: vi.fn() }, store: {}, unwrap: (value) => value }));
const { language } = vi.hoisted(() => ({ language: { value: 'zh' } }));
vi.mock('@/src/i18n', () => ({ formatTime: () => language.value + ':time' }));

const entry = (id, fields = {}) => ({ id, time: 2, source: 'ssh', message: 'ssh connected', ...fields });

function createWidget() {
  const widget = {
    ...HomeAuditWidget.data(), ...HomeAuditWidget.methods, loaded: true, seen: new Set(),
    total: Infinity, offset: 0, visible: true, $t: (key) => key, $refs: {}, $nextTick: vi.fn(),
  };
  HomeAuditWidget.created.call(widget);
  return widget;
}

beforeEach(() => {
  vi.resetAllMocks();
  language.value = 'zh';
});

it('外部临时会话连接、失败与拆分窗关闭都不进入首页动态', () => {
  const widget = createWidget();
  expect(widget.auditRow(entry('external', { meta: { origin: 'external-ssh' } }), 'external')).toBeNull();
  expect(widget.auditRow(entry('failed', { message: 'ssh error', meta: { origin: 'external-ssh' } }), 'failed')).toBeNull();
  expect(widget.auditRow(entry('closed', { source: 'session', message: 'session tab closed', meta: { tabId: 'ssh-external-fixture-ssh' } }), 'closed')).toBeNull();
  expect(widget.auditRow(entry('saved'), 'saved')).not.toBeNull();
});

it('断开日志归入断开，时间和内容相同的新日志按 ID 保留', async () => {
  api.logList.mockResolvedValue({
    total: 3,
    entries: [entry('first'), entry('second'), entry('third', { message: 'ssh disconnected' })],
  });
  const widget = createWidget();
  await widget.scan(20);
  expect(widget.rows.map(({ key, act }) => [key, act])).toEqual([
    ['first', 'home.w.aConn'], ['second', 'home.w.aConn'], ['third', 'home.w.aClose'],
  ]);
});

it('语言切换更新已载入的审计标签，不重新扫描日志', async () => {
  const widget = createWidget();
  widget.$t = (key) => language.value + ':' + key;
  widget.rows = [widget.auditRow(entry('fixture'), 'fixture')];
  const cached = widget.rows;
  const render = () => {
    const app = createSSRApp({ ...HomeAuditWidget, data: () => ({ ...HomeAuditWidget.data(), rows: cached }) });
    app.config.globalProperties.$t = widget.$t;
    return renderToString(app);
  };
  const before = await render();
  expect(before).toContain('zh:home.w.aConn');
  expect(before).toContain('zh:time');
  language.value = 'en';
  const after = await render();
  expect(after).toContain('en:home.w.aConn');
  expect(after).toContain('en:time');
  expect(api.logList).not.toHaveBeenCalled();
});

it('旧格式的日志仍能区分同毫秒同主机的不同目标', async () => {
  api.logList.mockResolvedValue({
    total: 2,
    entries: ['/one', '/two'].map((targetPath) => entry(undefined, {
      source: 'sftp', message: 'sftp transfer done', meta: { host: 'fixture', targetPath },
    })),
  });
  const widget = createWidget();
  await widget.scan(20);
  expect(widget.rows).toHaveLength(2);
});

it('初始内容没有滚动条时仍会加载下一页', async () => {
  const logs = Array.from({ length: 510 }, (_, i) => entry(String(i), {
    message: i < 20 || i >= 500 ? 'ssh connected' : 'unrelated event',
  }));
  api.logList.mockImplementation(async ({ limit, offset }) => ({
    total: logs.length, entries: logs.slice(offset, offset + limit),
  }));
  const widget = createWidget();
  widget.$refs.root = { scrollTop: 0, clientHeight: 600, scrollHeight: 600 };
  await widget.load();
  expect(widget.rows).toHaveLength(20);
  await widget.$nextTick.mock.calls[0][0]();
  expect(api.logList.mock.calls.map(([query]) => query.offset)).toEqual([0, 500]);
  expect(widget.rows).toHaveLength(30);
  expect(widget.exhausted).toBe(true);
});

it('刷新跨过首页继续扫描，直到找到已见记录', async () => {
  const old = entry('old');
  const logs = Array.from({ length: 620 }, (_, i) => entry(String(i))).concat(old);
  api.logList.mockImplementation(async ({ limit, offset }) => ({ total: logs.length, entries: logs.slice(offset, offset + limit) }));
  const widget = createWidget();
  widget.seen.add(old.id);
  widget.rows = [{ key: old.id }];
  widget.offset = 1;
  await widget.refreshTop();
  expect(api.logList.mock.calls.map(([query]) => query.offset)).toEqual([0, 500]);
  expect(widget.rows).toHaveLength(621);
  expect(widget.rows.at(-1).key).toBe('old');
  await widget.refreshTop();
  expect(widget.rows).toHaveLength(621);
});

it('翻页中途失败时仍显示已读取的记录，从失败页续读', async () => {
  api.logList.mockResolvedValueOnce({ total: 2, entries: [entry('first')] })
    .mockRejectedValueOnce(new Error('temporary failure'))
    .mockResolvedValueOnce({ total: 2, entries: [entry('second')] });
  const widget = createWidget();
  widget.rows = [{ key: 'recent-placeholder' }];
  await widget.loadMore();
  expect(widget.rows.map(({ key }) => key)).toEqual(['first']);
  await widget.loadMore();
  expect(widget.rows.map(({ key }) => key)).toEqual(['first', 'second']);
  expect(api.logList.mock.calls.map(([query]) => query.offset)).toEqual([0, 1, 1]);
});
