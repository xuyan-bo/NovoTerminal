import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const {
  listDir, transfer, inspectSource, resolveTargetPath,
  posixJoin, posixBase, posixDir, fmtSize,
} = require('./aiTransfer');

let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-xfer-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const dirEntry = (name, size = 0, mtime = 1700000000) => ({
  filename: name,
  attrs: { isDirectory: () => false, size, mtime },
});
const dirNode = (name, mtime = 1700000000) => ({
  filename: name,
  attrs: { isDirectory: () => true, size: 0, mtime },
});

/** 远端 SFTP 的最小替身：只实现列举与 stat，够覆盖路径语义与截断逻辑。 */
function fakeSftp(tree, stats) {
  return {
    readdir(p, cb) {
      const rows = tree[p];
      if (!rows) return cb(Object.assign(new Error('No such file'), { code: 2 }));
      cb(null, rows);
      return undefined;
    },
    stat(p, cb) {
      const st = stats[p];
      if (!st) return cb(Object.assign(new Error('No such file'), { code: 2 }));
      cb(null, st);
      return undefined;
    },
  };
}

describe('远端路径工具', () => {
  it('拼接与切分只在正斜杠上进行', () => {
    expect(posixJoin('/opt/app', 'x.jar')).toBe('/opt/app/x.jar');
    expect(posixJoin('/opt/app/', 'x.jar')).toBe('/opt/app/x.jar');
    expect(posixJoin('/', 'x.jar')).toBe('/x.jar');
    expect(posixBase('/opt/app/x.jar')).toBe('x.jar');
    expect(posixBase('/opt/app/')).toBe('app');
    expect(posixDir('/opt/app/x.jar')).toBe('/opt/app');
    expect(posixDir('/x')).toBe('/');
    expect(posixDir('/opt/app/')).toBe('/opt');
  });

  it('体量显示按千进制进位', () => {
    expect(fmtSize(0)).toBe('0 B');
    expect(fmtSize(2048)).toBe('2.0 KB');
    expect(fmtSize(5 * 1024 * 1024)).toBe('5.0 MB');
  });
});

describe('本地目录列举', () => {
  beforeEach(() => {
    fs.mkdirSync(path.join(root, 'conf'));
    fs.writeFileSync(path.join(root, 'conf', 'application.yml'), 'server:\n  port: 8080\n');
    fs.writeFileSync(path.join(root, 'app.jar'), Buffer.alloc(2048));
    fs.writeFileSync(path.join(root, 'run.sh'), '#!/bin/sh\n');
  });

  it('默认只列当前层，目录带标记', async () => {
    const out = await listDir({ kind: 'local', path: root });
    expect(out.ok).toBe(true);
    expect(out.text).toContain('[目录] conf');
    expect(out.text).toContain('app.jar');
    expect(out.text).toContain('run.sh');
    // 子目录里的文件不该出现在浅层列举里
    expect(out.text).not.toContain('application.yml');
  });

  it('递归后列出子目录内容', async () => {
    const out = await listDir({ kind: 'local', path: root }, { depth: 2 });
    expect(out.text).toContain('conf/application.yml');
  });

  it('pattern 只过滤文件，目录本身保留以便继续下钻', async () => {
    const out = await listDir({ kind: 'local', path: root }, { depth: 2, pattern: '*.jar' });
    expect(out.text).toContain('app.jar');
    expect(out.text).not.toContain('run.sh');
    expect(out.text).toContain('conf');
  });

  it('超过条数上限要如实说明还有更多', async () => {
    for (let i = 0; i < 8; i += 1) fs.writeFileSync(path.join(root, 'f' + i + '.log'), 'x');
    const out = await listDir({ kind: 'local', path: root }, { limit: 3 });
    expect(out.text).toContain('上限');
    expect(out.text).toContain('还有更多');
  });

  it('路径不存在时给出可读原因而不是抛错', async () => {
    const out = await listDir({ kind: 'local', path: path.join(root, 'nope') });
    expect(out.ok).toBe(false);
    expect(out.code).toBe('AI_XFER_NO_PATH');
  });

  it('指向单个文件时直接报出大小', async () => {
    const out = await listDir({ kind: 'local', path: path.join(root, 'app.jar') });
    expect(out.ok).toBe(true);
    expect(out.text).toContain('2.0 KB');
  });
});

