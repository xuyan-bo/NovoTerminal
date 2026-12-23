import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { LogStore } = require('@/electron/logs/logStore');

it('日志正文与 meta 使用相同脱敏规则，循环引用不会导致记录丢失', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-log-meta-'));
  const log = new LogStore({ dir });
  const shared = { status: 'ready' };
  const meta = { password: 'fixture-only', first: shared, second: shared };
  meta.self = meta;
  meta.array = [meta];
  try {
    expect(() => log.warn('fixture', 'API_KEY=fixture-only', meta)).not.toThrow();
    const { entries } = await log.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      message: 'API_KEY=[redacted]',
      meta: { password: '[redacted]', first: shared, second: shared, self: '[circular]', array: ['[circular]'] },
    });
    expect(fs.readFileSync(log.logFile, 'utf8')).not.toContain('fixture-only');
  } finally {
    await log.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('清理部分日志失败时报告错误，并清理其余可删除文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-log-clear-'));
  const log = new LogStore({ dir });
  log.info('fixture', 'old entry');
  await log.rotate();
  log.info('fixture', 'current entry');
  const rm = fs.rmSync;
  const locked = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
    if (file === log.logFile) throw Object.assign(new Error('file is in use'), { code: 'EPERM' });
    return rm(file, options);
  });
  try {
    await expect(log.clear()).rejects.toMatchObject({ code: 'LOG_CLEAR_FAILED' });
    expect((await log.list()).entries.map((entry) => entry.message)).toEqual(['current entry']);
  } finally {
    locked.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('日志批量落盘，查询、轮转和清理按写入顺序执行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-log-batch-'));
  const onNew = vi.fn();
  const log = new LogStore({ dir, onNew });
  const append = vi.spyOn(fs.promises, 'appendFile');
  try {
    for (let i = 0; i < 100; i++) log.info('fixture', `entry ${i}`);
    expect(append).not.toHaveBeenCalled();
    expect(onNew).not.toHaveBeenCalled();
    const rotating = log.rotate();
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(onNew.mock.calls[0][0]).toHaveLength(100);
    log.info('fixture', 'after rotate');
    const listing = log.list({ limit: 2 });
    const clearing = log.clear();
    log.info('fixture', 'after clear');
    await rotating;
    expect((await listing).entries.map(({ message }) => message)).toEqual(['after rotate', 'entry 99']);
    await clearing;
    expect((await log.list()).entries.map(({ message }) => message)).toEqual(['after clear']);
    expect(append).toHaveBeenCalledTimes(3);
  } finally {
    await log.flush();
    append.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('同一批日志跨越多个轮转文件时保留最近记录的顺序', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-log-rotation-'));
  const log = new LogStore({ dir, maxBytes: 1, totalBytes: 3 });
  try {
    for (let i = 0; i < 5; i++) log.info('fixture', String(i));
    expect((await log.list({ order: 'asc' })).entries.map(({ message }) => message)).toEqual(['2', '3', '4']);
  } finally {
    await log.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
