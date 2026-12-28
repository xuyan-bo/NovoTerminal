import { normalizeHost, toPlain } from '@/src/components/dialogs/assets/draft';
import { connectionErrorMessage, api, store, unwrap } from '@/src/store';
import { t } from '@/src/i18n';

export default {
  /** 探测按草稿形状解析凭证：资产可能还没落库，引用的凭证却要按库里的真实内容试 */
  draftForProbe(methodId) {
    const row = this.draft[methodId];
    return {
      auth: { ...this.form.auth },
      methods: { [methodId]: { auth: (row && row.auth) || null } },
    };
  },
  async testMethod(row) {
    if (!this.visible || this.testing) return;
    const dialog = store.assetDialog;
    const form = this.form;
    const current = () => this.visible && store.assetDialog === dialog && this.form === form;
    const props = ['name', 'host'];
    if (form.auth.mode === 'inline') props.push('auth.user', 'auth.pass');
    else if (form.auth.mode === 'credential') props.push('auth.credentialId');
    this.testing = true;
    this.testingId = row.id;
    try {
      const valid = await this.$refs.form.validateField(props).catch(() => false);
      if (!valid || !current()) return;
      const method = { protocol: row.id, port: row.conf.port, advanced: row.conf.advanced || {} };
      const sshRow = row.id === 'sftp' && this.draft.ssh;
      if (sshRow) {
        method.advanced = { ...(sshRow.advanced || {}), ...(row.conf.advanced || {}) };
        method.port = row.conf.port || sshRow.port || 22;
      }
      const r = unwrap(
        await api.sessionTest(
          toPlain({
            asset: { host: normalizeHost(this.form.host) },
            method,
            draft: this.draftForProbe(row.id),
          })
        )
      );
      if (!current()) return;
      if (r && r.ok) {
        const parts = [`${t(row.meta.nameKey)} · ${r.latencyMs ?? '-'} ms`];
        if (r.nla) parts.push(t('asset.testNla'));
        if (r.note) parts.push(r.note);
        this.$message.success(parts.join(' · '));
      } else {
        this.$message.error(this.testFailureMessage(r));
      }
    } catch (e) {
      if (current()) this.$message.error(connectionErrorMessage(e));
    } finally {
      if (current()) {
        this.testing = false;
        this.testingId = null;
      }
    }
  },
  testFailureMessage(r) {
    const code = (r && r.code) || '';
    const map = {
      NO_HOST: t('asset.testNoHost'),
      NO_CREDENTIAL: t('asset.testNoCredential'),
      TCP_TIMEOUT: t('asset.testTcpTimeout'),
      TCP_ERROR: t('asset.testTcpFail'),
      AUTH_FAILED: t('asset.testAuthFail'),
      HOSTKEY_REJECTED: t('asset.testHostkey'),
      SSH_KEY_PARSE: t('asset.testKeyParse'),
      VNC_NO_AUTH: t('asset.testVncNoAuth'),
      VNC_REJECTED: t('asset.testVncRejected'),
      RDP_BAD_RESPONSE: t('asset.testRdpBad'),
      SFTP_UNAVAILABLE: t('asset.testSftpUnavailable'),
    };
    const detail = r && (r.error || r.__error);
    const base = map[code];
    if (base) return detail && detail !== code ? base + ' — ' + detail : base;
    // 网络层错误码（ENOTFOUND 等）按 err.<CODE> 取译文，英文原文只进日志
    const coded = code ? t('err.' + code) : '';
    return code && coded !== 'err.' + code ? coded : (detail || t('asset.testFail'));
  },
};
