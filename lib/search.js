'use strict';

/**
 * 代码搜索面板：`/api/dsh-mobile-devtools/search`（一期第二版）。
 *
 * 路由（由 index.js 挂载，本文件只导出 handler）：
 *   GET /search?workspaceId=&q=&type=&dir=&limit=&regex=
 *     q      搜索词（必填，默认按字面量找；regex=1 时按正则）
 *     type   文件扩展名过滤，如 js 或 js,ts（可带点）
 *     dir    工作区内子目录（相对路径，或工作区内的绝对路径；缺省整个工作区）
 *     limit  结果上限，默认 200、最大 500
 *   → { ok, results: [{ path, line, text }], truncated, engine }
 *     path 相对工作区根，line 为 1 起行号，engine 为 ripgrep / grep。
 *
 * 引擎：ripgrep 优先（rg --json，尊重 .gitignore、跳过二进制），
 * 没有 rg 退 grep -rnI（排除 .git / node_modules）。两者都没有 →
 * SEARCH_UNAVAILABLE（需协调者在 util STATUS_BY_CODE 加 503 映射，
 * 未加时 handle() 兜底 500，前端只认 code 不受影响）。
 *
 * 边界：workspaceId 必须在已注册工作区清单里（findWorkspace）；
 * dir 必须落在该工作区目录内（realpath 防软链逃逸）；搜索词只作参数数组
 * 传给 rg/grep（-e 之后），不进 shell；流式收集，凑满 limit+1 条立即杀进程
 * （truncated=true），8 秒超时同理——已有部分结果就回部分结果并标 truncated，
 * 一条都没有才报 TIMEOUT。单行文本截到 1000 字符。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { sendJson, handle, fail, text, query, repoTargetPath } = require('./util.js');
const { findWorkspace } = require('./workspaces.js');

const SEARCH_TIMEOUT_MS = 8000;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;
const MAX_TEXT_LENGTH = 1000;

function clampLimit(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_LIMIT;
  return Math.min(Math.floor(parsed), MAX_LIMIT);
}

/** type 参数 → 扩展名数组（小写、无点）；不合法抛 BAD_REQUEST。 */
function parseTypes(value) {
  const raw = text(value);
  if (!raw) return [];
  const types = raw.split(',').map((item) => item.trim().replace(/^\./, '').toLowerCase()).filter(Boolean);
  if (!types.length || types.length > 20 || types.some((item) => !/^[a-z0-9][a-z0-9_-]*$/.test(item))) {
    throw fail('BAD_REQUEST', 'type 只许扩展名，如 js 或 js,ts');
  }
  return [...new Set(types)];
}

/** 结果路径归一化：去掉 ./ 前缀、反斜杠转正斜杠。 */
function normalizeResultPath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function trimLineText(value) {
  const line = String(value || '').replace(/\r?\n$/, '').replace(/\r$/, '');
  return line.length > MAX_TEXT_LENGTH ? `${line.slice(0, MAX_TEXT_LENGTH)}…` : line;
}

/**
 * 解析 rg --json 输出（纯函数）：入参可为整段文本或行数组，
 * 只取 type=match 的行，回 [{ path, line, text }]（path 相对搜索目录）。
 */
