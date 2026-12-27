const { app } = require('electron');
const path = require('path');

module.exports = function configureNavigation(logger) {
  const isDev = !!process.env.VITE_DEV_SERVER_URL;

  /** 页面只能留在自己的应用内：dev 走 Vite 源，prod 走 file://，其余导航一律拦下。 */
  function isInternalUrl(url) {
    if (isDev) {
      try {
        return new URL(url).origin === new URL(process.env.VITE_DEV_SERVER_URL).origin;
      } catch (_) {
        return false;
      }
    }
    return typeof url === 'string' && url.startsWith('file:');
  }

  /**
   * 每个窗口的 webContents 都带同一份 preload，所以导航与开窗守卫必须按内容统一挂：
   * 页面里的 window.open 或链接跳转不能生出一个没人管理的窗口，也不能把宿主页面换成外部地址。
   */
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-navigate', (e, url) => {
      if (!isInternalUrl(url)) {
        logger && logger.warn('app', 'blocked navigation to external url', { url: String(url).slice(0, 200) });
        e.preventDefault();
      }
    });
    contents.setWindowOpenHandler(({ url }) => {
      logger && logger.warn('app', 'blocked window.open', { url: String(url).slice(0, 200) });
      return { action: 'deny' };
    });
  });

  /** 生产模式：Chromium 通过 file:// 读 asar FUSE 偶尔会遇到 "还没 ready" 的瞬态，
   *  等一下重试通常就能过。dev 模式走 HTTP server 不需要这套。 */
  const INDEX_HTML_PATH = path.join(__dirname, '..', '..', 'dist', 'index.html');
  const LOAD_MAX_RETRY = 3;
  const LOAD_RETRY_MS = 80;
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

  async function loadIndexWithRetry(target, hash) {
    for (let attempt = 1; attempt <= LOAD_MAX_RETRY; attempt += 1) {
      try {
        await target.loadFile(INDEX_HTML_PATH, {
          query: { t: String(Date.now() + attempt) },
          hash: hash || undefined,
        });
        return;
      } catch (err) {
        if (attempt >= LOAD_MAX_RETRY) throw err;
        await sleep(LOAD_RETRY_MS);
      }
    }
  }

  return { isDev, isInternalUrl, INDEX_HTML_PATH, loadIndexWithRetry, sleep };
};
