import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { isReadOnly, createTools } = require('./aiTools');

/** 工作台/多机共用的工具上下文：不需要真实 SSH 通道的路径都能在这里覆盖。 */
function baseCtx(over = {}) {
  return {
    sessionId: 'ssh-test-0001',
    target: null,
    hosts: [],
    workspace: true,
    cwd: '',
    settings: { permission: 'ask', commandTimeoutSec: 10, readScreen: false, search: null },
    requestApproval: async () => 'allow',
    requestChoice: async () => '',
    readScreen: async () => '',
    listAssets: () => [
      { id: 'a1', name: 'web-1', host: '10.0.0.1', port: 22, ssh: true, sshState: 'ready' },
      { id: 'a2', name: 'db-1', host: 'db.local', port: 2222, ssh: true, sshState: 'unknown' },
    ],
    ...over,
  };
}

describe('AI 只读命令判定', () => {
  it('纯读命令在多平台都判为只读', () => {
    expect(isReadOnly('ls -la /var/log', 'posix')).toBe(true);
    expect(isReadOnly('cat /etc/hostname && df -h', 'posix')).toBe(true);
    expect(isReadOnly('grep -i error syslog | head -20', 'posix')).toBe(true);
    expect(isReadOnly('Get-Process', 'windows')).toBe(true);
    expect(isReadOnly('dir C:\\logs', 'windows')).toBe(true);
  });

  it('破坏性命令与提权一律要求确认', () => {
    for (const cmd of [
      'rm -rf /tmp/x', 'sudo apt update', 'kill -9 1234', 'chmod 777 /etc/passwd',
      'dd if=/dev/zero of=/dev/sda', 'mv a b', 'echo x > /etc/hosts',
    ]) {
      expect(isReadOnly(cmd, 'posix')).toBe(false);
    }
  });

  it('命令替换、反引号与子 shell 不能绕过', () => {
    expect(isReadOnly('echo $(rm -rf /)', 'posix')).toBe(false);
    expect(isReadOnly('echo `whoami`', 'posix')).toBe(false);
    expect(isReadOnly('cat <(rm -rf /)', 'posix')).toBe(false);
    expect(isReadOnly('true; rm -rf /', 'posix')).toBe(false);
    expect(isReadOnly('ls && curl http://evil', 'posix')).toBe(false);
  });

  it('包装执行类命令不进白名单', () => {
    expect(isReadOnly('env rm -rf /', 'posix')).toBe(false);
    expect(isReadOnly('xargs rm', 'posix')).toBe(false);
    expect(isReadOnly('nohup ./script', 'posix')).toBe(false);
  });

  it('带输出参数的命令要确认，裸用才只读', () => {
    expect(isReadOnly('git branch', 'posix')).toBe(true);
    expect(isReadOnly('git branch -D feature', 'posix')).toBe(false);
    expect(isReadOnly('mount', 'posix')).toBe(true);
    expect(isReadOnly('mount -a', 'posix')).toBe(false);
  });

  it('平台探不出来时 cmd 短开关按写处理', () => {
    expect(isReadOnly('sort /O out.txt', 'unknown')).toBe(false);
  });

  it('空命令与无法可靠断句的语句按写处理', () => {
    expect(isReadOnly('   ', 'posix')).toBe(false);
    expect(isReadOnly('ls "unterminated', 'posix')).toBe(false);
  });
});

