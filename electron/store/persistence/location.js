const fs = require('fs');
const path = require('path');
const { app } = require('electron');

function defaultDataDir() {
  return path.join(app.getPath('userData'), 'data');
}

// Sidecar in the default dir recording the active data directory, so a custom
// location survives restarts (the real DB may live elsewhere).
function pointerFile() {
  return path.join(defaultDataDir(), 'location');
}
function resolveActiveFile() {
  const defaultFile = path.join(defaultDataDir(), 'novoterminal.json');
  let dir;
  try {
    dir = fs.readFileSync(pointerFile(), 'utf8').trim();
  } catch (_) {
    return defaultFile;
  }
  const target = dir && path.join(dir, 'novoterminal.json');
  return target && target !== defaultFile && (fs.existsSync(target) || fs.existsSync(target + '.bak')) ? target : defaultFile;
}

function writePointer(file) {
  const dir = defaultDataDir();
  fs.mkdirSync(dir, { recursive: true });
  const ptr = pointerFile();
  if (path.dirname(file) === dir) {
    fs.rmSync(ptr, { force: true });
    return;
  }
  const tmp = ptr + '.tmp';
  try {
    fs.writeFileSync(tmp, path.dirname(file), 'utf8');
    fs.renameSync(tmp, ptr);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
    throw error;
  }
}

module.exports = { resolveActiveFile, writePointer };
