import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { LogStore } = require('../../../electron/logs/logStore');
const { migrateSideData } = require('../../../electron/store/dataMigration');
let root;
let fromDir;
let toDir;
let logStore;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-migration-'));
  fromDir = path.join(root, 'old');
  toDir = path.join(root, 'new');
  logStore = new LogStore({ dir: path.join(fromDir, 'logs') });
  logStore.info('test', 'old entry');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it('迁移期间写入的日志在复制完成后按顺序落到新目录', async () => {
  const copyFile = fs.promises.copyFile;
  vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce((from, to, flags) => {
    logStore.info('test', 'entry during copy');
    return copyFile(from, to, flags);
  });

  const result = await migrateSideData({ fromDir, toDir, logStore });
  expect(result.errors).toEqual([]);
  expect(logStore.dir).toBe(path.join(toDir, 'logs'));
  expect(logStore.list({ order: 'asc' }).entries.map((record) => record.message))
    .toEqual(['old entry', 'entry during copy', 'side data migrated']);
  expect(fs.existsSync(path.join(fromDir, 'logs', 'app.log'))).toBe(false);
});

it('目标日志在检查后出现时保留它和迁移失败的源日志', async () => {
  const copyFile = fs.promises.copyFile;
  vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce((from, to, flags) => {
    fs.writeFileSync(to, '{"time":1,"message":"existing destination entry"}\n');
    return copyFile(from, to, flags);
  });

  const result = await migrateSideData({ fromDir, toDir, logStore });
  expect(result.errors).toEqual([expect.objectContaining({ file: 'app.log' })]);
  expect(fs.readFileSync(path.join(fromDir, 'logs', 'app.log'), 'utf8')).toContain('old entry');
  expect(logStore.list().entries.map((record) => record.message)).toContain('existing destination entry');
});

it('日志搬运中途失败时仍写出待落盘日志', async () => {
  const logDir = path.join(toDir, 'logs');
  await expect(logStore.moveDir(logDir, async () => {
    logStore.warn('test', 'entry during failed move');
    throw new Error('disk unavailable');
  })).rejects.toThrow('disk unavailable');
  expect(logStore.list().entries.map((record) => record.message)).toEqual(['entry during failed move']);
  expect(fs.readFileSync(path.join(fromDir, 'logs', 'app.log'), 'utf8')).toContain('old entry');
});

it('报告附带数据目录不可读，同时迁移仍可读取的日志', async () => {
  const blocked = path.join(fromDir, 'ai-uploads');
  const readdir = fs.promises.readdir;
  vi.spyOn(fs.promises, 'readdir').mockImplementation((dir, opts) => {
    if (dir === blocked) return Promise.reject(Object.assign(new Error('access denied'), { code: 'EACCES' }));
    return readdir(dir, opts);
  });

  const result = await migrateSideData({ fromDir, toDir, logStore });
  expect(result.errors).toEqual([{ file: blocked, reason: 'access denied' }]);
  expect(logStore.list().entries.map(({ message }) => message)).toContain('old entry');
});

it.each([true, false])('合并时归档目标原有日志，并保留超出窗口的源日志（源较新 %s）', async (sourceFirst) => {
  const source = path.join(fromDir, 'logs');
  const destination = path.join(toDir, 'logs');
  fs.mkdirSync(destination, { recursive: true });
  const names = Array.from({ length: 1 + logStore.keepBackups }, (_item, i) => i ? `app.log.${i}` : 'app.log');
  const newer = new Date('2025-01-02T00:00:00Z');
  const older = new Date('2025-01-01T00:00:00Z');
  for (const name of names) {
    fs.writeFileSync(path.join(source, name), JSON.stringify({ message: `source ${name}` }) + '\n');
    fs.writeFileSync(path.join(destination, name), JSON.stringify({ message: `destination ${name}` }) + '\n');
    const sourceTime = sourceFirst ? newer : older;
    const destinationTime = sourceFirst ? older : newer;
    fs.utimesSync(path.join(source, name), sourceTime, sourceTime);
    fs.utimesSync(path.join(destination, name), destinationTime, destinationTime);
  }

  const result = await migrateSideData({ fromDir, toDir, logStore });
  expect(result.errors).toEqual([]);
  expect(result.logs.files).toBe(names.length);
  expect(path.dirname(result.logs.archiveDir)).toBe(destination);
  for (const name of names) {
    expect(fs.readFileSync(path.join(result.logs.archiveDir, name), 'utf8')).toContain(`destination ${name}`);
    expect(fs.readFileSync(path.join(destination, name), 'utf8')).toContain(`${sourceFirst ? 'source' : 'destination'} ${name}`);
    expect(fs.existsSync(path.join(source, name))).toBe(!sourceFirst);
  }
});

it('归档中途失败时保留源日志，并恢复已移走的目标日志', async () => {
  const destination = path.join(toDir, 'logs');
  fs.mkdirSync(destination, { recursive: true });
  fs.writeFileSync(path.join(destination, 'app.log'), '{"message":"destination entry"}\n');
  fs.writeFileSync(path.join(destination, 'app.log.1'), '{"message":"destination backup"}\n');
  const rename = fs.promises.rename;
  vi.spyOn(fs.promises, 'rename').mockImplementation((from, to) => {
    if (from === path.join(destination, 'app.log.1')) return Promise.reject(new Error('file in use'));
    return rename(from, to);
  });

  const result = await migrateSideData({ fromDir, toDir, logStore });
  expect(result.errors).toEqual([{ file: destination, reason: 'file in use' }]);
  expect(fs.readFileSync(path.join(destination, 'app.log'), 'utf8')).toContain('destination entry');
  expect(fs.readFileSync(path.join(destination, 'app.log.1'), 'utf8')).toContain('destination backup');
  expect(fs.readFileSync(path.join(fromDir, 'logs', 'app.log'), 'utf8')).toContain('old entry');
});
