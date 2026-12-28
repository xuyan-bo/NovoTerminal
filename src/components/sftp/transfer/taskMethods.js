import folderTasks from '@/src/components/sftp/transfer/folderTasks';
import { reactive } from 'vue';
import { api, unwrap, connectionErrorMessage } from '@/src/store';
import { t } from '@/src/i18n';
import { parentLocal, parentRemote, isTaskFinished, transferErrorText } from '@/src/components/sftp/utils';

/** 完成提示合批窗口：多选上传的小文件完成事件毫秒级连续到达，短窗口足够收拢成一条。 */
const DONE_TOAST_MS = 300;

/** 删除子树后继续拦截其晚到事件的窗口；主进程取消时已从 Map 删除任务，不会有更晚的事件。 */
const IGNORE_EVENT_MS = 5000;

/** 中间进度合批窗口：拉长窗口以合并并发行的进度写入，减少表格响应式重渲染次数；终态事件仍即时应用。 */
const PROGRESS_FLUSH_MS = 250;

/** 完成后目录刷新的合批窗口：一批小文件完成后只列一次目录，而不是每个文件列一次。 */
const REFRESH_AFTER_DONE_MS = 600;

/** 传输期间推迟刷新的最长等待：避免个别长任务让新文件迟迟不出现，到点强制刷一次。 */
const REFRESH_MAX_WAIT_MS = 5000;

/**
 * Task rows live in their own session (`s.tasks`), because progress events keep arriving for
 * background sessions while the user reads another tab. The queue table itself is shared, so the
 * four table-facing entry points below resolve the owning session from the row's folder `rootId`
 * or from the task list it sits in — never from `connId`, which changes on a reconnect.
 */
