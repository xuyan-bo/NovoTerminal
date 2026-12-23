/**
 * 背景图上传的字节处理。
 *
 * 渲染端用 FileReader 把文件读成 data URL 传过来：字符串能可靠穿过 contextBridge，
 * 比裸 ArrayBuffer 稳（跨桥对二进制类型支持不一致，曾出现主进程收到空数据）。
 * 这里解析 data URL、校验大小与格式，文件名一律由主进程生成，
 * 渲染端给的原始名字只用来取扩展名。
 *
 * 单独成文件是为了能脱离 Electron 运行时做单元测试。
 */
const { randomUUID } = require('node:crypto');

const MAX_BYTES = 20 * 1024 * 1024;
const EXT_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;
const DATA_URL_RE = /^data:image\/(png|jpe?g|webp|gif|bmp);base64,([A-Za-z0-9+/=]+)$/i;

function fail(message, code) {
  return Object.assign(new Error(message), { code });
}

function toBuffer(data) {
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Buffer.isBuffer(data)) return data;
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/** 校验并生成落盘用的文件名；不合法直接抛带 code 的错误，供渲染端提示 */
function prepareBackgroundUpload(payload) {
  const p = payload || {};
  let bytes = null;
  let ext = '';

  if (typeof p.dataUrl === 'string' && p.dataUrl) {
    const dataUrl = p.dataUrl.trim();
    if (dataUrl.length > Math.ceil(MAX_BYTES / 3) * 4 + 'data:image/jpeg;base64,'.length) {
      throw fail('background image too large', 'BG_TOO_LARGE');
    }
    const matchedDataUrl = DATA_URL_RE.exec(dataUrl);
    if (!matchedDataUrl) throw fail('unsupported background image', 'BG_TYPE');
    bytes = Buffer.from(matchedDataUrl[2], 'base64');
    ext = '.' + matchedDataUrl[1].toLowerCase();
  } else {
    bytes = toBuffer(p.data);
    if (!bytes) throw fail('empty background image', 'BG_EMPTY');
    const matchedExt = EXT_RE.exec(String(p.name || ''));
    if (!matchedExt) throw fail('unsupported background image', 'BG_TYPE');
    ext = '.' + matchedExt[1].toLowerCase();
  }

  if (!bytes.length) throw fail('empty background image', 'BG_EMPTY');
  if (bytes.length > MAX_BYTES) throw fail('background image too large', 'BG_TOO_LARGE');
  return { bytes, ext, name: `bg-${randomUUID()}${ext}` };
}

module.exports = { MAX_BYTES, prepareBackgroundUpload };
