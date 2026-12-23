/**
 * 技能（skill）：数据目录下 skills/<id>/SKILL.md，frontmatter 写 name 与 description。
 *
 * 常驻提示只放 id/name/description 三行，模型判断任务相关后再用 skill 工具取正文——
 * 这样运维领域的玩法（nginx 排障、集群发布、日志定位）可以随手加文件扩展，
 * 不必把每套流程都塞进 system 提示，也不必为改一段说明发一次版本。
 */
const fs = require('fs');
const path = require('path');

/** 正文上限：一段技能说明再长也不该把一轮上下文顶掉。 */
const MAX_BODY = 60000;
/** 按技能文件元数据缓存正文解析，目录时间不反映子文件的修改。 */
const cache = new Map();

/** 极简 frontmatter 解析：只认单行 key: value，够用了，不引入 YAML 依赖。 */
function parseFrontMatter(text) {
  const src = String(text || '');
  if (!src.startsWith('---')) return { meta: {}, body: src };
  const end = src.indexOf('\n---', 3);
  if (end < 0) return { meta: {}, body: src };
  const meta = {};
  for (const line of src.slice(3, end).split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at <= 0) continue;
    const key = line.slice(0, at).trim().toLowerCase();
    if (!key) continue;
    let value = line.slice(at + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    meta[key] = value;
  }
  return { meta, body: src.slice(end + 4).replace(/^\r?\n/, '') };
}

/** 技能目录：<数据目录>/skills。目录不存在就当作没有技能，不主动创建。 */
function dirOf(dataDir) {
  return path.join(String(dataDir || ''), 'skills');
}

/** 列出可用技能：按 id 排序，只返回提示词需要的三个字段。 */
function discover(dataDir) {
  const dir = dirOf(dataDir);
  if (!dataDir) return [];
  const hit = cache.get(dir);
  const list = [];
  const files = new Map();
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    cache.delete(dir);
    return [];
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    if (!/^[A-Za-z0-9_-]{1,60}$/.test(id)) continue;
    try {
      const filename = path.join(dir, id, 'SKILL.md');
      const stat = fs.statSync(filename);
      const signature = [stat.mtimeMs, stat.ctimeMs, stat.size, stat.ino].join(':');
      let record = hit?.files.get(id);
      if (!record || record.signature !== signature) {
        const { meta } = parseFrontMatter(fs.readFileSync(filename, 'utf8'));
        record = { signature, skill: {
          id,
          name: String(meta.name || id).slice(0, 80),
          description: String(meta.description || '').slice(0, 300),
        } };
      }
      files.set(id, record);
      list.push(record.skill);
    } catch (_) {
      continue;
    }
  }
  const result = hit && hit.list.length === list.length && list.every((skill, index) => skill === hit.list[index]) ? hit.list : list;
  cache.set(dir, { files, list: result });
  return result;
}

/** 取一个技能的正文（去掉 frontmatter）；id 不合法或读不到都返回空串。 */
function load(dataDir, id) {
  const safe = String(id || '');
  if (!dataDir || !/^[A-Za-z0-9_-]{1,60}$/.test(safe)) return '';
  try {
    const text = fs.readFileSync(path.join(dirOf(dataDir), safe, 'SKILL.md'), 'utf8');
    return parseFrontMatter(text).body.trim().slice(0, MAX_BODY);
  } catch (_) {
    return '';
  }
}

module.exports = { discover, load, dirOf };
