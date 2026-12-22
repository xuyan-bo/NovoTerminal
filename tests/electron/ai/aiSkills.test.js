import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discover, load } from '@/electron/ai/aiSkills';

let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-skill-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('技能发现与加载', () => {
  it('解析 frontmatter，只暴露 id/名称/描述，正文按需取', () => {
    fs.mkdirSync(path.join(root, 'skills', 'nginx-triage'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'skills', 'nginx-triage', 'SKILL.md'),
      '---\nname: nginx 排障\ndescription: 502/504 定位步骤\n---\n\n第一步：看 error.log\n',
    );
    const list = discover(root);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'nginx-triage', name: 'nginx 排障', description: '502/504 定位步骤' });
    expect(load(root, 'nginx-triage')).toContain('error.log');
    // frontmatter 本身不该再进正文
    expect(load(root, 'nginx-triage')).not.toContain('description:');
  });

  it('缺目录、非法 id、非目录条目都被安全忽略', () => {
    expect(discover(path.join(root, 'nope'))).toEqual([]);
    fs.mkdirSync(path.join(root, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(root, 'skills', 'README.md'), 'x');
    expect(discover(root)).toEqual([]);
    expect(load(root, '../etc')).toBe('');
    expect(load(root, 'not-exist')).toBe('');
  });

  it('文件没变化时命中缓存，不重复读取内容', () => {
    fs.mkdirSync(path.join(root, 'skills', 'a'), { recursive: true });
    fs.writeFileSync(path.join(root, 'skills', 'a', 'SKILL.md'), '---\nname: A\n---\nbody');
    const first = discover(root);
    expect(first).toHaveLength(1);
    const read = vi.spyOn(fs, 'readFileSync');
    expect(discover(root)).toBe(first);
    expect(read).not.toHaveBeenCalled();
  });

  it('修改技能内容时更新名称和描述，即使顶层目录时间没有变化', () => {
    const dir = path.join(root, 'skills');
    const file = path.join(dir, 'a', 'SKILL.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '---\nname: Before\ndescription: old\n---\nbody');
    expect(discover(root)[0].name).toBe('Before');
    const stamp = fs.statSync(dir).mtimeMs;
    fs.writeFileSync(file, '---\nname: After\ndescription: new description\n---\nbody');
    expect(fs.statSync(dir).mtimeMs).toBe(stamp);
    expect(discover(root)[0]).toEqual({ id: 'a', name: 'After', description: 'new description' });
  });

  it('在已有技能子目录中创建或删除正文时立即刷新可用列表', () => {
    const file = path.join(root, 'skills', 'a', 'SKILL.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    expect(discover(root)).toEqual([]);
    fs.writeFileSync(file, '---\nname: A\n---\nbody');
    expect(discover(root)).toHaveLength(1);
    fs.unlinkSync(file);
    expect(discover(root)).toEqual([]);
  });
});
