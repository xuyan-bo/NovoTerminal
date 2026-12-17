import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { LogStore } = require('../../../electron/logs/logStore');

it('清理部分日志失败时报告错误，并清理其余可删除文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-log-clear-'));
  const log = new LogStore({ dir });
  log.info('fixture', 'old entry');
  log.rotate();
  log.info('fixture', 'current entry');
  const rm = fs.rmSync;
  const locked = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
    if (file === log.logFile) throw Object.assign(new Error('file is in use'), { code: 'EPERM' });
    return rm(file, options);
  });
  try {
    expect(() => log.clear()).toThrow(expect.objectContaining({ code: 'LOG_CLEAR_FAILED' }));
    expect(log.list().entries.map((entry) => entry.message)).toEqual(['current entry']);
  } finally {
    locked.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
