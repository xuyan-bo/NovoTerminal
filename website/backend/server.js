const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.SITE_PORT || 3000);
const HOST = process.env.SITE_HOST || '127.0.0.1';
const DIST = path.resolve(__dirname, '../frontend/dist');
const DATA_DIR = path.join(__dirname, 'data');
const LOG_USER = process.env.SITE_LOG_USER || '';
const LOG_PASS = process.env.SITE_LOG_PASS || '';
const TRUST_PROXY = process.env.SITE_TRUST_PROXY === '1';
if (LOG_USER && LOG_PASS && LOG_PASS.length < 12) {
  console.warn('SITE_LOG_PASS 少于 12 位，建议换更长的密码');
}
const RATE_WINDOW = 60_000;
const RATE_LIMIT = 20;
const AUTH_LIMIT = 10;
const PAGE_SIZE = 50;
const PLATFORMS = new Set(['win', 'mac', 'linux', 'link']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'site-logs.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
db.exec(`
  CREATE TABLE IF NOT EXISTS visits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip TEXT NOT NULL,
    browser TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
  );
  CREATE TABLE IF NOT EXISTS downloads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip TEXT NOT NULL,
    browser TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    platform TEXT NOT NULL,
    asset TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_visits_created ON visits(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_downloads_created ON downloads(created_at DESC);
`);
const insertVisit = db.prepare('INSERT INTO visits (ip, browser) VALUES (?, ?)');
const insertDownload = db.prepare('INSERT INTO downloads (ip, browser, platform, asset) VALUES (?, ?, ?, ?)');
const selectVisits = db.prepare('SELECT id, ip, browser, created_at FROM visits ORDER BY id DESC LIMIT ? OFFSET ?');
const selectDownloads = db.prepare('SELECT id, ip, browser, created_at, platform, asset FROM downloads ORDER BY id DESC LIMIT ? OFFSET ?');
const countVisits = db.prepare('SELECT COUNT(*) AS total FROM visits');
const countDownloads = db.prepare('SELECT COUNT(*) AS total FROM downloads');

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  res.end(body);
}

function normalizeIp(value) {
  const ip = String(value || '').trim();
  const normalized = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  return net.isIP(normalized) ? normalized : '';
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0];
    const ip = normalizeIp(forwarded);
    if (ip) return ip;
  }
  return normalizeIp(req.socket.remoteAddress) || 'unknown';
}

