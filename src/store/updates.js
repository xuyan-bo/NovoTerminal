import { api, unwrap } from '@/src/api';
import { store, updateJob } from '@/src/store/state';
import { refresh } from '@/src/store/sync';
import { connectionErrorMessage } from '@/src/store/sessions/errors';

let updateCheckSequence = 0;

/** 有新版本才落状态并开弹窗；无更新与失败都交给调用方决定要不要提示用户。
 *  silent 用于启动时的自动检查：用户忽略过的版本不再打扰，手动检查仍照常弹窗。 */
export async function checkForUpdates(silent = false) {
  const sequence = ++updateCheckSequence;
  let r;
  try {
    r = unwrap(await api.checkUpdate());
  } catch (error) {
    if (sequence !== updateCheckSequence) return null;
    throw error;
  }
  if (sequence !== updateCheckSequence) return null;
  if (r.hasUpdate && !(silent && r.ignored)) {
    if (store.updateJob.version !== r.version) store.updateJob = updateJob(r.version);
    store.update = r;
    store.updateDialog = true;
  } else if (!r.hasUpdate) {
    store.updateDialog = false;
    store.update = null;
    store.updateJob = updateJob();
  }
  return r;
}

/** 记住被忽略的版本：主进程按数值比较，同版本启动时不再提示。 */
export async function ignoreUpdateVersion(version) {
  const v = String(version || '').trim();
  if (!v) return;
  unwrap(await api.updateSettings({ skippedUpdateVersion: v }));
  await refresh();
}

/** 主进程的下载进度只有这一个事件通道，三个窗口共用；返回解绑函数供组件卸载时调用。 */
export function bindUpdateEvents() {
  if (!api.onUpdateEvent) return () => {};
  return api.onUpdateEvent((payload) => {
    if (!payload?.type || !payload.version || payload.version !== store.update?.version) return;
    const job = store.updateJob;
    if (payload.type === 'start') {
      store.updateJob = { ...updateJob(payload.version, 'downloading'), total: payload.size || 0 };
      return;
    }
    if (payload.version !== job.version) return;
    if (payload.type === 'progress') {
      job.state = 'downloading';
      job.percent = Math.max(0, Math.min(100, Number(payload.percent) || 0));
      job.transferred = Number(payload.transferred) || 0;
      job.total = Number(payload.total) || job.total;
      return;
    }
    if (payload.type === 'downloaded') {
      job.state = 'downloaded';
      job.percent = 100;
      return;
    }
    if (payload.type === 'dmg-ready') {
      job.state = 'dmg-ready';
      job.percent = 100;
      job.file = payload.file || '';
      return;
    }
    if (payload.type === 'error') {
      job.state = 'error';
      job.message = payload.message || '';
    }
  });
}

/** 下载更新：auto 形态下完成后可直接重启安装，dmg 形态下会顺手打开安装窗口。 */
export async function downloadUpdate() {
  const version = store.update?.version;
  if (!version) return;
  store.updateJob = updateJob(version, 'downloading');
  try {
    const r = unwrap(await api.downloadUpdate(version));
    if (store.updateJob.version === version && store.updateJob.state === 'downloading' && r.version === version) {
      Object.assign(store.updateJob, { state: r.state, percent: 100, file: r.file });
    }
    return r;
  } catch (e) {
    if (store.updateJob.version === version) {
      store.updateJob = { ...updateJob(version, 'error'), message: connectionErrorMessage(e) };
    }
    throw e;
  }
}

/** 安装失败（例如 AppImage 目录不可写）必须在弹窗里显示出来，不能静默 */
export async function installUpdate() {
  const version = store.update?.version;
  if (!version || store.updateJob.version !== version || store.updateJob.state !== 'downloaded') return;
  store.updateJob.state = 'starting';
  try {
    return unwrap(await api.installUpdate(version));
  } catch (e) {
    if (store.updateJob.version === version) {
      store.updateJob.state = 'error';
      store.updateJob.message = connectionErrorMessage(e);
    }
    throw e;
  }
}
