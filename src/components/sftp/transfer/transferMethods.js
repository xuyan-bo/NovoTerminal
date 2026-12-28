import { api, unwrap, connectionErrorMessage, findAsset } from '@/src/store';
import { t } from '@/src/i18n';
import { joinLocal, joinRemote, localBaseName, parentRemote, transferErrorText } from '@/src/components/sftp/utils';

// 文件夹任务的 row-key 尾巴：同一毫秒建出两条任务时 Date.now() 会重复，el-table 的 row-key 必须唯一
let folderSeq = 0;

// 文件夹子任务的并发提交数：与主进程默认传输槽位一致，既不串行也不压垮单个 SFTP channel
const FOLDER_SUBMIT_CONCURRENCY = 16;
const FOLDER_SCAN_CONCURRENCY = 8;
const FOLDER_PENDING_LIMIT = 64;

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
    const connId = s.connId;
    state.pendingXfers ||= new Set();
    state.submitQueue ||= [];
    state.submitHead ||= 0;
    state.submitActive ||= 0;
    const pending = new Promise((resolve, reject) => {
      let remaining = jobs.length;
      const finish = () => { if (--remaining === 0) resolve(); };
      for (const job of jobs) state.submitQueue.push({ ...job, finish, reject });
    });
    state.submitPump ||= () => {
      const active = () => !state.canceled && s.alive && s.connId === connId;
      if (!active()) {
        while (state.submitHead < state.submitQueue.length) state.submitQueue[state.submitHead++].finish();
      } else if (!state.paused) {
        while (state.submitHead < state.submitQueue.length
          && state.submitActive < FOLDER_SUBMIT_CONCURRENCY
          && state.pendingXfers.size + state.submitActive < FOLDER_PENDING_LIMIT) {
          const job = state.submitQueue[state.submitHead];
          state.submitQueue[state.submitHead++] = null;
          state.submitActive++;
          (async () => {
            try {
              await Promise.resolve();
              if (active() && !job.row.dropped) await job.run();
            } catch (error) {
              job.reject(error);
            } finally {
              state.submitActive--;
              job.finish();
              if (active()) this.scheduleRecalc(s, job.row);
              state.submitPump();
            }
          })();
        }
      }
      if (state.submitHead === state.submitQueue.length) {
        state.submitQueue.length = 0;
        state.submitHead = 0;
      }
    };
    state.submitPump();
    await pending;
  },
  async submitFolderFile(s, root, state, row, direction) {
    const connId = s.connId;
    const active = () => !state.canceled && s.alive && !row.dropped && s.connId === connId;
    const deferPaused = () => {
      if (row.status !== 'paused') return false;
      row.resumeSubmission = () => this.submitFolderBatch(s, root, [
        { row, run: () => this.submitFolderFile(s, root, state, row, direction) },
      ]);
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
      if (taskId) {
        state.pendingXfers?.delete(taskId);
        state.submitPump?.();
      }
      this.scheduleRecalc(s, row);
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
    await this.scanFolder(s, root, 'upload');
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

  async scanFolder(s, root, direction) {
    const state = this.folderState(s, root.taskId);
    if (!state) return;
    const connId = s.connId;
    const upload = direction === 'upload';
    const active = () => !state.canceled && s.alive && s.connId === connId;
    const queue = [{ row: root, source: root.sourcePath, target: root.targetPath }];
    let cursor = 0;
    let scanning = 0;
    let discoveredFiles = 0;
    let errors = 0;
    const started = Date.now();
    await new Promise((resolve, reject) => {
      const visit = async (cur) => {
        while (active() && state.paused) await this.waitForResume(state);
        if (!active()) return;
        try {
          if (cur.row !== root) {
            unwrap(await (upload
              ? api.sftpMkdirp(connId, cur.target)
              : api.sftpLocalMkdir(cur.parentTarget, cur.row.name)));
          }
          if (!active()) return;
          while (active() && state.paused) await this.waitForResume(state);
          if (!active()) return;
          const listing = unwrap(await (upload ? api.sftpLocalList(cur.source, 'scan') : api.sftpList(connId, cur.source, 'scan')));
          if (!active()) return;
          const entries = (listing.items || []).filter((entry) => !entry.isParent && entry.name !== '.' && entry.name !== '..');
          const rows = this.addDiscoveredChildren(s, root, cur.row, entries, direction, (entry) => ({
            sourcePath: upload ? joinLocal(cur.source, entry.name) : joinRemote(cur.source, entry.name, s.windowsPaths),
            targetPath: upload ? joinRemote(cur.target, entry.name, s.windowsPaths) : joinLocal(cur.target, entry.name),
            size: Number(entry.size) || 0,
          }));
          this.markDirScanned(s, root.taskId, cur.row);
          this.scheduleRecalc(s, cur.row);
          const files = [];
          for (let i = 0; i < entries.length; i++) {
            const row = rows[i];
            if (entries[i].isDir) queue.push({ row, source: row.sourcePath, target: row.targetPath, parentTarget: cur.target });
            else {
              discoveredFiles++;
              files.push({ row, run: () => this.submitFolderFile(s, root, state, row, direction) });
            }
          }
          pump();
          await this.submitFolderBatch(s, root, files);
        } catch (error) {
          if (!active()) return;
          errors++;
          cur.row.status = 'error';
          cur.row.error = error.message || String(error);
          cur.row.errorCode = error.code || '';
          this.markDirScanned(s, root.taskId, cur.row);
          this.scheduleRecalc(s, cur.row);
        }
      };
      const pump = () => {
        while (active() && scanning < FOLDER_SCAN_CONCURRENCY && cursor < queue.length) {
          const cur = queue[cursor];
          queue[cursor++] = null;
          scanning++;
          visit(cur).catch(reject).finally(() => { scanning--; pump(); });
        }
        if (!scanning && (!active() || cursor === queue.length)) resolve();
      };
      pump();
    });
    api.logWrite?.({
      level: errors ? 'warn' : 'info', source: 'sftp',
      message: active() ? 'sftp folder scan finished' : 'sftp folder scan stopped',
      meta: { connId, direction, sourcePath: root.sourcePath, targetPath: root.targetPath, files: discoveredFiles, directories: cursor, errors, ms: Date.now() - started },
    })?.catch(() => {});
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
    await this.scanFolder(s, root, 'download');
    this.finishFolderScan(s, root);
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
    const pathKey = this.standalonePathKey(direction, sourcePath, targetPath);
    const key = JSON.stringify([connId, pathKey]);
    if (s.pendingTransfers.has(key) || s.activeStandalonePaths.has(pathKey)
      || this.rowByKeyHit(s, sourcePath, targetPath)) return;
    s.pendingTransfers.add(key);
    let taskId;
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

      taskId = 't-ui-' + crypto.randomUUID();
      s.standaloneReplies.add(taskId);
      const request = { connId, taskId, localPath, remotePath, overwrite };
      const r = unwrap(await (upload ? api.sftpUpload(request) : api.sftpDownload(request)));
      if (!s.alive || s.connId !== connId || !r?.taskId || !s.standaloneReplies.delete(taskId)) return;
      this.mergeTask(s, {
        taskId: r.taskId, name, direction, sourcePath, targetPath,
        size: 0, sizeText: '—', status: r.status || 'queued',
      });
    } finally {
      if (taskId) s.standaloneReplies.delete(taskId);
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