function requestHost(req) {
  if (TRUST_PROXY) {
    const forwarded = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return String(req.headers.host || '');
}

function parseBrowser(ua) {
  const patterns = [
    [/Edg\/([\d.]+)/, 'Edge'],
    [/OPR\/([\d.]+)/, 'Opera'],
    [/Firefox\/([\d.]+)/, 'Firefox'],
    [/Chrome\/([\d.]+)/, 'Chrome'],
    [/Version\/([\d.]+).*Safari\//, 'Safari'],
  ];
  for (const [pattern, name] of patterns) {
    const match = ua.match(pattern);
    if (match) return `${name} ${match[1].split('.')[0]}`;
  }
  return ua ? '其他' : '未知';
}

function esc(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function safeEqual(a, b) {
  const left = crypto.createHash('sha256').update(String(a)).digest();
  const right = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(left, right);
}

function readBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function createLimiter(limit) {
  const hits = new Map();
  let nextSweep = 0;
  return {
    allow(ip) {
      const now = Date.now();
      if (now >= nextSweep) {
        for (const [key, item] of hits) {
          if (item.reset <= now) hits.delete(key);
        }
        nextSweep = now + RATE_WINDOW;
      }
      const item = hits.get(ip);
      if (!item || item.reset <= now) {
        hits.set(ip, { count: 1, reset: now + RATE_WINDOW });
        return true;
      }
      if (item.count >= limit) return false;
      item.count += 1;
      return true;
    },
    clear(ip) {
      hits.delete(ip);
    },
  };
}
const ingestLimiter = createLimiter(RATE_LIMIT);
const authLimiter = createLimiter(AUTH_LIMIT);

function isJsonRequest(req) {
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  return type === 'application/json';
}

function validOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const hostHeader = requestHost(req);
    const host = hostHeader.startsWith('[')
      ? hostHeader.slice(1, hostHeader.indexOf(']'))
      : hostHeader.split(':')[0];
    return new URL(origin).hostname === host;
  } catch {
    return false;
  }
}

function checkAuth(req, res) {
  const ip = clientIp(req);
  if (!LOG_USER || !LOG_PASS) {
    send(res, 503, '请先设置 SITE_LOG_USER 与 SITE_LOG_PASS 环境变量', {
      'Content-Type': 'text/plain; charset=utf-8',
    });
    return false;
  }
  if (!authLimiter.allow(ip)) {
    send(res, 429, 'Too Many Requests', { 'Content-Type': 'text/plain; charset=utf-8' });
    return false;
  }
  const header = req.headers.authorization || '';
  const [scheme, value] = header.split(' ');
  let valid = false;
  if (scheme === 'Basic' && value) {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    valid = colon >= 0 && safeEqual(decoded.slice(0, colon), LOG_USER) && safeEqual(decoded.slice(colon + 1), LOG_PASS);
  }
  if (!valid) {
    send(res, 401, 'Unauthorized', {
      'WWW-Authenticate': 'Basic realm="site logs"',
      'Content-Type': 'text/plain; charset=utf-8',
    });
    return false;
  }
  authLimiter.clear(ip);
  return true;
}

function renderPagination(tab, page, totalPages) {
  if (totalPages <= 1) return '';
  const link = (target, text = target) => `<a class="page${target === page ? ' current' : ''}" href="/logs?tab=${tab}&page=${target}">${text}</a>`;
  const parts = [];
  parts.push(page > 1 ? link(page - 1, '上一页') : '<span class="page disabled">上一页</span>');
  const start = Math.max(1, page - 3);
  const end = Math.min(totalPages, page + 3);
  if (start > 1) parts.push(link(1), '<span class="page disabled">…</span>');
  for (let target = start; target <= end; target += 1) parts.push(link(target));
  if (end < totalPages) parts.push('<span class="page disabled">…</span>', link(totalPages));
  parts.push(page < totalPages ? link(page + 1, '下一页') : '<span class="page disabled">下一页</span>');
  return `<div class="pager">${parts.join('')}</div>`;
}

function renderLogPage(tab, page, total, rows) {
  const visit = tab === 'visits';
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const headings = visit
    ? '<th>序号</th><th>来源IP</th><th>浏览器</th><th>访问时间</th>'
    : '<th>序号</th><th>来源IP</th><th>浏览器</th><th>下载时间</th><th>下载平台</th><th>安装包名称</th>';
  const span = visit ? 4 : 6;
  const body = rows.length
    ? rows.map((row) => (visit
      ? `<tr><td>${row.id}</td><td>${esc(row.ip)}</td><td>${esc(row.browser)}</td><td>${esc(row.created_at)}</td></tr>`
      : `<tr><td>${row.id}</td><td>${esc(row.ip)}</td><td>${esc(row.browser)}</td><td>${esc(row.created_at)}</td><td>${esc(row.platform)}</td><td>${esc(row.asset)}</td></tr>`
    )).join('')
    : `<tr><td colspan="${span}" class="empty">暂无记录</td></tr>`;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="30">
<title>官网日志</title>
<style>
body{margin:0;padding:28px;background:#0f1419;color:#e6edf3;font:14px/1.6 system-ui,sans-serif}
h1{font-size:20px;font-weight:500;margin:0 0 16px}
.tabs{display:flex;gap:8px;margin-bottom:18px}
.tab,.page{display:inline-block;padding:6px 14px;border:1px solid #30363d;border-radius:6px;color:#8b949e;text-decoration:none}
.tab.active,.page.current{background:#1f6feb;border-color:#1f6feb;color:#fff}
.page.disabled{opacity:.4}
.pager{margin-top:16px;display:flex;gap:6px;flex-wrap:wrap}
table{border-collapse:collapse;width:100%;background:#161b22}
th,td{padding:8px 12px;border-bottom:1px solid #30363d;text-align:left;white-space:nowrap}
th{font-weight:500;color:#8b949e}
tr:hover td{background:#1c2128}
.empty{color:#8b949e;text-align:center}
small{font-weight:400;color:#8b949e}
</style>
</head>
<body>
<h1>官网日志 <small>共 ${total} 条 · 第 ${page} / ${totalPages} 页</small></h1>
<div class="tabs">
<a class="tab${visit ? ' active' : ''}" href="/logs?tab=visits">访问日志</a>
<a class="tab${visit ? '' : ' active'}" href="/logs?tab=downloads">下载日志</a>
</div>
<table><thead><tr>${headings}</tr></thead><tbody>${body}</tbody></table>
${renderPagination(tab, page, totalPages)}
</body>
</html>`;
}

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, 'Method Not Allowed');
    return;
  }
  if (pathname.includes('\0')) {
    send(res, 400, 'Bad Request');
    return;
  }
  try {
    const target = path.resolve(DIST, `.${pathname}`);
    if (target !== DIST && !target.startsWith(DIST + path.sep)) {
      send(res, 403, 'Forbidden');
      return;
    }
    let file = target;
    const stat = (name) => fs.promises.stat(name).catch((error) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    });
    let info = await stat(file);
    if (!info?.isFile()) {
      file = path.join(DIST, 'index.html');
      info = await stat(file);
    }
    if (!info?.isFile()) {
      send(res, 404, '官网尚未构建，请先执行 npm run site:build', {
        'Content-Type': 'text/plain; charset=utf-8',
      });
      return;
    }
    const ext = path.extname(file).toLowerCase();
    const headers = {
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    };
    if (req.method === 'HEAD') {
      send(res, 200, '', { ...headers, 'Content-Length': info.size });
      return;
    }
    const stream = fs.createReadStream(file);
    const stop = () => stream.destroy();
    res.once('close', stop);
    stream.once('close', () => res.removeListener('close', stop));
    stream.once('error', (error) => {
      if (res.destroyed) return;
      console.error('site static file failed', error.code);
      if (!res.headersSent) send(res, 400, 'Bad Request');
      else res.destroy();
    });
    stream.once('open', () => {
      if (res.destroyed) return stream.destroy();
      res.writeHead(200, headers);
      stream.pipe(res);
    });
  } catch {
    send(res, 400, 'Bad Request');
  }
}

async function handleRequest(req, res) {
  let url;
  let pathname;
  try {
    url = new URL(req.url, 'http://localhost');
    pathname = decodeURIComponent(url.pathname);
  } catch {
    send(res, 400, 'Bad Request');
    return;
  }

  if ((pathname === '/api/visit' || pathname === '/api/download') && req.method === 'POST') {
    if (!isJsonRequest(req) || !validOrigin(req)) {
      send(res, 400, 'Bad Request');
      return;
    }
    const ip = clientIp(req);
    if (!ingestLimiter.allow(ip)) {
      send(res, 429, 'Too Many Requests');
      return;
    }
    if (pathname === '/api/visit') {
      insertVisit.run(ip, parseBrowser(req.headers['user-agent'] || ''));
      send(res, 204, '');
      return;
    }
    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch {
      send(res, 400, 'Bad Request');
      return;
    }
    if (!payload || typeof payload !== 'object' || !PLATFORMS.has(payload.platform)) {
      send(res, 400, 'Bad Request');
      return;
    }
    const asset = String(payload.asset || '').slice(0, 200);
    insertDownload.run(ip, parseBrowser(req.headers['user-agent'] || ''), payload.platform, asset);
    send(res, 204, '');
    return;
  }

  if (pathname === '/logs' || pathname === '/logs/visits' || pathname === '/logs/downloads') {
    if (req.method !== 'GET') {
      send(res, 405, 'Method Not Allowed', { Allow: 'GET' });
      return;
    }
    if (!checkAuth(req, res)) return;
    const tab = pathname === '/logs/downloads' ? 'downloads'
      : pathname === '/logs/visits' ? 'visits'
        : url.searchParams.get('tab') === 'downloads' ? 'downloads' : 'visits';
    const total = (tab === 'visits' ? countVisits.get() : countDownloads.get()).total;
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const requested = Number.parseInt(url.searchParams.get('page') || '1', 10);
    const page = Math.min(Math.max(Number.isFinite(requested) ? requested : 1, 1), totalPages);
    const rows = tab === 'visits'
      ? selectVisits.all(PAGE_SIZE, (page - 1) * PAGE_SIZE)
      : selectDownloads.all(PAGE_SIZE, (page - 1) * PAGE_SIZE);
    send(res, 200, renderLogPage(tab, page, total, rows), {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });
    return;
  }

  return serveStatic(req, res, pathname);
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((error) => {
    console.error('site request failed', error && error.message);
    if (!res.headersSent) {
      send(res, 500, 'Internal Server Error', { 'Content-Type': 'text/plain; charset=utf-8' });
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });
});

server.requestTimeout = 30_000;
server.headersTimeout = 10_000;
server.keepAliveTimeout = 5_000;

server.listen(PORT, HOST, () => {
  console.log(`site server listening on http://${HOST}:${PORT}`);
});

function shutdown() {
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
