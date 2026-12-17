import { describe, it, expect } from 'vitest';
import { prepareBackgroundUpload, MAX_BYTES } from '../../../electron/store/backgroundImage';

describe('prepareBackgroundUpload', () => {
  const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

  it('parses the data URL that the renderer sends', () => {
    const out = prepareBackgroundUpload({ name: 'wall.PNG', dataUrl: pngDataUrl });
    expect(out.ext).toBe('.png');
    expect(out.name).toMatch(/^bg-\d+\.png$/);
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
