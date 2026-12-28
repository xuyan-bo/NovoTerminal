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

it('轮转复用保留文件的行索引和筛选结果，只扫描新增日志', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-log-index-'));
  const log = new LogStore({ dir, maxBytes: 1024, totalBytes: 3072 });
  const read = vi.spyOn(log, '_readRange');
  const filter = { level: 'warn', keyword: 'match' };
  try {
    log.warn('fixture', 'match discarded');
    await log.rotate();
    log.info('fixture', 'other older entry');
    log.warn('fixture', 'match older');
    await log.rotate();
    log.info('fixture', 'other recent entry');
    log.warn('fixture', 'match latest');
    expect((await log.list(filter)).total).toBe(3);
    await log.rotate();
    log.info('fixture', 'new current entry');
    read.mockClear();

    expect(await log.list(filter)).toMatchObject({
      total: 2, entries: [{ message: 'match latest' }, { message: 'match older' }],
    });
    const historyReads = read.mock.calls.filter(([file]) => file !== log.logFile);
    expect(historyReads.map(([file]) => file)).toEqual([log.logFile + '.1', log.logFile + '.2']);
    for (const [file, , length] of historyReads) expect(length).toBeLessThan(fs.statSync(file).size);
  } finally {
    await log.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('稀疏筛选分页跳过两组命中之间的大段日志', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-log-sparse-'));
  const log = new LogStore({ dir });
  const read = vi.spyOn(log, '_readRange');
  const filter = { keyword: 'selected', limit: 3 };
  try {
    log.info('fixture', 'selected oldest');
    for (let i = 0; i < 50; i++) log.info('fixture', 'x'.repeat(2048));
    log.info('fixture', 'selected newer');
    log.info('fixture', 'selected newest');
    await log.list(filter);
    read.mockClear();
    expect(await log.list(filter)).toMatchObject({
      total: 3,
      entries: [{ message: 'selected newest' }, { message: 'selected newer' }, { message: 'selected oldest' }],
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls.reduce((bytes, [, , length]) => bytes + length, 0)).toBeLessThan(1024);
  } finally {
    await log.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('损坏日志行不占分页位置，截断的尾行不吞掉下次写入', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-log-damaged-'));
  const log = new LogStore({ dir });
  try {
    fs.writeFileSync(log.logFile, '{"time":1,"message":"previous"}\ninvalid\n{"time":');
    expect(await log.list({ order: 'asc', limit: 1 })).toMatchObject({ total: 1, entries: [{ message: 'previous' }] });
    log.info('fixture', 'next');
    expect(await log.list({ order: 'asc', offset: 1, limit: 1 })).toMatchObject({ total: 2, entries: [{ message: 'next' }] });
  } finally {
    await log.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['retention', 'clear'])('轮转编号有缺口时仍清理适用的日志文件 (%s)', async (operation) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-log-gap-'));
  const log = new LogStore({ dir, maxBytes: 100, totalBytes: 400 });
  try {
    for (const name of ['app.log.1', 'app.log.3', 'app.log.6', 'unrelated.txt']) fs.writeFileSync(path.join(dir, name), name);
    if (operation === 'retention') await log.setTotalBytes(200);
    else await log.clear();
    const expected = operation === 'retention' ? ['app.log.1', 'unrelated.txt'] : ['unrelated.txt'];
    expect(fs.readdirSync(dir)).toEqual(expected);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
