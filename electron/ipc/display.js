module.exports = function registerDisplayIpc(ctx) {
  const {
    handle, store, vncSessions, rdpSessions, recordRecent,
  } = ctx;
  // ---- VNC terminal (noVNC via WebSocket proxy) ----
  handle('vnc:connect', async (sender, req) => {
    if (!req || req.methodId !== 'vnc') throw Object.assign(new Error('Invalid VNC method'), { code: 'VNC_METHOD' });
    const hit = store.findAsset(req.assetId);
    if (!hit) throw new Error('asset not found');
    const methods = hit.asset.methods || {};
    const method = Object.prototype.hasOwnProperty.call(methods, 'vnc') ? methods.vnc : null;
    if (!method) throw new Error('method not found');
    const host = String(hit.asset.host || '').trim();
    if (!host) throw Object.assign(new Error('asset host is required'), { code: 'HOST_MISSING' });
    const result = await vncSessions.connect({
      assetId: hit.asset.id,
      asset: { host },
      method: { id: req.methodId, port: method.port || 5900, advanced: method.advanced },
      advanced: method.advanced,
      ownerId: sender.id,
    });
    return result;
  }, true);
  handle('vnc:disconnect', (sender, sid) => vncSessions.disconnect(sid, sender.id), true);
  // noVNC 的 RFB connect 事件才算认证通过，主进程据此写「已连接」；代理的 ready 只代表通道建立
  handle('vnc:handshake', (sender, sid) => displayHandshake(sender, sid, 'vnc', vncSessions), true);

  // ---- RDP embedded sessions (IronRDP-WASM via RDCleanPath proxy) ----
  handle('rdp:connect', async (sender, req) => {
    if (!req || req.methodId !== 'rdp') throw Object.assign(new Error('Invalid RDP method'), { code: 'RDP_METHOD' });
    const hit = store.findAsset(req.assetId);
    if (!hit) throw new Error('asset not found');
    const methods = hit.asset.methods || {};
    const method = Object.prototype.hasOwnProperty.call(methods, 'rdp') ? methods.rdp : null;
    if (!method) throw new Error('method not found');
    const host = String(hit.asset.host || '').trim();
    if (!host) throw Object.assign(new Error('asset host is required'), { code: 'HOST_MISSING' });
    const result = await rdpSessions.connect({
      assetId: hit.asset.id,
      asset: { host },
      method: { id: req.methodId, port: method.port || 3389, advanced: method.advanced },
      advanced: method.advanced,
      ownerId: sender.id,
    });
    return result;
  }, true);
  handle('rdp:handshake', (sender, sid) => displayHandshake(sender, sid, 'rdp', rdpSessions), true);

  function displayHandshake(sender, sid, protocol, manager) {
    const session = manager.sessions.get(sid);
    if (!session || session.ownerId !== sender.id) return { ok: false };
    if (session.reported) return { ok: true };
    const result = manager.noteHandshake(sid, sender.id);
    const asset = result.ok && store.findAsset(session.assetId)?.asset;
    if (asset) recordRecent(asset, protocol, session.port);
    return result;
  }

  handle('rdp:disconnect', (sender, sid) => rdpSessions.disconnect(sid, sender.id), true);
};
