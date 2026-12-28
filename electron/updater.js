/**
 * 应用更新：两个源（Gitee 优先、GitHub 兜底）走同一条下载与安装路径。
 *
 *   - pickInstallerAsset：从发行版资产里挑出当前平台/架构能用的安装包
 *   - downloadInstaller：流式下载到临时目录（mac 直接打开 dmg 交给用户）
 *   - install：Windows 拉起 NSIS 安装器；Linux 用新 AppImage 覆盖自身并重启
 *
 * 不使用 electron-updater：它要求发布侧额外提供 latest*.yml 与 blockmap，
 * 而 Gitee 与 GitHub 的 releases API 已经能给出 tag 与资产直链，统一直连后
 * 发布只需上传安装包本身，两个源的行为完全一致。
 */
const { app, net, shell } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { pipeline } = require('node:stream/promises');

const pkg = require('@/package.json');

const repoUrl = new URL(pkg.homepage);
const repoPath = repoUrl.pathname.replace(/\/+$/, '');
const RELEASES_PAGE = repoUrl.origin + repoPath + '/releases';
const RELEASES_API = 'https://api.github.com/repos' + repoPath + '/releases?per_page=10';
// 弱网余量即可，避免一次检查长时间挂起
const RELEASES_TIMEOUT_MS = 6000;
// Gitee 镜像作为首选源：国内直连比 GitHub API 稳，未配置 gitee 字段时整条链路跳过
const giteeUrl = pkg.gitee ? new URL(pkg.gitee) : null;
const GITEE_BASE = giteeUrl ? giteeUrl.origin + giteeUrl.pathname.replace(/\/+$/, '') : '';
const GITEE_API = giteeUrl ? 'https://gitee.com/api/v5/repos' + giteeUrl.pathname.replace(/\/+$/, '') + '/releases?page=1&per_page=10' : '';
const GITEE_TIMEOUT_MS = 5000;

const PROGRESS_INTERVAL_MS = 250;
const UPDATE_DIR = path.join(os.tmpdir(), 'novoterminal-update');

let send = () => {};
let logger = null;
const pendingInstallers = new Map();
const downloads = new Map();
let selectedVersion = '';
let installing;
let staleInstallerCleanup;

function mode() {
  if (!app.isPackaged) return 'manual';
  if (process.platform === 'win32') return 'auto';
  // tar.xz 解压即用，没有可原地替换的单一目标，只能手动换包
  if (process.platform === 'linux') return process.env.APPIMAGE ? 'auto' : 'manual';
  if (process.platform === 'darwin') return 'dmg';
  return 'manual';
}

function configure(options) {
  if (options && options.send) send = options.send;
  if (options && options.logger) logger = options.logger;
}

function selectVersion(version) {
  selectedVersion = version;
}

function emit(payload) {
  try {
    send('update:event', payload);
  } catch (_) {
    /* 窗口已销毁时丢弃即可 */
  }
}

/** 从发行版资产里挑当前平台/架构的安装器；挑不到返回 null */
function pickInstallerAsset(assets) {
  const list = Array.isArray(assets) ? assets : [];
  const archPatterns = {
    arm64: /arm64|aarch64/i,
    x64: /x64|amd64|x86_64/i,
    ia32: /ia32|x86(?!_64)/i,
  };
  const archHit = (name) => archPatterns[process.arch]?.test(name);
  /** 先按模式取候选，再优先同架构；没有架构后缀的通用包排在后面 */
  const pick = (pattern) => {
    const hits = list.filter((a) => a && a.name && pattern.test(a.name));
    return (
      hits.find((a) => archHit(a.name)) ||
      hits.find((a) => !Object.values(archPatterns).some((pattern) => pattern.test(a.name))) ||
      null
    );
  };
  if (process.platform === 'win32') return pick(/setup.*\.exe$/i) || pick(/\.exe$/i);
  if (process.platform === 'linux') return pick(/\.appimage$/i);
  if (process.platform === 'darwin') return pick(/\.dmg$/i);
  return null;
}

