import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { prepareBackgroundUpload, MAX_BYTES } from '@/electron/store/backgroundImage';

describe('prepareBackgroundUpload', () => {
  const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

  it('超大 Base64 在分配解码缓冲区之前拒绝', () => {
    const dataUrl = 'data:image/png;base64,' + 'A'.repeat(Math.ceil(MAX_BYTES / 3) * 4 + 16);
    const decode = vi.spyOn(Buffer, 'from');
    let error;
    let calls;
    try {
      try { prepareBackgroundUpload({ dataUrl }); } catch (caught) { error = caught; }
      calls = decode.mock.calls.filter((args) => args[1] === 'base64').length;
    } finally {
      decode.mockRestore();
    }
    expect(error).toMatchObject({ code: 'BG_TOO_LARGE' });
    expect(calls).toBe(0);
  });

  it('parses the data URL that the renderer sends', () => {
    const out = prepareBackgroundUpload({ name: 'wall.PNG', dataUrl: pngDataUrl });
    expect(out.ext).toBe('.png');
    expect(out.name).toMatch(/^bg-[a-f0-9-]{36}\.png$/);
    expect(Array.from(out.bytes.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it('still accepts raw ArrayBuffer payloads', () => {
    const src = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const out = prepareBackgroundUpload({ name: 'wall.png', data: src.buffer });
    expect(out.ext).toBe('.png');
    expect(Array.from(out.bytes)).toEqual([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  });

  it('honours the view offset when a TypedArray is passed', () => {
    const buf = new Uint8Array([9, 9, 5, 6, 7]).buffer;
    const view = new Uint8Array(buf, 2, 3);
    const out = prepareBackgroundUpload({ name: 'a.jpg', data: view });
    expect(Array.from(out.bytes)).toEqual([5, 6, 7]);
    expect(out.ext).toBe('.jpg');
  });

  it('normalises upper-case extensions and keeps the raw name out of the path', () => {
    const out = prepareBackgroundUpload({ name: 'C:\\shots\\../../x.PNG', data: new Uint8Array([1]) });
    expect(out.ext).toBe('.png');
    expect(out.name).not.toContain('/');
    expect(out.name).not.toContain('\\');
  });

  it('rejects empty payloads', () => {
    expect(() => prepareBackgroundUpload({ name: 'a.png', dataUrl: 'data:image/png;base64,' }))
      .toThrowError(expect.objectContaining({ code: 'BG_TYPE' }));
    expect(() => prepareBackgroundUpload({ name: 'a.png', data: new Uint8Array([]) }))
      .toThrowError(expect.objectContaining({ code: 'BG_EMPTY' }));
    expect(() => prepareBackgroundUpload(null)).toThrowError(expect.objectContaining({ code: 'BG_EMPTY' }));
    expect(() => prepareBackgroundUpload({ name: 'a.png', data: 'not-bytes' }))
      .toThrowError(expect.objectContaining({ code: 'BG_EMPTY' }));
  });

  it('rejects unsupported formats and non-image data URLs', () => {
    for (const name of ['a.exe', 'a.svg', 'a', '.png.exe']) {
      expect(() => prepareBackgroundUpload({ name, data: new Uint8Array([1]) }))
        .toThrowError(expect.objectContaining({ code: 'BG_TYPE' }));
    }
    expect(() => prepareBackgroundUpload({ name: 'a.png', dataUrl: 'data:text/html;base64,AAAA' }))
      .toThrowError(expect.objectContaining({ code: 'BG_TYPE' }));
  });

  it('accepts exactly the size limit and rejects one byte more', () => {
    const ok = prepareBackgroundUpload({ name: 'a.webp', data: new Uint8Array(MAX_BYTES) });
    expect(ok.bytes.length).toBe(MAX_BYTES);
    expect(() => prepareBackgroundUpload({ name: 'a.webp', data: new Uint8Array(MAX_BYTES + 1) }))
      .toThrowError(expect.objectContaining({ code: 'BG_TOO_LARGE' }));
  });
});

it('背景图一次只接收一张，后续上传替换草稿并保留已保存图片', async () => {
  const require = Module.createRequire(import.meta.url);
  const load = Module._load;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novo-background-'));
  const file = require.resolve('@/electron/ipc/app');
  const read = fs.promises.readdir;
  const reading = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const readdir = vi.spyOn(fs.promises, 'readdir').mockImplementationOnce(async (dir, ...args) => {
    reading.resolve();
    await resume.promise;
    return read(dir, ...args);
  });
  try {
    let register;
    try {
      Module._load = function (name, parent, ...args) {
        if (name === 'electron' && parent?.filename === file) return { ipcMain: { on() {} } };
        return load.call(this, name, parent, ...args);
      };
      register = require(file);
    } finally {
      Module._load = load;
      delete require.cache[file];
    }
    const handlers = new Map();
    const settings = { bgImage: 'saved.png' };
    register({
      handle: (name, fn) => handlers.set(name, fn),
      isMainWindow: () => true,
      store: { backgroundsDir: () => root, getSettings: () => settings },
      logger: { info: vi.fn() },
    });
    fs.writeFileSync(path.join(root, 'saved.png'), 'saved');
    fs.writeFileSync(path.join(root, 'stale.png'), 'stale');
    const upload = handlers.get('appearance:upload-bg-image');
    const image = { name: 'fixture.png', data: Uint8Array.of(1) };
    await expect(upload({}, image)).rejects.toMatchObject({ code: 'BG_IMAGE_EXISTS' });
    await expect(upload({}, { ...image, replace: true })).rejects.toMatchObject({ code: 'BG_IMAGE_EXISTS' });
    const payload = { ...image, removedCurrent: true };
    const pending = upload({}, payload);
    await reading.promise;
    try {
      await expect(upload({}, payload)).rejects.toMatchObject({ code: 'BG_UPLOAD_BUSY' });
    } finally {
      resume.resolve();
    }
    const first = await pending;
    const second = await upload({}, payload);
    expect(second.name).not.toBe(first.name);
    expect(fs.readdirSync(root).sort()).toEqual([second.name, 'saved.png'].sort());
    settings.bgImage = second.name;
    await handlers.get('appearance:clear-bg-image')({});
    expect(fs.readdirSync(root)).toEqual([second.name]);
  } finally {
    readdir.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
