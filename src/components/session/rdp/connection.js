import { markRaw } from 'vue';
import { api, unwrap, refresh, findAsset } from '@/src/store';
import { t } from '@/src/i18n';
import init, { SessionBuilder, DesktopSize, Extension } from 'ironrdp-wasm';

function parseResolution(res) {
  if (!res || res === 'auto') return null;
  const parts = String(res).split('x').map(Number);
  if (parts.length === 2 && parts[0] > 0 && parts[1] > 0) {
    return { width: parts[0], height: parts[1] };
  }
  return null;
}

// IronRDP 要求域和用户名分开，mstsc/xfreerdp 各自的处理见对应适配器，
// 所以资产里只有用户名一个字段时这里按 DOMAIN\user 的写法拆出来，两种引擎才等价。
function splitUserDomain(user) {
  const value = String(user || '');
  const sep = value.indexOf('\\');
  if (sep <= 0) return { user: value, domain: '' };
  return { user: value.slice(sep + 1), domain: value.slice(0, sep) };
}


/** IronErrorKind 是 d.ts 文档化的枚举（0–6），逐个映射成可读文案；其它形态仍显示原始信息。 */
const RDP_ERROR_KIND_KEYS = {
  0: 'err.rdp.general',
  1: 'err.rdp.wrongPassword',
  2: 'err.rdp.logonFailure',
  3: 'err.rdp.accessDenied',
  4: 'err.rdp.rdCleanPath',
  5: 'err.rdp.proxyConnect',
  6: 'err.rdp.negotiation',
};

/** 认证失败后当场自动重问几次（与主进程 SSH_AUTH_RETRY 同值） */
const RDP_AUTH_RETRY = 2;

function isAuthError(error) {
  const kind = typeof error?.kind === 'function' ? error.kind() : -1;
  return kind === 1 || kind === 2;
}