/** 发行资产大小优先用于核对完整性，镜像未提供资产大小时使用响应长度。 */
async function downloadFile(url, dest, expectedSize, onProgress) {
  const signal = AbortSignal.timeout(30 * 60 * 1000);
  const res = await net.fetch(url, { signal });
  if (!res.ok || !res.body) throw new Error('download HTTP ' + res.status);
  const contentLength = Number(res.headers.get('content-length')) || 0;
  const total = expectedSize || contentLength;
  let transferred = 0;
  let lastAt = 0;
  await pipeline(res.body, async function* (source) {
    for await (const chunk of source) {
      transferred += chunk.length;
      const now = Date.now();
      if (now - lastAt >= PROGRESS_INTERVAL_MS) {
        lastAt = now;
        onProgress(total ? Math.min(99, (transferred / total) * 100) : 0, transferred, total);
      }
      yield chunk;
    }
  }, fs.createWriteStream(dest, { flags: 'wx' }), { signal });
  if (!transferred || (total && transferred !== total)) {
    throw new Error(`incomplete download (${transferred}/${total})`);
  }
  onProgress(100, transferred, total);
}

/**
 * 下载安装包并落到临时目录。
 * macOS 直接打开 dmg 交给用户拖拽；Windows / Linux 只落盘并进入「待安装」，
 * 由用户点「重启并安装」后再启动安装器，避免下载完突然退出。
 */