describe('远端目录列举', () => {
  const tree = {
    '/opt/app': [dirNode('conf'), dirEntry('app.jar', 4096), dirEntry('run.sh', 20)],
    '/opt/app/conf': [dirEntry('application.yml', 30)],
  };
  const stats = {
    '/opt/app': { isDirectory: () => true, size: 0, mtime: 1700000000 },
    '/opt/app/app.jar': { isDirectory: () => false, size: 4096, mtime: 1700000000 },
  };
  const sftp = fakeSftp(tree, stats);

  it('复用同一套列举逻辑，输出资产侧路径', async () => {
    const out = await listDir({ kind: 'remote', sftp, path: '/opt/app' });
    expect(out.ok).toBe(true);
    expect(out.text).toContain('/opt/app');
    expect(out.text).toContain('app.jar');
    expect(out.text).toContain('[目录] conf');
  });

  it('远端递归同样生效', async () => {
    const out = await listDir({ kind: 'remote', sftp, path: '/opt/app' }, { depth: 1 });
    expect(out.text).toContain('conf/application.yml');
  });

  it('远端路径不存在时报出远端原因', async () => {
    const out = await listDir({ kind: 'remote', sftp, path: '/opt/none' });
    expect(out.ok).toBe(false);
    expect(out.code).toBe('AI_XFER_NO_PATH');
  });
});

describe('传输前预扫描', () => {
  it('单文件给出字节数，目录给出文件数与总量', async () => {
    fs.writeFileSync(path.join(root, 'a.bin'), Buffer.alloc(1536));
    const single = await inspectSource({ kind: 'local', path: root }, path.join(root, 'a.bin'), false);
    expect(single).toEqual({ isDir: false, files: 1, bytes: 1536 });

    fs.mkdirSync(path.join(root, 'sub'));
    fs.writeFileSync(path.join(root, 'sub', 'b.bin'), Buffer.alloc(1024));
    const many = await inspectSource({ kind: 'local', path: root }, root, true);
    expect(many.isDir).toBe(true);
    expect(many.files).toBe(2);
    expect(many.bytes).toBe(2560);
  });

  it('目录没传 recursive 时明确要求补参数，而不是静默只传空壳', async () => {
    fs.mkdirSync(path.join(root, 'sub'));
    const info = await inspectSource({ kind: 'local', path: root }, root, false);
    expect(info.needRecursive).toBe(true);
  });

  it('源不存在时抛出可识别的错误码', async () => {
    await expect(inspectSource({ kind: 'local', path: root }, path.join(root, 'gone'), false))
      .rejects.toMatchObject({ code: 'AI_XFER_NO_PATH' });
  });

  it('远端目录同样能统计', async () => {
    const tree = { '/opt/app': [dirEntry('a.jar', 100), dirEntry('b.jar', 200)] };
    const stats = { '/opt/app': { isDirectory: () => true, size: 0, mtime: 1700000000 } };
    const info = await inspectSource({ kind: 'remote', sftp: fakeSftp(tree, stats), path: '/opt/app' }, '/opt/app', true);
    expect(info).toMatchObject({ isDir: true, files: 2, bytes: 300 });
  });
});

describe('目标路径解析', () => {
  const local = { kind: 'local', path: root };

  it('末尾斜杠按目录处理，保留源的名字', async () => {
    const to = { kind: 'local', path: root + path.sep };
    const dst = await resolveTargetPath(local, to, path.join(root, 'a.txt'));
    expect(dst).toBe(path.join(root, 'a.txt'));
  });

  it('目标已存在且是目录时把源放进去', async () => {
    const sub = path.join(root, 'sub');
    fs.mkdirSync(sub);
    const dst = await resolveTargetPath(local, { kind: 'local', path: sub }, path.join(root, 'a.txt'));
    expect(dst).toBe(path.join(sub, 'a.txt'));
  });

  it('目标不存在时原样当作目标文件名', async () => {
    const target = path.join(root, 'renamed.txt');
    const dst = await resolveTargetPath(local, { kind: 'local', path: target }, path.join(root, 'a.txt'));
    expect(dst).toBe(target);
  });

  it('远端目录用正斜杠续接源文件名', async () => {
    const sftp = fakeSftp({}, { '/opt/app': { isDirectory: () => true, size: 0, mtime: 1 } });
    const dst = await resolveTargetPath(local, { kind: 'remote', sftp, path: '/opt/app' }, path.join(root, 'a.txt'));
    expect(dst).toBe('/opt/app/a.txt');
  });
});

/**
 * 用真实文件系统扮演远端：`/opt/app` 映射到临时目录下的 opt/app。
 * 这样 fastPut / fastGet / 流式 pipe 都能真跑一遍，路径拼接与递归的 bug 跑不掉。
 */
