const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');
const { BaseAdapter } = require('@/electron/session/adapters/BaseAdapter');
const { tcpProbe } = require('@/electron/session/testers');

// 资产里存的是裸 IPv6，mstsc 的 /v 要加方括号才能和端口区分开
function bracketedHost(host) {
  const h = String(host || '');
  return h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
}

function mstscTarget(host, port) {
  return `${bracketedHost(host)}:${port || 3389}`;
}

// mstsc 认领的是 TERMSRV/<主机>（斜杠、不带端口）；与我们写的条目同名但类型不同（generic），
// 回收时只清掉自己这一条。
function credentialTarget(host) {
  return `TERMSRV/${bracketedHost(host)}`;
}

class RdpWindowsMstscAdapter extends BaseAdapter {
  constructor(onEvent, log) {
    super();
    this.id = 'rdp-windows-mstsc';
    this.candidates = [
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'mstsc.exe'),
      path.join(process.env.SystemRoot || 'C:\\Windows', 'SysWOW64', 'mstsc.exe'),
      'mstsc.exe',
    ];
    this.sessions = new Map();
    this.credentialTargets = new Set();
    this.onEvent = onEvent || (() => {});
    this.log = log || null;
  }

  capabilities() {
    return {
      embeddable: false,
      resolution: 'partial',
      colorDepth: false,
      refreshRate: false,
      multimon: 'partial',
      clipboard: false,
      processTracked: true,
    };
  }

  buildMstscArgs(payload) {
    const { asset, method, display } = payload;
    const args = [`/v:${mstscTarget(asset.host, method.port)}`];

    if (display.multimon) {
      args.push('/multimon');
    } else if (display.mode === 'fullscreen') {
      args.push('/f');
    } else if (display.width && display.height) {
      args.push(`/w:${display.width}`, `/h:${display.height}`);
    }
    if (display.promptCredentials) args.push('/prompt');
    if (method.advanced.adminSession) args.push('/admin');
    return args;
  }

  async connect(payload, sessionId) {
    if (process.platform !== 'win32') {
      throw Object.assign(new Error('mstsc RDP requires Windows'), { code: 'PLATFORM' });
    }
    const adv = (payload.advanced && payload.advanced.clientPath) ||
      ((payload.method && payload.method.advanced) || {}).clientPath || '';
    let mstsc = this.candidates[0];
    if (adv) {
      try { if (fs.existsSync(adv) && this.matchesBinary(adv)) mstsc = adv; } catch (_) {}
    }
    const args = this.buildMstscArgs(payload);
    const auth = payload.auth || {};
    // mstsc 没有命令行口令参数：把库里的凭证写进 Windows 凭证管理器，它自己认领，避免弹框
    const target = credentialTarget(payload.asset.host);
    const key = target.toLowerCase();
    let credTarget = '';
    payload.signal?.throwIfAborted();
    if (auth.password && !args.includes('/prompt') && !this.credentialTargets.has(key)) {
      this.credentialTargets.add(key);
      const cmdArgs = ['/generic:' + target];
      if (auth.username) cmdArgs.push(`/user:${auth.username}`);
      cmdArgs.push('/pass:' + auth.password);
      try {
        const error = await new Promise((resolveStep) => execFile('cmdkey.exe', cmdArgs, resolveStep));
        if (error) throw error;
        credTarget = target;
      } catch (error) {
        this.credentialTargets.delete(key);
        this.log?.warn('rdp', 'cmdkey credential write failed', {
          host: payload.asset.host, port: payload.method.port, code: error.code,
        });
      }
    }
    if (!credTarget && (auth.password || this.credentialTargets.has(key)) && !args.includes('/prompt')) {
      args.push('/prompt');
    }

    try {
      payload.signal?.throwIfAborted();
      return await new Promise((resolve, reject) => {
        const child = spawn(mstsc, args, {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.once('error', reject);
        child.once('spawn', () => {
          child.unref();
          this.sessions.set(sessionId, { pid: child.pid, credTarget });
          if (!payload.signal?.aborted) {
            this.onEvent({ type: 'connected', sessionId, pid: child.pid, embeddable: false });
          }
          resolve({ pid: child.pid, args, note: 'mstsc launched via CLI' });
        });
        child.once('exit', (code) => {
          this.endSession(sessionId, code);
        });
      });
    } catch (error) {
      await this.removeCredential(credTarget);
      if (error !== payload.signal?.reason) error.code ||= 'SPAWN_FAILED';
      throw error;
    }
  }

  /** 只回收我们自己写的那条 generic 凭证；用户在 mstsc 里勾「记住我的凭证」留下的条目不动。 */
  async removeCredential(target) {
    if (!target) return;
    try {
      const error = await new Promise((resolve) => execFile('cmdkey.exe', ['/delete:' + target], resolve));
      if (error) throw error;
    } catch (error) {
      this.log?.warn('rdp', 'cmdkey credential cleanup failed', { target, code: error.code });
    } finally {
      this.credentialTargets.delete(target.toLowerCase());
    }
  }

  async endSession(sessionId, code, terminate = false) {
    const entry = this.sessions.get(sessionId);
    if (!entry) return { ok: true };
    entry.closing ??= (async () => {
      if (terminate && entry.pid) {
        try {
          const error = await new Promise((resolve) => {
            execFile('taskkill.exe', ['/PID', String(entry.pid), '/T'], resolve);
          });
          if (error) throw error;
        } catch (error) {
          this.log?.warn('rdp', 'mstsc termination failed', { sessionId, code: error.code });
        }
      }
      await this.removeCredential(entry.credTarget);
      this.sessions.delete(sessionId);
      this.onEvent({ type: 'ended', sessionId, code, client: this.id });
      return { ok: true };
    })();
    return entry.closing;
  }

  disconnect(sessionId) {
    return this.endSession(sessionId, 0, true);
  }

  async probe() {
    if (process.platform !== 'win32') {
      return { ok: false, code: 'PLATFORM', message: 'mstsc only on Windows' };
    }
    for (const p of this.candidates) {
      if (!p.includes('/') && !p.includes('\\')) continue;
      try {
        if (fs.existsSync(p)) return { ok: true, path: p };
      } catch (_) {}
    }
    return { ok: false, code: 'MSTSC_NOT_FOUND', message: 'mstsc.exe not found' };
  }
}

module.exports = { RdpWindowsMstscAdapter, tcpProbe };
