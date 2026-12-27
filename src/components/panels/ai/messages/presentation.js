import { fmtS, clip, pad2 } from '@/src/lib/ai/aiSession';
import { toolDisplay, xferPct } from '@/src/lib/ai/aiToolDisplay';

const DAY_MS = 86400000;

export function toolName(name) {
  const key = toolDisplay(name)?.label;
  return key ? this.$t(key) : name;
}

export function pinTitle(node) {
  if (node.nk !== 'ask') return this.$t('ai.needChoice');
  return this.$t(toolDisplay(node.name)?.approval || 'ai.needApproval');
}

export function elapsed(from) {
  return from ? fmtS(this.tickNow - from) : '';
}

export function nodeStat(node) {
  if (node.nk === 'think') return node.running ? this.elapsed(node.startedAt) : (node.ms ? this.$t('ai.thinkMs', { ms: fmtS(node.ms) }) : '');
  if (node.nk === 'cmd') {
    // 传输类工具有进度就报百分比，空转的「执行中」看不出是在传还是卡死
    if (node.state === 'running') return node.progress ? xferPct(node) + '%' : this.$t('ai.stateRunning');
    if (node.state === 'queued') return this.$t('ai.stateQueued');
    if (node.state === 'denied') return this.$t('ai.stateDenied');
    if (node.state === 'stopped') return this.$t('ai.stateStopped');
    const secs = node.ms ? ' · ' + fmtS(node.ms) : '';
    if (node.rows?.length) {
      if (node.name === 'job_list' || node.name === 'job_status' || node.name === 'query_evidence') {
        return this.$t('ai.opsItems', { count: node.rows.length }) + secs;
      }
      return this.$t('ai.opsCount', { passed: node.rows.filter((row) => row.state === 'passed').length, total: node.rows.length }) + secs;
    }
    const exit = node.exitCode == null || node.exitCode === 0 ? '' : ' · ' + this.$t('ai.stateExit', { code: node.exitCode });
    if (node.state === 'failed') return this.$t('ai.stateFailed') + exit + secs;
    if (node.state === 'background') return this.$t('ai.stateBackground') + secs;
    if (node.state === 'unknown') return this.$t('ai.stateUnknown') + secs;
    return this.$t('ai.stateDone') + secs;
  }
  if (node.nk === 'ask') return node.decided ? this.$t('ai.decided.' + node.decided) : this.$t('ai.approveWait') + ' ' + this.elapsed(node.askedAt);
  if (node.state === 'waiting') return this.$t('ai.choiceWait') + ' ' + this.elapsed(node.askedAt);
  return node.picked ? clip(node.picked, 18) : '';
}

export function dayKey(ts) {
  const a = new Date(ts);
  const b = new Date();
  const da = new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime();
  const db = new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime();
  const diff = Math.round((db - da) / DAY_MS);
  return diff <= 0 ? 'Today' : diff === 1 ? 'Yesterday' : 'Earlier';
}

export function fmtTime(ts) {
  const d = new Date(ts);
  const hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  return dayKey(ts) === 'Earlier'
    ? pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + hm
    : hm;
}
