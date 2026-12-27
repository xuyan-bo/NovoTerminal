import { normalizeHost, toPlain } from '@/src/components/dialogs/assets/draft';
import { connectionErrorMessage, api, unwrap } from '@/src/store';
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
    if (this.testing) return;
    // 只校验真正渲染出来的字段：el-form-item 在 v-if 下不注册，validateField 对未注册的 prop
    // 只打一句 warning 就返回，回调永远不触发，等待它的 Promise 会把整个探测挂死
    const props = ['name', 'host'];
    if (this.form.auth.mode === 'inline') props.push('auth.user', 'auth.pass');
    else if (this.form.auth.mode === 'credential') props.push('auth.credentialId');
    let failed = 0;
    let done = 0;
    const valid = await new Promise((resolve) => {
      props.forEach((prop) => {
        this.$refs.form.validateField(prop, (ok) => {
          if (!ok) failed += 1;
          done += 1;
          if (done === props.length) resolve(!failed);
        });
      });
    });
    if (!valid) return;
    this.testing = true;
    this.testingId = row.id;
    const method = { protocol: row.id, port: row.conf.port, advanced: row.conf.advanced || {} };
    if (row.id === 'sftp') {
      // SFTP 会话沿用同资产 SSH 行的跳板机与主机密钥策略，探测也要按同一条合并配置发起；
      // 资产没配 SSH 行时不合并，否则探测结论和真实连接不一致
      const sshRow = this.draft.ssh;
      if (sshRow) {
        method.advanced = { ...(sshRow.advanced || {}), ...(row.conf.advanced || {}) };
        method.port = row.conf.port || sshRow.port || 22;
      }
    }
    try {
      const r = unwrap(
        await api.sessionTest(
          toPlain({
            asset: { host: normalizeHost(this.form.host) },
            method,
            draft: this.draftForProbe(row.id),
          })
        )
      );
      if (r && r.ok) {
        const parts = [`${t(row.meta.nameKey)} · ${r.latencyMs ?? '-'} ms`];
        if (r.nla) parts.push(t('asset.testNla'));
        if (r.note) parts.push(r.note);
        this.$message.success(parts.join(' · '));
      } else {
        this.$message.error(this.testFailureMessage(r));
      }
    } catch (e) {
      this.$message.error(connectionErrorMessage(e));
    } finally {
      this.testing = false;
      this.testingId = null;
    }
  },
  testFailureMessage(r) {
    const code = (r && r.code) || '';
    const map = {
      NO_HOST: t('asset.testNoHost'),
      NO_CREDENTIAL: t('asset.testNoCredential'),
      TCP_TIMEOUT: t('asset.testTcpFail'),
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
    if (base) return detail ? base + ' — ' + detail : base;
    // 网络层错误码（ENOTFOUND 等）按 err.<CODE> 取译文，英文原文只进日志
    const coded = code ? t('err.' + code) : '';
    return coded !== 'err.' + code ? coded : (detail || t('asset.testFail'));
  },
};
