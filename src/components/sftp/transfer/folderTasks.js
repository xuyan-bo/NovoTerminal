import { formatSize } from '@/src/components/sftp/utils';

/** Folder totals are only worth recomputing a few times per second, not per progress event. */
const RECALC_THROTTLE_MS = 400;

/** 文件夹速率的采样窗口：足够长以抹平逐帧抖动，又短于小文件的完成时间。 */
const SPEED_WINDOW_MS = 300;

export default {
  /** A folder task shows up in the queue before anything is enumerated. */
  registerFolderRoot(s, root) {
    s.folderStates.set(root.taskId, {
      root,
      rootId: root.taskId,
      done: false,
      canceled: false,
      paused: false,
      dirs: new Map([[root.taskId, { row: root, depth: 0, done: false }]]),
      dirtyDirs: new Set(),
      pendingXfers: new Set(),
    });
    s.tasks = [root, ...s.tasks];
  },
  forgetFolderTree(s, rootId) {
    const state = s.folderStates.get(rootId);
    if (!state) return;
    state.canceled = true;
    this.wakeFolder(state);
    state.pendingXfers?.clear();
    s.recalcPending.delete(state.root);
    state.dirs.clear();
    const drop = (row) => {
      if (!row) return;
      row.resumeSubmission = null;
      const key = this.childKey(row);
      if (s.rowByKey.get(key) === row) s.rowByKey.delete(key);
      if (row.xferId) s.rowByXferId.delete(row.xferId);
      (row.children || []).forEach(drop);
    };
    drop(state.root);
    s.folderStates.delete(rootId);
  },
  markDirScanned(s, rootId, row) {
    const entry = this.folderState(s, rootId)?.dirs.get(row.taskId);
    if (entry && !entry.done) {
      entry.done = true;
      this.scheduleRecalc(s, row);
    }
  },
  /** Progress events carry the main-process id, row keys stay stable. */
  bindTransfer(s, row, xferId) {
    if (!row || !xferId) return;
    row.xferId = xferId;
    s.rowByXferId.set(xferId, row);
    const state = this.folderState(s, row.rootId);
    if (state) (state.pendingXfers ||= new Set()).add(xferId);
  },
  releaseFolderTransfer(s, row) {
    const state = this.folderState(s, row.rootId);
    if (state?.pendingXfers?.delete(row.xferId)) state.submitPump?.();
  },
  finishFolderScan(s, root) {
    const state = this.folderState(s, root && root.taskId);
    if (!state || state.canceled) return;
    state.done = true;
    state.dirtyDirs.add(root.taskId);
    this.recalcTree(s, root, true);
    this.syncTasks(s);
  },
  /** All descendant file rows of a folder node, at any depth. */
  folderFiles(row) {
    const out = [];
    const walk = (r) => {
      (r.children || []).forEach((c) => {
        if (!c) return;
        if (c.isDir || c.isFolder) walk(c);
        else out.push(c);
      });
    };
    if (row) walk(row);
    return out;
  },
  /**
   * Attach one directory's freshly listed entries under its folder row.
   * `pathOf` maps a listing entry to { sourcePath, targetPath, size }.
   */
  addDiscoveredChildren(s, root, parentRow, entries, direction, pathOf) {
    const state = this.folderState(s, root.taskId);
    const depth = state.dirs.get(parentRow.taskId).depth + 1;
    const rows = (entries || []).map((entry, siblingIndex) => {
      const p = pathOf(entry) || {};
      const isDir = !!entry.isDir;
      const row = this.makeTaskRow(s, {
        // Stable row key: the transfer id from the main process lands in xferId instead.
        taskId: `${root.taskId}:${isDir ? 'd' : 'c'}:${p.targetPath || entry.name}`,
        rootId: root.taskId,
        parentId: parentRow.taskId,
        siblingIndex,
        name: entry.name,
        isDir,
        hasChildren: isDir,
        direction,
        status: isDir ? 'done' : 'queued',
        percent: isDir ? 100 : 0,
        size: isDir ? 0 : Number(p.size) || 0,
        sizeText: isDir ? '—' : formatSize(p.size),
        sourcePath: p.sourcePath || '',
        targetPath: p.targetPath || '',
      });
      if (isDir) {
        row.children = [];
        state.dirs.set(row.taskId, { row, depth, done: false });
      }
      s.rowByKey.set(this.childKey(row), row);
      return row;
    });
    parentRow.children = rows;
    this.scheduleRecalc(s, parentRow);
    return rows;
  },
  /** Coalesce tree recomputation; a folder scan can produce thousands of updates per second. */
  scheduleRecalc(s, row) {
    if (!row) return;
    const state = this.folderState(s, row.rootId || row.taskId);
    const root = state?.root || row;
    if (state) {
      state.dirtyDirs ||= new Set();
      let current = row.isFolder || row.isDir ? row : state.dirs.get(row.parentId)?.row;
      while (current) {
        if (state.dirtyDirs.has(current.taskId)) break;
        state.dirtyDirs.add(current.taskId);
        current = state.dirs.get(current.parentId)?.row;
      }
      state.dirtyDirs.add(root.taskId);
    }
    s.recalcPending.add(root);
    if (s.recalcTimer) return;
    s.recalcTimer = setTimeout(() => {
      s.recalcTimer = null;
      if (!s.alive) return;
      const roots = Array.from(s.recalcPending);
      s.recalcPending.clear();
      roots.forEach((r) => this.recalcTree(s, r, true));
    }, RECALC_THROTTLE_MS);
  },
  recalcFolder(parent, scanDone, paused) {
    if (!parent || !(parent.isFolder || parent.isDir)) return parent;
    let size = 0;
    let transferred = 0;
    let childSpeed = 0;
    let hasRun = false;
    let anyErr = !!parent.error;
    let anyPause = false;
    let anyQueued = false;
    let anyCancel = false;
    let doneCount = 0;
    let fileCount = 0;
    let settledChildren = true;
    (parent.children || []).forEach((c) => {
      if (!c) return;
      size += Number(c.size) || 0;
      transferred += Number(c.transferred) || 0;
      if (c.isDir || c.isFolder) {
        const agg = c._agg || {};
        fileCount += Number(c.fileCount) || 0;
        doneCount += Number(c.doneCount) || 0;
        childSpeed += Number(agg.speed) || 0;
        if (agg.hasRun) hasRun = true;
        if (agg.anyErr) anyErr = true;
        if (agg.anyPause) anyPause = true;
        if (agg.anyQueued) anyQueued = true;
        if (agg.anyCancel) anyCancel = true;
        if (!agg.settled) settledChildren = false;
      } else {
        fileCount += 1;
        if (c.status === 'running') {
          hasRun = true;
          childSpeed += Number(c.speed) || 0;
        } else if (c.status === 'error') anyErr = true;
        else if (c.status === 'paused') anyPause = true;
        else if (c.status === 'queued') anyQueued = true;
        else if (c.status === 'canceled') anyCancel = true;
        if (c.status === 'done') doneCount += 1;
        if (!(c.status === 'done' || c.status === 'error' || c.status === 'canceled')) settledChildren = false;
      }
    });
    const settled = scanDone && settledChildren;
    // While the scan is still running the totals are partial, so never report completion.
    const complete = settled;
    // 文件夹速率取这段时间窗口内的总吞吐，不依赖子文件恰好落在主进程的采样点上——小文件几十毫秒
    // 就完成了，子行 speed 常为 0，只有按已完成字节增量算，父级才会稳定显示速率。
    const now = Date.now();
    const prev = parent._speedWindow;
    let speed = 0;
    if (!prev) {
      parent._speedWindow = { t: now, transferred };
    } else if (now - prev.t >= SPEED_WINDOW_MS) {
      const delta = transferred - prev.transferred;
      if (delta > 0) speed = (delta / (now - prev.t)) * 1000;
      parent._speedWindow = { t: now, transferred };
    }
    if (speed <= 0 && hasRun && childSpeed > 0) speed = childSpeed;
    parent.size = size;
    parent.transferred = transferred;
    parent.fileCount = fileCount;
    parent.doneCount = doneCount;
    parent.percent = size > 0 ? Math.min(100, Math.round((transferred / size) * 100)) : complete && !anyErr ? 100 : 0;
    parent.sizeText = formatSize(size);
    parent.speedText = speed > 0 ? `${formatSize(speed)}/s` : '—';
    parent._agg = { speed, hasRun, anyErr, anyPause, anyQueued, anyCancel, settled };
    // 全部取消不能伪装成完成，否则会触发「原地刷新」并显示成 100%
    if (complete) parent.status = anyErr ? 'error' : anyCancel ? 'canceled' : 'done';
    else if (paused || (scanDone && anyPause && !hasRun && !anyQueued)) parent.status = 'paused';
    else parent.status = 'running';
    return parent;
  },
  /** Recalculate every folder node of a task tree, deepest first. */
  recalcTree(s, root, dirtyOnly = false) {
    const state = this.folderState(s, root && root.taskId);
    if (!state || state.canceled) return root;
    const { done: scanDone, paused, dirs } = state;
    const recalc = (row) => {
      const isRoot = row.taskId === root.taskId;
      const scanned = isRoot ? scanDone : !!row.error || dirs.get(row.taskId)?.done === true;
      this.recalcFolder(row, scanned, isRoot && paused);
    };
    const visit = (row) => {
      (row.children || []).forEach((c) => {
        if (c && (c.isDir || c.isFolder)) visit(c);
      });
      recalc(row);
    };
    if (dirtyOnly) {
      Array.from(state.dirtyDirs, (id) => dirs.get(id)).filter(Boolean)
        .sort((a, b) => b.depth - a.depth).forEach(({ row }) => recalc(row));
    } else if (root) visit(root);
    state.dirtyDirs?.clear();
    // 整棵文件夹树跑完后按当前显示的目录原地刷新一次：不跳转，也不逐个文件刷新
    if (root && root.isFolder && root.status === 'done' && !root.panelRefreshed) {
      root.panelRefreshed = true;
      this.notifyTaskDone(root.name);
      this.refreshAfterDone(s, root);
    }
    return root;
  },
  /** Remember expand state; folders stay collapsed until the user opens them */
  onExpandChange(row, expandedRows) {
    if (Array.isArray(expandedRows)) {
      this.expandedKeys = expandedRows.map((r) => (r && r.taskId) || null).filter(Boolean);
      return;
    }
    if (!row || !row.taskId) return;
    const id = row.taskId;
    if (this.expandedKeys.indexOf(id) >= 0) {
      this.expandedKeys = this.expandedKeys.filter((k) => k !== id);
    } else {
      this.expandedKeys = [...this.expandedKeys, id];
    }
  },
  collapseFolder(taskId) {
    if (!taskId) return;
    this.expandedKeys = this.expandedKeys.filter((k) => k !== taskId);
  },
  /** 把一行从文件夹树里摘掉：没提交给主进程的子行只有这样才会真正停止上传。 */
  dropChildRow(s, row) {
    if (!s || !row) return;
    row.dropped = true;
    row.resumeSubmission = null;
    const state = this.folderState(s, row.rootId);
    if (!state) return;
    const parent = state.dirs.get(row.parentId)?.row || state.root;
    const children = parent.children || [];
    const index = children[row.siblingIndex] === row ? row.siblingIndex : children.indexOf(row);
    // 保留兄弟节点的下标，批量跳过已存在的文件时无需反复移动剩余元素。
    if (index >= 0) children[index] = null;
    if (row.xferId) this.ignoreXfer(s, [row.xferId]);
    const key = this.childKey(row);
    if (s.rowByKey.get(key) === row) s.rowByKey.delete(key);
    if (row.xferId) s.rowByXferId.delete(row.xferId);
    this.releaseFolderTransfer(s, row);
    this.scheduleRecalc(s, row);
  },
  childKey(row) {
    return JSON.stringify([row.sourcePath || '', row.targetPath || '']);
  },
};
