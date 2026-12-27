import { api, unwrap, store } from '@/src/store';
import { t } from '@/src/i18n';

const ATT_LIMIT = 6;
const ATT_ERROR_KEYS = {
  AI_ATTACH_TOO_LARGE: 'ai.attTooLarge',
  AI_ATTACH_BINARY: 'ai.attBinary',
  AI_ATTACH_LIMIT: 'ai.attLimit',
};

export const attachments = {
  async pickFiles() {
    if (this.picking || !api.aiPickFiles) return;
    // 系统选择框可能开着很久：先记住发起时的会话，回来时附件归它
    const ck = this.convKey;
    const sessionId = this.sessionId;
    const revision = this._restoredConvs.get(ck);
    this.picking = true;
    try {
      this.applyAttachments(unwrap(await api.aiPickFiles()), ck, sessionId, revision);
    } catch (_) {
      this.$message.warning(t('ai.attReadFailed'));
    } finally {
      this.picking = false;
    }
  },

  /* ---- 多机目标范围 ---- */

  onPlusCommand(cmd) {
    if (cmd === 'attach') this.pickFiles();
    else if (cmd === 'sessions') this.openTargetDialog();
  },

  /** 拖拽/粘贴的 File：有本地路径直接落地，图片读成 data URL，其余按文本读取。 */
  async addFiles(files) {
    // 读文件与上传都要等：把归属会话先定下来，中途切走时附件要落回原会话的草稿
    const ck = this.convKey;
    const sessionId = this.sessionId;
    const revision = this._restoredConvs.get(ck);
    const paths = [];
    const pendingImages = [];
    const pendingTexts = [];
    let imageBlocked = false;
    for (const f of files || []) {
      const p = api.getPathForFile ? api.getPathForFile(f) : '';
      if (p) paths.push(p);
      else if (f && String(f.type || '').startsWith('image/')) {
        // 模型不支持图片时直接丢弃无路径的图片（截图/粘贴），别按文本读成乱码
        if (this.supportsImages) pendingImages.push(f);
        else imageBlocked = true;
      }
      else if (f) pendingTexts.push(f);
    }
    if (imageBlocked) this.$message.warning(t('ai.attImgDisabled'));
    const images = await Promise.all(pendingImages.map((f) => new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ name: f.name || t('ai.attPasted'), dataUrl: String(reader.result || '') });
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(f);
    })));
    const texts = await Promise.all(pendingTexts.map((f) => new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ name: f.name || t('ai.attPasted'), text: String(reader.result || '') });
      reader.onerror = () => resolve(null);
      reader.readAsText(f);
    })));
    const imageList = images.filter(Boolean);
    const textList = texts.filter(Boolean);
    if (this._disposed || this._aiLibraryRevision !== store.aiLibraryRevision
      || this.sessionId !== sessionId || this._deletedConvs.has(ck) || this._restoredConvs.get(ck) !== revision) return;
    if (!paths.length && !imageList.length && !textList.length) return;
    try {
      this.applyAttachments(unwrap(await api.aiAddAttachments({ paths, images: imageList, texts: textList })), ck, sessionId, revision);
    } catch (_) {
      this.$message.warning(t('ai.attReadFailed'));
    }
  },

  applyAttachments(r, ck, sessionId, revision) {
    let files = (r && r.files) || [];
    // 上传期间切走了会话：附件存进发起时那场的草稿，不能贴到当前视图的编辑区
    if (this._disposed || this._aiLibraryRevision !== store.aiLibraryRevision
      || this.sessionId !== sessionId || this._deletedConvs.has(ck) || this._restoredConvs.get(ck) !== revision) {
      this.dropAttachmentIds(files.map((a) => a.id));
      return;
    }
    if (this.workspace && ck != null && ck !== this.convKey) {
      if (!files.length) return;
      const d = this.drafts[ck] || { input: '', attachments: [] };
      const previous = d.attachments || [];
      const room = Math.max(0, ATT_LIMIT - previous.length);
      d.attachments = previous.concat(files.slice(0, room));
      this.dropAttachmentIds(files.slice(room).map((a) => a.id));
      if (files.length > room) this.$message.warning(t('ai.attLimit'));
      this.drafts[ck] = d;
      this.persistDraft(d.input, ck);
      return;
    }
    const failed = (r && r.failed) || [];
    // 走文件路径进来的附件主进程才能判 kind：模型不支持图片时在这里统一拦下并回收临时文件
    if (!this.supportsImages) {
      const images = files.filter((a) => a.kind === 'image');
      if (images.length) {
        this.$message.warning(t('ai.attImgDisabled'));
        const ids = images.map((a) => a.id).filter(Boolean);
        files = files.filter((a) => a.kind !== 'image');
        if (ids.length) this.dropAttachmentIds(ids);
      }
    }
    const room = Math.max(0, ATT_LIMIT - this.attachments.length);
    if (files.length > room) this.$message.warning(t('ai.attLimit'));
    this.attachments = this.attachments.concat(files.slice(0, room));
    if (files.length && room) this.persistDraft(this.input);
    this.dropAttachmentIds(files.slice(room).map((a) => a.id));
    if (failed.length) this.$message.warning(t(ATT_ERROR_KEYS[failed[0].code] || 'ai.attReadFailed'));
  },

  removeAttachment(att) {
    const at = this.attachments.findIndex((a) => a.id === att.id);
    if (at < 0) return;
    this.attachments.splice(at, 1);
    this.persistDraft(this.input);
    this.dropAttachmentIds([att.id]);
  },

  clearAttachments() {
    const ids = this.attachments.map((a) => a.id);
    this.attachments = [];
    if (ids.length) this.dropAttachmentIds(ids);
  },

  dropAttachmentIds(ids) {
    if (!ids.length || !api.aiRemoveAttachments) return;
    // ids 常来自队列项/气泡上的响应式数组；桥接边界会去掉代理，这里直接传即可
    api.aiRemoveAttachments(ids).catch(() => {});
  },

  async showImageViewer(att) {
    if (!api.aiGetAttachment || !att.id) return;
    try {
      const data = unwrap(await api.aiGetAttachment(att.id)).data;
      this.viewerList = [data];
      this.viewerOpen = true;
    } catch (e) {
      this.$message.warning(t(e.code === 'AI_ATTACH_GONE' ? 'err.AI_ATTACH_GONE' : 'ai.attReadFailed'));
    }
  },

  async openAttachment(att) {
    if (!api.aiOpenAttachment || !att.id) return;
    try {
      unwrap(await api.aiOpenAttachment(att.id));
    } catch (e) {
      const key = e.code === 'AI_ATTACH_GONE' ? 'err.AI_ATTACH_GONE' : 'err.AI_OPEN';
      this.$message.warning(t(key));
    }
  },
};