export default {
  errText(e) {
    const v = e && typeof e === 'object' ? e : null;
    if (v) {
      // 主进程错误码优先查词条，查不到才回退英文技术描述
      if (typeof v.code === 'string' && v.code) {
        const coded = 'err.' + v.code;
        const mapped = t(coded);
        if (mapped !== coded) return mapped;
      }
      for (const k of ['message', 'code', 'origin']) {
        const val = v[k];
        if (typeof val === 'string' && val) return val;
        if (val && typeof val === 'object') {
          try {
            return JSON.stringify(val);
          } catch (_) {}
        }
      }
      try {
        return JSON.stringify(v);
      } catch (_) {}
    }
    return String(e);
  },
  errUserText(e) {
    if (e && typeof e.kind === 'function') {
      const key = RDP_ERROR_KIND_KEYS[e.kind()];
      if (key) return t(key);
    }
    return this.errText(e);
  },
  /** IronErrorKind 1/2 是口令类错误：记下重问标记，错误文案照旧返回给用户 */
  authErrorText(e) {
    this._lastAuthError = isAuthError(e);
    if (this._lastAuthError) this._reask = true;
    return this.errUserText(e);
  },
  /**
   * 口令被服务器拒绝时当场重新要一次凭证（与 VNC、SSH 的重问一致），不等用户点重连。
   * 上限内自动重建会话；非认证错误或预算用尽就停在错误态。
   */
  retryAuth() {
    if (!this._lastAuthError) return;
    this._lastAuthError = false;
    if (this._authTries >= RDP_AUTH_RETRY) return;
    this._authTries += 1;
    this.connect();
  },
  async connect() {
    this.disconnectNow(true);
    const version = this._connectVersion;
    this.status = 'connecting';
    this.statusDetail = '';

    if (!api.rdpConnect) {
      this.status = 'error';
      this.statusDetail = t('msg.needElectron');
      return;
    }

    let r;
    try {
      r = unwrap(await api.rdpConnect({ assetId: this.assetId, methodId: this.methodId }));
    } catch (e) {
      if (this._disposed || version !== this._connectVersion) return;
      this.status = 'error';
      this.statusDetail = this.authErrorText(e);
      this.retryAuth();
      return;
    }

    if (this._disposed || version !== this._connectVersion) {
      await api.rdpDisconnect(r.sessionId).catch(() => {});
      return;
    }
    this.liveSessionId = r.sessionId;

    let endedVersion;
    this.offState = api.onRdpState((ev) => {
      if (!ev || ev.sessionId !== this.liveSessionId) return;
      // 代理的 connected 只到 TCP+TLS 与 RDCleanPath，认证仍发生在 wasm 侧，不能提前翻绿：
      // builder.connect() 取回 Session 才算连上，与 VNC 故意忽略代理 ready 是同一条口径。
      if (ev.type === 'ended') {
        // 握手中的正常断链交给 WASM 报认证结果，保留重新询问凭证的机会。
        if (this.status === 'connected') {
          this.disconnectNow(false);
          endedVersion = this._connectVersion;
        }
      } else if (ev.type === 'error') {
        this.disconnectNow(true);
        this.status = 'error';
        this.statusDetail = this.errText(ev);
      }
    });

    const canvas = this.$refs.canvas;
    const screenEl = this.$refs.screenEl;
    if (!canvas || !screenEl) {
      this.disconnectNow(true);
      this.status = 'error';
      return;
    }

    this._clipboardEnabled = true;
    try {
      const asset = findAsset(this.assetId);
      const method =
        asset && asset.asset && asset.asset.methods && asset.asset.methods[this.methodId];
      const advanced = (method && method.advanced) || {};
      const host = r.host || (asset && asset.asset && asset.asset.host) || '';
      const port = r.port || 3389;
      // IronRDP 在渲染端建会话，登录名与口令由主进程按凭证解析后只回给这个窗口
      const auth = unwrap(
        await api.sessionAuth({ assetId: this.assetId, methodId: this.methodId, reask: this._reask })
      );
      if (this._disposed || version !== this._connectVersion) return;
      const logon = splitUserDomain(auth.username || '');
      const password = auth.password || '';
      const nla = advanced.nla !== false;
      const clipboard = advanced.clipboard !== false;
      this._clipboardEnabled = clipboard;

      await init();

      if (this._disposed || version !== this._connectVersion) return;

      const parsed = parseResolution(advanced.resolution);
      // 「跟随系统」按本机屏幕尺寸请求桌面；两种取值都只在连接时定一次，之后靠 CSS 缩放适配容器
      let dw = (parsed && parsed.width) || window.screen.width || 1280;
      let dh = (parsed && parsed.height) || window.screen.height || 720;
      if (dw < 320) dw = 320;
      if (dh < 240) dh = 240;

      const builder = new SessionBuilder();
      builder.username(logon.user);
      if (logon.domain) builder.serverDomain(logon.domain);
      builder.password(password);
      // IPv6 不加方括号时代理按最后一个冒号切端口，会把地址本身切坏（与外部客户端适配器同一条规则）
      const rdpTarget = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
      builder.destination(`${rdpTarget}:${port}`);
      builder.proxyAddress(r.wsUrl);
      builder.authToken('none');
      builder.renderCanvas(canvas);
      builder.desktopSize(new DesktopSize(dw, dh));
      builder.extension(new Extension('enable_credssp', nla));

      builder.setCursorStyleCallbackContext(canvas);
      builder.setCursorStyleCallback(function (style) {
        canvas.style.cursor = style || 'default';
      });
      builder.canvasResizedCallback(() => {
        if (version !== this._connectVersion || !this.$refs.canvas) return;
        this.showCanvas = true;
        this.$nextTick(() => this._applyScale());
      });

      if (clipboard) {
        builder.remoteClipboardChangedCallback((cbData) => {
          if (version === this._connectVersion) return this._onRemoteClipboard(cbData);
        });
        builder.forceClipboardUpdateCallback(() => {
          if (version === this._connectVersion) return this._syncLocalToRemote();
        });
      }

      const session = await builder.connect();
      if (this._disposed || version !== this._connectVersion) {
        try {
          session.shutdown();
        } catch (_) {}
        return;
      }
      // WASM 会话不能进响应式：代理后 this.session 与 setupInput 拿到的原始对象不再全等，
      // 每个输入回调都会被「会话已换」的判断挡掉，于是画面照常刷新但鼠标键盘毫无反应。
      this.session = markRaw(session);
      const ds = session.desktopSize();
      canvas.width = ds.width;
      canvas.height = ds.height;
      this.showCanvas = true;
      this.status = 'connected';
      api.rdpHandshake?.(r.sessionId).catch(() => {});
      this.statusDetail = '';
      this._reask = false;
      this._authTries = 0;
      this.setupInput(canvas, session);
      this._applyScale();
      this._startClipPoll();

      if (typeof ResizeObserver !== 'undefined' && screenEl) {
        if (this._resizeObserver) this._resizeObserver.disconnect();
        this._resizeObserver = new ResizeObserver(() => this._applyScale());
        this._resizeObserver.observe(screenEl);
      }

      session
        .run()
        .then((info) => {
          // 正常结束也记下原因，否则失败排查只剩一条「已断开」。
          if (info) console.info('[rdp] session ended, reason:', info.reason());
          if (this.session === session) this.cleanupSession(session);
        })
        .catch((e) => {
          const currentSession = this.session === session;
          // 代理可能先结束，随后 WASM 才报认证拒绝。新一轮连接开始后旧错误作废。
          const lateAuthError = !this._disposed && endedVersion === this._connectVersion && isAuthError(e);
          if (!currentSession && !lateAuthError) return;
          console.error('[rdp] session.run error:', e);
          api.logWrite?.({
            level: 'warn', source: 'rdp', message: 'rdp session runtime failed',
            meta: { sessionId: r.sessionId, code: 'RDP_RUNTIME' },
          })?.catch(() => {});
          if (currentSession) this.disconnectNow(true);
          this.status = 'error';
          this.statusDetail = this.authErrorText(e);
          this.retryAuth();
        });

      refresh().catch(() => {});
    } catch (e) {
      if (this._disposed || version !== this._connectVersion) return;
      console.error('[rdp] connect error:', e);
      // 代理已建立或订阅已挂上时失败要就地释放，不能留到组件销毁才清
      this.disconnectNow(true);
      this.status = 'error';
      this.statusDetail = this.authErrorText(e);
      this.retryAuth();
    }
  },
};