function mockSftp(baseDir) {
  const map = (p) => path.join(baseDir, String(p).replace(/^\/+/, ''));
  return {
    stat(p, cb) {
      fs.stat(map(p), (err, st) => {
        if (err) return cb(Object.assign(new Error('No such file'), { code: 2 }));
        cb(null, { isDirectory: () => st.isDirectory(), size: st.size, mtime: st.mtimeMs / 1000 });
        return undefined;
      });
    },
    readdir(p, cb) {
      fs.readdir(map(p), { withFileTypes: true }, (err, ents) => {
        if (err) return cb(Object.assign(new Error('No such file'), { code: 2 }));
        cb(null, ents.map((e) => {
          let size = 0;
          try { size = fs.statSync(map(path.posix.join(p, e.name))).size; } catch (_) { /* 竞态删除 */ }
          return {
            filename: e.name,
            attrs: { isDirectory: () => e.isDirectory(), size, mtime: 1700000000 },
          };
        }));
        return undefined;
      });
    },
    mkdir(p, cb) {
      fs.mkdir(map(p), (err) => {
        // ssh2 对「已存在」回的是 SFTP 的 FAILURE，ensureRemoteDir 要能靠 stat 重试判定
        if (err && err.code === 'EEXIST') return cb(Object.assign(new Error('Failure'), { code: 4 }));
        cb(err || null);
        return undefined;
      });
    },
    fastPut(localPath, remotePath, opts, cb) {
      try {
        fs.mkdirSync(path.dirname(map(remotePath)), { recursive: true });
        fs.copyFileSync(localPath, map(remotePath));
        if (opts && opts.step) opts.step(fs.statSync(localPath).size, null, fs.statSync(localPath).size);
        cb(null);
      } catch (err) {
        cb(err);
      }
    },
    fastGet(remotePath, localPath, opts, cb) {
      try {
        fs.mkdirSync(path.dirname(localPath), { recursive: true });
        fs.copyFileSync(map(remotePath), localPath);
        if (opts && opts.step) opts.step(fs.statSync(map(remotePath)).size, null, fs.statSync(map(remotePath)).size);
        cb(null);
      } catch (err) {
        cb(err);
      }
    },
    createReadStream(p) {
      return fs.createReadStream(map(p));
    },
    createWriteStream(p) {
      fs.mkdirSync(path.dirname(map(p)), { recursive: true });
      return fs.createWriteStream(map(p));
    },
  };
}

