import { reactive } from 'vue';
import { api, unwrap, connectionErrorMessage } from '@/src/store';
import { t } from '@/src/i18n';

/** 主进程认证类失败码：只有这些才值得下一次重连时弹凭证窗（SSH 与 SFTP 共用同一条连接实现） */
const AUTH_ASK_AGAIN = new Set(['SSH_AUTH_FAILED', 'SSH_KEY_PARSE', 'AUTH_CANCELED', 'AUTH_REQUIRED']);

/**
 * 会话对象要自己就是响应式代理：push 进响应式数组后代码仍持有这个引用去改
 * status/remoteItems，Vue 3 只跟踪经过 proxy 的写入，普通对象不会触发重渲染。
 */
function createSession(meta, id, seq) {
  const name = meta.name || meta.host || '';
  return reactive({
    id,
    assetId: meta.assetId,
    name,
    label: seq > 1 ? `${name} (${seq})` : name,
    seq,
    host: meta.host || '',
    port: Number(meta.port) || 22,
    connId: null,
    opening: null,
    status: 'idle',
    error: '',
    // 上一次握手属于认证类失败：下次「重试」要当场重问凭证，别拿同一条被拒的口令再撞一次
    reask: false,
    alive: true,
    remotePath: '/',
    remotePathInput: '/',
    remoteHome: '/',
    windowsPaths: false,
    // 从 SSH 终端进来时带的当前目录，连上后作为首个目录，用完即清（重试不该再跳回去）
    initialPath: meta.initialPath || '',
    remoteItems: [],
    remoteSel: [],
    remoteAnchor: '',
    remoteSort: { key: 'name', dir: 'asc' },
    remoteLoading: false,
    directoryReady: false,
    remoteListRequest: null,
    taskPollConnId: null,
    tasks: [],
    // Tree bookkeeping is per session so a background transfer keeps updating its own rows.
    folderStates: new Map(),
    rowByKey: new Map(),
    rowByXferId: new Map(),
    recalcPending: new Set(),
    recalcTimer: null,
    progressBuffer: new Map(),
    progressFlush: null,
    ignoredXferIds: new Set(),
    standaloneById: new Map(),
    activeStandalonePaths: new Map(),
    standaloneReplies: new Set(),
    pendingTransfers: new Set(),
    pendingDone: new Set(),
    pruneTimer: null,
    refreshDirs: null,
    refreshTimer: null,
    refreshStartedAt: 0,
    pendingAdd: [],
    addTimer: null,
  });
}

