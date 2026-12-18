function post(path, payload) {
  const body = JSON.stringify(payload || {});
  if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
    navigator.sendBeacon(path, new Blob([body], { type: 'application/json' }));
    return;
  }
  // 打点失败不应影响页面或下载跳转
  fetch(path, {
    method: 'POST',
    body,
    headers: { 'Content-Type': 'application/json' },
    keepalive: true,
  }).catch(() => {});
}

export function trackVisit() {
  post('/api/visit', {});
}

export function trackDownload(payload) {
  post('/api/download', payload);
}
