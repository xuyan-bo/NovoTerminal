const { randomUUID } = require('crypto');
const { isIP } = require('net');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { utils } = require('ssh2');

function invalid() {
  return Object.assign(new Error('Invalid or unsupported external SSH arguments'), { code: 'SSH_EXTERNAL_ARGS' });
}

function portNumber(value) {
  if (!/^\d+$/.test(String(value))) throw invalid();
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid();
  return port;
}

function parseSshUrl(value) {
  let url;
  try { url = new URL(value); } catch (_) { throw invalid(); }
  if (url.protocol !== 'ssh:' || url.password || url.search || url.hash
    || (url.pathname && url.pathname !== '/')) throw invalid();
  try {
    return { host: decodeURIComponent(url.hostname).replace(/^\[|\]$/g, ''),
      username: decodeURIComponent(url.username), port: url.port ? portNumber(url.port) : 22 };
  } catch (_) { throw invalid(); }
}

function parseExternalSsh(rawArgs) {
  if (!Array.isArray(rawArgs) || !rawArgs.length) return null;
  // Chromium 会向 second-instance 参数里插入 --original-process-start-time 等长开关，ssh 本身没有长选项，统一剔除
  const args = rawArgs.filter((arg, index) => rawArgs[index - 1] === '-pw'
    || typeof arg !== 'string' || !arg.startsWith('--'));
  if (!args.length) return null;
  if (args.length > 64) throw invalid();
  if (args.some((arg) => typeof arg !== 'string' || arg.length > 16384 || /[\x00-\x1f\x7f]/.test(arg))) throw invalid();
  const tokens = args.slice();
  if (tokens[0] === 'ssh') tokens.shift();
  let target = null;
  const options = {};
  for (let i = 0; i < tokens.length; i += 1) {
    let token = tokens[i];
    if (token === '-ssh' || token === '-2' || token === '-t') continue;
    const joined = /^(-[pPli])(.+)$/.exec(token);
    if (joined && !token.startsWith('-pw')) {
      token = joined[1];
      tokens.splice(i + 1, 0, joined[2]);
    }
    if (['-p', '-P', '-l', '-pw', '-i'].includes(token)) {
      const value = tokens[++i];
      if (!value || (token !== '-pw' && value.startsWith('-'))) throw invalid();
      const key = ({ '-p': 'port', '-P': 'port', '-l': 'username', '-pw': 'password', '-i': 'identityFile' })[token];
      if (Object.hasOwn(options, key)) throw invalid();
      options[key] = key === 'port' ? portNumber(value) : value;
      continue;
    }
    if (token.startsWith('-') || target) throw invalid();
    if (/^ssh:\/\//i.test(token)) target = parseSshUrl(token);
    else {
      const at = token.lastIndexOf('@');
      target = { host: token.slice(at + 1).replace(/^\[|\]$/g, ''), username: at < 0 ? '' : token.slice(0, at), port: 22 };
    }
  }
  if (!target) throw invalid();
  const result = { ...target, ...options };
  if (result.identityFile && result.password) throw invalid();
  if (!result.host || result.host.length > 253 || /[\s/@?#\\]/.test(result.host)
    || (result.host.includes(':') ? isIP(result.host) !== 6 : !/^[\p{L}\p{N}_.-]+$/u.test(result.host))
    || result.host.startsWith('-') || result.username.length > 256 || /[\s\x00-\x1f\x7f]/.test(result.username)) throw invalid();
  return result;
}

class ExternalSsh {
  constructor() {
    this.records = new Map();
    this.pending = [];
  }

  enqueue(args, workingDirectory = process.cwd()) {
    const request = parseExternalSsh(args);
    if (!request) return null;
    if (request.identityFile) {
      const file = request.identityFile.replace(/^~(?=[/\\])/, os.homedir());
      request.identityFile = path.resolve(workingDirectory, file);
    }
    if (this.records.size >= 100) throw Object.assign(new Error('Too many external SSH sessions'), { code: 'SSH_EXTERNAL_LIMIT' });
    const id = 'external-' + randomUUID();
    const asset = { id, temporary: true, name: request.host, host: request.host,
      methods: { ssh: { enabled: true, port: request.port, advanced: {} } } };
    this.records.set(id, { asset, request });
    this.pending.push(id);
    return asset;
  }

  takePending() {
    return this.pending.splice(0).map((id) => this.records.get(id)?.asset).filter(Boolean);
  }

  get(id) {
    return this.records.get(id);
  }

  async resolveAuth(id, { sender, authRequests, sshPrompts, en, signal, hint, reask }) {
    const record = this.get(id);
    if (!record) throw Object.assign(new Error('External SSH session expired'), { code: 'SSH_EXTERNAL_GONE' });
    const { asset, request } = record;
    const port = asset.methods.ssh.port;
    const canceled = () => Object.assign(new Error('Credential entry canceled'), { code: 'AUTH_CANCELED' });
    const askAgain = async () => {
      const answer = await authRequests.request(sender, {
        title: `SSH · ${asset.host}:${port}`, hint, kinds: ['password'],
        temporary: true, user: request.username, signal,
      });
      if (!answer || signal?.aborted) throw canceled();
      if (answer.mode !== 'inline' || !answer.user || !answer.pass) {
        throw Object.assign(new Error('External SSH requires temporary credentials'), { code: 'AUTH_REQUIRED' });
      }
      record.auth = { username: answer.user, password: answer.pass, kind: 'password', needsPrompt: false };
      return record.auth;
    };
    if (reask) return { auth: await askAgain(), askAgain };
    if (record.auth) return { auth: record.auth, askAgain };
    if (request.identityFile) {
      let privateKey;
      try {
        const file = await fs.promises.open(request.identityFile, 'r');
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid key file');
          privateKey = await file.readFile('utf8');
        } finally { await file.close(); }
      } catch (_) { throw Object.assign(new Error('Unable to read SSH identity file'), { code: 'SSH_EXTERNAL_KEY' }); }
      let username = request.username;
      let passphrase = '';
      const parsed = utils.parseKey(privateKey);
      const encrypted = parsed instanceof Error && /encrypted|passphrase/i.test(parsed.message);
      if (parsed instanceof Error && !encrypted) throw Object.assign(new Error('Invalid SSH identity file'), { code: 'SSH_KEY_PARSE' });
      if (!username || encrypted) {
        const prompts = [];
        if (!username) prompts.push({ prompt: en ? 'Username' : '用户名', echo: true });
        if (encrypted) prompts.push({ prompt: en ? 'Key passphrase' : '私钥口令', echo: false });
        const answers = await sshPrompts.request(sender, { host: asset.host, port, prompts, signal, origin: 'external-ssh' });
        if (!answers || signal?.aborted) throw canceled();
        let index = 0;
        if (!username) username = answers[index++];
        if (encrypted) passphrase = answers[index];
      }
      if (signal?.aborted) throw canceled();
      const key = encrypted ? utils.parseKey(privateKey, passphrase) : parsed;
      if (key instanceof Error || !key.isPrivateKey()) {
        throw Object.assign(new Error('Invalid SSH identity file or passphrase'), { code: 'SSH_KEY_PARSE' });
      }
      if (!username || username.length > 256 || /[\s\x00-\x1f\x7f]/.test(username)) {
        throw Object.assign(new Error('SSH username is required'), { code: 'AUTH_REQUIRED' });
      }
      record.auth = { username, privateKey, passphrase, kind: 'key', needsPrompt: false };
      return { auth: record.auth, askAgain };
    }
    if (request.username && request.password) {
      record.auth = { username: request.username, password: request.password, kind: 'password', needsPrompt: false };
      delete request.password;
      return { auth: record.auth, askAgain };
    }
    return { auth: await askAgain(), askAgain };
  }

  requeueHost(isDetached) {
    for (const id of this.records.keys()) {
      if (!isDetached(`ssh-${id}-ssh`) && !this.pending.includes(id)) this.pending.push(id);
    }
  }

  clear() {
    this.records.clear();
    this.pending = [];
  }

  forgetTab(tabId) {
    for (const id of this.records.keys()) {
      if (tabId !== `ssh-${id}-ssh`) continue;
      this.records.delete(id);
      this.pending = this.pending.filter((pending) => pending !== id);
      return;
    }
  }
}

module.exports = { ExternalSsh, parseExternalSsh };