describe('三方向传输端到端', () => {
  let remoteBase;
  beforeEach(() => {
    remoteBase = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-remote-'));
    fs.mkdirSync(path.join(remoteBase, 'opt', 'app', 'conf'), { recursive: true });
    fs.writeFileSync(path.join(remoteBase, 'opt', 'app', 'old.jar'), Buffer.alloc(64));
    fs.writeFileSync(path.join(remoteBase, 'opt', 'app', 'conf', 'a.yml'), 'k: v\n');
  });
  afterEach(() => {
    fs.rmSync(remoteBase, { recursive: true, force: true });
  });

  it('本地单文件上传到远端目录，保留源文件名', async () => {
    const sftp = mockSftp(remoteBase);
    const src = path.join(root, 'run.sh');
    fs.writeFileSync(src, '#!/bin/sh\n');
    const from = { kind: 'local', path: src };
    const to = { kind: 'remote', sftp, path: '/opt/app' };
    const dst = await resolveTargetPath(from, to, src);
    expect(dst).toBe('/opt/app/run.sh');

    const res = await transfer(from, { ...to, path: dst }, {});
    expect(res).toMatchObject({ files: 1, isDir: false });
    expect(fs.readFileSync(path.join(remoteBase, 'opt', 'app', 'run.sh'), 'utf8')).toBe('#!/bin/sh\n');
    // 目录里原有文件不该被动到
    expect(fs.existsSync(path.join(remoteBase, 'opt', 'app', 'old.jar'))).toBe(true);
  });

  it('本地目录递归上传，子目录结构与内容都还原', async () => {
    const sftp = mockSftp(remoteBase);
    const src = path.join(root, 'bundle');
    fs.mkdirSync(path.join(src, 'conf'), { recursive: true });
    fs.writeFileSync(path.join(src, 'app.jar'), Buffer.alloc(300));
    fs.writeFileSync(path.join(src, 'conf', 'app.yml'), 'port: 8080\n');

    const from = { kind: 'local', path: src };
    const to = { kind: 'remote', sftp, path: '/opt/app/bundle' };
    const res = await transfer(from, to, { recursive: true });

    expect(res).toMatchObject({ files: 2, isDir: true });
    expect(fs.readFileSync(path.join(remoteBase, 'opt', 'app', 'bundle', 'conf', 'app.yml'), 'utf8')).toBe('port: 8080\n');
    expect(fs.statSync(path.join(remoteBase, 'opt', 'app', 'bundle', 'app.jar')).size).toBe(300);
  });

  it('目录传输缺 recursive 时拒绝，不会静默只建个空目录', async () => {
    const sftp = mockSftp(remoteBase);
    const src = path.join(root, 'bundle2');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'x.txt'), 'x');
    const from = { kind: 'local', path: src };
    await expect(transfer(from, { kind: 'remote', sftp, path: '/opt/app/b2' }, {}))
      .rejects.toMatchObject({ code: 'AI_XFER_NEED_RECURSIVE' });
  });

  it('远端单文件下载到本地新路径', async () => {
    const sftp = mockSftp(remoteBase);
    const dst = path.join(root, 'got', 'old.jar');
    const from = { kind: 'remote', sftp, path: '/opt/app/old.jar' };
    const res = await transfer(from, { kind: 'local', path: dst }, {});
    expect(res).toMatchObject({ files: 1, bytes: 64 });
    expect(fs.statSync(dst).size).toBe(64);
  });

  it('远端目录递归下载，子目录一并带回', async () => {
    const sftp = mockSftp(remoteBase);
    const dst = path.join(root, 'pulled');
    const from = { kind: 'remote', sftp, path: '/opt/app' };
    const res = await transfer(from, { kind: 'local', path: dst }, { recursive: true });
    expect(res.isDir).toBe(true);
    expect(res.files).toBe(2);
    expect(fs.readFileSync(path.join(dst, 'conf', 'a.yml'), 'utf8')).toBe('k: v\n');
  });

  it('两台资产之间流式直传，不经过本地磁盘', async () => {
    const baseB = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-remote-b-'));
    const sftpA = mockSftp(remoteBase);
    const sftpB = mockSftp(baseB);
    const from = { kind: 'remote', sftp: sftpA, path: '/opt/app/old.jar' };
    const to = { kind: 'remote', sftp: sftpB, path: '/srv/pkg/old.jar' };
    const res = await transfer(from, to, {});
    expect(res).toMatchObject({ files: 1, bytes: 64 });
    expect(fs.statSync(path.join(baseB, 'srv', 'pkg', 'old.jar')).size).toBe(64);
    fs.rmSync(baseB, { recursive: true, force: true });
  });

  it('跨机目录递归复制保留结构', async () => {
    const baseB = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-remote-c-'));
    const sftpA = mockSftp(remoteBase);
    const sftpB = mockSftp(baseB);
    const from = { kind: 'remote', sftp: sftpA, path: '/opt/app' };
    const to = { kind: 'remote', sftp: sftpB, path: '/srv/app' };
    const res = await transfer(from, to, { recursive: true });
    expect(res.files).toBe(2);
    expect(fs.readFileSync(path.join(baseB, 'srv', 'app', 'conf', 'a.yml'), 'utf8')).toBe('k: v\n');
    fs.rmSync(baseB, { recursive: true, force: true });
  });

  it('传输过程中同步进度，且字节总量收敛到真实大小', async () => {
    const sftp = mockSftp(remoteBase);
    const src = path.join(root, 'big.bin');
    fs.writeFileSync(src, Buffer.alloc(8192));
    const seen = [];
    const from = { kind: 'local', path: src };
    await transfer(from, { kind: 'remote', sftp, path: '/opt/app/big.bin' }, {
      onProgress: (p) => seen.push(p),
    });
    expect(seen.length).toBeGreaterThan(0);
    const last = seen[seen.length - 1];
    expect(last.totalBytes).toBe(8192);
    expect(last.bytes).toBe(8192);
  });

  it('目标端父目录不存在时自动逐级创建', async () => {
    const sftp = mockSftp(remoteBase);
    const src = path.join(root, 'deep.txt');
    fs.writeFileSync(src, 'deep');
    const from = { kind: 'local', path: src };
    await transfer(from, { kind: 'remote', sftp, path: '/var/lib/a/b/c/deep.txt' }, {});
    expect(fs.readFileSync(path.join(remoteBase, 'var', 'lib', 'a', 'b', 'c', 'deep.txt'), 'utf8')).toBe('deep');
  });
});
