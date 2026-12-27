import { t } from '@/src/i18n';

export function connectionErrorMessage(error) {
  if (error.code === 'TCP_TIMEOUT') return t('msg.tcpFail');
  if (error.code === 'MSTSC_NOT_FOUND') return t('err.mstscNotFound');
  if (error.code === 'XFREERDP_NOT_FOUND') return t('err.xfreerdpNotFound');
  if (error.code === 'WFREERDP_NOT_FOUND') return t('err.wfreerdpNotFound');
  if (error.code === 'PLATFORM') return t('err.rdpWindowsOnly');
  if (error.code === 'XFREERDP_PLATFORM') return t('err.rdpXfreerdpPlatform');
  if (error.code === 'WFREERDP_PLATFORM') return t('err.rdpWfreerdpPlatform');
  if (error.code === 'RDP_CLIENT_UNKNOWN') return error.message || t('err.connect');
  // 主进程把原因放在 code 里，界面按 err.<CODE> 取译文，英文原文只进日志
  const coded = error && error.code ? 'err.' + error.code : '';
  if (coded) {
    const mapped = t(coded);
    if (mapped !== coded) return mapped;
  }
  return error.message || t('err.connect');
}
