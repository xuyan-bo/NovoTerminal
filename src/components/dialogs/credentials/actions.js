import { connectionErrorMessage, createCredential, updateCredential, deleteCredential } from '@/src/store';
import { t } from '@/src/i18n';

export default {
  payload() {
    const base = {
      name: this.form.name.trim(),
      kind: this.form.kind,
      user: this.form.user.trim(),
      note: this.form.note,
    };
    return this.form.kind === 'key'
      ? { ...base, privateKey: this.form.privateKey, passphrase: this.form.passphrase }
      : { ...base, pass: this.form.pass };
  },
  async save() {
    if (!this.formOpen || this.readonly || this.saving) return;
    const { editId, form } = this;
    const current = () => this.formOpen && this.form === form && this.editId === editId;
    this.saving = true;
    try {
      const valid = await this.$refs.form.validate().catch(() => false);
      if (!valid || !current()) return;
      const payload = this.payload();
      if (editId) await updateCredential(editId, payload);
      else await createCredential(payload);
      this.$message.success(t(editId ? 'msg.credentialUpdated' : 'msg.credentialCreated'));
      if (current()) this.formOpen = false;
    } catch (e) {
      this.$message.error(connectionErrorMessage(e));
    } finally {
      this.saving = false;
    }
  },
  async confirmRemove(row) {
    this.confirmId = null;
    try {
      await deleteCredential(row.id);
      this.$message.success(t('msg.credentialDeleted'));
    } catch (e) {
      this.$message.error(connectionErrorMessage(e));
    }
  },
};
