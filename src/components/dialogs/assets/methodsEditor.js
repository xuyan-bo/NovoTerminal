import { normalizePort } from '@/src/components/dialogs/assets/draft';
import { openMethodAdvanced, openMethodAuth } from '@/src/store';
import { getProtocol } from '@/src/protocols';
import { t } from '@/src/i18n';

export default {
  onMainModeChange(mode) {
    // 三选一互斥：换模式即清掉另一模式的字段，不留填了却不生效的输入框
    if (mode !== 'inline') {
      this.form.auth.user = '';
      this.form.auth.pass = '';
    }
    if (mode !== 'credential') this.form.auth.credentialId = '';
    this.passVisible = false;
  },
  addMethod(id) {
    const protocol = getProtocol(id);
    if (!protocol || this.draft[id]) return;
    this.draft[id] = { port: protocol.defaultPort };
    this.draft = { ...this.draft };
    this.validateMethods();
  },
  removeMethod(row) {
    const draft = { ...this.draft };
    delete draft[row.id];
    this.draft = draft;
    this.validateMethods();
  },
  onPortChange(row, port) {
    // MethodConfig 给的是行包装对象，端口必须写回 draft 里那一行，否则改了不生效
    const conf = this.draft[row.id];
    if (!conf) return;
    // 清空数字框时 Element 给出 undefined，回落到协议默认端口
    conf.port = normalizePort(port, row.meta.defaultPort);
  },
  openAdvanced(row) {
    openMethodAdvanced({
      methodId: row.id,
      methodName: t(row.meta.nameKey),
      advanced: row.conf.advanced || {},
      context: { type: 'asset-dialog', isView: this.isView },
    });
  },
  openAuth(row) {
    openMethodAuth({
      methodId: row.id,
      methodName: t(row.meta.nameKey),
      auth: row.conf.auth || null,
      main: { mode: this.form.auth.mode, kind: this.mainKind },
      authKinds: row.meta.authKinds || ['password'],
      context: { type: 'asset-dialog', isView: this.isView },
    });
  },
  validateMethods() {
    if (!this.$refs.form) return;
    this.$refs.form.validateField('methods', () => {});
  },
};
