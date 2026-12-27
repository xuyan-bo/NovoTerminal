import { t } from '@/src/i18n';

/** credential:reveal 把系统身份验证的错误码原样带回来，文案口径与查看资产密码一致。 */
export function authErrorMessage(e) {
  const code = (e && e.code) || '';
  if (/Canceled|UserCanceled/i.test(code)) return t('auth.canceled');
  if (/NotConfigured/i.test(code)) return t('auth.notConfigured');
  return (e && e.message) || t('auth.failed');
}
