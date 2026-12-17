import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  DEFAULT_RULES,
  evaluate,
  baseline,
  normalizeRules,
  appendRules,
  isCompoundShell,
  shellPattern,
  urlPattern,
  pathRule,
  wildcard,
} = require('../../../electron/ai/aiPermission');

describe('通配符匹配', () => {
  it('* 跨路径分隔符，? 只匹配单字符', () => {
    expect(wildcard('*.env', '/opt/app/.env')).toBe(true);
    expect(wildcard('*.env', '/opt/app/.env.local')).toBe(false);
    expect(wildcard('/opt/*', '/opt/app/conf/a.yml')).toBe(true);
    expect(wildcard('git status *', 'git status')).toBe(true);
    expect(wildcard('git status *', 'git status --short')).toBe(true);
    expect(wildcard('git status *', 'git statusx')).toBe(false);
    expect(wildcard('a?c', 'abc')).toBe(true);
    expect(wildcard('a?c', 'a\nc')).toBe(true);
    expect(wildcard('echo *', 'echo first\nsecond')).toBe(true);
    expect(wildcard('a?c', 'ac')).toBe(false);
  });
});

describe('规则链求值', () => {
  it('没有任何规则命中时落到三档基础结论', () => {
    expect(evaluate({ action: 'shell', resource: 'ls -la', readOnly: true, mode: 'auto' }).effect).toBe('allow');
    expect(evaluate({ action: 'shell', resource: 'rm -rf /tmp/x', readOnly: false, mode: 'auto' }).effect).toBe('ask');
    expect(evaluate({ action: 'shell', resource: 'rm -rf /tmp/x', readOnly: false, mode: 'ask' }).effect).toBe('ask');
    expect(evaluate({ action: 'shell', resource: 'rm -rf /tmp/x', readOnly: false, mode: 'full' }).effect).toBe('allow');
    expect(baseline('auto', false)).toBe('ask');
  });

  it('完全访问取消默认的文件读取确认，显式审批规则仍生效', () => {
    expect(DEFAULT_RULES.some((rule) => rule.resource === '*.env')).toBe(true);
    const read = { action: 'read', resource: '/opt/app/.env', readOnly: true, mode: 'full' };
    expect(evaluate(read).effect).toBe('allow');
    expect(evaluate({ ...read, mode: 'auto' }).effect).toBe('ask');
    expect(evaluate({ ...read, rules: [{ action: 'read', resource: '*.env', effect: 'deny' }] }).effect).toBe('deny');
    expect(evaluate({ ...read, rules: [{ action: 'read', resource: '*.env', effect: 'ask' }] }).effect).toBe('ask');
    expect(evaluate({ action: 'read', resource: '/opt/app/.env.example', readOnly: true, mode: 'full' }).effect).toBe('allow');
    expect(evaluate({ action: 'read', resource: '/opt/app/README.md', readOnly: true, mode: 'auto' }).effect).toBe('allow');
  });

  it('旧版未绑定资产的远端文件放行不再跨主机匹配', () => {
    const resource = '/opt/app/file';
    const rules = [{ action: 'edit', resource, effect: 'allow' }];
    expect(evaluate({ action: 'edit', resource, assetId: 'asset-a', rules }).effect).toBe('ask');
  });

  it('用户规则后匹配者胜，可把 ask 变 allow 或 deny', () => {
    const allow = normalizeRules([{ action: 'shell', resource: 'apt-get install *', effect: 'allow' }]);
    expect(evaluate({ action: 'shell', resource: 'apt-get install nginx', readOnly: false, mode: 'ask', rules: allow }).effect).toBe('allow');
    const deny = normalizeRules([{ action: 'shell', resource: 'apt-get install *', effect: 'deny' }]);
    expect(evaluate({ action: 'shell', resource: 'apt-get install nginx', readOnly: false, mode: 'full', rules: deny }).effect).toBe('deny');
  });

  it('复合命令上的 allow 规则不生效，deny 仍然生效', () => {
    const allow = normalizeRules([{ action: 'shell', resource: 'git status *', effect: 'allow' }]);
    expect(evaluate({ action: 'shell', resource: 'git status --short', readOnly: true, mode: 'ask', rules: allow }).effect).toBe('allow');
    expect(evaluate({ action: 'shell', resource: 'git status; rm -rf /tmp/x', readOnly: false, mode: 'ask', rules: allow }).effect).toBe('ask');
    const deny = normalizeRules([{ action: 'shell', resource: 'rm *', effect: 'deny' }]);
    expect(evaluate({ action: 'shell', resource: 'cd /tmp && rm -rf x', readOnly: false, mode: 'full', rules: deny }).effect).toBe('deny');
  });

  it('规则 action 支持通配', () => {
    const rules = normalizeRules([{ action: '*', resource: '*', effect: 'allow' }]);
    expect(evaluate({ action: 'transfer', resource: 'a → b', readOnly: false, mode: 'ask', rules }).effect).toBe('allow');
  });

  it.each([
    'printf first\nprintf second',
    'printf first\r\nprintf second',
    'echo "$(printf second)"',
    'echo "`printf second`"',
  ])('复合命令的各段应用显式拒绝规则', (resource) => {
    const rule = { action: 'shell', resource: 'printf second *', effect: 'deny' };
    for (const mode of ['auto', 'full']) {
      expect(evaluate({ action: 'shell', resource, mode, rules: [rule] })).toEqual({ effect: 'deny', rule });
    }
  });

  it('复合命令可匹配整条规则，子命令的允许规则不放行整条命令', () => {
    const resource = 'printf first\nprintf second';
    const rule = { action: 'shell', resource, effect: 'allow' };
    expect(evaluate({ action: 'shell', resource, rules: [rule] }).effect).toBe('allow');
    const partial = { ...rule, resource: 'printf first *' };
    expect(evaluate({ action: 'shell', resource, rules: [partial] }).effect).toBe('ask');
  });
});

