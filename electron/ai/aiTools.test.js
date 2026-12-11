import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isReadOnly } = require('./aiTools');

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
