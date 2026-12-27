import { api, unwrap, store, setAiTargets, setAiSession, dropAiSession, releaseAiTarget, retainWorkspaceTargetTransport, aiTargetRefCount, findAsset, sshAssets } from '@/src/store';

/** 执行目标上限：与主进程 aiManager 的 TARGET_CAP 一致，超出部分提示分批。 */

const TARGET_CAP = 16;

export const targetScope = {
  openTargetDialog() {
    if (!this.available || this.workspaceLoading) return;
    this._workspaceTouched = true;
    this._targetDialogConv = this.convKey;
    this.targetDlg.visible = true;
  },

  async onTargetsSaved({ ids }) {
    if (this._targetDialogConv !== this.convKey) return;
    const list = Array.isArray(ids) ? ids : [];
    const pending = this.resolveTargetAssets([...new Set(list)]);
    this.persistTargets();
    await pending;
  },

  connectWorkspaceTarget(assetId, automatic = false) {
    if (!automatic) this._workspaceReconnectAvailable.add(assetId);
    const existing = this._workspaceConnections.get(assetId);
    if (existing) return existing;
    retainWorkspaceTargetTransport(assetId);
    if (store.aiSessions[assetId]?.state === 'ready') return;
    setAiSession(assetId, '', 'connecting');
    const connection = api.aiTargetConnect(assetId, automatic).then((result) => {
      const { sessionId } = unwrap(result);
      if (this._disposed || aiTargetRefCount(assetId) === 0) {
        api.sshDisconnect(sessionId).catch(() => {});
        return;
      }
      setAiSession(assetId, sessionId, 'ready');
    }).catch(() => {
      if (!this._disposed && aiTargetRefCount(assetId) > 0) setAiSession(assetId, '', 'error');
    }).finally(() => this._workspaceConnections.delete(assetId));
    this._workspaceConnections.set(assetId, connection);
    return connection;
  },

  /** 本轮随提问下发的目标会话：限定子集直接用已选目标的通道；默认「全部资产」
   *  先确保全部 SSH 资产通道就绪再取（资产库里没有 SSH 资产时落回空=纯聊天）。 */
  async turnTargets() {
    if (!this.workspace) return this.targetsPayload;
    const selected = this.targetIds.slice();
    const assets = sshAssets().filter((asset) => !selected.length || selected.includes(asset.id)).slice(0, TARGET_CAP);
    await Promise.all(assets.map((asset) => this.connectWorkspaceTarget(asset.id)));
    return assets.map((asset) => store.aiSessions[asset.id])
      .filter((target) => target?.state === 'ready' && target.sessionId)
      .map((target) => target.sessionId);
  },

  /** 把资产 id 清单落成目标范围：为每个新资产静默建立后台 SSH 通道（不建页签、不抢焦点，
   *  与首页监控同一形态）。连不上只把该目标标成错误态（chip 上的红点），失败的目标保留在
   *  范围里，下次保存/加载时自动重试——不弹提示，通道是后台资源，失败不该打断对话。 */
  async resolveTargetAssets(assetIds) {
    const hostId = this.tabId || this.sessionId;
    const host = store.tabs.find((tb) => tb.id === hostId);
    const hostAssetId = host ? host.assetId : '';
    const want = [];
    for (const assetId of Array.isArray(assetIds) ? assetIds : []) {
      if (!assetId || assetId === hostAssetId) continue;
      if (!want.includes(assetId)) want.push(assetId);
    }
    // 先登记目标范围再建连：建连成功后的引用计数检查以 aiTargets 已含该资产为前提。
    // 换加载另一条会话时目标表会被替换：旧范围里这次不带上的目标，引用归零就断开其后台通道
    for (const assetId of store.aiTargets[this.scopeKey] || []) {
      if (!want.includes(assetId) && aiTargetRefCount(assetId) <= 1) dropAiSession(assetId);
    }
    setAiTargets(this.scopeKey, want.slice(0, TARGET_CAP));
    if (this.workspace) {
      await Promise.all(sshAssets().filter((asset) => this.targetIds.includes(asset.id))
        .map((asset) => this.connectWorkspaceTarget(asset.id)));
      return;
    }
    await Promise.all(want.slice(0, TARGET_CAP).map(async (assetId) => {
      const live = store.aiSessions[assetId];
      // 连接中/已就绪的复用；失败的红点在这次重试
      if (live && (live.state === 'connecting' || live.state === 'ready')) return;
      const hit = findAsset(assetId);
      const asset = hit && hit.asset;
      if (!asset || !(asset.methods && asset.methods.ssh)) return;
      setAiSession(assetId, '', 'connecting');
      try {
        const r = unwrap(await api.aiTargetConnect(assetId));
        // 等待期间目标可能已被移除（引用归零）：到手的会话立即收回，不留孤儿登记
        if (aiTargetRefCount(assetId) === 0) {
          dropAiSession(assetId);
          api.sshDisconnect(r.sessionId).catch(() => {});
          return;
        }
        setAiSession(assetId, r.sessionId, 'ready');
      } catch {
        if (aiTargetRefCount(assetId) === 0) {
          dropAiSession(assetId);
          return;
        }
        setAiSession(assetId, '', 'error');
      }
    }));
  },

  removeTarget(assetId) {
    // 「全部资产」是范围模式本身，不是可选目标：不允许移除
    if (!assetId || assetId === '__all__') return;
    releaseAiTarget(this.scopeKey, assetId);
    this.persistTargets();
  },

  /**
   * 目标范围变更立即落盘（会话记录 + 主进程槽位）：移除只留在内存的话，切走再切回
   * 会被记录里残留的旧清单还原回来——用户眼里就是「删掉的资产又回来了」。
   * 失败静默：下一轮提问还会带着当时的清单落盘兜底。
   */
  persistTargets() {
    this.persistTargetsConv(this.convKey, this.scopeKey);
  },

  persistTargetsConv(convId, scopeKey) {
    if (!api.aiSessionTargets) return;
    const list = (store.aiTargets[scopeKey] || []).map((assetId) => {
      const hit = findAsset(assetId);
      const asset = hit && hit.asset;
      return { assetId, assetName: (asset && (asset.name || asset.host)) || '' };
    });
    const wasNew = !this.recordId;
    api.aiSessionTargets({ sessionId: this.sessionId, convId, targetAssets: list }).then((result) => {
      unwrap(result);
      if (this.workspace && wasNew) this.acceptWorkspaceRecord(convId);
    }).catch((e) => this.reportSessionWriteError(convId, e));
  },
};

