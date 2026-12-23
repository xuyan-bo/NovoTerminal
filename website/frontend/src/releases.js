import { SITE, LINKS } from '@/website/frontend/src/config.js';

const API_URL = `https://api.github.com/repos/${SITE.github.owner}/${SITE.github.repo}/releases?per_page=8`;
const GITEE_API_URL = SITE.gitee.enabled && LINKS.gitee
  ? `https://gitee.com/api/v5/repos/${SITE.gitee.owner}/${SITE.gitee.repo}/releases?page=1&per_page=8`
  : '';
const CACHE_KEY = 'novoterminal-site-stable-releases';
const CACHE_TTL = 10 * 60 * 1000;
const REQUEST_TIMEOUT = 6000;

// 各平台安装包的优先级：数值越高越适合作为主下载按钮
const PLATFORM_SCORE = {
  win: { exe: 30, zip: 18 },
  mac: { dmg: 30, zip: 20, pkg: 16 },
  linux: { appimage: 30, deb: 26, rpm: 22, 'tar.xz': 18 },
};

export function detectPlatform() {
  const ua = (navigator.userAgent || '').toLowerCase();
  if (/android|iphone|ipad|ipod/.test(ua)) return '';
  if (ua.includes('windows')) return 'win';
  if (ua.includes('mac os') || ua.includes('macintosh')) return 'mac';
  if (ua.includes('linux') || ua.includes('x11')) return 'linux';
  return '';
}

export async function detectArch() {
  try {
    const hints = await navigator.userAgentData?.getHighEntropyValues(['architecture', 'bitness']);
    if (hints?.architecture === 'arm' && hints.bitness === '64') return 'arm64';
    if (hints?.architecture === 'x86' && hints.bitness === '64') return 'x64';
    if (hints?.architecture === 'x86' && hints.bitness === '32') return 'x86';
  } catch (_) {}
  const ua = (navigator.userAgent || '').toLowerCase();
  if (/arm64|aarch64/.test(ua)) return 'arm64';
  if (/win64|wow64|x86_64|amd64|x64/.test(ua)) return 'x64';
  return '';
}

function pickExtension(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.tar.xz')) return 'tar.xz';
  const dot = lower.lastIndexOf('.');
  return dot === -1 ? '' : lower.slice(dot + 1);
}

// electron-builder 的产物名没有统一模板，按扩展名与文件名关键字归类，避免写死完整文件名。
export function classifyAsset(name) {
  const lower = name.toLowerCase();
  const ext = pickExtension(lower);
  let platform = '';
  if (ext === 'exe' || ext === 'msi') platform = 'win';
  else if (ext === 'dmg' || ext === 'pkg') platform = 'mac';
  else if (ext === 'deb' || ext === 'rpm' || ext === 'appimage' || ext === 'tar.xz') platform = 'linux';
  else if (ext === 'zip') {
    if (lower.includes('win')) platform = 'win';
    else if (lower.includes('mac') || lower.includes('darwin')) platform = 'mac';
    else if (lower.includes('linux')) platform = 'linux';
  }

  let arch = 'any';
  if (lower.includes('arm64') || lower.includes('aarch64')) arch = 'arm64';
  else if (lower.includes('universal')) arch = 'universal';
  else if (lower.includes('x64') || lower.includes('amd64') || lower.includes('x86_64')) arch = 'x64';
  else if (lower.includes('ia32') || lower.includes('x86')) arch = 'x86';

  return { platform, arch, ext };
}

function archRank(asset, arch) {
  if (!arch) {
    if (asset.arch === 'universal') return 3;
    if (asset.arch === 'x64' || asset.arch === 'any') return 2;
    return 1;
  }
  if (asset.arch === arch) return 4;
  if (asset.platform === 'win' && arch === 'x86') return 0;
  if (asset.arch === 'universal') return 3;
  if (asset.arch === 'any') return 2;
  return 0;
}

function scoreAsset(asset, platform, arch) {
  if (asset.platform !== platform) return -1;
  const base = (PLATFORM_SCORE[platform] || {})[asset.ext] || 0;
  const rank = archRank(asset, arch);
  return rank && base ? rank * 100 + base : -1;
}

export function recommendedAsset(assets, platform, arch) {
  let best = null;
  let bestScore = 0;
  assets.forEach((asset) => {
    const score = scoreAsset(asset, platform, arch);
    if (score > bestScore) {
      best = asset;
      bestScore = score;
    }
  });
  return best;
}

// 两个平台的下载路径结构一致，按选中的源拼直链，不依赖接口返回的地址。
export function assetDownloadUrl(asset, source) {
  const base = source === 'gitee' && SITE.gitee.enabled && LINKS.gitee ? LINKS.gitee : LINKS.github;
  return `${base}/releases/download/${encodeURIComponent(asset.tag)}/${encodeURIComponent(asset.name)}`;
}

export function formatSize(bytes) {
  if (!bytes || bytes < 1024) return bytes ? `${bytes} B` : '';
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[index]}`;
}

function normalizeRelease(raw) {
  const tag = raw.tag_name || raw.name || '';
  const assets = (raw.assets || [])
    .map((asset) => {
      const meta = classifyAsset(asset.name || '');
      return {
        name: asset.name,
        size: asset.size,
        url: asset.browser_download_url,
        tag,
        ...meta,
      };
    })
    .filter((asset) => asset.platform);
  // 部分产物（如默认命名的 AppImage、mac zip）不带架构标识，存在同名 arm64 版本时视为 x64
  assets.forEach((asset) => {
    if (asset.arch !== 'any') return;
    const hasArm64Twin = assets.some((other) => other !== asset
      && other.platform === asset.platform
      && other.ext === asset.ext
      && other.arch === 'arm64');
    if (hasArm64Twin) asset.arch = 'x64';
  });
  return {
    tag,
    version: tag.replace(/^v/i, ''),
    name: raw.name || tag,
    url: raw.html_url || LINKS.githubReleases,
    publishedAt: raw.published_at || raw.released_at || raw.created_at || '',
    body: raw.body || '',
    assets,
  };
}

function normalize(list, provider) {
  const published = list.filter((release) => !release.draft);
  const releases = published.map(normalizeRelease);
  const latest = releases[published.findIndex((release) => !release.prerelease)];
  return {
    provider,
    version: latest ? latest.version : '',
    tag: latest ? latest.tag : '',
    assets: latest ? latest.assets : [],
    releases,
  };
}

function readCache() {
  try {
    const raw = sessionStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const cached = JSON.parse(raw);
    if (!cached || typeof cached.at !== 'number') return null;
    if (Date.now() - cached.at > CACHE_TTL) return null;
    return cached.data;
  } catch (error) {
    return null;
  }
}

function writeCache(data) {
  try {
    sessionStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), data }));
  } catch (error) {
    /* 缓存写入失败不影响展示 */
  }
}

async function requestJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (!Array.isArray(data) || !data.length) throw new Error('empty releases');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchReleaseData() {
  let mirror;
  if (GITEE_API_URL) {
    try {
      mirror = normalize(await requestJson(GITEE_API_URL), 'gitee');
      if (mirror.assets.length) return mirror;
    } catch (_) {}
  }
  try {
    const primary = normalize(await requestJson(API_URL), 'github');
    return primary.assets.length || !mirror ? primary : mirror;
  } catch (error) {
    if (mirror) return mirror;
    throw error;
  }
}

export async function loadReleases() {
  const cached = readCache();
  if (cached) return cached;
  const data = await fetchReleaseData();
  if (data.assets.length) writeCache(data);
  return data;
}
