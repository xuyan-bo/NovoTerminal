import { authErrorMessage } from '@/src/components/dialogs/authError';
import { api, unwrap } from '@/src/store';
import { t } from '@/src/i18n';

export function blankForm() {
  return {
    name: '',
    kind: 'password',
    user: '',
    pass: '',
    privateKey: '',
    passphrase: '',
    note: '',
  };
}

export default {
  openCreate() {
    this.confirmId = null;
    this.resetForm();
    this.formMode = 'edit';
    this.formOpen = true;
  },
  /** 进表单前先过一次系统身份验证，通过才拿到明文；取消或失败就停在列表。 */
  async openRow(row, formMode) {
    if (this.revealing) return;
    this.confirmId = null;
    const seq = ++this._revealSeq;
    this.revealing = true;
    try {
      const full = unwrap(await api.revealCredential(row.id));
      // 认证期间可能又点了别的凭证，晚到的结果只让最后一次生效
      if (seq !== this._revealSeq) return;
      this.resetForm();
      this.editId = row.id;
      this.form = {
        ...blankForm(),
        name: row.name,
        kind: row.kind,
        user: row.user,
        note: row.note,
        pass: full.pass || '',
        privateKey: full.privateKey || '',
        passphrase: full.passphrase || '',
      };
      this.formMode = formMode;
      this.formOpen = true;
    } catch (e) {
      if (seq !== this._revealSeq) return;
      if (e.code === 'Canceled' || e.code === 'UserCanceled') return;
      this.$message.error(authErrorMessage(e));
    } finally {
      if (seq === this._revealSeq) this.revealing = false;
    }
  },
  /** 关掉表单弹窗只清草稿，列表弹窗留在原位 */
  resetForm() {
    this._revealSeq++;
    this.revealing = false;
    this.editId = null;
    this.dropAt = -1;
    this._dragRow = null;
    this.dragId = null;
    this.form = blankForm();
    this.passVisible = false;
    this.passphraseVisible = false;
    // el-input 的 value 监听会补发一次 change 校验，清报错必须等这轮渲染完
    this.$nextTick(() => {
      if (this.$refs.form) this.$refs.form.clearValidate();
    });
  },
  clearSecretErrors() {
    if (this.$refs.form) this.$refs.form.clearValidate(['pass', 'privateKey']);
  },
  /** 主进程挑文件并读内容，取消时回 null；私钥内容仍可手改，所以填完再校验一次清掉旧报错。 */
  async pickKeyFile() {
    if (this.readonly) return;
    const form = this.form;
    const seq = ++this._keyPickSeq;
    const current = () => this.formOpen && !this.readonly && this.form === form && this._keyPickSeq === seq;
    try {
      const picked = unwrap(await api.browseCredentialKey());
      if (!picked || !current()) return;
      form.privateKey = picked.content;
      if (this.$refs.form) this.$refs.form.validateField('privateKey', () => {});
    } catch (e) {
      if (!current()) return;
      const code = e.code === 'KEY_TOO_LARGE' ? 'cred.keyTooLarge' : e.code === 'NOT_PRIVATE_KEY' ? 'cred.keyInvalid' : '';
      this.$message.error(code ? t(code) : e.message || t('cred.keyInvalid'));
    }
  },
};