describe('AI 工作台（无宿主会话）的工具集', () => {
  it('0 目标时执行类工具报引导性错误，不碰 SSH 通道', async () => {
    const tools = createTools(baseCtx());
    const run = await tools.invoke({ name: 'run_command', args: { command: 'uptime' } });
    expect(run.failed).toBe(true);
    expect(run.text).toContain('没有选择任何目标资产');
    const read = await tools.invoke({ name: 'read_file', args: { file_path: '/etc/hosts' } });
    expect(read.failed).toBe(true);
    expect(read.text).toContain('没有选择任何目标资产');
  });

  it('workspace 下发 list_assets、不下发读屏；非 workspace 反之', () => {
    const wsNames = createTools(baseCtx()).definitions.map((d) => d.function.name);
    expect(wsNames).toContain('list_assets');
    expect(wsNames).not.toContain('read_terminal_screen');
    const embNames = createTools(baseCtx({
      workspace: false,
      listAssets: null,
      target: { host: 'h1', port: 22, charset: 'UTF-8', client: {} },
      hosts: [{ sessionId: 'ssh-h1', host: 'h1', target: { host: 'h1', port: 22, charset: 'UTF-8', client: {} } }],
    })).definitions.map((d) => d.function.name);
    expect(embNames).not.toContain('list_assets');
    expect(embNames).toContain('run_command');
  });

  it('list_assets 返回名称/主机/端口与 SSH 可达状态', async () => {
    const tools = createTools(baseCtx());
    const out = await tools.invoke({ name: 'list_assets', args: {} });
    expect(out.text).toContain('2 台资产');
    expect(out.text).toContain('web-1 · 10.0.0.1');
    expect(out.text).toContain('db.local:2222');
    expect(out.text).toContain('可达(通道已就绪)');
    expect(out.text).toContain('未探测');
    expect(out.text).toContain('全部可见资产与执行范围');
    expect(out.text).toContain('不得对清单外的机器执行');
  });

  it('list_assets 无数据时如实回报', async () => {
    const tools = createTools(baseCtx({ listAssets: () => [] }));
    const out = await tools.invoke({ name: 'list_assets', args: {} });
    expect(out.text).toContain('没有可见资产');
  });

  it('工作台单一目标时 run_command 走该主机（通过扇出路径），不再依赖宿主 target', async () => {
    const fakeTarget = { host: 'h1', port: 22, charset: 'UTF-8' };
    const tools = createTools(baseCtx({
      hosts: [{ sessionId: 'ssh-h1', host: 'h1', assetName: 'web-1', target: fakeTarget }],
      settings: { permission: 'full', commandTimeoutSec: 10, readScreen: false, search: null },
    }));
    // fakeTarget.client 不存在会让 exec 走失败分支，但绝不能报「没有选择目标资产」——
    // 那意味着工作台在有目标时被误判成空范围；真正的执行链路由既有集成路径覆盖。
    const out = await tools.invoke({ name: 'run_command', args: { command: 'uptime' } });
    expect(out.text || '').not.toContain('没有选择任何目标资产');
  });

  it('run_command 的 host 参数支持资产名匹配（用户口中的是资产名不是主机名）', async () => {
    const fakeTarget = { host: 'h1', port: 22, charset: 'UTF-8' };
    const tools = createTools(baseCtx({
      hosts: [
        { sessionId: 'ssh-h1', host: 'h1', assetName: 'DK本地开发机', target: fakeTarget },
        { sessionId: 'ssh-h2', host: 'h2', assetName: 'web-1', target: { host: 'h2', port: 22, charset: 'UTF-8' } },
      ],
      settings: { permission: 'full', commandTimeoutSec: 10, readScreen: false, search: null },
    }));
    // 资产名能命中：不会报「不在本轮目标范围内」（client 缺失走 exec 失败分支，属既有链路）
    const ok = await tools.invoke({ name: 'run_command', args: { command: 'uptime', host: 'DK本地开发机' } });
    expect(ok.text || '').not.toContain('不在本轮目标范围内');
    // 对不上时，可用清单带「资产名(主机)」对照，模型能自行纠正
    const bad = await tools.invoke({ name: 'run_command', args: { command: 'uptime', host: 'nope' } });
    expect(bad.text).toContain('不在本轮目标范围内');
    expect(bad.text).toContain('DK本地开发机(h1)');
    expect(bad.text).toContain('web-1(h2)');
  });
});

