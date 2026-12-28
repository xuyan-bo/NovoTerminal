import { authErrorMessage } from '@/src/components/dialogs/authError';
import { normalizeHost, normalizePort, toPlain, emptyMainAuth } from '@/src/components/dialogs/assets/draft';
import { connectionErrorMessage, store, api, unwrap, createAsset, updateAsset, findAsset } from '@/src/store';
import { getProtocol } from '@/src/protocols';
import { folderIdPath } from '@/src/lib/assetTree';
import { t } from '@/src/i18n';

export default {
  /** Chrome-style: system identity check before revealing saved password */
  async onTogglePassVisible() {
    if (this.authChecking) return;
    if (this.passVisible) {
      this.passVisible = false;
      return;
    }
    // 新增时口令就是刚敲进去的，不必走系统认证；读回来的已存口令才需要
    if (!this.isEdit && !this.isClone && !this.isView) {
      this.passVisible = true;
      return;
    }
    if (!api.verifySystemAuth) {
      this.$message.error(t('auth.needElectron'));
      return;
    }
    const form = this.form;
    const dialog = store.assetDialog;
    const current = () => this.visible && this.form === form && store.assetDialog === dialog;
    this.authChecking = true;
    try {
      const r = unwrap(await api.verifySystemAuth(t('auth.viewPassReason')));
      if (!current()) return;
      if (r && r.ok) {
        this.passVisible = true;
      } else {
        this.$message.error(authErrorMessage(r));
      }
    } catch (e) {
      if (current()) this.$message.error(authErrorMessage(e));
    } finally {
      if (current()) this.authChecking = false;
    }
  },
  onFolderChange(val) {
    this.form.gid = Array.isArray(val) && val.length ? val[val.length - 1] : '';
    // Element 的选项是 aria-hidden 的 el-radio 原生 input，面板收起时焦点还在它上面，Chrome 会报 a11y 警告
    const focused = document.activeElement;
    if (focused && focused.closest('.el-cascader__dropdown')) focused.blur();
  },
  async load() {
    this.passVisible = false;
    this.authChecking = false;
    const editId = store.assetDialog.editId;
    const cloneId = store.assetDialog.cloneId;
    const viewId = store.assetDialog.viewId;
    const fallbackGid = store.assetDialog.gid || '';
    const hit = (editId || cloneId || viewId) ? findAsset(editId || cloneId || viewId) : null;
    if (hit) {
      const a = hit.asset;
      const auth = a.auth || { mode: 'none' };
      this.form = {
        name: cloneId && !editId ? `${a.name} ${t('asset.cloneSuffix')}` : a.name,
        icon: a.icon || 'generic',
        gid: hit.group.id,
        path: folderIdPath(this.groups, hit.group.id),
        host: a.host,
        note: a.note || '',
        aiAccess: a.aiAccess === 'allow' ? 'allow' : 'deny',
        // auth 必须跟着这次整体赋值一起进 form，避免表单草稿与打开时的快照脱节
        auth: {
          mode: auth.mode || 'none',
          user: auth.user || '',
          pass: auth.pass || '',
          credentialId: auth.credentialId || '',
        },
      };
      this.draft = JSON.parse(JSON.stringify(a.methods || {}));
      // 手改或旧库的端口可能是 0/越界值，进表单先归一回协议默认端口
      Object.keys(this.draft).forEach((id) => {
        const protocol = getProtocol(id);
        const row = this.draft[id];
        if (protocol && row) row.port = normalizePort(row.port, protocol.defaultPort);
      });
    } else {
      // 源资产已不在快照里时按新增表单打开，不留下一次编辑的残留内容
      this.form = {
        name: '',
        icon: 'linux',
        gid: fallbackGid,
        path: fallbackGid ? folderIdPath(this.groups, fallbackGid) : [],
        host: '',
        note: '',
        aiAccess: 'allow',
        auth: emptyMainAuth(),
      };
      this.draft = {};
    }
    this.$nextTick(() => {
      if (this.$refs.form) this.$refs.form.clearValidate();
    });
  },
  async save() {
    if (this.isView || this.saving) return;
    const dialog = store.assetDialog;
    const form = this.form;
    const current = () => this.visible && store.assetDialog === dialog && this.form === form;
    this.saving = true;
    try {
      const valid = await this.$refs.form.validate().catch(() => false);
      if (!valid || !current()) return;
      const methods = {};
      Object.keys(this.draft).forEach((id) => {
        const row = this.draft[id];
        const draftAdv = row.advanced;
        methods[id] = {
          port: row.port,
          advanced: draftAdv && Object.keys(draftAdv).length ? { ...draftAdv } : undefined,
          auth: row.auth ? { ...row.auth } : undefined,
        };
      });
      // 浅拷贝只脱离第一层：advanced 里的 SSH 配色（含嵌套对象与 ansi 数组）仍是响应式 Proxy，
      // 原样过 IPC 会报 "An object could not be cloned."，整份载荷统一转纯数据
      const payload = toPlain({
        name: form.name.trim(),
        icon: form.icon,
        host: normalizeHost(form.host),
        auth: { ...form.auth },
        note: form.note,
        aiAccess: form.aiAccess,
        methods,
        gid: form.gid,
      });
      if (dialog.editId) await updateAsset(dialog.editId, payload);
      else await createAsset(payload.gid, payload);
      this.$message.success(t(dialog.editId ? 'msg.assetUpdated' : 'msg.assetCreated'));
      if (current()) this.visible = false;
    } catch (e) {
      this.$message.error(connectionErrorMessage(e));
    } finally {
      this.saving = false;
    }
  },
};
