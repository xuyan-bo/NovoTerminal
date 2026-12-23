// 截图全部复用仓库根 screenshots/，由 Vite 打包进产物，文件名做哈希。
import ssh1 from '@/screenshots/ssh-1.png';
import ssh2 from '@/screenshots/ssh-2.png';
import ssh3 from '@/screenshots/ssh-3.png';
import homeDark from '@/screenshots/home-dark.png';
import homeLight from '@/screenshots/home-light.png';
import assetTree from '@/screenshots/asset-tree.png';
import asset from '@/screenshots/asset.png';
import credentials1 from '@/screenshots/credentials-1.png';
import credentials2 from '@/screenshots/credentials-2.png';
import rdp1 from '@/screenshots/rdp-1.png';
import rdp3 from '@/screenshots/rdp-3.png';
import vnc1 from '@/screenshots/vnc-1.png';
import vnc2 from '@/screenshots/vnc-2.png';
import sftp from '@/screenshots/sftp.png';
import tabs from '@/screenshots/tabs.png';
import logs from '@/screenshots/logs.png';
import settings1 from '@/screenshots/settings-1.png';
import settings2 from '@/screenshots/settings-2.png';
import settings3 from '@/screenshots/settings-3.png';

export const HERO_SHOTS = [
  { id: 'home', src: homeDark },
  { id: 'ai', src: ssh3 },
  { id: 'terminal', src: ssh1 },
  { id: 'rdp', src: rdp1 },
  { id: 'vnc', src: vnc1 },
];

// 功能一览左侧页签按用户感知顺序由浅入深排序
export const TOUR_ITEMS = [
  {
    id: 'home',
    icon: 'grid',
    points: [
      { id: 'dark', src: homeDark },
      { id: 'light', src: homeLight },
      { id: 'layout', src: homeDark },
    ],
  },
  {
    id: 'ai',
    icon: 'spark',
    points: [
      { id: 'chat', src: ssh3 },
      { id: 'multi', src: ssh3 },
      { id: 'plan', src: ssh3 },
      { id: 'approval', src: ssh3 },
    ],
  },
  {
    id: 'ssh',
    icon: 'terminal',
    points: [
      { id: 'terminal', src: ssh1 },
      { id: 'search', src: ssh1 },
      { id: 'jump', src: ssh1 },
    ],
  },
  {
    id: 'remote',
    icon: 'display',
    points: [
      { id: 'rdp', src: rdp1 },
      { id: 'rdpConfig', src: rdp3 },
      { id: 'vnc', src: vnc1 },
      { id: 'vncConfig', src: vnc2 },
    ],
  },
  {
    id: 'sftp',
    icon: 'transfer',
    points: [
      { id: 'panel', src: sftp },
      { id: 'queue', src: sftp },
      { id: 'edit', src: sftp },
    ],
  },
  {
    id: 'monitor',
    icon: 'chart',
    points: [
      { id: 'panel', src: ssh2 },
      { id: 'rotate', src: homeDark },
    ],
  },
  {
    id: 'assets',
    icon: 'folder',
    points: [
      { id: 'tree', src: assetTree },
      { id: 'asset', src: asset },
      { id: 'credentials1', src: credentials1 },
      { id: 'credentials2', src: credentials2 },
    ],
  },
  {
    id: 'tabs',
    icon: 'tabs',
    points: [
      { id: 'split', src: tabs },
      { id: 'detach', src: tabs },
    ],
  },
  {
    id: 'personalize',
    icon: 'palette',
    points: [
      { id: 'colors', src: ssh1 },
      { id: 'font', src: ssh1 },
      { id: 'scroll', src: ssh1 },
    ],
  },
  {
    id: 'shortcuts',
    icon: 'keyboard',
    points: [
      { id: 'groups', src: settings1 },
      { id: 'conflict', src: settings1 },
    ],
  },
  {
    id: 'settings',
    icon: 'settings',
    points: [
      { id: 'general', src: settings1 },
      { id: 'data', src: settings2 },
      { id: 'ai', src: settings3 },
    ],
  },
  {
    id: 'logs',
    icon: 'log',
    points: [
      { id: 'logs', src: logs },
    ],
  },
];
