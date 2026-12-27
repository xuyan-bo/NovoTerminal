const { BrowserWindow, dialog } = require('electron');
const { createHostKeyVerifier } = require('@/electron/ssh/hostKeys');
const { authKindsFor } = require('@/electron/store/assetStore');

module.exports = function createWindowAuth({
  logger, store, sshPrompts, externalSshLog, sshTests, externalSsh, authRequests, send,
}) {
  function sshRequestContext(sender, log = logger) {
    return {
      ownerId: sender.id,
      verifyHostKey: createHostKeyVerifier({
        log,
        confirm: async ({ host, port, fingerprint, keyType, signal }) => {
          if (sender.isDestroyed() || signal?.aborted) return false;
          const parent = BrowserWindow.fromWebContents(sender);
          if (!parent || parent.isDestroyed()) return false;
          const en = store.getSettings().lang === 'en';
          const response = await dialog.showMessageBox(parent, {
            type: 'warning', title: en ? 'SSH host identity' : 'SSH 主机身份确认',
            message: en ? 'Trust this new SSH host key?' : '是否信任此 SSH 主机的新密钥？',
            detail: `${host}:${port}\n${keyType}\nSHA256:${fingerprint}\n\n` + (en ? 'Verify this fingerprint with the server administrator before accepting.' : '请先与服务器管理员核对指纹，再接受并保存。'),
            buttons: en ? ['Cancel', 'Accept and save'] : ['取消', '接受并保存'],
            defaultId: 0, cancelId: 0, noLink: true, signal,
          });
          return !sender.isDestroyed() && !signal?.aborted && response.response === 1;
        },
      }),
      promptKeyboard: (details) => sshPrompts.request(sender, {
        ...details, origin: log === externalSshLog ? 'external-ssh' : undefined,
      }),
      onConnection: (connection) => {
        if (!sshTests.has(sender.id)) sshTests.set(sender.id, new Set());
        sshTests.get(sender.id).add(connection);
        connection.once('closed', () => {
          const tests = sshTests.get(sender.id);
          if (tests) {
            tests.delete(connection);
            if (!tests.size) sshTests.delete(sender.id);
          }
        });
      },
    };
  }

  /** 认证被拒后最多再问几次凭证（每次都是真实发往服务器的认证请求，防撞账号锁定策略） */
  const SSH_AUTH_RETRY = 3;

  function authHint(kind, en) {
    if (kind === 'rejected') {
      return en ? 'Authentication was rejected. Enter the credential again.' : '认证未通过，请重新输入凭证。';
    }
    return en ? 'No credential is configured for this access method.' : '该访问方式未配置凭证，请输入登录信息。';
  }

  /** 把弹窗的一次回答换成连接用的凭证；被引用凭证的秘密只在这里从库里取 */
  function authFromAnswer(answer) {
    if (answer.mode === 'credential') {
      const credential = store.requireCredential(answer.credentialId);
      const key = credential.kind === 'key';
      return {
        username: credential.user || '',
        password: key ? '' : credential.pass || '',
        privateKey: key ? credential.privateKey || '' : '',
        passphrase: key ? credential.passphrase || '' : '',
        kind: key ? 'key' : 'password',
        source: 'credential',
        needsPrompt: key ? !credential.privateKey : !credential.pass,
      };
    }
    return {
      username: answer.user,
      password: answer.pass,
      privateKey: '',
      passphrase: '',
      kind: 'password',
      source: 'custom',
      needsPrompt: !answer.pass.trim(),
    };
  }

  /**
   * 连接前的最后一道凭证解析：主凭证与方式配置都拿不到口令时，向发起连接的那个窗口要一次
   * （选已有凭证或手填，与资产表单同一套口径）。只有勾了「记住」才写回该访问方式的凭证设置，
   * 其余情况答案只用于本次连接。取消、超时或窗口销毁都回 null，由调用方中止连接。
   */
  async function resolveAuthForWindow(sender, asset, methodId, port, reask, signal) {
    if (asset.temporary) {
      const en = store.getSettings().lang === 'en';
      return externalSsh.resolveAuth(asset.id, { sender, authRequests, sshPrompts, en, signal, reask, hint: authHint('missing', en) });
    }
    const library = store.library;
    const en = store.getSettings().lang === 'en';
    const title = `${String(methodId || '').toUpperCase()} · ${asset.name || asset.host || ''}`;
    const askAgain = async (hintKind) => {
      const answer = await authRequests.request(sender, {
        title,
        hint: authHint(hintKind, en),
        kinds: authKindsFor(methodId),
        signal,
      });
      if (!answer || signal?.aborted) return null;
      if (answer.remember) {
        await store.rememberMethodAuth(asset.id, methodId, answer, { asset, library, signal });
        send('store:changed', { reason: 'asset' });
      }
      const picked = authFromAnswer(answer);
      // 类型也要在主进程兜一层：渲染端的下拉过滤不是保证，选了私钥凭证去连只吃口令的方式
      // 等于拿空口令握手，宁可当场报「需要口令」
      if (!authKindsFor(methodId).includes(picked.kind)) picked.needsPrompt = true;
      return picked;
    };
    const auth = store.resolveAssetAuth(asset, methodId);
    if (!reask && !auth.needsPrompt) return { auth, askAgain };
    const asked = await askAgain(reask ? 'rejected' : 'missing');
    // 取消、超时与窗口销毁都是 null，不能跟「填了但口令为空」混成同一句报错
    if (!asked) {
      throw Object.assign(new Error(en ? 'Credential entry canceled' : '已取消输入凭证'), { code: 'AUTH_CANCELED' });
    }
    if (asked.needsPrompt) {
      throw Object.assign(new Error(en ? 'Password is required' : '需要口令'), { code: 'AUTH_REQUIRED' });
    }
    return { auth: asked, askAgain };
  }

  return { sshRequestContext, authHint, authFromAnswer, resolveAuthForWindow, SSH_AUTH_RETRY };
};
