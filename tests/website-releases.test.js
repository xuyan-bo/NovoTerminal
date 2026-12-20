import { afterEach, expect, it, vi } from 'vitest';
import { detectArch, loadReleases } from '@/website/frontend/src/releases';
import { LINKS } from '@/website/frontend/src/config';
import DownloadSection from '@/website/frontend/src/components/DownloadSection.vue';
import ChangelogDrawer from '@/website/frontend/src/components/ChangelogDrawer.vue';

afterEach(() => vi.unstubAllGlobals());

const release = (tag_name, names, flags = {}) => ({ tag_name, assets: names.map((name) => ({ name })), ...flags });
const response = (data) => ({ ok: true, json: async () => data });

function windowsCards(arch, releaseData) {
  const view = {
    ...DownloadSection.methods,
    platforms: [{ id: 'win' }, { id: 'mac' }], current: 'win', arch, release: releaseData, $t: (key) => key,
  };
  view.source = DownloadSection.computed.source.call(view);
  view.releaseUrl = DownloadSection.computed.releaseUrl.call(view);
  return DownloadSection.computed.cards.call(view);
}

it('当前平台确认 32 位后只推荐兼容包，架构检测期间使用发行页链接', async () => {
  vi.stubGlobal('navigator', { userAgentData: { getHighEntropyValues: async () => ({ architecture: 'x86', bitness: '32' }) } });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response([
    release('v1.0.0', ['setup-x64.exe', 'setup-arm64.exe', 'setup.exe', 'NovoTerminal-1.0.0-x64.dmg']),
  ])));
  const data = await loadReleases();
  const arch = await detectArch();
  expect(arch).toBe('x86');
  expect(windowsCards(null, data)[0]).toMatchObject({ assetName: '', url: LINKS.giteeReleases });
  const [windows, mac] = windowsCards(arch, data);
  expect(windows).toMatchObject({ assetName: '', url: LINKS.giteeReleases });
  expect(windows.assets).toHaveLength(3);
  expect(mac.assetName).toBe('NovoTerminal-1.0.0-x64.dmg');
  expect(windowsCards('arm64', data)[0].assetName).toBe('setup-arm64.exe');
  data.assets.push({ name: 'setup-x86.exe', platform: 'win', arch: 'x86', ext: 'exe', tag: data.tag });
  expect(windowsCards('x86', data)[0].assetName).toBe('setup-x86.exe');
});

it('Gitee 最新正式版附件未同步时从 GitHub 取得下载直链', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(response([release('v1.0.1', []), release('v1.0.0', ['old-setup-x64.exe'])]))
    .mockResolvedValueOnce(response([release('v1.0.1', ['NovoTerminal-Setup-1.0.1-x64.exe'])]));
  vi.stubGlobal('fetch', fetch);
  const data = await loadReleases();
  expect(data).toMatchObject({ provider: 'github', version: '1.0.1' });
  expect(fetch.mock.calls.map(([url]) => new URL(url).hostname)).toEqual(['gitee.com', 'api.github.com']);
  expect(windowsCards('x64', data)[0].url).toBe(`${LINKS.github}/releases/download/v1.0.1/NovoTerminal-Setup-1.0.1-x64.exe`);
});

it('普通下载跳过草稿和预发行版，保留已公开的预发行日志', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response([
    release('v3.0.0', ['draft-x64.exe'], { draft: true }),
    release('v2.0.0-beta.1', ['beta-x64.exe'], { prerelease: true }),
    release('v1.0.0', ['stable-x64.exe']),
  ])));
  const data = await loadReleases();
  expect(data.version).toBe('1.0.0');
  expect(windowsCards('x64', data)[0].assetName).toBe('stable-x64.exe');
  expect(data.releases.map(({ tag }) => tag)).toEqual(['v2.0.0-beta.1', 'v1.0.0']);
});

it('更新日志首次离线后重新打开会重试，成功后复用结果', async () => {
  const fetch = vi.fn().mockRejectedValue(new Error('offline'));
  vi.stubGlobal('fetch', fetch);
  const drawer = { ...ChangelogDrawer.data(), ...ChangelogDrawer.methods };
  ChangelogDrawer.watch.open.call(drawer, true);
  await vi.waitFor(() => expect(drawer.failed).toBe(true));
  fetch.mockReset().mockResolvedValue(response([release('v1.0.0', ['stable-x64.exe'])]));
  ChangelogDrawer.watch.open.call(drawer, false);
  ChangelogDrawer.watch.open.call(drawer, true);
  await vi.waitFor(() => expect(drawer.list[0]?.tag).toBe('v1.0.0'));
  expect(drawer.failed).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(1);
  ChangelogDrawer.watch.open.call(drawer, true);
  expect(fetch).toHaveBeenCalledTimes(1);
});
