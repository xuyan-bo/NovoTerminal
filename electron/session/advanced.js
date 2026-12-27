const { TELNET_DEFAULTS } = require('@/electron/telnet/connection');
const { SSH_DEFAULTS } = require('@/electron/ssh/connection');

/** Advanced defaults mirrored from renderer constants — used when method.advanced is missing */
const ADVANCED_DEFAULTS = {
  rdp: {
    engine: 'ironrdp',
    client: '',
    clientPath: '',
    resolution: 'auto',
    screenMode: 'fullscreen',
    monitors: 'single',
    promptCredentials: false,
    adminSession: false,
    clipboard: true,
    nla: true,
  },
  ssh: SSH_DEFAULTS,
  telnet: TELNET_DEFAULTS,
};

function protocolKey(id) {
  return String(id || '').toLowerCase();
}

/**
 * 主进程的宽松版本：脏值静默回落默认。
 * 与 electron/ssh|telnet/connection.js 的严格版本不同——那两处在真正建连时会把类型不符
 * 直接抛 SSH_CONFIG，这里只是拿不到坏参数就沿用默认，保证界面不会因为一条旧数据打不开。
 */
function resolveAdvanced(methodId, saved) {
  const key = protocolKey(methodId);
  if (!Object.hasOwn(ADVANCED_DEFAULTS, key)) return {};
  const base = { ...ADVANCED_DEFAULTS[key] };
  if (!saved || typeof saved !== 'object') return base;
  Object.keys(base).forEach((k) => {
    const v = saved[k];
    if (v === undefined || v === null) return;
    if (typeof base[k] === 'string' && String(v).trim() === '') return;
    if (typeof base[k] === 'number') {
      const n = Number(v);
      if (Number.isNaN(n) || String(v).trim() === '') return;
      base[k] = n;
      return;
    }
    if (typeof base[k] === 'boolean') {
      base[k] = !!v;
      return;
    }
    if (v !== '') base[k] = v;
  });
  return base;
}

function mapRdpDisplay(advanced) {
  const adv = advanced || ADVANCED_DEFAULTS.rdp;
  const mode = adv.screenMode === 'fullscreen' ? 'fullscreen' : 'window';
  const display = {
    mode,
    multimon: adv.monitors === 'multi',
    promptCredentials: !!adv.promptCredentials,
  };
  if (adv.resolution && adv.resolution !== 'auto') {
    const [w, h] = String(adv.resolution).split('x').map(Number);
    if (w > 0 && h > 0) {
      display.width = w;
      display.height = h;
    }
  }
  return display;
}

module.exports = { protocolKey, resolveAdvanced, mapRdpDisplay };
