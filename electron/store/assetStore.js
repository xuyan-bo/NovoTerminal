const fs = require('fs');
const path = require('path');
const { safeStorage } = require('electron');
const {
  newId, credentialSummary, normalizeCredential, authKindsFor, normalizeMainAuth,
  normalizeMethodAuth, normalizeAssetMethods, ASSET_ICONS, CREDENTIAL_USER_MAX,
  CREDENTIAL_SECRET_MAX, CREDENTIAL_PASSPHRASE_MAX,
} = require('@/electron/store/records');
const { credentialIds, credentialRefCount } = require('@/electron/store/credentialRefs');
const { normalizeTree, placeFolder, isDescendantOf } = require('@/electron/store/groupTree');
const { defaultData, mergeParsed } = require('@/electron/store/persistence/library');
const { resolveActiveFile, writePointer } = require('@/electron/store/persistence/location');
const { parseGroups, parseCredentials } = require('@/electron/store/persistence/imports');
const { sameDataDirectory, validateDataMove } = require('@/electron/store/dataMigration');

const CIPHER_PREFIX = 'novoterminal1:';

const RECENT_LIMIT = 50;

/** 最近连接缺端口时的回落值；只登记主进程真正支持的协议 */
const RECENT_DEFAULT_PORTS = new Map([
  ['ssh', 22],
  ['telnet', 23],
  ['sftp', 22],
  ['vnc', 5900],
  ['rdp', 3389],
]);

class AssetStore {
  constructor(log) {
    this.log = log || null;
    this.file = resolveActiveFile();
    this.backupFile = this.file + '.bak';
    this.library = { dataDir: this.dataDir() };
    this.data = defaultData();
    this.archiveBeforeOverwrite = false;
    this.recoveredFromBackup = false;
    this.writeTail = Promise.resolve();
    // 整个修改（包括失败回滚）与切库按请求顺序执行。内部的 load/replaceData/persist 由当前操作调用。
    for (const method of [
      'init', 'setCustomPath', 'flushPersist', 'createGroup', 'updateGroup', 'reorderGroups', 'reorderAsset',
      'deleteGroup', 'createAsset', 'updateAsset', 'deleteAsset', 'rememberMethodAuth', 'createCredential',
      'updateCredential', 'deleteCredential', 'reorderCredential', 'pushRecent', 'removeRecent', 'updateSettings',
      'importGroups', 'importCredentials',
    ]) {
      const run = this[method].bind(this);
      this[method] = (...args) => this.runWrite(() => run(...args));
    }
  }

  runWrite(run) {
    const operation = this.writeTail.then(run);
    this.writeTail = operation.catch(() => {});
    return operation;
  }

  async init() {
    await this.load();
  }

  async setCustomPath(dir) {
    if (!dir) return this.file;
    const target = path.join(dir, 'novoterminal.json');
    if (target === this.file || sameDataDirectory(this.dataDir(), dir)) return this.file;
    const existing = fs.existsSync(target) || fs.existsSync(target + '.bak');
    if (!existing && !validateDataMove(this.dataDir(), dir)) return this.file;
    await this.persistPending();
    const { file, backupFile, recoveredFromBackup, archiveBeforeOverwrite, data } = this;
    let created = false;
    try {
      this.file = target;
      this.backupFile = target + '.bak';
      if (existing) {
        await this.load({ strict: true });
      } else {
        this.recoveredFromBackup = false;
        this.archiveBeforeOverwrite = false;
        await this.replaceData({ ...data, settings: { ...data.settings, dataPath: dir } });
        created = true;
      }
      writePointer(this.file);
    } catch (error) {
      Object.assign(this, { file, backupFile, recoveredFromBackup, archiveBeforeOverwrite, data });
      if (created) {
        try { fs.unlinkSync(target); }
        catch (cleanup) { this.logEvent('warn', 'unused store copy could not be removed', { code: cleanup.code }); }
      }
      throw error;
    }
    if (existing) this.library = { dataDir: this.dataDir() };
    else this.library.dataDir = this.dataDir();
    return this.file;
  }

