const TOOLS = {
  verify: { label: 'ai.toolVerify', icon: 'DocumentChecked' },
  run_checks: { label: 'ai.toolRunChecks', icon: 'List' },
  job_list: { label: 'ai.toolJobList', icon: 'Tickets' },
  job_status: { label: 'ai.toolJobStatus', icon: 'Timer' },
  query_evidence: { label: 'ai.toolEvidence', icon: 'Search' },
  run_workflow: { label: 'ai.toolWorkflow', icon: 'Operation' },
  run_command: { label: 'ai.toolRunCmd', icon: 'terminal' },
  wait: { label: 'ai.toolWait', icon: 'Timer' },
  cancel: { label: 'ai.toolCancel', icon: 'CircleClose' },
  read_terminal_screen: { label: 'ai.toolReadScreen', icon: 'View' },
  read_file: { label: 'ai.toolReadFile', icon: 'Document', approval: 'ai.needRead' },
  grep: { label: 'ai.toolGrep', icon: 'Search' },
  write_file: { label: 'ai.toolWriteFile', icon: 'DocumentAdd', approval: 'ai.needFile' },
  edit_file: { label: 'ai.toolEditFile', icon: 'EditPen', approval: 'ai.needEdit' },
  web_search: { label: 'ai.toolWebSearch', icon: 'Search' },
  list_dir: { label: 'ai.toolListDir', icon: 'Folder' },
  upload_file: { label: 'ai.toolUploadFile', icon: 'Upload', approval: 'ai.needUpload' },
  download_file: { label: 'ai.toolDownloadFile', icon: 'Download', approval: 'ai.needDownload' },
  fetch_url: { label: 'ai.toolFetchUrl', icon: 'Link', approval: 'ai.needFetch' },
  copy_between_hosts: { label: 'ai.toolCopyHosts', icon: 'Sort', approval: 'ai.needCopy' },
};

export function toolDisplay(name) {
  return Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
}

export function actClass(node) {
  if (node.nk === 'think') return node.running ? 'is-think is-live' : 'is-think';
  if (node.nk === 'cmd') {
    if (node.state === 'running' || node.state === 'queued') return 'is-live';
    if (['background', 'unknown', 'stopped'].includes(node.state)) return 'is-ask';
    return node.state === 'denied' || node.state === 'failed' ? 'is-deny' : 'is-ok';
  }
  if (node.nk === 'ask') {
    if (!node.decided) return 'is-ask';
    if (node.decided === 'allow' || node.decided === 'always') return 'is-ok';
    return node.decided === 'deny' ? 'is-deny' : 'is-ask';
  }
  if (node.nk === 'choice') return node.state === 'waiting' ? 'is-ask' : node.picked ? 'is-ok' : 'is-deny';
  return '';
}

export function nodeIcon(node) {
  if (node.nk === 'think') return 'MagicStick';
  if (node.nk === 'cmd') {
    if (node.state === 'denied' || node.state === 'failed') return 'CircleClose';
    if (node.state === 'stopped') return 'WarningFilled';
    return toolDisplay(node.name)?.icon || 'Document';
  }
  if (node.nk === 'ask') {
    if (!node.decided) return 'Warning';
    if (node.decided === 'allow' || node.decided === 'always') return 'CircleCheck';
    return node.decided === 'deny' ? 'CircleClose' : 'WarningFilled';
  }
  if (node.state === 'waiting') return 'QuestionFilled';
  return node.picked ? 'CircleCheck' : 'CircleClose';
}

export function resultStateIcon(state) {
  return {
    passed: 'CircleCheck', failed: 'CircleClose', unknown: 'QuestionFilled',
    running: 'Timer', stopped: 'VideoPause', skipped: 'Minus',
  }[state] || 'InfoFilled';
}

/** 传输进度百分比：总量按字节算最准，拿不到字节（如流式直传）时退回文件数 */
export function xferPct(node) {
  const p = node.progress;
  if (!p) return 0;
  const pct = p.totalBytes > 0
    ? (p.bytes / p.totalBytes) * 100
    : (p.total > 0 ? (p.done / p.total) * 100 : 0);
  return Math.max(0, Math.min(100, Math.round(pct)));
}