async function runDownload(asset, version) {
  if (!asset || !asset.url) {
    throw Object.assign(new Error('no installer asset'), { code: 'UPDATE_UNAVAILABLE' });
  }
  await cleanStaleInstaller();
  if (!version || version !== selectedVersion) {
    throw Object.assign(new Error('The available update version changed'), { code: 'UPDATE_VERSION_CHANGED' });
  }
  await fsp.mkdir(UPDATE_DIR, { recursive: true });
  const downloadDir = await fsp.mkdtemp(path.join(UPDATE_DIR, 'release-'));
  const dest = path.join(downloadDir, path.basename(String(asset.name || 'novoterminal-installer')));
  const size = Number(asset.size);
  const expectedSize = Number.isSafeInteger(size) && size > 0 ? size : 0;
  emit({ type: 'start', version, size: expectedSize });
  try {
    await downloadFile(asset.url, dest, expectedSize, (percent, transferred, total) => {
      emit({ type: 'progress', version, percent, transferred, total, bytesPerSecond: 0 });
    });
    if (version !== selectedVersion) {
      throw Object.assign(new Error('The available update version changed'), { code: 'UPDATE_VERSION_CHANGED' });
    }
    if (process.platform === 'darwin') {
      const openError = await shell.openPath(dest);
      if (openError) throw new Error(openError);
    }
  } catch (error) {
    logger && logger.error('update', 'installer download failed', { code: error.code, message: error.message });
    await fsp.rm(downloadDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  logger && logger.info('update', 'installer downloaded', { version, file: dest, source: asset.url });

  if (process.platform === 'darwin') {
    emit({ type: 'dmg-ready', version, file: dest });
    return { file: dest, version, state: 'dmg-ready' };
  }
  pendingInstallers.set(version, dest);
  emit({ type: 'downloaded', version });
  return { file: dest, version, state: 'downloaded' };
}

function downloadInstaller(asset, version) {
  if (version !== selectedVersion) {
    return Promise.reject(Object.assign(new Error('The available update version changed'), { code: 'UPDATE_VERSION_CHANGED' }));
  }
  let download = downloads.get(version);
  if (!download) {
    download = runDownload(asset, version).finally(() => downloads.delete(version));
    downloads.set(version, download);
  }
  return download;
}

async function startInstaller(command, args, file) {
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(command, args, { detached: true, stdio: 'ignore' });
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
  } catch (error) {
    logger && logger.error('update', 'installer launch failed', { file, code: error.code, message: error.message });
    throw Object.assign(new Error(error.message, { cause: error }), { code: 'UPDATE_LAUNCH_FAILED' });
  }
  logger && logger.info('update', 'installer started', { file });
  setImmediate(() => app.quit());
}

/** Windows：启动 NSIS 安装器后退出；Linux：等本进程退出后再替换 AppImage 并重启 */
async function runInstall(version) {
  if (mode() !== 'auto') {
    throw Object.assign(new Error('install not supported in this build'), { code: 'UPDATE_UNAVAILABLE' });
  }
  const file = pendingInstallers.get(version);
  if (version !== selectedVersion || !file || !fs.existsSync(file)) {
    throw Object.assign(new Error('No installer downloaded for this version'), { code: 'UPDATE_VERSION_CHANGED' });
  }
  logger && logger.info('update', 'running installer', { version, file });
  if (process.platform === 'win32') {
    await startInstaller(file, [], file);
    return { file };
  }
  const target = process.env.APPIMAGE;
  if (!target) {
    throw Object.assign(new Error('not an AppImage install'), { code: 'UPDATE_UNAVAILABLE' });
  }
  // 运行中的 AppImage 是被 FUSE 挂载的，直接覆盖会截断正在读取的镜像。
  // 先把新包放到同目录的 .new，交给一个脱离的 shell 等本进程退出后再 mv 覆盖并重启；
  // 路径通过位置参数传入，避免拼接引号。
  const staged = `${target}.new`;
  try {
    try {
      // 安装包有上百 MB，异步复制避免复制期间卡住主进程
      await fsp.copyFile(file, staged);
      await fsp.chmod(staged, 0o755);
    } catch (e) {
      throw Object.assign(new Error('cannot write next to the AppImage: ' + e.message), { code: 'UPDATE_NO_PERMISSION' });
    }
    if (version !== selectedVersion) {
      throw Object.assign(new Error('The available update version changed'), { code: 'UPDATE_VERSION_CHANGED' });
    }
    // 替换失败时也要把旧版拉起来，不能把用户晾在"应用已退出"的状态
    const script = 'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; if mv -f "$3" "$2"; then chmod +x "$2"; else rm -f "$3"; fi; nohup "$2" >/dev/null 2>&1 &';
    await startInstaller('/bin/sh', ['-c', script, 'sh', String(process.pid), target, staged], file);
  } catch (error) {
    logger?.warn('update', 'installer staging aborted', { version, code: error.code });
    await fsp.rm(staged, { force: true }).catch((cleanupError) => {
      logger?.warn('update', 'installer staging cleanup failed', { version, code: cleanupError.code });
    });
    throw error;
  }
  return { file: target };
}

function install(version) {
  if (installing && installing.version !== version) {
    return Promise.reject(Object.assign(new Error('Another version is being installed'), { code: 'UPDATE_UNAVAILABLE' }));
  }
  installing ??= {
    version,
    promise: runInstall(version).catch((error) => {
      installing = undefined;
      throw error;
    }),
  };
  return installing.promise;
}

/** 清理上次残留的安装包，避免临时目录堆积；启动时调用一次即可 */
function cleanStaleInstaller() {
  staleInstallerCleanup ??= fsp.rm(UPDATE_DIR, { recursive: true, force: true }).catch((error) => {
    logger?.warn('update', 'stale installer cleanup failed', { code: error.code });
  });
  return staleInstallerCleanup;
}

/** 发行版标签只认数字版本前缀，V/v 前缀均可且缺位补 0（V1.0.0 与 1.0 等价），杂字符（v3.9.2last 之类）按可比部分处理 */
function parseVersion(tag) {
  const m = /^[vV]?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(tag == null ? '' : tag).trim());
  return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null;
}

