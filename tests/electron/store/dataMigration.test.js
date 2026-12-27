import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';

const require = createRequire(import.meta.url);
const { LogStore } = require('@/electron/logs/logStore');
const { migrateSideData, validateDataMove } = require('@/electron/store/dataMigration');
let root;
let fromDir;
let toDir;
let logStore;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-migration-'));
  fromDir = path.join(root, 'old');
  toDir = path.join(root, 'new');
  logStore = new LogStore({ dir: path.join(fromDir, 'logs') });
  logStore.info('test', 'old entry');
  await logStore.flush();
});

afterEach(async () => {
  await logStore.flush();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it('迁移枚举支持包含十五万个文件的子目录，保持原有遍历顺序', async () => {
  const filename = require.resolve('@/electron/store/dataMigration');
  const listFiles = compileFunction(fs.readFileSync(filename, 'utf8') + '\nreturn listFiles;',
    ['require', 'module'], { filename })(require, { exports: {} });
  const file = (name) => ({ name, isDirectory: () => false, isFile: () => true });
  const entries = Array.from({ length: 150000 }, (_, index) => file(String(index)));
  vi.spyOn(fs.promises, 'readdir').mockImplementation(async (dir) => dir === root
    ? [{ name: 'nested', isDirectory: () => true }, file('last')]
    : entries);
  const errors = [];
  const result = await listFiles(root, errors);
  expect(result).toHaveLength(150001);
  expect(result[0]).toBe(path.join('nested', '0'));
  expect(result[149999]).toBe(path.join('nested', '149999'));
  expect(result[150000]).toBe('last');
  expect(errors).toEqual([]);
});

it.each(['ai-sessions', 'ai-uploads', 'backgrounds', 'logs'])('附带目录 %s 下的目标不会遗失新库文件', async (side) => {
  toDir = path.join(fromDir, side, 'new-library');
  fs.mkdirSync(toDir, { recursive: true });
  const libraryFile = path.join(toDir, 'novoterminal.json');
  fs.writeFileSync(libraryFile, 'fixture library');
  expect(() => validateDataMove(fromDir, toDir)).toThrow(/overlaps/);
  await expect(migrateSideData({ fromDir, toDir, logStore })).rejects.toMatchObject({ code: 'STORE_PATH_OVERLAP' });
  expect(fs.readFileSync(libraryFile, 'utf8')).toBe('fixture library');
});

it('普通子目录仍可作为迁移目标，目录别名仍会识别为重叠', () => {
  expect(validateDataMove(fromDir, path.join(fromDir, 'ordinary', 'library'))).toBe(true);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(fromDir, alias, 'junction');
  expect(() => validateDataMove(fromDir, path.join(alias, 'ai-sessions', 'new-library'))).toThrow(/overlaps/);
});

it('会话目标目录不可用时保留原会话，继续迁移背景与日志', async () => {
  const file = path.join('ai-sessions', 'fixture.json');
  const background = path.join('backgrounds', 'fixture.png');
  for (const rel of [file, background]) {
    fs.mkdirSync(path.dirname(path.join(fromDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(fromDir, rel), rel);
  }
  fs.mkdirSync(toDir, { recursive: true });
  fs.writeFileSync(path.join(toDir, 'ai-sessions'), 'destination blocker');

  const result = await migrateSideData({ fromDir, toDir, logStore });
  expect(result.errors).toEqual([expect.objectContaining({ file: path.join(toDir, 'ai-sessions') })]);
  expect(fs.readFileSync(path.join(fromDir, file), 'utf8')).toBe(file);
  expect(fs.readFileSync(path.join(toDir, background), 'utf8')).toBe(background);
  expect(logStore.dir).toBe(path.join(toDir, 'logs'));
  expect((await logStore.list()).entries.map((row) => row.message)).toContain('old entry');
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
  expect((await logStore.list({ order: 'asc' })).entries.map((record) => record.message))
    .toEqual(['old entry', 'entry during copy', 'side data migrated']);
  expect(fs.existsSync(path.join(fromDir, 'logs', 'app.log'))).toBe(false);
});

it('目标日志在检查后出现时保留它和迁移失败的源日志', async () => {
  const copyFile = fs.promises.copyFile;
  vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce((from, to, flags) => {
    fs.writeFileSync(path.join(toDir, 'logs', 'app.log'), '{"time":1,"message":"existing destination entry"}\n');
    return copyFile(from, to, flags);
  });

  const result = await migrateSideData({ fromDir, toDir, logStore });
  expect(result.errors).toEqual([expect.objectContaining({ file: 'app.log' })]);
  expect(fs.readFileSync(path.join(fromDir, 'logs', 'app.log'), 'utf8')).toContain('old entry');
  expect((await logStore.list()).entries.map((record) => record.message)).toContain('existing destination entry');
});

it.each([false, true])('迁移期间保存的新会话内容不会被覆盖或删除（发布后写入 %s）', async (afterPublish) => {
  const relative = path.join('ai-sessions', 'a-workspace--workspace', 'ais-fixture.json');
  const source = path.join(fromDir, relative);
  const destination = path.join(toDir, relative);
  const link = fs.promises.link;
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, 'original question');
  vi.spyOn(fs.promises, 'link').mockImplementation(async (staged, target) => {
    if (target !== destination) return link(staged, target);
    if (afterPublish) await link(staged, target);
    const updated = target + '.new';
    fs.writeFileSync(updated, 'original question and new answer');
    fs.renameSync(updated, target);
    if (!afterPublish) return link(staged, target);
  });

  const result = await migrateSideData({ fromDir, toDir, logStore });
  expect(fs.readFileSync(destination, 'utf8')).toBe('original question and new answer');
  expect(fs.existsSync(source)).toBe(!afterPublish);
  expect(result.aiSessions.skipped).toBe(afterPublish ? 0 : 1);
  expect(fs.readdirSync(path.dirname(destination))).toEqual(['ais-fixture.json']);
});

it('不支持硬链接的目标目录仍能独占写入已校验的副本', async () => {
  const relative = path.join('ai-sessions', 'a-workspace--workspace', 'ais-fixture.json');
  const source = path.join(fromDir, relative);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  const contents = 'original question\n'.repeat(8000);
  fs.writeFileSync(source, contents);
  vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' }));
  const result = await migrateSideData({ fromDir, toDir, logStore });
  expect(result.errors).toEqual([]);
  expect(fs.readFileSync(path.join(toDir, relative), 'utf8')).toBe(contents);
  expect(fs.existsSync(source)).toBe(false);
});

it('附件冲突时保留原附件和引用它的会话，目标内容不被混配', async () => {
  const id = 'a'.repeat(32);
  const sessionPath = path.join('ai-sessions', 'workspace--ai', 'session.json');
  const payloadPath = path.join('ai-uploads', id + '-fixture.txt');
  const metaPath = path.join('ai-uploads', id + '.json');
  for (const [base, rel, contents] of [
    [fromDir, sessionPath, JSON.stringify({ draftAttachmentIds: [id] })],
    [fromDir, metaPath, JSON.stringify({ storedName: id + '-fixture.txt' })],
    [fromDir, payloadPath, 'new'],
    [toDir, payloadPath, 'old'],
  ]) {
    const file = path.join(base, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  const result = await migrateSideData({ fromDir, toDir, logStore });
  expect(result.attachments.skipped).toBe(1);
  expect(fs.existsSync(path.join(toDir, metaPath))).toBe(false);
  expect(fs.existsSync(path.join(toDir, sessionPath))).toBe(false);
  expect(fs.readFileSync(path.join(toDir, payloadPath), 'utf8')).toBe('old');
  expect(fs.readFileSync(path.join(fromDir, payloadPath), 'utf8')).toBe('new');
  expect(fs.existsSync(path.join(fromDir, metaPath))).toBe(true);
  expect(fs.existsSync(path.join(fromDir, sessionPath))).toBe(true);

  fs.writeFileSync(path.join(toDir, payloadPath), 'new');
  const retried = await migrateSideData({ fromDir, toDir, logStore });
  expect(retried.errors).toEqual([]);
  expect(fs.existsSync(path.join(toDir, sessionPath))).toBe(true);
  expect(fs.existsSync(path.join(toDir, metaPath))).toBe(true);
  expect(fs.existsSync(path.join(fromDir, metaPath))).toBe(false);
});

it('备用复制路径保留旧日志的修改时间，轮转窗口外的日志计入残留', async () => {
  const old = new Date('2020-01-01T00:00:00Z');
  const source = path.join(fromDir, 'logs', 'app.log.1');
  const leftover = path.join(fromDir, 'logs', 'app.log.' + (logStore.keepBackups + 1));
  fs.writeFileSync(source, '{"time":1,"message":"old backup"}');
  fs.writeFileSync(leftover, 'older log');
  fs.utimesSync(source, old, old);
  vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }));

  const result = await migrateSideData({ fromDir, toDir, logStore });
  expect(result.errors).toEqual([]);
  expect(fs.statSync(path.join(toDir, 'logs', 'app.log.1')).mtimeMs).toBe(old.getTime());
  expect(result.logs.remaining).toBe(1);
  expect(fs.readFileSync(leftover, 'utf8')).toBe('older log');
});

it('日志搬运中途失败时仍写出待落盘日志', async () => {
  const logDir = path.join(toDir, 'logs');
  await expect(logStore.moveDir(logDir, async () => {
    logStore.warn('test', 'entry during failed move');
    throw new Error('disk unavailable');
  })).rejects.toThrow('disk unavailable');
  expect((await logStore.list()).entries.map((record) => record.message)).toEqual(['entry during failed move']);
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
  expect((await logStore.list()).entries.map(({ message }) => message)).toContain('old entry');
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

it('按单个文件的时间合并两个日志链，保留两个链中时间最新的记录', async () => {
  const source = path.join(fromDir, 'logs');
  const destination = path.join(toDir, 'logs');
  fs.mkdirSync(destination, { recursive: true });
  logStore.keepBackups = 1;
  for (const [dir, name, day] of [
    [source, 'app.log', 4], [source, 'app.log.1', 1],
    [destination, 'app.log', 3], [destination, 'app.log.1', 2],
  ]) {
    const file = path.join(dir, name);
    const date = new Date(2025, 0, day);
    fs.writeFileSync(file, JSON.stringify({ message: String(day) }) + '\n');
    fs.utimesSync(file, date, date);
  }

  const result = await migrateSideData({ fromDir, toDir, logStore });
  expect(result.errors).toEqual([]);
  expect(fs.readFileSync(path.join(destination, 'app.log.1'), 'utf8')).toContain('"message":"3"');
  expect(fs.statSync(path.join(destination, 'app.log.1')).mtimeMs).toBe(new Date(2025, 0, 3).getTime());
  expect(fs.readFileSync(path.join(source, 'app.log.1'), 'utf8')).toContain('"message":"1"');
  expect(fs.readFileSync(path.join(result.logs.archiveDir, 'app.log'), 'utf8')).toContain('"message":"3"');
});