describe('规则归一化与追加', () => {
  it('丢掉读不懂的条目，并按 action + resource 去重', () => {
    const rules = normalizeRules([
      { action: 'shell', resource: 'ls *', effect: 'allow' },
      { action: 'shell', resource: 'ls *', effect: 'deny' },
      { action: '', resource: 'x', effect: 'allow' },
      { action: 'read', resource: 'x', effect: 'maybe' },
      null,
      'oops',
    ]);
    expect(rules).toHaveLength(1);
    expect(rules[0].effect).toBe('allow');
    expect(rules[0].id).toMatch(/^pr-/);
  });

  it('追加同键规则时替换旧条目，新结论排在最后', () => {
    const base = normalizeRules([{ action: 'read', resource: '/a.txt', effect: 'ask' }]);
    const next = appendRules(base, [{ action: 'read', resource: '/a.txt', effect: 'allow' }]);
    expect(next).toHaveLength(1);
    expect(next[0].effect).toBe('allow');
    expect(evaluate({ action: 'read', resource: '/a.txt', readOnly: false, mode: 'ask', rules: next }).effect).toBe('allow');
  });
});

describe('「始终允许」的模式提取', () => {
  it('简单命令取前两个词做前缀，复合命令不给模式', () => {
    expect(shellPattern('apt-get install nginx')).toBe('apt-get install *');
    expect(shellPattern('sudo apt-get install nginx')).toBe('sudo apt-get install *');
    expect(shellPattern('git status --short')).toBe('git status *');
    expect(shellPattern('  ls  -la  ')).toBe('ls *');
    expect(shellPattern('systemctl restart nginx && echo ok')).toBe('');
    expect(shellPattern('cat /etc/passwd | grep root')).toBe('');
    expect(isCompoundShell('echo $(whoami)')).toBe(true);
    expect(isCompoundShell('uname -a')).toBe(false);
  });

  it('网页只保存站点，带凭据的地址不生成模式', () => {
    expect(urlPattern('https://example.com/releases/a.zip')).toEqual(['https://example.com', 'https://example.com/*']);
    expect(urlPattern('https://example.com')).toEqual(['https://example.com', 'https://example.com/*']);
    expect(urlPattern('https://opencode.ai@evil.com/x')).toEqual([]);
    expect(urlPattern('file:///tmp/a')).toEqual([]);
  });

  it('文件规则只允许批准过的资产和路径', () => {
    const resource = '/opt/app/conf/a.yml';
    const rules = normalizeRules(pathRule('edit', resource, 'asset-a'));
    expect(rules[0]).toMatchObject({ action: 'edit', resource, assetId: 'asset-a', effect: 'allow' });
    expect(evaluate({ action: 'edit', resource, assetId: 'asset-a', rules }).effect).toBe('allow');
    expect(evaluate({ action: 'edit', resource, assetId: 'asset-b', rules }).effect).toBe('ask');
    expect(pathRule('edit', resource)).toEqual([]);
  });
});
