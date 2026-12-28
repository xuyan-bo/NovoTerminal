import { api, unwrap, connectionErrorMessage } from '@/src/store';
import { t } from '@/src/i18n';
import { joinLocal, joinRemote, localPathOf } from '@/src/components/sftp/utils';

export default {
  onBlankCtx(e, side) {
    // 「此电脑」视图里没有一个真实目录能承载新建/全选，只留刷新
    const computerView = side === 'local' && this.localComputer;
    const items = [];
    if (!computerView) {
      items.push({ act: 'mkdir', label: t('sftp.mkdir'), icon: 'FolderAdd' });
      items.push({ act: 'mkfile', label: t('sftp.mkfile'), icon: 'Document' });
    }
    if (side === 'remote') {
      items.push({ act: 'paste', label: t('sftp.paste'), icon: 'DocumentAdd', disabled: !this.clipHasFiles });
    }
    items.push({ act: 'refresh', label: t('sftp.refresh'), icon: 'Refresh' });
    if (!computerView) items.push({ act: 'select-all', label: t('sftp.selectAll'), icon: 'Finished' });
    this.openCtxAt(e, side, null, items);
    if (side === 'remote') this.refreshClipFiles();
  },
  /** 菜单 fixed 跟随光标，量出尺寸后收进视口，避免靠近右/下边缘时溢出点不到；两处右键入口共用。 */
  openCtxAt(e, side, item, items, targets = []) {
    this.ctx = { visible: true, x: e.clientX, y: e.clientY, side, item, items, targets };
    this.$nextTick(() => {
      const el = this.$el && this.$el.querySelector('.sftp-ctx');
      if (!el) return;
      const pad = 4;
      const maxX = window.innerWidth - el.offsetWidth - pad;
      const maxY = window.innerHeight - el.offsetHeight - pad;
      this.ctx.x = Math.max(pad, Math.min(e.clientX, maxX));
      this.ctx.y = Math.max(pad, Math.min(e.clientY, maxY));
    });
  },
  /** The OS clipboard can change at any moment, so the paste item is re-checked on open and on focus. */
  async refreshClipFiles() {
    const request = Symbol();
    this._clipFilesRequest = request;
    let has = false;
    let failure;
    if (api.sftpClipboardFiles) {
      try {
        const files = unwrap(await api.sftpClipboardFiles());
        has = !!(files && files.length);
      } catch (error) {
        failure = error;
      }
    }
    if (this._destroyed || this._clipFilesRequest !== request) return;
    if (failure && !this._clipFilesFailed) {
      api.logWrite?.({
        level: 'warn', source: 'sftp', message: 'clipboard file list unavailable',
        meta: { code: failure.code || 'ERROR' },
      })?.catch(() => {});
    }
    this._clipFilesFailed = Boolean(failure);
    this.clipHasFiles = has;
    const item = (this.ctx.items || []).find((x) => x.act === 'paste');
    if (item && this.ctx.visible) item.disabled = !has;
  },
  onItemCtx(e, side, f) {
    // 盘符行只能进入，不参与重命名/删除/上传
    if (f.isParent || f.isDrive) return;
    const sel = side === 'local' ? this.localSel : this.remoteSel;
    if (sel.indexOf(f.name) < 0) this.onRowSelect(side, f.name, {});
    const targets = this.selItems(side);
    const many = targets.length > 1;
    const items = [];
    if (side === 'local') {
      if (many) items.push({ act: 'upload-selected', label: t('sftp.uploadSelected'), icon: 'Upload' });
      else if (f.isDir) items.push({ act: 'upload-folder', label: t('sftp.uploadFolder'), icon: 'Upload' });
      else items.push({ act: 'upload-file', label: t('sftp.uploadFile'), icon: 'Upload' });
    } else if (many || !f.isDir) {
      items.push({ act: 'download-here', label: t('sftp.downloadHere'), icon: 'Download' });
      items.push({ act: 'download-to', label: t('sftp.downloadTo'), icon: 'Download' });
    } else {
      items.push({ act: 'download-folder', label: t('sftp.downloadFolder'), icon: 'Download' });
    }
    if (!many) {
      if (!f.isDir) items.push({ act: 'edit', label: t('sftp.edit'), icon: 'Edit' });
      items.push({ act: 'rename', label: t('sftp.rename'), icon: 'EditPen' });
      if (side === 'remote') items.push({ act: 'chmod', label: t('sftp.chmod'), icon: 'Setting' });
    }
    items.push({ act: 'delete', label: t('sftp.delete'), icon: 'Delete', danger: true });
    this.openCtxAt(e, side, f, items, targets.length ? targets : [f]);
  },
  /** 远端侧（以及本机→远端的上传）要先有连接；本机侧操作不该依赖有没有页签。 */
  needRemote(requireDirectory = true) {
    const s = this.s;
    if (!s?.connId) {
      this.$message.warning(t('err.SFTP_NO_CONN'));
      return null;
    }
    if (requireDirectory && s.directoryReady === false) {
      this.$message.warning(t('err.SFTP_LIST'));
      return null;
    }
    return s;
  },
  async runCtx(it) {
    const { side, item, targets: list } = this.ctx;
    this.closeCtx();
    const needsRemote = side === 'remote' || it.act.indexOf('upload') === 0 || it.act === 'paste';
    const s = needsRemote ? this.needRemote(it.act !== 'refresh') : this.s;
    if (needsRemote && !s) return;
    const localPath = this.localPath;
    const remotePath = s?.remotePath;
    const connId = s?.connId;
    const sameConnection = () => s?.alive && s.connId === connId;
    const localOf = (x) => localPathOf(localPath, x);
    const remoteOf = (x) => joinRemote(remotePath, x.name, s?.windowsPaths);
    const refreshListing = () => {
      if (side === 'local') {
        if (this.localPath === localPath) return this.goLocal(localPath);
      } else if (sameConnection() && s.remotePath === remotePath) {
        return this.refreshRemote(s);
      }
    };
    // 与面板拖拽那条同源：文件走 downloadPaths，目录走聚合任务，队列里能看到进度也能暂停取消
    const downloadList = async (dir) => {
      if (!sameConnection()) return;
      const dirs = list.filter((x) => x.isDir);
      const files = list.filter((x) => !x.isDir);
      if (files.length) await this.downloadPaths(s, files.map((x) => remoteOf(x)), dir);
      for (const x of dirs) {
        if (!sameConnection()) return;
        await this.transferFolderDownload(s, remoteOf(x), dir);
      }
    };
    try {
      if (it.act === 'upload-folder' && item && item.isDir) {
        await this.transferFolderUpload(s, localOf(item), remotePath);
        return;
      }
      if (it.act === 'upload-selected' || it.act === 'upload-file') {
        for (const x of list.filter((y) => y.isDir)) {
          if (!sameConnection()) return;
          await this.transferFolderUpload(s, localOf(x), remotePath);
        }
        const files = list.filter((y) => !y.isDir);
        if (files.length && sameConnection()) await this.uploadPaths(s, files.map(localOf), remotePath);
        return;
      }
      if (it.act === 'download-folder' && item && item.isDir) {
        await this.transferFolderDownload(s, remoteOf(item), this.localDropDir());
        return;
      }
      if (it.act === 'download-here' && list.length) {
        await downloadList(this.localDropDir());
        return;
      }
      if (it.act === 'download-to' && list.length) {
        if (!api.sftpPickLocalDir) return;
        const dir = unwrap(await api.sftpPickLocalDir());
        if (!dir) return;
        await downloadList(dir);
        return;
      }
      if (it.act === 'edit' && item && !item.isDir) {
        if (side === 'local') unwrap(await api.sftpEditLocal(localOf(item)));
        else unwrap(await api.sftpEditOpen(connId, remoteOf(item)));
        return;
      }
      if (it.act === 'paste') {
        await this.pasteFromClipboard();
        return;
      }
      if (it.act === 'mkdir' || it.act === 'mkfile') {
        const isDir = it.act === 'mkdir';
        const name = await this.$refs.nameDialog.open(
          t(isDir ? 'sftp.mkdir' : 'sftp.mkfile'),
          t(isDir ? 'sftp.mkdirName' : 'sftp.fileName')
        );
        if (!name) return;
        if (side === 'local') {
          if (isDir) {
            const result = unwrap(await api.sftpLocalMkdir(localPath, name));
            if (!result.created) {
              await refreshListing();
              return this.$message.warning(t('sftp.dirExists', { name }));
            }
          } else {
            unwrap(await api.sftpLocalCreateFile(localPath, name));
          }
        } else {
          unwrap(
            isDir
              ? await api.sftpMkdir(connId, remoteOf({ name }))
              : await api.sftpCreateFile(connId, remoteOf({ name }))
          );
        }
        await refreshListing();
        this.$message.success(t(isDir ? 'sftp.mkdirDone' : 'sftp.mkfileDone', { name }));
        return;
      }
      if (it.act === 'refresh') {
        await refreshListing();
        return;
      }
      if (it.act === 'select-all') {
        this.setSel(side, this.selectableNames(side));
        return;
      }
      if (it.act === 'rename' && item && list.length === 1) {
        const r = await this.$prompt(t('sftp.renameTo'), t('sftp.rename'), {
          confirmButtonText: t('msg.confirm'),
          cancelButtonText: t('msg.cancel'),
          inputValue: item.name,
        });
        const neu = r && r.value ? String(r.value).trim() : '';
        if (!neu || neu === item.name) return;
        if (side === 'local') {
          unwrap(await api.sftpLocalRename(localOf(item), joinLocal(localPath, neu)));
        } else {
          unwrap(await api.sftpRename(connId, remoteOf(item), remoteOf({ name: neu })));
        }
        await refreshListing();
        this.$message.success(t('sftp.renameDone', { name: neu }));
        return;
      }
      if (it.act === 'chmod' && item && side === 'remote') {
        const current = ((Number(item.mode) || 0) & 0o7777).toString(8).padStart(3, '0');
        const r = await this.$prompt(t('sftp.chmodMsg'), t('sftp.chmodTitle'), {
          confirmButtonText: t('msg.confirm'),
          cancelButtonText: t('msg.cancel'),
          inputValue: current,
          inputPattern: /^[0-7]{1,4}$/,
          inputErrorMessage: t('sftp.chmodInvalid'),
        });
        unwrap(await api.sftpChmod(connId, remoteOf(item), String(r.value).trim()));
        await refreshListing();
        this.$message.success(t('sftp.chmodDone'));
        return;
      }
      if (it.act === 'delete' && list.length) {
        const msg =
          list.length === 1
            ? t('sftp.confirmDelete', { name: list[0].name })
            : t('sftp.confirmDeleteMulti', { count: list.length });
        await this.$confirm(msg, t('msg.confirm'), { type: 'warning' });
        const failed = [];
        for (const x of list) {
          try {
            if (side === 'local') unwrap(await api.sftpLocalUnlink(localOf(x), x.isDir));
            else unwrap(await api.sftpUnlink(connId, remoteOf(x), x.isDir));
          } catch (e) {
            failed.push(`${x.name}: ${connectionErrorMessage(e)}`);
          }
        }
        if (failed.length) this.$message.error(failed.join('\n'));
        await refreshListing();
        const removed = list.length - failed.length;
        if (removed) {
          this.$message.success(
            removed === 1 && !failed.length
              ? t('sftp.deleteDone', { name: list[0].name })
              : t('sftp.deleteDoneMulti', { count: removed })
          );
        }
      }
    } catch (err) {
      if (err !== 'cancel' && err !== 'close') this.$message.error(connectionErrorMessage(err));
    }
  },
};
