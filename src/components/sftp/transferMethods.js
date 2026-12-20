import { api, unwrap, connectionErrorMessage, findAsset } from '@/src/store';
import { t } from '@/src/i18n';
import { joinLocal, joinRemote, localBaseName, parentRemote, transferErrorText } from '@/src/components/sftp/utils';

// 文件夹任务的 row-key 尾巴：同一毫秒建出两条任务时 Date.now() 会重复，el-table 的 row-key 必须唯一
let folderSeq = 0;

// 文件夹子任务的并发提交数：与主进程默认传输槽位一致，既不串行也不压垮单个 SFTP channel
const FOLDER_SUBMIT_CONCURRENCY = 16;

export default {
  /**
   * 覆盖策略来自该资产 SFTP 方式的高级参数：ask 逐个询问（默认），replace 直接覆盖，skip 直接跳过。
   * 主进程只在整份内容写完后才改名替换目标，所以跳过与询问都不会留下半份目标文件。
   */
  sftpOverwritePolicy(s) {
    const hit = s && s.assetId ? findAsset(s.assetId) : null;
    const adv = (hit && hit.asset && hit.asset.methods && hit.asset.methods.sftp && hit.asset.methods.sftp.advanced) || {};
    return adv.overwrite === 'replace' || adv.overwrite === 'skip' ? adv.overwrite : 'ask';
  },
  /**
   * 文件夹子任务的目标同名时先问再传：整棵树只问一次——确认即全部覆盖，
   * 取消即逐个跳过（把行摘出树，不提交传输）。
   */
  async allowFolderTarget(s, root, row, direction) {
    if (!row || !row.targetPath) return false;
    const policy = this.sftpOverwritePolicy(s);
    // replace 在界面无需查目标；主进程在替换前读取原文件权限。
    if (policy === 'replace') return true;
    const target = unwrap(await (direction === 'upload'
      ? api.sftpStat(s.connId, row.targetPath)
      : api.sftpLocalExists(row.targetPath)));
    if (!target?.exists || target.isDir) return false;
    const state = this.folderState(s, root.taskId);
    if (!state) return null;
    if (state.overwrite === undefined) {
      // 并发提交时多个子任务可能同时撞上已存在目标：整棵树只弹一次确认，共用一个决定
      if (!state.overwritePromise) {
        state.overwritePromise = (async () => {
          if (policy !== 'ask') return policy === 'replace';
          try {
            await this.$confirm(
              t(
                direction === 'upload' ? 'sftp.overwriteFolderRemote' : 'sftp.overwriteFolderLocal',
                { name: root.name }
              ),
              t('sftp.overwriteTitle'),
              { type: 'warning', confirmButtonText: t('msg.confirm'), cancelButtonText: t('msg.cancel') }
            );
            return true;
          } catch (_) {
            return false;
          }
        })();
      }
      state.overwrite = await state.overwritePromise;
    }
    if (state.overwrite) return true;
    this.dropChildRow(s, row);
    return null;
  },
  /** 有界并发提交：让主进程 16 个传输槽位始终有活干，又不让 stat/IPC 往返串行拖垮提交速度。 */
  async submitFolderBatch(s, root, jobs) {
    if (!jobs || !jobs.length) return;
    const state = this.folderState(s, root.taskId);
    if (!state) return;
    let cursor = 0;
    const worker = async () => {
      while (cursor < jobs.length) {
        if (state.canceled || !s.alive) return;
        const job = jobs[cursor++];
        await this.waitForResume(state);
        if (state.canceled || !s.alive) return;
        if (!job.row.dropped) {
          await job.run();
          this.scheduleRecalc(s, root);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(FOLDER_SUBMIT_CONCURRENCY, jobs.length) }, worker)
    );
  },
  async submitFolderFile(s, root, state, row, direction) {
    const connId = s.connId;
    const active = () => !state.canceled && s.alive && !row.dropped && s.connId === connId;
    const deferPaused = () => {
      if (row.status !== 'paused') return false;
      row.resumeSubmission = () => {
        if (active()) return this.submitFolderFile(s, root, state, row, direction);
      };
      return true;
    };
    if (!active() || deferPaused()) return;
    let taskId;
    try {
      const overwrite = await this.allowFolderTarget(s, root, row, direction);
      if (overwrite === null) return;
      while (state.paused && !state.canceled && s.alive && !row.dropped && s.connId === connId) {
        await this.waitForResume(state);
      }
      if (!active() || deferPaused()) return;
      taskId = 't-ui-' + crypto.randomUUID();
      // 先绑定 ID，删除操作可在上传或下载的提交回包到来前取消同一条任务。
      this.bindTransfer(s, row, taskId);
      const upload = direction === 'upload';
      const request = {
        connId, taskId, overwrite,
        localPath: upload ? row.sourcePath : row.targetPath,
        remotePath: upload ? row.targetPath : row.sourcePath,
      };
      unwrap(await (upload ? api.sftpUpload(request) : api.sftpDownload(request)));
    } catch (error) {
      if (!active() || this.isTaskFinished(row)) return;
      if (taskId) s.rowByXferId.delete(taskId);
      row.xferId = null;
      row.status = 'error';
      row.error = error.message || String(error);
      row.errorCode = error.code || '';
    }
  },
  /** 同一路径可能已经在某棵文件夹树里传：进度事件会按 source|target 命中那一行，两条任务不能各建一份。 */
  rowByKeyHit(s, sourcePath, targetPath) {
    const row = s.rowByKey?.get(this.childKey({ sourcePath, targetPath }));
    if (!row || this.isTaskFinished(row)) return null;
    return row;
  },
  async confirmOverwrite(s, direction, name) {
    const policy = this.sftpOverwritePolicy(s);
    if (policy !== 'ask') return policy === 'replace';
    try {
      if (direction === 'upload') {
        await this.$confirm(t('sftp.overwriteRemote', { name }), t('sftp.overwriteTitle'), {
          type: 'warning',
          confirmButtonText: t('msg.confirm'),
          cancelButtonText: t('msg.cancel'),
        });
      } else {
        await this.$confirm(t('sftp.overwriteLocal', { name }), t('sftp.overwriteTitle'), {
          type: 'warning',
          confirmButtonText: t('msg.confirm'),
          cancelButtonText: t('msg.cancel'),
        });
      }
      return true;
    } catch (_) {
      return false;
    }
  },

  /** Move a dragged item list across panels: files batch, folders keep their aggregated task. */
  async runTransfers(s, items, zoneSide, destDir) {
    if (!s || !s.connId) return;
    const connId = s.connId;
    const dir = destDir || (zoneSide === 'local' ? this.localDropDir() : s.remotePath || '/');
    const named = (items || []).map((it) => ({
      ...it,
      name:
        it.name ||
        localBaseName(it.path) ||
        (zoneSide === 'local' ? 'download.bin' : 'upload.bin'),
    }));
    const files = named.filter((x) => !x.isDir).map((x) => x.path);
    const dirs = named.filter((x) => x.isDir);
    if (zoneSide === 'local') {
      if (files.length) await this.downloadPaths(s, files, dir);
      for (const x of dirs) {
        if (!s.alive || s.connId !== connId) return;
        await this.transferFolderDownload(s, x.path, dir);
      }
      return;
    }
    if (files.length) await this.uploadPaths(s, files, dir);
    for (const x of dirs) {
      if (!s.alive || s.connId !== connId) return;
      await this.transferFolderUpload(s, x.path, dir);
    }
  },

  /** Paste files copied in the OS file manager into the current remote directory. */
  async pasteFromClipboard() {
    const s = this.s;
    if (!api.sftpClipboardFiles) {
      this.$message.error(t('msg.needElectron'));
      return;
    }
    if (!s || !s.connId) return;
    if (s.directoryReady === false) return this.$message.warning(t('err.SFTP_LIST'));
    if (this._pasting) return;
    const { connId, remotePath } = s;
    this._pasting = true;
    let files = [];
    try {
      files = unwrap(await api.sftpClipboardFiles(true)) || [];
    } catch (_) {
      files = [];
    } finally {
      this._pasting = false;
    }
    if (!s.alive || s.connId !== connId) return;
    if (!files.length) {
      this.$message.warning(t('sftp.clipboardEmpty'));
      return;
    }
    await this.uploadPaths(s, files, remotePath);
  },

  /** Folder upload: the task row shows up at once, directories are listed and sent one by one. */
  async transferFolderUpload(s, localDir, remoteDir) {
    if (!s || !s.connId) return;
    const folderName = localBaseName(localDir) || 'folder';
    const remoteRoot = joinRemote(remoteDir, folderName, s.windowsPaths);
    const root = this.makeTaskRow(s, {
      taskId: `folder-${s.id}-${Date.now().toString(36)}-${(folderSeq += 1).toString(36)}`,
      name: folderName,
      isFolder: true,
      hasChildren: true,
      direction: 'upload',
      status: 'running',
      size: 0,
      sizeText: '—',
      sourcePath: localDir,
      targetPath: remoteRoot,
      children: [],
    });
    this.registerFolderRoot(s, root);
    // 先建远端根目录，否则子文件上传会 ENOENT；mkdirp 容忍已存在的目录
    if (!(await this.ensureFolderRoot(s, root, api.sftpMkdirp(s.connId, remoteRoot)))) return;
    await this.scanFolderUpload(s, root);
    this.finishFolderScan(s, root);
  },

  /** 建不成根目录就把这条文件夹任务判失败，别让它永远挂在「传输中」。 */
  async ensureFolderRoot(s, root, pending) {
    const connId = s.connId;
    const state = this.folderState(s, root.taskId);
    const active = () => s.alive && s.connId === connId && !!state && !state.canceled;
    try {
      unwrap(await pending);
      return active();
    } catch (e) {
      if (!active()) return false;
      root.status = 'error';
      root.error = e.message || String(e);
      root.errorCode = e.code || '';
      this.forgetFolderTree(s, root.taskId);
      this.$message.error(`${root.name}: ${transferErrorText(root)}`);
      return false;
    }
  },

  /** Breadth-first: list one directory, publish it to the queue, then start its files. */
  async scanFolderUpload(s, root) {
    const state = this.folderState(s, root.taskId);
    if (!state) return;
    const connId = s.connId;
    const active = () => !state.canceled && s.alive && s.connId === connId;
    const queue = [{ row: root, source: root.sourcePath, target: root.targetPath }];
    while (queue.length) {
      while (active() && state.paused) await this.waitForResume(state);
      if (!active()) return;
      const cur = queue.shift();
      let entries = [];
      try {
        const listing = unwrap(await api.sftpLocalList(cur.source));
        entries = (listing.items || []).filter((x) => x.name !== '.' && x.name !== '..');
      } catch (e) {
        if (!active()) return;
        cur.row.status = 'error';
        cur.row.error = e.message || String(e);
        cur.row.errorCode = e.code || '';
        this.markDirScanned(s, root.taskId, cur.row);
        this.scheduleRecalc(s, root);
        continue;
      }
      // The task may have been removed while the listing was in flight.
      if (!active()) return;
      const rows = this.addDiscoveredChildren(s, root, cur.row, entries, 'upload', (x) => ({
        sourcePath: joinLocal(cur.source, x.name),
        targetPath: joinRemote(cur.target, x.name, s.windowsPaths),
        size: Number(x.size) || 0,
      }));
      this.markDirScanned(s, root.taskId, cur.row);
      this.scheduleRecalc(s, root);
      const files = [];
      for (let i = 0; i < entries.length; i++) {
        if (!active()) return;
        const row = rows[i];
        if (entries[i].isDir) {
          while (active() && state.paused) await this.waitForResume(state);
          if (!active()) return;
          try {
            unwrap(await api.sftpMkdirp(connId, row.targetPath));
          } catch (e) {
            if (!active()) return;
            row.status = 'error';
            row.error = e.message || String(e);
            row.errorCode = e.code || '';
            this.markDirScanned(s, root.taskId, row);
            this.scheduleRecalc(s, root);
            continue;
          }
          queue.push({ row, source: row.sourcePath, target: row.targetPath });
          continue;
        }
        files.push({
          row,
          run: () => this.submitFolderFile(s, root, state, row, 'upload'),
        });
      }
      await this.submitFolderBatch(s, root, files);
    }
  },

  /** Folder download: same incremental scan against the remote listing. */
  async transferFolderDownload(s, remoteDir, localDir) {
    if (!s || !s.connId) return;
    const folderName = String(remoteDir).split('/').filter(Boolean).pop() || 'folder';
    const localRoot = joinLocal(localDir, folderName);
    const root = this.makeTaskRow(s, {
      taskId: `folder-${s.id}-${Date.now().toString(36)}-${(folderSeq += 1).toString(36)}`,
      name: folderName,
      isFolder: true,
      hasChildren: true,
      direction: 'download',
      status: 'running',
      size: 0,
      sizeText: '—',
      sourcePath: remoteDir,
      targetPath: localRoot,
      children: [],
    });
    this.registerFolderRoot(s, root);
    if (!(await this.ensureFolderRoot(s, root, api.sftpLocalMkdir(localDir, folderName)))) return;
    await this.scanFolderDownload(s, root);
    this.finishFolderScan(s, root);
  },

  async scanFolderDownload(s, root) {
    const state = this.folderState(s, root.taskId);
    if (!state) return;
    const connId = s.connId;
    const active = () => !state.canceled && s.alive && s.connId === connId;
    const queue = [{ row: root, source: root.sourcePath, target: root.targetPath }];
    while (queue.length) {
      while (active() && state.paused) await this.waitForResume(state);
      if (!active()) return;
      const cur = queue.shift();
      let entries = [];
      try {
        const listing = unwrap(await api.sftpList(connId, cur.source));
        entries = (listing.items || []).filter(
          (x) => !x.isParent && x.name !== '.' && x.name !== '..'
        );
      } catch (e) {
        if (!active()) return;
        cur.row.status = 'error';
        cur.row.error = e.message || String(e);
        cur.row.errorCode = e.code || '';
        this.markDirScanned(s, root.taskId, cur.row);
        this.scheduleRecalc(s, root);
        continue;
      }
      // The task may have been removed while the listing was in flight.
      if (!active()) return;
      const rows = this.addDiscoveredChildren(s, root, cur.row, entries, 'download', (x) => ({
        sourcePath: joinRemote(cur.source, x.name, s.windowsPaths),
        targetPath: joinLocal(cur.target, x.name),
        size: Number(x.size) || 0,
      }));
      this.markDirScanned(s, root.taskId, cur.row);
      this.scheduleRecalc(s, root);
      const files = [];
      for (let i = 0; i < entries.length; i++) {
        if (!active()) return;
        const row = rows[i];
        if (entries[i].isDir) {
          while (active() && state.paused) await this.waitForResume(state);
          if (!active()) return;
          try {
            unwrap(await api.sftpLocalMkdir(cur.target, entries[i].name));
          } catch (e) {
            if (!active()) return;
            row.status = 'error';
            row.error = e.message || String(e);
            row.errorCode = e.code || '';
            this.markDirScanned(s, root.taskId, row);
            this.scheduleRecalc(s, root);
            continue;
          }
          queue.push({ row, source: row.sourcePath, target: row.targetPath });
          continue;
        }
        files.push({
          row,
          run: () => this.submitFolderFile(s, root, state, row, 'download'),
        });
      }
      await this.submitFolderBatch(s, root, files);
    }
  },
  startUpload(s, localPath, remotePath) {
    return this.startFileTransfer(s, 'upload', localPath, remotePath);
  },
  startDownload(s, remotePath, localPath) {
    return this.startFileTransfer(s, 'download', localPath, remotePath);
  },
  async startFileTransfer(s, direction, localPath, remotePath) {
    if (!s || !s.alive || !s.connId) return;
    const connId = s.connId;
    const upload = direction === 'upload';
    const sourcePath = upload ? localPath : remotePath;
    const targetPath = upload ? remotePath : localPath;
    const key = JSON.stringify([connId, direction, localPath, remotePath]);
    if (s.pendingTransfers.has(key) || this.rowByKeyHit(s, sourcePath, targetPath)) return;
    for (const row of s.standaloneById.values()) {
      if (row.direction === direction && row.sourcePath === sourcePath && row.targetPath === targetPath
        && !this.isTaskFinished(row)) return;
    }
    s.pendingTransfers.add(key);
    try {
      const policy = this.sftpOverwritePolicy(s);
      const local = (upload || policy !== 'replace') && api.sftpLocalExists
        ? unwrap(await api.sftpLocalExists(localPath))
        : null;
      if (!s.alive || s.connId !== connId) return;
      if (upload && local?.exists && local.isDir) {
        await this.transferFolderUpload(s, localPath, parentRemote(remotePath) || s.remotePath);
        return;
      }

      const name = upload
        ? remotePath.split('/').filter(Boolean).pop() || localPath
        : localBaseName(localPath) || remotePath;
      let target = upload ? null : local;
      if (upload && policy !== 'replace' && api.sftpStat) {
        target = unwrap(await api.sftpStat(connId, remotePath));
      }
      if (!s.alive || s.connId !== connId) return;
      let overwrite = policy === 'replace';
      if (!overwrite && target?.exists && !target.isDir) {
        overwrite = await this.confirmOverwrite(s, direction, name);
        if (!overwrite) return;
      }
      if (!s.alive || s.connId !== connId) return;

      const request = { connId, localPath, remotePath, overwrite };
      const r = unwrap(await (upload ? api.sftpUpload(request) : api.sftpDownload(request)));
      if (!s.alive || s.connId !== connId || !r?.taskId || s.standaloneById.has(r.taskId)) return;
      this.mergeTask(s, {
        taskId: r.taskId, name, direction, sourcePath, targetPath,
        size: 0, sizeText: '—', status: r.status || 'queued',
      });
    } finally {
      s.pendingTransfers.delete(key);
    }
  },
  async uploadPaths(s, localPaths, remoteDir) {
    if (!s || !s.connId) return;
    const connId = s.connId;
    const dir = remoteDir || s.remotePath;
    for (const p of localPaths) {
      if (s.connId !== connId) return;
      const name = localBaseName(p);
      try {
        await this.startUpload(s, p, joinRemote(dir, name, s.windowsPaths));
      } catch (e) {
        this.$message.error(`${name}: ${connectionErrorMessage(e)}`);
      }
    }
  },
  async downloadPaths(s, remotePaths, localDir) {
    if (!s || !s.connId) return;
    const connId = s.connId;
    const dir = localDir || this.localPath;
    for (const p of remotePaths) {
      if (s.connId !== connId) return;
      const name = p.split('/').filter(Boolean).pop();
      try {
        await this.startDownload(s, p, joinLocal(dir, name));
      } catch (e) {
        this.$message.error(`${name}: ${connectionErrorMessage(e)}`);
      }
    }
  },
};