  /** 主动读回当前库（解密 + 解析），用于搬迁后确认新位置可用再清理旧副本 */
  async verifyActiveFile() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const plain = raw.startsWith(CIPHER_PREFIX)
        ? (await safeStorage.decryptStringAsync(Buffer.from(raw.slice(CIPHER_PREFIX.length), 'base64'))).result
        : raw;
      return !!JSON.parse(plain);
    } catch (_) {
      return false;
    }
  }

  /** 数据已经写到新位置后，删掉原目录里遗留的库文件；只碰主库与它的备份 */
  discardMovedFiles(fromDir) {
    const removed = [];
    const remaining = [];
    for (const name of ['novoterminal.json', 'novoterminal.json.bak']) {
      const p = path.join(fromDir, name);
      if (path.resolve(p) === path.resolve(this.file) || path.resolve(p) === path.resolve(this.backupFile)) continue;
      try {
        fs.rmSync(p);
        removed.push(name);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        remaining.push(name);
        this.logEvent('warn', 'old library file could not be removed', { file: p, code: error.code });
      }
    }
    return { removed, remaining };
  }

  async load({ strict = false } = {}) {
    let migrated = false;
    this.recoveredFromBackup = false;
    this.archiveBeforeOverwrite = false;
    let reEncrypt = false;
    try {
      if (!strict && !fs.existsSync(this.file) && !fs.existsSync(this.backupFile)) {
        this.data = defaultData();
        // 首次建库时若加密不可用会抛错：不能因落盘失败拦死启动，日志记录后以内存默认值继续
        try {
          await this.persist();
        } catch (e) {
          console.error('[store] initial persist failed', e);
        }
        return;
      }
      const raw = fs.readFileSync(this.file, 'utf8');
      let parsed;
      if (raw.startsWith(CIPHER_PREFIX)) {
        const buf = Buffer.from(raw.slice(CIPHER_PREFIX.length), 'base64');
        const decrypted = await safeStorage.decryptStringAsync(buf);
        reEncrypt = !!decrypted.shouldReEncrypt;
        parsed = JSON.parse(decrypted.result);
      } else {
        parsed = JSON.parse(raw);
      }
      ({ data: this.data, migrated } = mergeParsed(parsed));
      normalizeTree(this.data);
      this.data.settings.dataPath = path.dirname(this.file);
    } catch (e) {
      console.error('[store] load failed', e);
      let recovered = false;
      try {
        if (fs.existsSync(this.backupFile)) {
          // 备份是上一份主库的副本，与主库同为密文，必须按 CIPHER_PREFIX 解密后再解析
          const braw = fs.readFileSync(this.backupFile, 'utf8');
          let bplain = braw;
          if (braw.startsWith(CIPHER_PREFIX)) {
            const decrypted = await safeStorage.decryptStringAsync(Buffer.from(braw.slice(CIPHER_PREFIX.length), 'base64'));
            reEncrypt = reEncrypt || !!decrypted.shouldReEncrypt;
            bplain = decrypted.result;
          }
          ({ data: this.data, migrated } = mergeParsed(JSON.parse(bplain)));
          recovered = true;
          this.recoveredFromBackup = true;
        }
      } catch (_) {}
      if (!recovered) {
        if (strict) {
          this.logEvent('warn', 'data library switch rejected: unreadable', { file: this.file, code: e.code });
          throw Object.assign(new Error('The selected library and its backup could not be read', { cause: e }), { code: 'STORE_UNREADABLE' });
        }
        this.data = defaultData();
        // 主库与备份都读不出来：磁盘上那份可能是唯一还有救的密文，落盘前先留档再覆盖
        this.archiveBeforeOverwrite = true;
        this.logEvent('error', 'asset store unreadable, started from defaults', {
          file: this.file,
          message: e.message,
          code: e.code,
        });
      }
      normalizeTree(this.data);
    }
    // 密钥轮换或更安全密钥可用时，返回的明文需要按当前密钥重新落盘一次
    if (reEncrypt) {
      try {
        await this.persist();
      } catch (e) {
        this.logEvent('warn', 're-encrypt after key rotation failed', { message: e.message, code: e.code });
      }
    }
    // 老库配色迁移若只改内存，用户在保存设置前改掉资产配色就会丢掉结果，检测到就立即落盘。
    // 落盘失败不能把已经读出来的数据打回默认值，因此单独兜底，不进入外层 try 的恢复分支。
    if (migrated) {
      try {
        await this.persist();
      } catch (e) {
        this.logEvent('warn', 'terminal theme migration not persisted', { message: e.message });
      }
    }
  }

  /**
   * 加密落盘：库文件只允许以 safeStorage 密文写入，加密不可用或被拒时抛错，
   * 绝不退回明文，也不覆盖已存在的库（失败时保持磁盘现状）。
   */
  async encrypt(json) {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) {
      throw Object.assign(new Error('safeStorage encryption unavailable'), {
        code: 'STORE_ENCRYPT_UNAVAILABLE',
      });
    }
    try {
      return await safeStorage.encryptStringAsync(json);
    } catch (e) {
      throw Object.assign(new Error('safeStorage encryption failed: ' + (e && e.message ? e.message : e)), {
        code: 'STORE_ENCRYPT_UNAVAILABLE',
      });
    }
  }

  async persist(data = this.data) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const json = JSON.stringify(data);
    // 先加密再落盘：加密失败时这一步就抛，下面不会碰任何文件
    const enc = await this.encrypt(json);
    if (this.archiveBeforeOverwrite) this.archiveUnreadableFiles();
    const tmp = this.file + '.tmp';
    try {
      await fs.promises.writeFile(tmp, CIPHER_PREFIX + enc.toString('base64'), 'utf8');
      // 两阶段写：主库要么是上一版完整密文、要么是这一版，不会留半截；备份因此永远是好的
      if (!this.archiveBeforeOverwrite && !this.recoveredFromBackup && fs.existsSync(this.file)) {
        await fs.promises.copyFile(this.file, this.backupFile + '.tmp');
        await fs.promises.rename(this.backupFile + '.tmp', this.backupFile);
      }
      await fs.promises.rename(tmp, this.file);
      this.recoveredFromBackup = false;
      this.archiveBeforeOverwrite = false;
    } catch (e) {
      try {
        fs.rmSync(tmp, { force: true });
        fs.rmSync(this.backupFile + '.tmp', { force: true });
      } catch (_) {}
      throw e;
    }
  }

  /** 把读不出来的库文件留档（含备份），覆盖写之前保住磁盘上原有的密文 */
  archiveUnreadableFiles() {
    let archive;
    try {
      archive = fs.mkdtempSync(path.join(this.dataDir(), 'unreadable-'));
      for (const p of [this.file, this.backupFile]) {
        if (fs.lstatSync(p, { throwIfNoEntry: false })) {
          fs.copyFileSync(p, path.join(archive, path.basename(p)), fs.constants.COPYFILE_EXCL);
        }
      }
    } catch (error) {
      this.logEvent('error', 'asset store archive failed', { directory: archive, code: error.code });
      throw Object.assign(new Error('Could not archive the unreadable library', { cause: error }), { code: 'STORE_ARCHIVE_FAILED' });
    }
    this.logEvent('info', 'asset store archived before overwrite', { directory: archive });
  }

  snapshot() {
    this.data.settings.dataPath = path.dirname(this.file);
    const data = JSON.parse(JSON.stringify(this.data));
    data.credentials = (data.credentials || []).map(credentialSummary);
    return data;
  }

  /** 展开状态与最近连接合批落盘，持续接收更新时也定期写入。 */
  persistSoon() {
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this.flushPersist().catch((e) => {
        this.logEvent('warn', 'deferred store write failed', { message: e.message, code: e.code });
      });
    }, 300);
  }

  flushPersist() {
    return this.persistPending();
  }

  async persistPending() {
    if (!this._persistTimer) return;
    clearTimeout(this._persistTimer);
    this._persistTimer = null;
    await this.persist();
  }

  /** 高级设置里的数据存储目录：附件类数据（AI 会话记录）都以此为根。 */
  dataDir() {
    return path.dirname(this.file);
  }

  getGroups() {
    return JSON.parse(JSON.stringify(this.data.groups));
  }

  L(zh, en) {
    return this.data.settings && this.data.settings.lang === 'en' ? en : zh;
  }

  findGroup(gid) {
    return gid ? this.data.groups.find((g) => g.id === gid) : null;
  }

  childFolders(pid) {
    const parent = pid || '';
    return this.data.groups.filter((g) => (g.pid || '') === parent);
  }

  findAsset(aid) {
    for (const g of this.data.groups) {
      const n = g.nodes.find((x) => x.id === aid);
      if (n) return { group: g, asset: n };
    }
    return null;
  }

  requireUniqueAsset(aid) {
    let hit;
    for (const group of this.data.groups) {
      for (const asset of group.nodes) {
        if (asset.id !== aid) continue;
        if (hit) {
          this.logEvent('warn', 'asset change rejected: duplicate ID', { assetId: aid });
          throw Object.assign(new Error(this.L('资产标识重复，无法确定要修改的资产', 'Duplicate asset ID. Cannot identify the asset to change.')), {
            code: 'DUPLICATE_ASSET_ID',
          });
        }
        hit = { group, asset };
      }
    }
    if (!hit) throw new Error(this.L('资产不存在', 'Asset not found'));
    return hit;
  }

  requireGroup(gid) {
    const g = this.findGroup(gid);
    if (!g) throw new Error(this.L('分组不存在', 'Group not found'));
    return g;
  }

  /** 同级分组不能重名：忽略首尾空白与大小写，excludeId 用于编辑或移动时排除自身。 */
  assertUniqueGroupName(groups, name, pid, excludeId = null) {
    const target = String(name || '').trim().toLowerCase();
    if (!target) return;
    const parent = pid || '';
    const dup = (groups || []).some(
      (g) =>
        g.id !== excludeId &&
        (g.pid || '') === parent &&
        String(g.name || '').trim().toLowerCase() === target
    );
    if (dup) {
      throw Object.assign(
        new Error(this.L('同级分组下已存在同名分组', 'A sibling group with this name already exists')),
        { code: 'GROUP_NAME_DUPLICATE' }
      );
    }
  }

  logEvent(level, message, meta) {
    if (this.log) this.log[level]('assets', message, meta);
  }

  async createGroup(payload) {
    const input = payload || {};
    const pid = input.pid || '';
    if (pid) this.requireGroup(pid);
    const name = (input.name || '').trim() || this.L('未命名分组', 'Unnamed group');
    this.assertUniqueGroupName(this.data.groups, name, pid);
    const g = {
      id: newId('g'),
      pid,
      name,
      color: input.color || '#409EFF',
      open: true,
      nodes: [],
    };
    const groups = [...this.data.groups];
    placeFolder(groups, g);
    await this.replaceData({ ...this.data, groups });
    this.logEvent('info', 'group created', { gid: g.id, pid, name: g.name });
    return this.snapshot();
  }

  async updateGroup(gid, payload) {
    const current = this.requireGroup(gid);
    const input = payload || {};
    if (typeof input.open === 'boolean' && Object.keys(input).length === 1) {
      current.open = input.open;
      this.persistSoon();
      return this.snapshot();
    }
    const g = { ...current };
    const groups = this.data.groups.map((group) => group === current ? g : group);
    if ('pid' in input) {
      const pid = input.pid || '';
      if (pid === g.id) throw new Error(this.L('分组不能挂到自己下面', 'A group cannot contain itself'));
      if (pid) {
        this.requireGroup(pid);
        if (isDescendantOf(this.data.groups, pid, g.id)) {
          throw new Error(this.L('不能把分组移动到它自己的子分组里', 'Cannot move a group into its own descendant'));
        }
      }
      if (pid !== (g.pid || '')) {
        g.pid = pid;
        placeFolder(groups, g);
      }
    }
    if (input.name) g.name = input.name;
    if (input.color) g.color = input.color;
    if (typeof input.open === 'boolean') g.open = input.open;
    // 已有数据可能存着历史同名兄弟：只改颜色等字段不拦，避免老数据连编辑都做不了
    if (g.name !== current.name || (g.pid || '') !== (current.pid || '')) {
      this.assertUniqueGroupName(groups, g.name, g.pid || '', g.id);
    }
    await this.replaceData({ ...this.data, groups });
    if (g.pid !== current.pid) this.logEvent('info', 'group moved', { gid: g.id, pid: g.pid, name: g.name });
    return this.snapshot();
  }

  /**
   * 拖动分组：改从属并排序。
   * @param {object} p { fromId, toGid, beforeId? } — beforeId 为同级的参考分组，null 表示排到末尾
   */
  async reorderGroups(p) {
    const input = p || {};
    const current = this.requireGroup(input.fromId);
    const g = { ...current };
    const groups = this.data.groups.map((group) => group === current ? g : group);
    const toGid = input.toGid || '';
    if (toGid) {
      this.requireGroup(toGid);
      if (toGid === g.id || isDescendantOf(this.data.groups, toGid, g.id)) {
        throw new Error(this.L('不能把分组移动到它自己的子分组里', 'Cannot move a group into its own descendant'));
      }
    }
    // 参考点是自己就没有排序意义，按「排到末尾」处理，否则摘掉自己后 indexOf 会指到数组末尾
    const beforeId = input.beforeId && input.beforeId !== input.fromId ? input.beforeId : null;
    const before = beforeId ? this.requireGroup(beforeId) : null;
    if (before && (before.pid || '') !== toGid) {
      throw new Error(this.L('参考分组不在同一层级', 'The reference group is not a sibling'));
    }
    // 同一父级内只是排序，不产生新的同级关系；跨父级搬移才需要查重
    if (toGid !== (current.pid || '')) this.assertUniqueGroupName(groups, g.name, toGid, g.id);
    g.pid = toGid;
    if (before) {
      groups.splice(groups.indexOf(g), 1);
      groups.splice(groups.indexOf(before), 0, g);
    } else {
      placeFolder(groups, g);
    }
    const parentIndex = groups.findIndex((group) => group.id === toGid);
    if (parentIndex >= 0) groups[parentIndex] = { ...groups[parentIndex], open: true };
    await this.replaceData({ ...this.data, groups });
    this.logEvent('info', 'group moved', { gid: g.id, toGid, beforeId });
    return this.snapshot();
  }

  /**
   * Drag-sort assets, optionally across groups.
   * @param {object} p { assetId, toGid, beforeAssetId? }
   *   beforeAssetId null/absent → append to end of target group
   */
  async reorderAsset(p) {
    const assetId = p && p.assetId;
    const hit = this.requireUniqueAsset(assetId);
    const source = hit.group;
    const target = p.toGid ? this.requireGroup(p.toGid) : source;
    const fromG = { ...source, nodes: source.nodes.filter((n) => n.id !== assetId) };
    const toG = target === source ? fromG : { ...target, nodes: [...target.nodes] };
    let insertAt = toG.nodes.length;
    if (p.beforeAssetId) {
      const bi = toG.nodes.findIndex((n) => n.id === p.beforeAssetId);
      if (bi >= 0) insertAt = bi;
    }
    toG.nodes.splice(insertAt, 0, hit.asset);
    toG.open = true;
    const groups = this.data.groups.map((g) => g === source ? fromG : g === target ? toG : g);
    await this.replaceData({ ...this.data, groups });
    this.logEvent('info', 'asset moved', {
      assetId,
      fromGid: fromG.id,
      toGid: toG.id,
      beforeAssetId: p.beforeAssetId || null,
    });
    return this.snapshot();
  }

  async deleteGroup(gid) {
    const g = this.requireGroup(gid);
    const kids = this.childFolders(gid);
    if (kids.length) {
      throw new Error(
        this.L(
          `分组「${g.name}」下还有 ${kids.length} 个子分组，请先移出或删除它们`,
          `Group “${g.name}” still has ${kids.length} subgroup(s); move or delete them first`
        )
      );
    }
    if (g.nodes.length) {
      throw new Error(
        this.L(
          `分组「${g.name}」下还有 ${g.nodes.length} 个资产，请先移出或删除它们`,
          `Group “${g.name}” still has ${g.nodes.length} asset(s); move or delete them first`
        )
      );
    }
    await this.replaceData({ ...this.data, groups: this.data.groups.filter((x) => x.id !== gid) });
    this.logEvent('info', 'group deleted', { gid, name: g.name });
    return this.snapshot();
  }

  assertAssetAuth(payload) {
    if (payload.auth?.mode === 'inline') this.assertCredentialSecrets(payload.auth);
    for (const method of Object.values(payload.methods || {})) {
      const auth = method?.auth;
      if (auth?.use === 'custom' && auth.mode !== 'credential') this.assertCredentialSecrets(auth);
    }
  }

  async createAsset(gid, payload) {
    if (!this.data.groups.length) {
      throw new Error(this.L('还没有分组，请先新建一个分组', 'No group yet; create a group first'));
    }
    const g = this.requireGroup(gid);
    this.assertAssetAuth(payload);
    const asset = {
      id: newId('a'),
      name: payload.name || this.L('未命名资产', 'Unnamed asset'),
      icon: ASSET_ICONS.includes(payload.icon) ? payload.icon : 'generic',
      host: payload.host || '',
      auth: normalizeMainAuth(payload.auth),
      tags: payload.tags || '',
      note: payload.note || '',
      ping: payload.ping || '—',
      pclass: payload.pclass || 'ok',
      aiAccess: payload.aiAccess === 'allow' ? 'allow' : 'deny',
      methods: normalizeAssetMethods(payload.methods),
    };
    for (const cid of new Set(credentialIds(asset))) this.requireCredential(cid);
    const groups = this.data.groups.map((group) => group === g ? { ...g, nodes: [...g.nodes, asset] } : group);
    await this.replaceData({ ...this.data, groups });
    this.logEvent('info', 'asset created', { assetId: asset.id, gid: g.id, name: asset.name, host: asset.host });
    return { snapshot: this.snapshot(), asset };
  }

  async updateAsset(aid, payload) {
    const hit = this.requireUniqueAsset(aid);
    const { group } = hit;
    const target = payload.gid && payload.gid !== group.id ? this.requireGroup(payload.gid) : group;
    this.assertAssetAuth(payload);
    const asset = { ...hit.asset };
    Object.assign(asset, {
      name: payload.name != null ? payload.name : asset.name,
      icon:
        payload.icon != null
          ? ASSET_ICONS.includes(payload.icon)
            ? payload.icon
            : 'generic'
          : asset.icon,
      host: payload.host != null ? payload.host : asset.host,
      tags: payload.tags != null ? payload.tags : asset.tags,
      note: payload.note != null ? payload.note : asset.note,
      methods: payload.methods != null ? normalizeAssetMethods(payload.methods) : asset.methods,
      aiAccess: payload.aiAccess != null ? (payload.aiAccess === 'allow' ? 'allow' : 'deny') : asset.aiAccess,
    });
    if (payload.auth != null) asset.auth = normalizeMainAuth(payload.auth);
    for (const cid of new Set(credentialIds(asset))) this.requireCredential(cid);
    const moved = group !== target;
    const groups = this.data.groups.map((g) => {
      if (g === group) {
        const nodes = moved ? g.nodes.filter((n) => n.id !== aid) : g.nodes.map((n) => n.id === aid ? asset : n);
        return { ...g, nodes };
      }
      if (g === target) return { ...g, nodes: [...g.nodes, asset], open: true };
      return g;
    });
    await this.replaceData({ ...this.data, groups });
    if (moved) this.logEvent('info', 'asset moved', { assetId: aid, fromGid: group.id, toGid: target.id });
    this.logEvent('info', 'asset updated', {
      assetId: aid,
      gid: target.id,
      name: asset.name,
      host: asset.host,
    });
    return this.snapshot();
  }

  async deleteAsset(aid) {
    const hit = this.requireUniqueAsset(aid);
    const groups = this.data.groups.map((group) => group === hit.group
      ? { ...group, nodes: group.nodes.filter((n) => n.id !== aid) }
      : group);
    const recent = (this.data.recent || []).filter((r) => r.id !== aid);
    await this.replaceData({ ...this.data, groups, recent });
    this.logEvent('info', 'asset deleted', { assetId: aid, gid: hit.group.id, name: hit.asset.name });
    return this.snapshot();
  }

  findCredential(cid) {
    return cid ? this.data.credentials.find((c) => c.id === cid) || null : null;
  }

  requireCredential(cid) {
    const c = this.findCredential(cid);
    if (!c) {
      throw new Error(this.L('凭证不存在或已被删除', 'Credential not found'));
    }
    return c;
  }

  /**
   * 连接用凭证的唯一收敛点：主凭证设了就用主凭证，方式自己选了自定义才覆盖它。
   * 引用凭证的秘密只在这里取，不因为它进快照；口令为空时 needsPrompt 为真，由连接入口询问。
   */
  resolveAssetAuth(asset, methodId) {
    const method = asset && asset.methods ? asset.methods[methodId] : null;
    const custom = method && method.auth && method.auth.use === 'custom' ? method.auth : null;
    const main = normalizeMainAuth(asset && asset.auth);
    const cfg = custom || main;
    const resolved = {
      username: '',
      password: '',
      privateKey: '',
      passphrase: '',
      source: custom ? 'custom' : 'main',
    };
    if (cfg.mode === 'inline') {
      resolved.username = String(cfg.user || '');
      resolved.password = String(cfg.pass || '');
    } else if (cfg.mode === 'credential') {
      const credential = this.requireCredential(cfg.credentialId);
      resolved.username = credential.user || '';
      if (credential.kind === 'key') {
        resolved.privateKey = credential.privateKey || '';
        resolved.passphrase = credential.passphrase || '';
      } else {
        resolved.password = credential.pass || '';
      }
      resolved.source = 'credential';
    } else {
      resolved.source = 'none';
    }
    resolved.kind = resolved.privateKey ? 'key' : 'password';
    // 本方式消费不了这个类型（例如私钥主凭证接到只吃口令的 RDP/VNC）等同没配凭证：
    // 交给连接入口询问，不能带着空口令去握手（撞服务器失败黑名单，也看不出是没配凭证）。
    resolved.needsPrompt =
      !authKindsFor(methodId).includes(resolved.kind) ||
      (resolved.kind === 'password' && !resolved.password);
    return resolved;
  }

  /**
   * 连接时勾了「记住凭证」：把这次的答案写进该访问方式的凭证设置，之后这条方式不再询问。
   * 只写方式级，不动资产级主凭证；日志只记模式，不记账号与口令。
   */
  async rememberMethodAuth(aid, methodId, answer, { asset, library, signal } = {}) {
    const hit = this.findAsset(aid);
    const methods = { ...hit?.asset.methods };
    const implicitSftp = methodId === 'sftp' && asset && !asset.methods?.sftp && methods.ssh;
    if (!hit || signal?.aborted || (library && library !== this.library)
      || (asset && asset.host !== hit.asset.host) || (!Object.hasOwn(methods, methodId) && !implicitSftp)) {
      throw Object.assign(new Error(this.L('连接已取消', 'Connection canceled')), { code: 'AUTH_CANCELED' });
    }
    const row = { ...methods[methodId] };
    if (answer.mode !== 'credential') this.assertCredentialSecrets(answer);
    const auth = normalizeMethodAuth(
      answer.mode === 'credential'
        ? { use: 'custom', mode: 'credential', credentialId: answer.credentialId }
        : { use: 'custom', mode: 'inline', user: answer.user, pass: answer.pass }
    );
    if (!auth) throw new Error(this.L('凭证信息不完整，无法记住', 'Credential is incomplete; nothing was saved'));
    if (auth.mode === 'credential') this.requireCredential(auth.credentialId);
    row.auth = auth;
    methods[methodId] = row;
    const groups = this.data.groups.map((g) => g === hit.group
      ? { ...g, nodes: g.nodes.map((asset) => asset === hit.asset ? { ...asset, methods } : asset) }
      : g);
    await this.replaceData({ ...this.data, groups });
    this.logEvent('info', 'method credential remembered', {
      assetId: aid,
      methodId,
      mode: auth.mode,
    });
    return this.snapshot();
  }

  async createCredential(payload) {
    const credential = normalizeCredential(this.assertCredentialSecrets(payload), null);
    credential.name = credential.name || this.L('未命名凭证', 'Unnamed credential');
    await this.replaceData({ ...this.data, credentials: [...this.data.credentials, credential] });
    this.logEvent('info', 'credential created', {
      credentialId: credential.id,
      name: credential.name,
      kind: credential.kind,
    });
    return this.snapshot();
  }

  /** 换类型即换字段：normalizeCredential 只保留当前 kind 用到的秘密，另一类的旧值自然消失。 */
  async updateCredential(cid, payload) {
    const current = this.requireCredential(cid);
    const index = this.data.credentials.indexOf(current);
    const credential = normalizeCredential(this.assertCredentialSecrets(payload), current);
    credential.name = credential.name || this.L('未命名凭证', 'Unnamed credential');
    const credentials = [...this.data.credentials];
    credentials[index] = credential;
    await this.replaceData({ ...this.data, credentials });
    this.logEvent('info', 'credential updated', {
      credentialId: cid,
      name: credential.name,
      kind: credential.kind,
    });
    return this.snapshot();
  }

  /**
   * 秘密字段超长一律报错，不像名称那样静默截断：粘贴进来的私钥被剪掉只能等到连接时
   * 报「无法解析私钥」，用户在界面上完全看不出内容已经被改过。落库读取仍走归一化回落。
   */
  assertCredentialSecrets(payload) {
    const src = payload && typeof payload === 'object' ? payload : {};
    const labels = {
      user: [this.L('用户名', 'The username'), CREDENTIAL_USER_MAX],
      pass: [this.L('口令', 'The password'), CREDENTIAL_SECRET_MAX],
      privateKey: [this.L('私钥内容', 'The private key'), CREDENTIAL_SECRET_MAX],
      passphrase: [this.L('私钥口令', 'The private key passphrase'), CREDENTIAL_PASSPHRASE_MAX],
    };
    for (const field of Object.keys(labels)) {
      const value = src[field];
      const [label, max] = labels[field];
      if (typeof value === 'string' && value.length > max) {
        throw Object.assign(
          new Error(this.L(`${label}过长，最多 ${max} 个字符`, `${label} is too long — ${max} characters at most`)),
          { code: 'CREDENTIAL_TOO_LONG', field, limit: max }
        );
      }
    }
    return src;
  }

  async deleteCredential(cid) {
    const current = this.requireCredential(cid);
    // 引用不检查就会留下打不开的资产：连接时才炸在「凭证不存在或已被删除」，界面上毫无预兆
    const refs = credentialRefCount(this.data.groups, cid);
    if (refs) {
      throw Object.assign(
        new Error(this.L(
          `还有 ${refs} 个资产在引用这条凭证，请先在资产里改选其它凭证或改为手填`,
          `${refs} asset(s) still reference this credential; point them at another one or use inline credentials first`
        )),
        { code: 'CREDENTIAL_IN_USE', refs }
      );
    }
    await this.replaceData({ ...this.data, credentials: this.data.credentials.filter((c) => c !== current) });
    this.logEvent('info', 'credential deleted', { credentialId: cid, name: current.name });
    return this.snapshot();
  }

  /** 凭证列表是扁平数组，排序只按参考点插入；beforeId 为空表示移到末尾。 */
  async reorderCredential(p) {
    const fromId = p && p.fromId;
    const moved = this.requireCredential(fromId);
    const beforeId = p && p.beforeId || null;
    if (beforeId === fromId) return this.snapshot();
    const before = beforeId ? this.requireCredential(beforeId) : null;
    const credentials = this.data.credentials.filter((credential) => credential !== moved);
    credentials.splice(
      before ? credentials.indexOf(before) : credentials.length,
      0,
      moved
    );
    await this.replaceData({ ...this.data, credentials });
    this.logEvent('info', 'credential moved', { credentialId: fromId, beforeId });
    return this.snapshot();
  }

  /** 最近连接固定保留 50 条，不再开放设置 */
  recentCap() {
    return RECENT_LIMIT;
  }

  async pushRecent(asset, method) {
    if (!asset?.id || !this.findAsset(asset.id)) return null;
    const mid = method && (method.id || method.protocol);
    if (!RECENT_DEFAULT_PORTS.has(mid)) return null;
    // 未登记的访问方式不写最近连接：过去一律回落 3389，等于把未知协议当成 RDP
    const port = (method && method.port) || RECENT_DEFAULT_PORTS.get(mid);
    if (!port) return null;
    const item = {
      id: asset.id,
      name: asset.name,
      icon: asset.icon,
      host: asset.host,
      method: mid,
      port,
      time: Date.now(),
    };
    // One entry per asset+method so SSH/RDP on the same host can both appear
    const recent = (this.data.recent || []).filter((r) => !(r.id === asset.id && r.method === item.method));
    this.data = { ...this.data, recent: [item, ...recent].slice(0, this.recentCap()) };
    this.persistSoon();
    return this.data.recent;
  }

  async removeRecent(id, method) {
    const recent = (this.data.recent || []).filter((r) => !(r.id === id && r.method === method));
    await this.replaceData({ ...this.data, recent });
    return this.data.recent;
  }

  getSettings() {
    return JSON.parse(JSON.stringify({ ...this.data.settings, dataPath: this.dataDir() }));
  }

  /** 日志跟随「存储位置」：与数据文件同级的 logs 目录 */
  logsDir() {
    return path.join(path.dirname(this.file), 'logs');
  }

  /** 背景图片放在数据目录下，跟「存储位置」一起搬，不进设置文件本体 */
  backgroundsDir() {
    const dir = path.join(path.dirname(this.file), 'backgrounds');
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (_) {}
    return dir;
  }

  /** 存储位置不在这里改：换路径必须走主进程的 switchDataPath，它同时搬日志与 AI 会话目录 */
  async updateSettings(patch, expectedLibrary) {
    if (expectedLibrary && this.library !== expectedLibrary) return null;
    const changes = typeof patch === 'function' ? patch(this.getSettings()) : patch;
    await this.replaceData({ ...this.data, settings: { ...this.data.settings, ...changes } });
    return this.getSettings();
  }

  async replaceData(data) {
    await this.persist(data);
    this.data = data;
  }

  /** 备份还原在同一个 runWrite 中写入会话文件与库文件。 */
  async restoreData({ settings, assets, credentials }) {
    const data = { ...this.data, settings: { ...this.data.settings, ...settings } };
    if (assets !== null) {
      data.groups = parseGroups(this, assets);
    }
    if (credentials !== null) {
      data.credentials = parseCredentials(this, credentials);
    }
    if (assets !== null) normalizeTree(data);
    if (assets !== null || credentials !== null) {
      const ids = new Set(data.credentials.map((c) => c.id));
      for (const group of data.groups) {
        for (const asset of group.nodes) {
          if (credentialIds(asset).some((id) => !ids.has(id))) {
            this.logEvent('warn', 'restore rejected: missing credential', { assetId: asset.id });
            throw Object.assign(new Error(this.L(
              '恢复后部分资产将缺少凭证，请同时恢复匹配的资产和凭证',
              'Some assets would lose their credentials. Restore matching assets and credentials together.'
            )), { code: 'BACKUP_MISSING_CREDENTIAL' });
          }
        }
      }
    }
    await this.replaceData(data);
  }

  async importGroups(jsonText) {
    await this.restoreData({ assets: jsonText, credentials: null });
    return this.snapshot();
  }

  /** 备份用的凭证导出：带秘密字段，只在加密包内出现，绝不进快照。 */
  exportCredentials() {
    return (this.data.credentials || []).map((c) => normalizeCredential(c, c));
  }

  async importCredentials(jsonText) {
    await this.restoreData({ assets: null, credentials: jsonText });
    return this.snapshot();
  }
}

module.exports = {
  AssetStore,
  authKindsFor,
  CREDENTIAL_SECRET_MAX,
  RECENT_LIMIT,
};