describe('文件列举与传输工具', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-aitools-'));
    fs.writeFileSync(path.join(root, 'app.jar'), Buffer.alloc(1024));
    fs.mkdirSync(path.join(root, 'conf'));
    fs.writeFileSync(path.join(root, 'conf', 'app.yml'), 'port: 8080\n');
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('四个工具在单机会话里都下发，且列举/传输带 host 参数', () => {
    const names = createTools(baseCtx({
      workspace: false,
      hosts: [{ sessionId: 'ssh-h1', host: 'h1', assetName: 'web-1', target: { host: 'h1', port: 22, charset: 'UTF-8', client: {} } }],
    })).definitions.map((d) => d.function.name);
    expect(names).toContain('list_dir');
    expect(names).toContain('upload_file');
    expect(names).toContain('download_file');
    expect(names).toContain('copy_between_hosts');

    const defs = createTools(baseCtx({
      workspace: false,
      hosts: [{ sessionId: 'ssh-h1', host: 'h1', assetName: 'web-1', target: { host: 'h1', port: 22, charset: 'UTF-8', client: {} } }],
    })).definitions;
    // 单机也必须能选远端：不传 host 表示本机目录，传 host 才是资产
    for (const name of ['list_dir', 'upload_file', 'download_file']) {
      const def = defs.find((d) => d.function.name === name);
      expect(def.function.parameters.properties.host).toBeTruthy();
      expect(def.function.parameters.properties.host.description).toContain('本机');
    }
  });

  it('list_dir 不带 host 时列举用户本机目录', async () => {
    const tools = createTools(baseCtx({ workspace: false }));
    const out = await tools.invoke({ name: 'list_dir', args: { path: root } });
    expect(out.ok).not.toBe(false);
    expect(out.text).toContain('app.jar');
    expect(out.text).toContain('[目录] conf');
  });

  it('list_dir 拒绝相对路径，避免落到进程 cwd 上', async () => {
    const tools = createTools(baseCtx({ workspace: false }));
    const out = await tools.invoke({ name: 'list_dir', args: { path: 'conf' } });
    expect(out.failed).toBe(true);
    expect(out.text).toContain('绝对路径');
  });

  it('没有目标资产时传输工具如实报错，而不是假装成功', async () => {
    const tools = createTools(baseCtx({ workspace: true, hosts: [] }));
    const out = await tools.invoke({
      name: 'upload_file',
      args: { local_path: path.join(root, 'app.jar'), remote_path: '/opt/app' },
    });
    expect(out.failed).toBe(true);
    expect(out.text).toContain('没有选择任何目标资产');
  });

  it('上传目录没传 recursive 时要求先看清内容，不静默只传空壳', async () => {
    const tools = createTools(baseCtx({
      workspace: false,
      hosts: [{ sessionId: 'ssh-h1', host: 'h1', assetName: 'web-1', target: { host: 'h1', port: 22, charset: 'UTF-8', client: {} } }],
    }));
    const out = await tools.invoke({
      name: 'upload_file',
      args: { local_path: root, remote_path: '/opt/app' },
    });
    expect(out.failed).toBe(true);
    expect(out.text).toContain('list_dir');
    expect(out.text).toContain('recursive=true');
  });

  it('上传的单机通道缺失时给出可操作的说明', async () => {
    const tools = createTools(baseCtx({
      workspace: false,
      hosts: [{ sessionId: 'ssh-h1', host: 'h1', assetName: 'web-1', target: { host: 'h1', port: 22, charset: 'UTF-8' } }],
    }));
    const out = await tools.invoke({
      name: 'upload_file',
      args: { local_path: path.join(root, 'app.jar'), remote_path: '/opt/app' },
    });
    // client 不存在 → 开不了 SFTP，必须是「确认连接就绪」这类可操作提示
    expect(out.failed).toBe(true);
    expect(out.text).toContain('web-1');
    expect(out.text).toContain('SFTP');
  });
});
