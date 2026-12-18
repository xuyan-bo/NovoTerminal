import Module from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 测试里的 createRequire 走 Node 原生解析，这里补齐与 Vite 一致的 @/ 仓库根别名。
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request.startsWith('@/')) return resolveFilename.call(this, path.join(projectRoot, request.slice(2)), ...args);
  return resolveFilename.call(this, request, ...args);
};
