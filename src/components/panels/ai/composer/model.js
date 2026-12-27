import { api, unwrap } from '@/src/store';
import { t } from '@/src/i18n';
import { AI_PERMISSIONS } from '@/src/constants';
import { EMPTY_CTX } from '@/src/lib/ai/aiSession';

export const model = {
  pickDefaultModel() {
    const groups = this.modelGroups;
    if (!groups.length) { this.modelKey = ''; return; }
    const key = (ref) => (ref && ref.serviceId ? ref.serviceId + '::' + ref.modelId : '');
    const flat = groups.reduce((all, g) => all.concat(g.options), []);
    const wanted = key(this.sessionModel) || key(this.ai.defaultRef);
    if (this.workspace && this.sessionModel) {
      this.modelKey = wanted;
      return;
    }
    const hit = flat.find((o) => o.key === wanted) || flat.find((o) => o.key === key(this.ai.defaultRef)) || flat[0];
    this.modelKey = hit.key;
  },

  /** 换模型后窗口立刻变，即使还没提问：向主进程重取一次水位，它才知道新模型的预算。 */
  async refreshContext() {
    if (!this.available || !api.aiHistory) return;
    const { convKey, sessionId, modelKey } = this;
    const historySeq = this._histSeq;
    const seq = (this._contextSeq = (this._contextSeq || 0) + 1);
    try {
      const r = unwrap(await api.aiHistory({ sessionId, convId: convKey, modelRef: this.modelRef, contextOnly: true }));
      if (r && !this._disposed && seq === this._contextSeq && historySeq === this._histSeq
        && sessionId === this.sessionId && convKey === this.convKey && modelKey === this.modelKey) {
        this.ctx = r.context || { ...EMPTY_CTX };
      }
    } catch (_) { /* 拿不到水位不影响提问 */ }
  },

  async setPermission(id) {
    if (this.savingPermission || this.workspaceLoading || id === this.permission) return;
    this._workspaceTouched = true;
    const convId = this.convKey;
    if (id === 'full') {
      try {
        await this.$confirm(t('ai.fullWarn'), t('ai.fullTitle'), {
          confirmButtonText: t('ai.fullOk'),
          cancelButtonText: t('msg.cancel'),
          type: 'warning',
        });
      } catch (_) { return; }
    }
    if (this._disposed || convId !== this.convKey) return;
    if (!api.aiSetPermission) { this.error = { code: 'NO_BRIDGE', message: t('msg.needElectron') }; return; }
    this.savingPermission = true;
    try {
      unwrap(await api.aiSetPermission({ sessionId: this.sessionId, convId, permission: id }));
      if (this.workspace) this.acceptWorkspaceRecord(convId);
      if (this.convKey === convId) this.sessionPermission = id;
    } catch (e) {
      this.reportSessionWriteError(convId, e);
    } finally {
      this.savingPermission = false;
    }
  },

  /** 选模型只改本会话：随每次请求把 modelRef 递给主进程，不写设置的默认模型。 */
  async setModel(key) {
    if (this.workspaceLoading || !api.aiSetModel) return;
    this._workspaceTouched = true;
    const [serviceId, modelId] = String(key).split('::');
    if (!serviceId || !modelId) return;
    const convId = this.convKey;
    try {
      unwrap(await api.aiSetModel({ sessionId: this.sessionId, convId, modelRef: { serviceId, modelId } }));
      if (this.workspace) this.acceptWorkspaceRecord(convId);
      if (this._disposed || this.convKey !== convId) return;
      this.modelKey = key;
      this.sessionModel = { serviceId, modelId };
      this.refreshContext();
    } catch (e) {
      this.reportSessionWriteError(convId, e);
    }
  },
};

export const modelComputed = {
  permission() {
    return this.sessionPermission || this.ai.permission || 'auto';
  },

  permissionIcon() {
    const hit = AI_PERMISSIONS.find((p) => p.id === this.permission);
    return (hit && hit.icon) || 'QuestionFilled';
  },

  hasService() {
    return !!(this.ai.services && this.ai.services.length);
  },

  /** 模型下拉按服务分组，key 用「服务/模型」拼出来，回给主进程时再拆成两个字段。 */
  modelGroups() {
    return (this.ai.services || [])
      .filter((s) => s.models && s.models.length)
      .map((s) => ({
        label: s.name || s.baseUrl,
        options: s.models.map((m) => ({ key: s.id + '::' + m.id, label: m.alias || m.id })),
      }));
  },

  modelRef() {
    const [serviceId, modelId] = String(this.modelKey || '').split('::');
    return serviceId && modelId ? { serviceId, modelId } : null;
  },

  /** 当前会话生效模型是否支持图片输入：旧配置缺该字段一律按支持收，不能悄悄关掉入口。 */
  supportsImages() {
    const ref = this.modelRef || this.ai.defaultRef;
    if (!ref) return true;
    const svc = (this.ai.services || []).find((s) => s.id === ref.serviceId);
    const model = svc && (svc.models || []).find((m) => m.id === ref.modelId);
    return !model || model.supportImages !== false;
  },
};
