// 演示素材全部复用仓库根 screenshots/，由 Vite 打包进产物，文件名做哈希。
const files = import.meta.glob(['@/screenshots/*.avif'], { eager: true, import: 'default', query: '?url' });
const screenshots = Object.fromEntries(Object.entries(files).map(([path, url]) => [path.split('/').pop(), url]));
const {
  'ssh-1.avif': ssh1,
  'ssh-2.avif': ssh2,
  'ssh-3.avif': ssh3,
  'home-dark.avif': homeDark,
  'home-light.avif': homeLight,
  'asset-tree.avif': assetTree,
  'asset.avif': asset,
  'credentials-1.avif': credentials1,
  'credentials-2.avif': credentials2,
  'rdp-1.avif': rdp1,
  'rdp-3.avif': rdp3,
  'vnc-1.avif': vnc1,
  'sftp.avif': sftp,
  'tabs.avif': tabs,
} = screenshots;

export const HERO_SHOTS = [
  { id: 'home', src: homeLight || homeDark },
  { id: 'ai', src: ssh3 },
  { id: 'terminal', src: ssh1 },
  { id: 'rdp', src: rdp1 },
  { id: 'vnc', src: vnc1 },
  { id: 'sftp', src: sftp },
].filter((shot) => shot.src);

// 每张实机截图自带的窗口描边宽度，按 [上, 右, 下, 左] 记，单位是源图像素（实测描边 + 1px 余量）。
// 截图尺寸不一致（静图 1500×920、动图 1504×923），四周描边也各图不同：统一按一个比例裁，
// 描边较宽的一侧仍会露出深色细线，所以逐张量、逐张裁。描边所在的一侧多留 2px，
// 让裁切边界落在干净内容上——边界那一像素会带一点描边色，靠得太近仍看得出灰线。
const SHOT_TRIM = {
  'home-light.avif': [4, 0, 0, 0],
  'ssh-1.avif': [4, 0, 0, 0],
  'ssh-3.avif': [4, 0, 0, 0],
  'sftp.avif': [4, 0, 0, 0],
  'rdp-1.avif': [4, 3, 0, 4],
  'vnc-1.avif': [4, 3, 0, 3],
  'tour-ai-agent.avif': [4, 0, 0, 0],
  'tour-ai-ask.avif': [4, 0, 0, 0],
  'tour-ai-plan.avif': [4, 0, 0, 0],
  'tour-assets-groups.avif': [4, 0, 0, 0],
  'tour-backup-export.avif': [4, 0, 0, 0],
  'tour-backup-restore.avif': [4, 0, 0, 0],
  'tour-credentials-manage.avif': [4, 0, 0, 0],
  'tour-home-widgets.avif': [4, 0, 0, 0],
  'tour-models-approval.avif': [4, 0, 0, 0],
  'tour-models-model.avif': [4, 0, 0, 0],
  'tour-models-search.avif': [4, 0, 0, 0],
  'tour-personalize-terminal.avif': [4, 0, 0, 0],
  'tour-personalize-theme.avif': [4, 0, 0, 0],
  'tour-remote-rdpConfig.avif': [4, 0, 0, 0],
  'tour-sftp-edit.avif': [4, 0, 0, 0],
  'tour-shortcuts-shortcuts.avif': [4, 0, 0, 0],
  'tour-ssh-assistant.avif': [4, 0, 0, 0],
  'tour-ssh-monitor.avif': [4, 0, 0, 0],
  'tour-ssh-search.avif': [4, 0, 0, 0],
  'tour-workspace-detach.avif': [4, 0, 0, 0],
  'tour-workspace-split.avif': [4, 0, 0, 0],
  'tour-assets-access.avif': [3, 3, 3, 3],
  'tour-assets-sort.avif': [3, 3, 3, 3],
  'tour-credentials-auth.avif': [3, 3, 3, 3],
  'tour-home-layout.avif': [3, 3, 3, 3],
  'tour-home-monitor.avif': [3, 3, 3, 3],
  'tour-ssh-explain.avif': [3, 3, 3, 3],
  'tour-ssh-translate.avif': [3, 3, 3, 3],
};

const FILENAMES = new Map(Object.entries(screenshots).map(([name, url]) => [url, name]));
export const NO_TRIM = [0, 0, 0, 0];
const trimOf = (url) => (url ? SHOT_TRIM[FILENAMES.get(url)] || NO_TRIM : NO_TRIM);

export const TOUR_ITEMS = [
  {
    id: 'home',
    icon: 'grid',
    src: homeLight || homeDark,
    points: [
      { id: 'layout' },
      { id: 'monitor' },
      { id: 'widgets' },
    ],
  },
  {
    id: 'credentials',
    icon: 'key',
    points: [
      { id: 'manage', src: credentials1 },
      { id: 'auth', src: credentials2 },
    ],
  },
  {
    id: 'assets',
    icon: 'folder',
    src: assetTree || asset,
    points: [
      { id: 'groups' },
      { id: 'sort' },
      { id: 'access', src: asset },
    ],
  },
  {
    id: 'ssh',
    icon: 'terminal',
    src: ssh1,
    points: [
      { id: 'translate' },
      { id: 'explain' },
      { id: 'search' },
      { id: 'assistant' },
      { id: 'monitor', src: ssh2 },
    ],
  },
  {
    id: 'ai',
    icon: 'spark',
    src: ssh3,
    points: [
      { id: 'multi' },
      { id: 'ask' },
      { id: 'plan' },
      { id: 'agent' },
    ],
  },
  {
    id: 'remote',
    icon: 'display',
    points: [
      { id: 'vnc', src: vnc1 },
      { id: 'rdp', src: rdp1 },
      { id: 'rdpConfig', src: rdp3 },
    ],
  },
  {
    id: 'sftp',
    icon: 'transfer',
    src: sftp,
    points: [
      { id: 'transfer' },
      { id: 'edit' },
    ],
  },
  {
    id: 'workspace',
    icon: 'tabs',
    src: tabs || ssh1,
    points: [
      { id: 'split' },
      { id: 'detach' },
    ],
  },
  {
    id: 'models',
    icon: 'settings',
    points: [
      { id: 'model' },
      { id: 'search' },
      { id: 'approval' },
    ],
  },
  {
    id: 'personalize',
    icon: 'palette',
    points: [
      { id: 'theme' },
      { id: 'terminal' },
    ],
  },
  {
    id: 'shortcuts',
    icon: 'keyboard',
    points: [
      { id: 'shortcuts' },
    ],
  },
  {
    id: 'backup',
    icon: 'shield',
    points: [
      { id: 'export' },
      { id: 'restore' },
    ],
  },
].map((item) => ({
  ...item,
  trim: trimOf(item.src),
  points: item.points.map((point) => {
    const filename = `tour-${item.id}-${point.id}`;
    const src = screenshots[`${filename}.avif`] || point.src;
    // 没有专属截图的条目沿用分组兜底图，这里不能给空裁切量，否则会盖掉分组的裁切设置。
    return { ...point, src, trim: src ? trimOf(src) : undefined };
  }),
}));