function isNewerVersion(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

/** 资产列表统一成 { name, url, size }：Gitee 的资产没有 size，构造地址时用 tag 拼直链 */
function releaseAssets(list, tag, base) {
  return (Array.isArray(list) ? list : [])
    .filter((a) => a && a.name && (a.browser_download_url || base))
    .map((a) => ({
      name: String(a.name),
      url: String(a.browser_download_url || `${base}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(a.name)}`),
      size: Number(a.size) || 0,
    }));
}

/** 一页发行版里挑版本号最高的正式版；排除 draft 与 prerelease */
function newestRelease(items, isSkipped) {
  let hit = null;
  let version = null;
  for (const r of items) {
    if (!r || r.prerelease || (isSkipped && isSkipped(r))) continue;
    const v = parseVersion(r.tag_name);
    if (v && (!version || isNewerVersion(v, version))) {
      hit = r;
      version = v;
    }
  }
  return hit ? { hit, version } : null;
}

async function fetchGithubRelease() {
  const res = await net.fetch(RELEASES_API, {
    headers: { Accept: 'application/json', 'User-Agent': pkg.name },
    signal: AbortSignal.timeout(RELEASES_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw Object.assign(new Error('GitHub releases HTTP ' + res.status), { status: res.status });
  }
  const picked = newestRelease(await res.json(), (r) => r.draft);
  if (!picked) return null;
  const { hit, version } = picked;
  return {
    source: 'github',
    tag: String(hit.tag_name).trim(),
    version,
    notes: String(hit.body || ''),
    url: hit.html_url || RELEASES_PAGE,
    assets: releaseAssets(hit.assets),
  };
}

/** Gitee 镜像：国内直连更快，检查与下载都优先走它；未配置时返回 null */
async function fetchGiteeRelease() {
  if (!GITEE_API) return null;
  const res = await net.fetch(GITEE_API, {
    headers: { Accept: 'application/json', 'User-Agent': pkg.name },
    signal: AbortSignal.timeout(GITEE_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error('Gitee releases HTTP ' + res.status);
  }
  const picked = newestRelease(await res.json());
  if (!picked) return null;
  const { hit, version } = picked;
  const tag = String(hit.tag_name).trim();
  return {
    source: 'gitee',
    tag,
    version,
    notes: String(hit.body || ''),
    url: `${GITEE_BASE}/releases/tag/${encodeURIComponent(tag)}`,
    assets: releaseAssets(hit.assets, tag, GITEE_BASE),
  };
}

/**
 * 双源取最新版：Gitee 先行，它给出更高版本就直接用（国内用户省一次 GitHub 往返）；
 * Gitee 不可达或还没同步时再问 GitHub。两源都没有更高版本时返回其中一个作参照。
 */
async function resolveLatestRelease() {
  const cur = parseVersion(app.getVersion());
  let gitee = null;
  try {
    gitee = await fetchGiteeRelease();
  } catch (e) {
    logger?.warn('update', 'gitee probe failed', { message: e && e.message ? e.message : String(e) });
  }
  if (gitee && cur && isNewerVersion(gitee.version, cur)) return gitee;
  try {
    const github = await fetchGithubRelease();
    if (github && (!cur || isNewerVersion(github.version, cur))) return github;
    return github || gitee;
  } catch (e) {
    if (gitee) {
      logger?.warn('update', 'github probe failed', { status: e.status, message: e.message });
      return { ...gitee, githubUnavailable: true };
    }
    throw e;
  }
}

/** 探测收敛成 failure：两个源都拿不到才算检查失败，任一可用就能继续 */
async function probeReleases() {
  const startedAt = Date.now();
  try {
    const hit = await resolveLatestRelease();
    return { best: hit, failure: '', timing: (Date.now() - startedAt) + 'ms' };
  } catch (e) {
    return {
      best: null,
      failure: e.message || String(e),
      status: e.status,
      timing: (Date.now() - startedAt) + 'ms',
    };
  }
}

module.exports = {
  probeReleases, resolveLatestRelease, fetchGithubRelease, fetchGiteeRelease,
  parseVersion, isNewerVersion, RELEASES_PAGE,
  mode,
  configure,
  selectVersion,
  pickInstallerAsset,
  downloadInstaller,
  cleanStaleInstaller,
  install,
};
