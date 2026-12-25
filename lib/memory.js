'use strict';

/**
 * 项目记忆 + 技能清单（二期）：
 *   GET  /memory/list?workspaceId=&q=
 *   POST /memory/save   { workspaceId, id?, title, body, tags }
 *   POST /memory/delete { workspaceId, id }
 *   GET  /skills/list?workspaceId=
 *
 * 记忆存宿主数据目录 dshHome()/devtools-memory/<workspaceId 哈希>.json，
 * 不进工作区（免得被快照 / git 带走）；文件形状 { workspaceId, entries }，
 * 条目 { id, title, body, tags, createdAt, updatedAt }。写入走临时文件 +
 * rename 原子替换，目录 0700 / 文件 0600。q 是 title/body/tags 全文子串检索。
 *
 * 技能清单只读扫描 dshHome()/skills 与工作区 .dsh/skills 下的 SKILL.md
 * frontmatter（name/description），不执行、不安装。
 */

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { sendJson, dshHome, handle, fail, text, query, bodyJson } = require('./util.js');
const { findWorkspace } = require('./workspaces.js');
const snapshots = require('./snapshots.js');

const TITLE_MAX = 200;
const BODY_MAX = 32 * 1024;
const TAGS_MAX = 20;
const TAG_MAX = 50;
const ENTRIES_MAX = 1000;
const SKILLS_MAX = 200;

function memoryDir() {
  return path.join(dshHome(), 'devtools-memory');
}

function memoryFileFor(workspaceId) {
  const hash = createHash('sha256').update(String(workspaceId)).digest('hex').slice(0, 32);
  return path.join(memoryDir(), `${hash}.json`);
}

function readEntries(workspaceId) {
  try {
    const raw = JSON.parse(fs.readFileSync(memoryFileFor(workspaceId), 'utf8'));
    const entries = raw && Array.isArray(raw.entries) ? raw.entries : [];
    return entries.filter((entry) => entry && typeof entry === 'object' && text(entry.id));
  } catch {
    return [];
  }
}

function writeEntries(workspaceId, entries) {
  const dir = memoryDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = memoryFileFor(workspaceId);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ workspaceId, entries }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function publicEntry(entry) {
  return {
    id: text(entry.id),
    title: text(entry.title),
    body: typeof entry.body === 'string' ? entry.body : '',
    tags: Array.isArray(entry.tags) ? entry.tags.map(text).filter(Boolean) : [],
    createdAt: text(entry.createdAt),
    updatedAt: text(entry.updatedAt),
  };
}

