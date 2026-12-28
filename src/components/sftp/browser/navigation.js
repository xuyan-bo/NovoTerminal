import { markRaw, toRaw } from 'vue';
import { api, unwrap, connectionErrorMessage } from '@/src/store';
import { t } from '@/src/i18n';
import { PARENT_ROW, joinRemote, localPathOf, panelListingItems, parentLocal, parentRemote, sortItems } from '@/src/components/sftp/utils';

export default {
  async goLocal(p, background = false) {
    // On Windows, '/' in the local panel means "all drives", not a filesystem root.
    if (p === '/' && api.platform === 'win32') return this.loadDrives();
    if (this._destroyed || this.localLoading || (background && this._localListRequest)) return;
    const request = Symbol();
    this._localListRequest = request;
    this.localLoading = !background;
    try {
      const r = unwrap(await api.sftpLocalList(p, true));
      if (this._destroyed || this._localListRequest !== request) return;
      const items = panelListingItems(r, this.localSort);
      if (this.localPath !== r.path && this.ctx?.side === 'local') this.closeCtx();
      this.localComputer = false;
      this.localPath = r.path;
      if (!background) this.localPathInput = r.path;
      this.localHome = r.home || this.localHome || r.path;
      this.localItems = items;
      this.localSel = [];
      this.localAnchor = '';
    } catch (e) {
      if (!this._destroyed && this._localListRequest === request) {
        if (!background) this.localPathInput = this.localPath;
        this.$message.error(connectionErrorMessage(e));
      }
    } finally {
      if (this._localListRequest === request) {
        this._localListRequest = null;
        this.localLoading = false;
      }
    }
  },
  async loadDrives() {
    if (this._destroyed || this.localLoading) return;
    this._localListRequest = null;
    this.localLoading = true;
    try {
      const drives = unwrap(await api.sftpDrives()) || [];
      if (this._destroyed) return;
      if (!this.localComputer && this.ctx?.side === 'local') this.closeCtx();
      this.localComputer = true;
      this.localPath = '/';
      this.localPathInput = '/';
      this.localItems = sortItems([PARENT_ROW, ...drives.map((d) => ({ ...d, name: `${t('sftp.disk')} (${String(d.name || '').slice(0, 1)}:)` }))], this.localSort);
      this.localSel = [];
      this.localAnchor = '';
    } catch (e) {
      if (!this._destroyed) {
        this.localPathInput = this.localPath;
        this.$message.error(connectionErrorMessage(e));
      }
    } finally {
      this.localLoading = false;
    }
  },
  /** fallback 只用于首个目录（来自 SSH 终端的 cwd）：进不去时静默回家目录，不弹错误。 */
  async goRemote(s, p, fallback, background = false) {
    const connId = s?.connId;
    if (!s?.alive || !connId) return;
    if (s.remoteListRequest?.connId === connId && (s.remoteLoading || background)) return;
    const target = p || '/';
    const request = markRaw({ connId });
    s.remoteListRequest = request;
    s.remoteLoading = !background;
    const current = () => s.alive && s.connId === connId && s.remoteListRequest === request;
    try {
      const r = unwrap(await api.sftpList(connId, target, true));
      if (!current()) return;
      const path = r.path || target;
      const items = panelListingItems(r, s.remoteSort);
      if (s === this.s && s.remotePath !== path && this.ctx?.side === 'remote') this.closeCtx();
      s.remotePath = path;
      if (!background) s.remotePathInput = s.remotePath;
      s.directoryReady = true;
      s.remoteItems = items;
      s.remoteSel = [];
      s.remoteAnchor = '';
      return true;
    } catch (e) {
      if (!current()) return;
      if (fallback) {
        s.remoteLoading = false;
        return this.goRemote(s, fallback);
      }
      if (!background) s.remotePathInput = s.remotePath;
      this.$message.error(connectionErrorMessage(e));
    } finally {
      if (s.remoteListRequest === request) {
        s.remoteListRequest = null;
        s.remoteLoading = false;
      }
    }
  },
  localUp() {
    if (this.localComputer) return;
    // From a drive root (C:\) up once -> show all drives (This PC).
    if (/^[A-Za-z]:[\\/]?$/.test(this.localPath)) return this.loadDrives();
    this.goLocal(parentLocal(this.localPath) || this.localHome);
  },
  remoteUp(s) {
    this.goRemote(s, parentRemote(s.remotePath));
  },
  refreshRemote(s) {
    return this.goRemote(s, s.directoryReady === false ? s.remoteHome : s.remotePath);
  },
  onSortChange(side, key) {
    const cur = side === 'local' ? this.localSort : this.remoteSort;
    const next =
      cur.key === key
        ? { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: key === 'name' ? 'asc' : 'desc' };
    if (side === 'local') {
      this.localSort = next;
      this.localItems = sortItems(toRaw(this.localItems), next);
    } else {
      this.remoteSort = next;
      this.remoteItems = sortItems(toRaw(this.remoteItems), next);
    }
  },
  onLocalDbl(f) {
    if (f.isParent) return this.localUp();
    if (f.isDrive) return this.goLocal(f.path);
    if (f.isDir) return this.goLocal(localPathOf(this.localPath, f));
    const s = this.needRemote();
    if (s) this.uploadPaths(s, [localPathOf(this.localPath, f)], s.remotePath);
  },
  onRemoteDbl(s, f) {
    if (f.isParent) return this.remoteUp(s);
    const remotePath = joinRemote(s.remotePath, f.name, s.windowsPaths);
    if (f.isDir) return this.goRemote(s, remotePath);
    this.downloadPaths(s, [remotePath], this.localDropDir());
  },
};
