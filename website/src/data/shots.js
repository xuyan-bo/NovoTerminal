// 截图全部复用仓库根 screenshots/，由 Vite 打包进产物，文件名做哈希。
import ssh1 from '../../../screenshots/ssh-1.png';
import ssh2 from '../../../screenshots/ssh-2.png';
import ssh3 from '../../../screenshots/ssh-3.png';
import homeDark from '../../../screenshots/home-dark.png';
import homeLight from '../../../screenshots/home-light.png';
import assetTree from '../../../screenshots/asset-tree.png';
import asset from '../../../screenshots/asset.png';
import credentials1 from '../../../screenshots/credentials-1.png';
import credentials2 from '../../../screenshots/credentials-2.png';
import rdp1 from '../../../screenshots/rdp-1.png';
import rdp3 from '../../../screenshots/rdp-3.png';
import vnc1 from '../../../screenshots/vnc-1.png';
import vnc2 from '../../../screenshots/vnc-2.png';
import sftp from '../../../screenshots/sftp.png';
import tabs from '../../../screenshots/tabs.png';
import logs from '../../../screenshots/logs.png';
import settings1 from '../../../screenshots/settings-1.png';
import settings2 from '../../../screenshots/settings-2.png';
import settings3 from '../../../screenshots/settings-3.png';

export const HERO_SHOTS = [
  { id: 'ai', src: ssh3 },
  { id: 'terminal', src: ssh1 },
  { id: 'monitor', src: ssh2 },
  { id: 'rdp', src: rdp1 },
  { id: 'sftp', src: sftp },
];

export const TOUR_ITEMS = [
  {
    id: 'home',
    icon: 'grid',
    shots: [
      { id: 'dark', src: homeDark },
      { id: 'light', src: homeLight },
    ],
  },
  {
    id: 'assets',
    icon: 'folder',
    shots: [
      { id: 'tree', src: assetTree },
      { id: 'asset', src: asset },
      { id: 'credentials1', src: credentials1 },
      { id: 'credentials2', src: credentials2 },
    ],
  },
  {
    id: 'ssh',
    icon: 'terminal',
    shots: [{ id: 'terminal', src: ssh1 }],
  },
  {
    id: 'monitor',
    icon: 'chart',
    shots: [{ id: 'panel', src: ssh2 }],
  },
  {
    id: 'ai',
    icon: 'spark',
    shots: [{ id: 'chat', src: ssh3 }],
  },
  {
    id: 'remote',
    icon: 'display',
    shots: [
      { id: 'rdp', src: rdp1 },
      { id: 'rdpConfig', src: rdp3 },
      { id: 'vnc', src: vnc1 },
      { id: 'vncConfig', src: vnc2 },
    ],
  },
  {
    id: 'sftp',
    icon: 'transfer',
    shots: [{ id: 'panel', src: sftp }],
  },
  {
    id: 'tabs',
    icon: 'tabs',
    shots: [{ id: 'split', src: tabs }],
  },
  {
    id: 'ops',
    icon: 'log',
    shots: [
      { id: 'logs', src: logs },
      { id: 'settings1', src: settings1 },
      { id: 'settings2', src: settings2 },
      { id: 'settings3', src: settings3 },
    ],
  },
];

export const AI_SHOT = ssh3;