function parseRgJson(input) {
  const lines = Array.isArray(input) ? input : String(input || '').split('\n');
  const results = [];
  for (const line of lines) {
    if (!line || !line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (!event || event.type !== 'match' || !event.data) continue;
    const data = event.data;
    const rawPath = data.path && (data.path.text
      || (data.path.bytes ? Buffer.from(data.path.bytes, 'base64').toString('utf8') : ''));
    const rawText = data.lines && (data.lines.text
      || (data.lines.bytes ? Buffer.from(data.lines.bytes, 'base64').toString('utf8') : ''));
    if (!rawPath || !Number.isInteger(data.line_number)) continue;
    results.push({
      path: normalizeResultPath(rawPath),
      line: data.line_number,
      text: trimLineText(rawText),
    });
  }
  return results;
}

/** 解析 grep -rn 输出行（纯函数）：path:line:text。 */
function parseGrepLines(input) {
  const lines = Array.isArray(input) ? input : String(input || '').split('\n');
  const results = [];
  for (const line of lines) {
    if (!line) continue;
    const match = /^(.+?):(\d+):(.*)$/.exec(line.replace(/\r$/, ''));
    if (!match) continue;
    results.push({
      path: normalizeResultPath(match[1]),
      line: Number(match[2]),
      text: trimLineText(match[3]),
    });
  }
  return results;
}

function realpathOrResolve(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/**
 * 把 dir 参数落到工作区内的真实目录上，返回 { baseDir, searchDir, relPrefix }：
 * baseDir 是所属工作区目录（结果 path 相对它），relPrefix 是 searchDir 相对
 * baseDir 的前缀（'' 或 'sub/dir/'）。
 */
function resolveSearchDir(workspace, dirParam) {
  const directories = (workspace.directories && workspace.directories.length
    ? workspace.directories : [workspace.path]).filter(Boolean);
  if (!directories.length) throw fail('WORKSPACE_UNAVAILABLE', '这个工作区没有目录');
  const raw = text(dirParam);
  let baseDir = directories[0];
  let searchDir = baseDir;
  if (raw && raw !== '.') {
    if (path.isAbsolute(raw)) {
      const resolved = path.resolve(raw);
      const owner = directories.find((dir) => {
        const rel = path.relative(realpathOrResolve(dir), realpathOrResolve(resolved));
        return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
      });
      if (!owner) throw fail('PATH_OUTSIDE', 'dir 必须在工作区内');
      baseDir = owner;
      searchDir = resolved;
    } else {
      // repoTargetPath 拒绝对路径与任何 .. 段
      searchDir = path.join(baseDir, ...repoTargetPath(raw).split('/'));
    }
  }
  const realBase = realpathOrResolve(baseDir);
  const realSearch = realpathOrResolve(searchDir);
  const rel = path.relative(realBase, realSearch);
  if (rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) {
    throw fail('PATH_OUTSIDE', 'dir 必须在工作区内');
  }
  let stat;
  try { stat = fs.statSync(searchDir); } catch { throw fail('NOT_FOUND', '这个目录不存在'); }
  if (!stat.isDirectory()) throw fail('BAD_REQUEST', 'dir 必须是目录');
  return {
    baseDir,
    searchDir,
    relPrefix: rel ? `${rel.split(path.sep).join('/')}/` : '',
  };
}

/**
 * 流式跑搜索引擎：逐行喂给 parseLine（返回结果对象或 null），
 * 收集到 limit+1 条或超时即杀进程。resolve { results, truncated, code, stderr, error }
 * error: UNAVAILABLE（命令不存在）/ TIMEOUT（超时且无结果时由调用方判）。
 */
function runSearchEngine(command, args, cwd, limit, parseLine) {
  return new Promise((resolve) => {
    const results = [];
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let buffer = '';
    const child = spawn(command, args, { cwd, windowsHide: true, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } });
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ results, stderr, ...outcome });
    };
    const kill = () => {
      try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
      setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }, 500).unref();
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, SEARCH_TIMEOUT_MS);
    const feed = (line) => {
      const parsed = parseLine(line);
      if (!parsed) return;
      results.push(parsed);
      if (results.length > limit) kill();
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        feed(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        if (results.length > limit) { buffer = ''; break; }
      }
      // 单行异常长（压缩文件等）直接丢弃，避免内存膨胀
      if (buffer.length > 1024 * 1024) buffer = '';
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { if (stderr.length < 8192) stderr += chunk; });
    child.on('error', (error) => {
      finish({ code: -1, error: error && error.code === 'ENOENT' ? 'UNAVAILABLE' : 'FAILED' });
    });
    child.on('close', (code) => {
      if (buffer) feed(buffer);
      finish({ code: typeof code === 'number' ? code : -1, error: timedOut ? 'TIMEOUT' : null });
    });
  });
}

async function handleSearch(ctx, req, res) {
  const params = query(req);
  const workspace = findWorkspace(ctx, params.get('workspaceId'));
  const q = params.get('q') || '';
  if (!q.trim()) throw fail('BAD_REQUEST', '需要 q 搜索词');
  if (q.length > 500) throw fail('BAD_REQUEST', '搜索词太长');
  const useRegex = ['1', 'true'].includes(text(params.get('regex')).toLowerCase());
  const types = parseTypes(params.get('type'));
  const limit = clampLimit(params.get('limit'));
  const { searchDir, relPrefix } = resolveSearchDir(workspace, params.get('dir'));

  const rgArgs = ['--json', '--line-number', '--max-filesize', '2M'];
  if (!useRegex) rgArgs.push('--fixed-strings');
  for (const type of types) rgArgs.push('--glob', `*.${type}`);
  rgArgs.push('--regexp', q, '--', '.');

  let engine = 'ripgrep';
  let outcome = await runSearchEngine('rg', rgArgs, searchDir, limit,
    (line) => parseRgJson([line])[0] || null);
  if (outcome.error === 'UNAVAILABLE') {
    engine = 'grep';
    const grepArgs = ['-rnI', useRegex ? '-E' : '-F',
      '--exclude-dir=.git', '--exclude-dir=node_modules'];
    for (const type of types) grepArgs.push(`--include=*.${type}`);
    grepArgs.push('-e', q, '--', '.');
    outcome = await runSearchEngine('grep', grepArgs, searchDir, limit,
      (line) => parseGrepLines([line])[0] || null);
    if (outcome.error === 'UNAVAILABLE') {
      throw fail('SEARCH_UNAVAILABLE', '这台电脑上没有 ripgrep 也没有 grep，装一个才能搜索');
    }
  }
  if (outcome.error === 'TIMEOUT' && !outcome.results.length) {
    throw fail('TIMEOUT', '搜索超时了（8 秒），缩小目录或加 type 过滤再试');
  }
  // rg/grep 退出码 1 = 没命中（正常）；2 = 出错。已有结果时回部分结果。
  if (outcome.code > 1 && !outcome.results.length && outcome.error !== 'TIMEOUT') {
    if (/regex|error parsing|invalid regular expression/i.test(outcome.stderr)) {
      throw fail('BAD_REQUEST', '搜索表达式不合法');
    }
    throw fail('SEARCH_FAILED', '搜索失败，回电脑上看一下');
  }
  const truncated = outcome.results.length > limit || outcome.error === 'TIMEOUT';
  const results = outcome.results.slice(0, limit).map((item) => ({
    path: relPrefix + item.path,
    line: item.line,
    text: item.text,
  }));
  sendJson(res, 200, { ok: true, results, truncated, engine });
}

module.exports = {
  handleSearch: handle(handleSearch),
  // 纯函数（测试 / 复用）
  parseRgJson,
  parseGrepLines,
  parseTypes,
  clampLimit,
};