export default {
  ...folderTasks,
  isTaskFinished,
  /** Rows are rendered lazily and updated in place, so they must be observable on their own. */
  makeTaskRow(s, fields) {
    return reactive(
      Object.assign(
        {
          xferId: null,
          transferred: 0,
          percent: 0,
          speedText: '—',
          error: '',
          fileCount: 0,
          doneCount: 0,
          // 公用队列里每一行要标明所属会话，并按提交时间倒序排列
          sessionName: s ? s.label : '',
          createdAt: Date.now(),
        },
        fields
      )
    );
  },
  folderState(s, rootId) {
    return (s && s.folderStates.get(rootId)) || null;
  },
  /** 删除/停传后立起屏障：晚到的取消与进度事件必须丢弃，否则会被 mergeTask 当成新任务打平回列表。 */
  ignoreXfer(s, ids) {
    if (!s || !ids || !ids.length) return;
    if (!s.ignoredXferIds) s.ignoredXferIds = new Set();
    ids.forEach((id) => id && s.ignoredXferIds.add(id));
    setTimeout(() => {
      ids.forEach((id) => s.ignoredXferIds && s.ignoredXferIds.delete(id));
    }, IGNORE_EVENT_MS);
  },
  isIgnoredEvent(s, p) {
    if (!s || !p) return false;
    return !!(p.taskId && s.ignoredXferIds && s.ignoredXferIds.has(p.taskId));
  },
  /** 只写值真正变化的字段：跳过 reactive setter 调用，避免触发表格单元格的重复渲染 effect。 */
  assignRow(row, patch) {
    for (const key in patch) {
      if (row[key] !== patch[key]) row[key] = patch[key];
    }
  },
  /** 进度按 taskId 合批：一个计时窗口内只保留最新值，减少表格重渲染与整树重算次数。 */
  queueProgress(s, p) {
    if (!s || !s.alive || !p || !p.taskId) return;
    if (this.isTaskFinished(p)) {
      s.progressBuffer.delete(p.taskId);
      this.mergeTask(s, p);
      return;
    }
    s.progressBuffer.set(p.taskId, p);
    if (s.progressFlush) return;
    s.progressFlush = setTimeout(() => {
      s.progressFlush = null;
      if (!s.alive) return;
      const pending = Array.from(s.progressBuffer.values());
      s.progressBuffer.clear();
      pending.forEach((item) => this.mergeTask(s, item));
    }, PROGRESS_FLUSH_MS);
  },
  flushProgress(s) {
    if (!s || !s.alive) return;
    if (s.progressFlush) {
      clearTimeout(s.progressFlush);
      s.progressFlush = null;
    }
    if (!s.progressBuffer || !s.progressBuffer.size) return;
    const pending = Array.from(s.progressBuffer.values());
    s.progressBuffer.clear();
    pending.forEach((item) => this.mergeTask(s, item));
  },
  mergeTask(s, p) {
    if (!s || !s.alive || !p || !p.taskId) return;
    // 删掉的树在取消/IPC 收尾期间仍会有晚到事件；命中屏障就丢弃，绝不能新建顶层行把它「打平」出来
    if (this.isIgnoredEvent(s, p)) return;
    // 主进程事件负载没有 xferId 字段，它的 taskId 才是传输 id；行对象自带 xferId，taskId 是渲染端 row-key
    const fromEvent = !Object.prototype.hasOwnProperty.call(p, 'xferId');
    const row = s.rowByXferId.get(p.xferId || p.taskId);
    if (row) {
      if (this.isTaskFinished(row)) return;
      // In-place update keeps the row identity the table cells already depend on.
      this.assignRow(row, Object.assign({}, p, {
        taskId: row.taskId,
        isFolder: false,
        isDir: row.isDir,
        xferId: fromEvent ? p.taskId : row.xferId,
      }));
      if (fromEvent) s.rowByXferId.set(p.taskId, row);
      if (this.isTaskFinished(row)) this.releaseFolderTransfer(s, row);
      this.scheduleRecalc(s, row);
      return;
    }
    s.standaloneReplies.delete(p.taskId);
    // 独立文件任务：用 id→行 映射 O(1) 命中后就地更新，不再 findIndex + splice 重建 s.tasks
    // ——那会让 queueTasks computed 失效并触发整张表格重排，几百个小文件下足以占满主线程。
    let standalone = s.standaloneById.get(p.taskId);
    if (!standalone) {
      standalone = this.makeTaskRow(s, {
        ...p,
        sessionName: s.label,
        xferId: fromEvent ? p.taskId : p.xferId,
      });
      s.standaloneById.set(p.taskId, standalone);
      if (!this.isTaskFinished(standalone) && standalone.sourcePath && standalone.targetPath) {
        const key = this.standalonePathKey(standalone.direction, standalone.sourcePath, standalone.targetPath);
        standalone.pathKey = key;
        s.activeStandalonePaths.set(key, (s.activeStandalonePaths.get(key) || 0) + 1);
      }
      // 批量合入 s.tasks：每个文件开始就 unshift 一行会让 queueTasks 重算 + el-table 全表重渲染，
      // 几百个小文件下这是 renderCell 热点的主要来源。先放缓冲，按帧一次性合入。
      s.pendingAdd.push(standalone);
      this.scheduleStandaloneAdd(s);
    } else {
      if (this.isTaskFinished(standalone)) return;
      this.assignRow(standalone, Object.assign({}, p, { xferId: fromEvent ? p.taskId : standalone.xferId }));
    }
    if (this.isTaskFinished(standalone)) this.releaseStandalonePath(s, standalone);
    if (standalone.status === 'error' && !standalone._errorNoted) {
      standalone._errorNoted = true;
      this.$message.error(`${standalone.name}: ${transferErrorText(standalone)}`);
    }
    if (standalone.status === 'done' && !standalone._doneNoted) {
      standalone._doneNoted = true;
      this.notifyTaskDone(standalone.name);
      this.refreshAfterDone(s, standalone);
      this.scheduleStandalonePrune(s, standalone);
    }
  },
  standalonePathKey(direction, sourcePath, targetPath) {
    return JSON.stringify([direction, sourcePath, targetPath]);
  },
  releaseStandalonePath(s, row) {
    const key = row.pathKey;
    if (!key) return;
    row.pathKey = null;
    const count = s.activeStandalonePaths.get(key);
    if (count > 1) s.activeStandalonePaths.set(key, count - 1);
    else s.activeStandalonePaths.delete(key);
  },
  /** 新增的独立任务按帧批量合入 s.tasks：几百个文件只触发几次数组变更，而不是每行一次全表重排。 */
  scheduleStandaloneAdd(s) {
    if (s.addTimer) return;
    s.addTimer = setTimeout(() => {
      s.addTimer = null;
      if (!s.alive || !s.pendingAdd.length) return;
      const adding = s.pendingAdd;
      s.pendingAdd = [];
      const fresh = adding.filter((r) => r.status !== 'done' && r.status !== 'canceled');
      if (fresh.length) s.tasks.unshift(...fresh);
    }, PROGRESS_FLUSH_MS);
  },
  /** 完成/取消的独立任务合批移除：避免每行一次 filter 重建整个 s.tasks 数组。 */
  scheduleStandalonePrune(s, row) {
    s.pendingDone.add(row);
    if (s.pruneTimer) return;
    s.pruneTimer = setTimeout(() => {
      s.pruneTimer = null;
      if (!s.alive || !s.pendingDone.size) return;
      const done = s.pendingDone;
      s.pendingDone = new Set();
      done.forEach((r) => s.standaloneById.delete(r.xferId || r.taskId));
      if (s.pendingAdd.length) s.pendingAdd = s.pendingAdd.filter((r) => !done.has(r));
      s.tasks = s.tasks.filter((x) => !done.has(x));
    }, DONE_TOAST_MS);
  },
  /** 完成提示合批：窗口内累计条数，只发一条，单项时仍报名字。 */
  notifyTaskDone(name) {
    this._doneNames.push(name);
    if (this._doneToastTimer) return;
    this._doneToastTimer = setTimeout(() => {
      this._doneToastTimer = null;
      const names = this._doneNames;
      this._doneNames = [];
      this.$message.success(
        names.length === 1
          ? t('sftp.taskDone', { name: names[0] })
          : t('sftp.taskDoneMulti', { count: names.length })
      );
    }, DONE_TOAST_MS);
  },
  /**
   * 完成后刷新所在目录：合并一批完成事件只列一次目录。原先每个文件完成都 goRemote 一次，
   * 几百个小文件就是几百次 sftpList 网络往返 + 整表重建，既占主线程又用 remoteLoading
   * 把用户主动双击的导航挡掉——这才是「传输中双击文件夹卡死」的设计层根因。
   */
  refreshAfterDone(s, task) {
    if (!task || !s) return;
    let side = null;
    let dir = null;
    if (task.direction === 'upload') {
      dir = parentRemote(task.targetPath);
      if (dir === s.remotePath) side = 'remote';
    } else {
      dir = parentLocal(task.targetPath);
      // 本机面板由所有会话共享，后台会话绝不能把用户正在看的目录导航走
      if (s === this.s && dir === this.localPath) side = 'local';
    }
    if (!side) return;
    if (!s.refreshDirs) s.refreshDirs = {};
    s.refreshDirs[side] = { dir, connId: s.connId };
    if (s.refreshTimer) return;
    s.refreshStartedAt = s.refreshStartedAt || Date.now();
    const tick = () => {
      s.refreshTimer = null;
      if (!s.alive || !s.refreshDirs) return;
      // 传输还在继续就推迟刷新：几百个小文件期间文件列表保持静止，双击浏览零干扰。
      // 用最长等待兜底，避免个别长任务导致新文件一直不出现。
      const busy = this.hasActiveTransfer(s);
      const waited = Date.now() - s.refreshStartedAt;
      if (busy && waited < REFRESH_MAX_WAIT_MS) {
        s.refreshTimer = setTimeout(tick, REFRESH_AFTER_DONE_MS);
        return;
      }
      const want = s.refreshDirs;
      if (want.remote && (want.remote.connId !== s.connId || want.remote.dir !== s.remotePath)) delete want.remote;
      if (want.local && (s !== this.s || want.local.dir !== this.localPath)) delete want.local;
      // 等当前请求结束再刷新，避免丢掉读取期间刚完成的文件。
      if (want.remote && !s.remoteLoading && !s.remoteListRequest) {
        const { dir } = want.remote;
        delete want.remote;
        this.goRemote(s, dir, null, true);
      }
      if (want.local && !this.localLoading && !this._localListRequest) {
        const { dir } = want.local;
        delete want.local;
        this.goLocal(dir, true);
      }
      if (want.remote || want.local) {
        s.refreshTimer = setTimeout(tick, REFRESH_AFTER_DONE_MS);
      } else {
        s.refreshDirs = null;
        s.refreshStartedAt = 0;
      }
    };
    s.refreshTimer = setTimeout(tick, REFRESH_AFTER_DONE_MS);
  },
  /** 是否还有未完成的传输；刚完成但还在等待合批移除的行不算。 */
  hasActiveTransfer(s) {
    const active = s.tasks.some((t) => {
      if (!t || s.pendingDone.has(t)) return false;
      if (t.isFolder) return t.status === 'running' || t.status === 'paused' || t.status === 'queued';
      return !this.isTaskFinished(t);
    });
    if (active) return true;
    let folderActive = false;
    s.folderStates.forEach((st) => {
      if (!st.done && !st.canceled) folderActive = true;
    });
    return folderActive;
  },
  async syncTasks(s) {
    const connId = s?.connId;
    if (!s?.alive || !connId || !api.sftpTasks || s.taskPollConnId === connId) return;
    s.taskPollConnId = connId;
    try {
      const list = unwrap(await api.sftpTasks(connId, true));
      if (!s.alive || s.connId !== connId) return;
      if (!Array.isArray(list)) return;
      for (const task of list) {
        // 进度事件比快照新，只有不会回退的终态适合从轮询结果补齐。
        if (task && this.isTaskFinished(task) && (s.rowByXferId.has(task.taskId) || s.standaloneById.has(task.taskId))) {
          this.queueProgress(s, task);
        }
      }
      const next = [];
      const dropped = [];
      s.tasks.forEach((row) => {
        if (!row) return;
        if (row.isFolder) {
          const state = this.folderState(s, row.taskId);
          const keep = row.status !== 'done' || (state && !state.done);
          if (keep) next.push(row);
          else dropped.push(row);
          return;
        }
        if (s.rowByXferId.has(row.taskId)) return;
        if (row.status === 'done') return;
        next.push(row);
      });
      dropped.forEach((row) => this.forgetFolderTree(s, row.taskId));
      const unchanged =
        next.length === s.tasks.length && next.every((row, i) => row === s.tasks[i]);
      if (!unchanged) s.tasks = next;
      s.syncFailed = false;
    } catch (e) {
      // 这条每秒轮询只在刚坏和修好时各记一次，否则一次 IPC 故障会把日志刷满
      if (s.alive && s.connId === connId && !s.syncFailed) {
        s.syncFailed = true;
        api.logWrite?.({
          level: 'warn',
          source: 'sftp',
          message: 'sftp task poll failed',
          meta: { connId, code: e.code || 'ERROR', message: e.message || String(e) },
        })?.catch(() => {});
      }
    } finally {
      if (s.taskPollConnId === connId) s.taskPollConnId = null;
    }
  },
  /** Pause the scan loop too, so queued files do not start while the folder is paused. */
  waitForResume(state) {
    if (state.canceled || !state.paused) return Promise.resolve();
    state.resumeWait ||= Promise.withResolvers();
    return state.resumeWait.promise;
  },
  wakeFolder(state) {
    if (state.canceled || !state.paused) {
      state.resumeWait?.resolve();
      state.resumeWait = null;
    }
    state.submitPump?.();
  },
  /**
   * 连接没了就不会再有进度事件（进度按 connId 路由）：把这条会话未完成的行就地判成已取消，
   * 否则队列会一直挂着「传输中」。
   */
  markTasksCanceled(s) {
    if (!s) return;
    this.flushProgress(s);
    s.standaloneReplies.clear();
    const rows = new Set([...s.tasks, ...s.standaloneById.values()]);
    s.folderStates.forEach((state) => {
      // 先给扫描与重算发收口信号：否则排队中的 recalc 会把刚判成取消的行改回「传输中」
      state.canceled = true;
      state.paused = false;
      this.wakeFolder(state);
      rows.add(state.root);
      this.folderFiles(state.root).forEach((c) => rows.add(c));
    });
    rows.forEach((row) => {
      if (!row || this.isTaskFinished(row)) return;
      this.releaseStandalonePath(s, row);
      row.resumeSubmission = null;
      row.status = 'canceled';
      row.speedText = '—';
    });
  },
  async togglePause(task) {
    if (this.isTaskFinished(task)) return;
    const s = this.sessionOf(task);
    if (!s) return;
    const folder = task.isFolder ? this.folderState(s, task.taskId) : null;
    if (folder?.changingPause) return;
    const pause = folder ? !folder.paused : task.status !== 'paused';
    try {
      if (folder) {
        folder.changingPause = true;
        // 暂停时立即关扫描闸门，恢复时等待主进程处理完已提交的任务。
        if (pause) folder.paused = true;
        const ids = this.folderFiles(task).filter((c) => c.xferId && !this.isTaskFinished(c)).map((c) => c.xferId);
        if (ids.length) {
          if (api.sftpPauseBatch) unwrap(await api.sftpPauseBatch(ids, pause));
          else for (const id of ids) unwrap(await api.sftpPause(id, pause));
        }
        if (folder.canceled || !s.alive) return;
        folder.paused = pause;
        this.flushProgress(s);
        this.recalcTree(s, task);
        this.syncTasks(s);
        return;
      }
      const state = task.rootId ? this.folderState(s, task.rootId) : null;
      if (!task.xferId && state) {
        task.status = pause ? 'paused' : 'queued';
        this.recalcTree(s, state.root);
        if (!pause && task.resumeSubmission) {
          const resume = task.resumeSubmission;
          task.resumeSubmission = null;
          await resume();
          this.scheduleRecalc(s, state.root);
        }
        return;
      }
      const r = unwrap(await api.sftpPause(task.xferId || task.taskId, pause));
      if (!r || !r.ok) {
        this.syncTasks(s);
        return;
      }
      this.mergeTask(s, { ...task, status: r.status || (pause ? 'paused' : 'running') });
      this.syncTasks(s);
    } catch (e) {
      if (folder && !folder.canceled) {
        folder.paused = !pause;
        this.recalcTree(s, task);
      }
      this.$message.error(connectionErrorMessage(e));
    } finally {
      if (folder) {
        folder.changingPause = false;
        this.wakeFolder(folder);
      }
    }
  },
  async refreshListsAfterTaskRemove(s, task) {
    const dir = task && task.direction;
    const target = task && task.targetPath;
    if (dir === 'upload') {
      const pdir = target ? parentRemote(target) : s.remotePath;
      if (pdir === s.remotePath || (task && task.isFolder)) {
        if (s.connId) await this.goRemote(s, s.remotePath);
      }
    } else if (dir === 'download') {
      const pdir = target ? parentLocal(target) : this.localPath;
      if (pdir === this.localPath || (task && task.isFolder)) {
        await this.goLocal(this.localPath);
      }
    } else {
      await this.goLocal(this.localPath);
      if (s.connId) await this.goRemote(s, s.remotePath);
    }
  },
  async removeTask(task) {
    const s = this.sessionOf(task);
    if (!s) return;
    this.flushProgress(s);
    try {
      const unfinished = (row) => row && (row.status === 'running' || row.status === 'paused');
      if (task.isFolder) {
        const state = this.folderState(s, task.taskId);
        if (state) state.canceled = true;
        const ids = this.folderFiles(task)
          .filter((c) => c.xferId)
          .map((c) => c.xferId);
        // 先立屏障再取消：主进程 cancel 会同步发出每条子任务的 canceled 进度事件，
        // 这些事件若在 forgetFolderTree 清映射之后到达，就会被 mergeTask 当成新任务打平回列表。
        this.ignoreXfer(s, ids);
        s.tasks = s.tasks.filter((x) => x.taskId !== task.taskId);
        this.collapseFolder(task.taskId);
        this.forgetFolderTree(s, task.taskId);
        if (ids.length) {
          const result = unwrap(await api.sftpCancelBatch(ids));
          if (result.finalizing) this.$message.warning(t('sftp.cancelFinalizing', { count: result.finalizing }));
          if (result.cleanupFailed) this.$message.warning(t('sftp.cancelCleanupFailed', { count: result.cleanupFailed }));
        }
        await this.refreshListsAfterTaskRemove(s, task);
        this.syncTasks(s);
        return;
      }
      const wasUnfinished = unfinished(task);
      // 半截目标文件由主进程在取消时一并删除，渲染端不再重复删一次
      const id = task.xferId || task.taskId;
      if (task.xferId || !task.rootId) {
        this.ignoreXfer(s, [id]);
        const result = unwrap(await api.sftpCancel(id));
        if (result.finalizing) this.$message.warning(t('sftp.cancelFinalizing', { count: result.finalizing }));
        if (result.cleanupFailed) this.$message.warning(t('sftp.cancelCleanupFailed', { count: result.cleanupFailed }));
      }
      if (task.rootId) {
        // 子行不在 s.tasks 里：还没提交给主进程的行只能靠摘出树来阻止扫描循环继续上传
        this.dropChildRow(s, task);
        if (wasUnfinished) await this.refreshListsAfterTaskRemove(s, task);
        this.syncTasks(s);
        return;
      }
      s.standaloneById.delete(id);
      this.releaseStandalonePath(s, task);
      s.pendingDone.delete(task);
      if (s.pendingAdd.length) s.pendingAdd = s.pendingAdd.filter((r) => r !== task);
      s.tasks = s.tasks.filter((x) => x.taskId !== task.taskId);
      if (wasUnfinished) await this.refreshListsAfterTaskRemove(s, task);
      this.syncTasks(s);
    } catch (e) {
      this.$message.error(connectionErrorMessage(e));
    }
  },
};