function sortEntries(entries) {
  return [...entries].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

/** GET /memory/list?workspaceId=&q= */
async function handleMemoryList(ctx, req, res) {
  const params = query(req);
  const item = findWorkspace(ctx, params.get('workspaceId'));
  const q = text(params.get('q')).toLowerCase();
  let entries = readEntries(item.workspaceId).map(publicEntry);
  if (q) {
    entries = entries.filter((entry) => (
      entry.title.toLowerCase().includes(q)
      || entry.body.toLowerCase().includes(q)
      || entry.tags.some((tag) => tag.toLowerCase().includes(q))
    ));
  }
  sendJson(res, 200, { ok: true, workspaceId: item.workspaceId, entries: sortEntries(entries) });
}

function sanitizeTags(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw fail('BAD_REQUEST', 'tags 要是字符串数组');
  const tags = [];
  for (const item of raw) {
    const tag = text(item);
    if (!tag) continue;
    if (tag.length > TAG_MAX) throw fail('BAD_REQUEST', `单个 tag 上限 ${TAG_MAX} 字`);
    if (!tags.includes(tag)) tags.push(tag);
  }
  if (tags.length > TAGS_MAX) throw fail('BAD_REQUEST', `tags 最多 ${TAGS_MAX} 个`);
  return tags;
}

/** POST /memory/save { workspaceId, id?, title, body, tags }；带 id 是更新，不带是新建。 */
async function handleMemorySave(ctx, req, res) {
  const body = await bodyJson(req);
  const item = findWorkspace(ctx, body.workspaceId);
  const title = text(body.title);
  if (!title) throw fail('BAD_REQUEST', '需要 title');
  if (title.length > TITLE_MAX) throw fail('BAD_REQUEST', `title 上限 ${TITLE_MAX} 字`);
  const entryBody = typeof body.body === 'string' ? body.body : '';
  if (entryBody.length > BODY_MAX) throw fail('BAD_REQUEST', `body 上限 ${BODY_MAX} 字`);
  const tags = sanitizeTags(body.tags);

  const entries = readEntries(item.workspaceId).map(publicEntry);
  const now = new Date().toISOString();
  const id = text(body.id);
  let saved;
  if (id) {
    const index = entries.findIndex((entry) => entry.id === id);
    if (index === -1) throw fail('NOT_FOUND', '没有这条记忆');
    saved = { ...entries[index], title, body: entryBody, tags, updatedAt: now };
    entries[index] = saved;
  } else {
    if (entries.length >= ENTRIES_MAX) {
      throw fail('BAD_REQUEST', `这个工作区的记忆已达上限 ${ENTRIES_MAX} 条`);
    }
    saved = { id: randomUUID(), title, body: entryBody, tags, createdAt: now, updatedAt: now };
    entries.push(saved);
  }
  writeEntries(item.workspaceId, entries);
  sendJson(res, 200, { ok: true, workspaceId: item.workspaceId, entry: saved });
}

/** POST /memory/delete { workspaceId, id } */
async function handleMemoryDelete(ctx, req, res) {
  const body = await bodyJson(req);
  const item = findWorkspace(ctx, body.workspaceId);
  const id = text(body.id);
  if (!id) throw fail('BAD_REQUEST', '需要 id');
  const entries = readEntries(item.workspaceId).map(publicEntry);
  const next = entries.filter((entry) => entry.id !== id);
  if (next.length === entries.length) throw fail('NOT_FOUND', '没有这条记忆');
  writeEntries(item.workspaceId, next);
  sendJson(res, 200, { ok: true, workspaceId: item.workspaceId, deleted: id });
}

// ---------------------------------------------------------------- 技能清单

/** 解析 SKILL.md frontmatter 的 name/description（单行与 >- 折叠两种写法）。 */
function parseSkillFrontmatter(content) {
  const match = String(content || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const fields = { name: '', description: '' };
  if (!match) return fields;
  const lines = match[1].split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const field = lines[i].match(/^(name|description)\s*:\s*(.*)$/);
    if (!field) continue;
    let value = field[2].trim();
    if (value === '>-' || value === '>' || value === '|' || value === '|-') {
      const parts = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
        i += 1;
        parts.push(lines[i].trim());
      }
      value = parts.join(' ');
    }
    fields[field[1]] = value.replace(/^["']|["']$/g, '').trim();
  }
  return fields;
}

/** 扫一个 skills 根：<name>/SKILL.md 与顶层 *.md 两种布局都认。 */
function scanSkillsRoot(root, source) {
  const skills = [];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return skills;
  }
  for (const entry of entries) {
    if (skills.length >= SKILLS_MAX) break;
    let rel = '';
    let fallbackName = '';
    if (entry.isDirectory()) {
      rel = path.join(entry.name, 'SKILL.md');
      fallbackName = entry.name;
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      rel = entry.name;
      fallbackName = entry.name.replace(/\.md$/, '');
    } else {
      continue;
    }
    let content;
    try {
      const abs = path.join(root, rel);
      if (fs.statSync(abs).size > 256 * 1024) continue;
      content = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const fields = parseSkillFrontmatter(content);
    skills.push({
      name: fields.name || fallbackName,
      description: fields.description,
      source,
      path: rel.split(path.sep).join('/'),
    });
  }
  return skills;
}

/** GET /skills/list?workspaceId=（只读可视化，不执行技能） */
async function handleSkillsList(ctx, req, res) {
  const params = query(req);
  const target = await snapshots.resolveWorkspace(ctx, { workspaceId: params.get('workspaceId') });
  const skills = [
    ...scanSkillsRoot(path.join(dshHome(), 'skills'), 'dsh'),
    ...scanSkillsRoot(path.join(target.workspacePath, '.dsh', 'skills'), 'workspace'),
  ].sort((a, b) => a.name.localeCompare(b.name));
  sendJson(res, 200, { ok: true, workspaceId: target.workspaceId, skills });
}

module.exports = {
  handleMemoryList: handle(handleMemoryList),
  handleMemorySave: handle(handleMemorySave),
  handleMemoryDelete: handle(handleMemoryDelete),
  handleSkillsList: handle(handleSkillsList),
  // 测试用。
  memoryFileFor,
  parseSkillFrontmatter,
};