export const targetScopeComputed = {
  /**
   * 目标范围的存储键——会话隔离的关键：
   * - 内嵌面板按宿主页签 tab.id（SSH 会话 id 重连后会换，tab 与页签同寿命）；
   * - 工作台始终用同一个会话 ID。
   * 工作台里 A 会话限定的资产不再影响 B 会话。
   */
  scopeKey() {
    if (!this.workspace) return this.tabId || this.sessionId;
    return this.convKey;
  },

  /** 本会话的多机作用范围：store.aiTargets 以 scopeKey 记录，值是目标资产 id（不含宿主）。 */
  targetIds() {
    return store.aiTargets[this.scopeKey] || [];
  },

  /** chips 渲染行：宿主打头，连接就绪时另核对执行通道。 */
  targetChips() {
    const hostId = this.tabId || this.sessionId;
    const host = store.tabs.find((tb) => tb.id === hostId);
    const chips = [];
    if (host && host.assetId) {
      chips.push({
        assetId: host.assetId, name: host.assetName || host.host || host.assetId,
        state: this.degradedAiSessions.includes(this.sessionId) ? 'error' : 'ready', cur: true,
      });
    }
    for (const assetId of this.targetIds) {
      if (host && assetId === host.assetId) continue;
      const hit = findAsset(assetId);
      const asset = hit && hit.asset;
      const s = store.aiSessions[assetId];
      chips.push({
        assetId,
        name: (asset && (asset.name || asset.host)) || assetId,
        state: s && !this.degradedAiSessions.includes(s.sessionId) ? s.state : 'error',
        cur: false,
      });
    }
    return chips;
  },

  /** 是否默认「全部资产」范围（工作台、未固化子集）：主进程据此在提示词里声明完整范围 */
  scopeAll() {
    return !!(this.workspace && !this.targetIds.length);
  },

  /** 随提问递给主进程的额外目标：就绪后台会话的 sessionId 列表。主会话由 sessionId 自己表达。 */
  targetsPayload() {
    return this.targetIds
      .map((assetId) => store.aiSessions[assetId])
      .filter((s) => s && s.state === 'ready' && s.sessionId)
      .map((s) => s.sessionId);
  },

  /** 资产维度随提问下发，供会话落盘：失败/未就绪的目标也要带上，恢复会话时才能连回来。 */
  targetsAssetPayload() {
    return this.targetIds.map((assetId) => {
      const hit = findAsset(assetId);
      const asset = hit && hit.asset;
      return { assetId, assetName: (asset && (asset.name || asset.host)) || '' };
    });
  },

  /** 工作台的资产范围条渲染行：常驻展示。未选具体资产时是默认的「全部资产」选项——
   *  状态点取全部后台通道的聚合态；用户点「+」选定资产后即限定为所选，全部资产项随之取消。 */
  scopeChips() {
    if (!this.workspace || this.targetIds.length) return this.targetChips;
    return [{ assetId: '__all__', name: this.$t('ai.menuAllAssets'), cur: true, noTag: true }];
  },
};