export default {
  sessionById(id) {
    return this.sessions.find((s) => s.id === id) || null;
  },
  /**
   * 公用队列里的行要回到它所属的会话：文件夹树按 rootId 找扫描状态，单文件行按它在哪份
   * 任务列表里找。不能按 connId 找——重连或重新握手会换 connId，旧行就再也管不了了。
   */
  sessionOf(row) {
    if (!row) return null;
    const id = row.rootId || row.taskId;
    for (let i = 0; i < this.sessions.length; i += 1) {
      const s = this.sessions[i];
      if (s.folderStates.has(id) || s.tasks.indexOf(row) >= 0) return s;
    }
    return null;
  },
  statusText(s) {
    const map = {
      idle: t('conn.idle'),
      connecting: t('conn.connecting'),
      ready: t('conn.ready'),
      error: t('conn.error'),
    };
    return map[s.status] || s.status;
  },
  onUnload() {
    this.sessions.forEach((s) => {
      if (s.connId && api.sftpClose) api.sftpClose(s.connId).catch(() => {});
    });
  },

  /** 主进程（或页签右键「复制会话」）要求新增一个远端会话页签；同一资产可以开多个。 */
  addSession(meta) {
    if (!meta || !meta.assetId) return;
    // 编号只增不减：关掉 A(2) 后再开一条不能顶掉还活着的同名页签
    const same = this.sessions.filter((x) => x.assetId === meta.assetId);
    const seq = same.reduce((max, x) => Math.max(max, x.seq), 0) + 1;
    const s = createSession(meta, `ss-${++this._seq}`, seq);
    this.sessions.push(s);
    this.activateTab(s.id);
    this.bootSession(s);
  },
  /** 走主进程同一条打开入口，复制出的会话按当前资产配置连接。 */
  copySession(s) {
    if (!s || !api.sftpOpenWindow) return;
    // 主进程把异常包成 {__error} 返回，不 unwrap 就永远走不到 catch
    api
      .sftpOpenWindow({ assetId: s.assetId })
      .then((r) => unwrap(r))
      .catch((e) => this.$message.error(connectionErrorMessage(e)));
  },
  activateTab(id) {
    if (this.activeId === id) return;
    this.activeId = id;
    this.closeCtx();
    const s = this.sessionById(id);
    if (s && s.connId) this.syncTasks(s);
    this.$nextTick(() => this.scrollTabIntoView(id));
  },
  async bootLocal() {
    if (!api.sftpLocalList) return;
    await this.goLocal();
    if (!this._destroyed && this.localPath) this.refreshClipFiles();
  },
  bootSession(s) {
    if (!s?.alive || !api.sftpOpen) return;
    if (s.opening) return s.opening;
    if (s.connId) return s.connId;
    const opening = this.openSession(s).finally(() => {
      if (s.opening === opening) s.opening = null;
    });
    s.opening = opening;
    return opening;
  },
  async openSession(s) {
    s.status = 'connecting';
    s.error = '';
    try {
      const r = unwrap(await api.sftpOpen({ assetId: s.assetId, reask: s.reask }));
      // 连接返回前页签可能已被关闭
      if (!s.alive) {
        if (r.connId && api.sftpClose) api.sftpClose(r.connId).catch(() => {});
        return;
      }
      s.connId = r.connId;
      s.directoryReady = false;
      s.remoteItems = [];
      s.remoteSel = [];
      s.remoteAnchor = '';
      s.remoteHome = r.home || '/';
      s.windowsPaths = !!r.windowsPaths;
      s.status = 'ready';
      s.reask = false;
      const start = s.initialPath || s.remoteHome;
      s.initialPath = '';
      const listed = await this.goRemote(s, start, start === s.remoteHome ? null : s.remoteHome);
      if (!s.alive || s.connId !== r.connId) return;
      await this.syncTasks(s);
      if (listed) return r.connId;
      api.logWrite?.({
        level: 'warn', source: 'sftp', message: 'initial directory unavailable', meta: { connId: r.connId },
      })?.catch(() => {});
    } catch (e) {
      if (!s.alive) return;
      s.status = 'error';
      s.error = connectionErrorMessage(e);
      s.reask = AUTH_ASK_AGAIN.has(e && e.code);
      this.$message.error(s.error);
    }
  },
  releaseSession(s) {
    if (!s) return;
    s.alive = false;
    s.remoteListRequest = null;
    s.remoteLoading = false;
    if (s.recalcTimer) clearTimeout(s.recalcTimer);
    s.recalcTimer = null;
    s.recalcPending.clear();
    if (s.progressFlush) clearTimeout(s.progressFlush);
    s.progressFlush = null;
    s.progressBuffer.clear();
    if (s.pruneTimer) clearTimeout(s.pruneTimer);
    s.pruneTimer = null;
    s.pendingDone.clear();
    s.standaloneById.clear();
    s.activeStandalonePaths.clear();
    s.standaloneReplies.clear();
    if (s.refreshTimer) clearTimeout(s.refreshTimer);
    s.refreshTimer = null;
    s.refreshDirs = null;
    s.refreshStartedAt = 0;
    if (s.addTimer) clearTimeout(s.addTimer);
    s.addTimer = null;
    s.pendingAdd.length = 0;
    // 正在扫描的文件夹要收到取消信号，否则暂停中的扫描循环一直等不到恢复
    Array.from(s.folderStates.keys()).forEach((id) => this.forgetFolderTree(s, id));
    s.rowByKey.clear();
    s.rowByXferId.clear();
    if (s.connId && api.sftpClose) api.sftpClose(s.connId).catch(() => {});
    s.connId = null;
  },
  closeTab(s) {
    const hasTasks = s.tasks.some((x) => x.status === 'running' || x.status === 'paused' || x.status === 'queued');
    if (!s.connId && !hasTasks) {
      this.closeSession(s);
      return;
    }
    this.$confirm(t('sftp.tabCloseMsg', { name: s.label }), t('tab.closeConfirmTitle'), {
      confirmButtonText: t('msg.confirm'),
      cancelButtonText: t('msg.cancel'),
      type: 'warning',
    }).then(() => this.closeSession(s)).catch(() => {});
  },
  /** 关窗即销毁面板内全部会话，是否放行由这里的判定决定。 */
  hasLiveSession() {
    return this.sessions.some((s) => s.alive && (s.connId || s.status === 'connecting'));
  },
  confirmWindowClose() {
    if (!this.hasLiveSession()) {
      this.answerWindowClose(true);
      return;
    }
    this.$confirm(
      t('sftp.windowCloseMsg'),
      t('tab.closeConfirmTitle'),
      { confirmButtonText: t('msg.confirm'), cancelButtonText: t('msg.cancel'), type: 'warning' }
    ).then(
      () => this.answerWindowClose(true),
      () => this.answerWindowClose(false)
    );
  },
  /** 答复必须送达主进程，链路失败也不能把窗口卡在拦截状态。 */
  answerWindowClose(confirmed) {
    if (!api.sftpCloseAnswer) return;
    api.sftpCloseAnswer({ confirmed }).catch((e) => {
      if (api.logWrite) {
        api.logWrite({
          level: 'warn', source: 'sftp', message: 'panel close answer failed',
          meta: { confirmed, message: e.message },
        }).catch(() => {});
      }
    });
  },
};
