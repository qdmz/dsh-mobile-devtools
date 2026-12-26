'use strict';

/**
 * 数据库只读查询：`/api/dsh-mobile-devtools/db/*`（一期第二版）。
 *
 * 路由（由 index.js 挂载，本文件只导出 handler）：
 *   GET  /db/connections          连接清单（永不含密码字段）
 *   POST /db/connections          保存连接 { id?, name, type, path? | host?, port?, database?, user?, credentialRef? }
 *   POST /db/connections/delete   { id }
 *   POST /db/tables               { connectionId }
 *   POST /db/schema               { connectionId, table }
 *   POST /db/query                { connectionId, sql, limit? }
 *   POST /db/export               { connectionId, sql } → { ok, csv, rows, columns, truncated }
 *
 * 安全边界：
 * - 连接配置存 `dshHome()/devtools-db.json`（0600，原子写），只存
 *   name/type/path/host/port/database/user/credentialRef，**绝不存密码明文**；
 *   请求体里带 password 字段直接拒，列表回包也只挑白名单字段（防手改配置文件泄漏）。
 * - MySQL/PostgreSQL 密码经环境变量（MYSQL_PWD / PGPASSWORD）传给系统 CLI，
 *   从凭据文件按 credentialRef 取，绝不进命令行参数 / 日志 / 回包。凭据文件约定
 *   （Companion 配置后落到这里，二选一）：
 *     1. `dshHome()/credentials.json`：{ "<credentialRef>": { "password": "…" } }
 *        （值也可以是纯字符串，或外层再包一层 { "credentials": { … } }）
 *     2. `dshHome()/credentials/<credentialRef>.json`：{ "password": "…" }，
 *        或 `dshHome()/credentials/<credentialRef>` 纯文本（首尾空白裁掉）。
 *   credentialRef 只许 [A-Za-z0-9._-]，不许路径分隔符；配了却读不到 → AUTH_FAILED，
 *   明确提示去 Companion 配置。没配 credentialRef 则无密码连接（本机 trust/peer 场景）。
 * - SQLite 文件必须落在某个已注册工作区目录内（保存时与每次使用时都校验，
 *   realpath 防软链逃逸），防任意文件读。
 * - 只读强制三层：① validateReadonlySql 静态拦截（注释/字符串剥离后判定，
 *   多语句一律拒，只许 SELECT / WITH…SELECT / EXPLAIN SELECT / SHOW / DESCRIBE）；
 *   ② 驱动层只读（node:sqlite readOnly 打开 + authorizer 只放行读动作；
 *   MySQL 会话 TRANSACTION READ ONLY；PostgreSQL default_transaction_read_only=on）；
 *   ③ 行数上限（默认 200、最大 1000，多取一行判 truncated）+ 10s 超时杀进程。
 * - 零新依赖：SQLite 用 node:sqlite（Node 22+ 内置，子进程里跑以便超时可杀），
 *   不可用时退系统 sqlite3 CLI；MySQL/PostgreSQL 用系统 mysql/psql CLI，
 *   CLI 不存在 → DB_UNAVAILABLE（需协调者在 util STATUS_BY_CODE 加 503 映射，
 *   未加时 handle() 兜底 500，前端只认 code 不受影响）。
 *
 * 回包形状：query → { ok, columns:[名], rows:[[值…]…], rowCount, truncated, limit }，
 * rows 是数组套数组（保列序与重名列）；SQLite 值带类型（BLOB 为
 * { type:'blob', base64 }，超安全整数的整数以字符串回），MySQL/PostgreSQL
 * 经 CLI 回字符串或 null。export 的 rows 是行数（数字），csv 为文本。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const { sendJson, handle, fail, text, bodyJson, dshHome } = require('./util.js');
const { listWorkspaces } = require('./workspaces.js');

const QUERY_TIMEOUT_MS = 10000;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;
const MAX_SQL_LENGTH = 20000;
const TYPES = new Set(['sqlite', 'mysql', 'postgres']);
const DEFAULT_PORTS = { mysql: 3306, postgres: 5432 };
/** 连接对象允许落盘 / 回包的字段白名单（密码永远不在里面）。 */
const CONNECTION_FIELDS = ['id', 'name', 'type', 'path', 'host', 'port', 'database', 'user', 'credentialRef', 'createdAt', 'updatedAt'];

/* ------------------------------------------------------------------ SQL 校验 */

/**
 * 把 SQL 里的注释、字符串字面量、引用标识符替换成占位符，留下可判定的「代码」。
 * 这样 `SELECT 'delete; drop'` 不误杀，`/*x*\/ DELETE …` 与 `-- 注释\nUPDATE …`
 * 也藏不住。处理 -- / # 行注释、/* *\/ 块注释（PostgreSQL 嵌套）、单引号
 * （'' 与 \' 转义）、双引号 / 反引号 / 方括号标识符、PostgreSQL $tag$ 美元引用。
 */
function stripSqlNoise(sql) {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1] || '';
    if (ch === '-' && next === '-') { // 行注释
      while (i < n && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '#') { // MySQL 行注释
      while (i < n && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') { // 块注释（可嵌套）
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth += 1; i += 2; } else if (sql[i] === '*' && sql[i + 1] === '/') { depth -= 1; i += 2; } else i += 1;
      }
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { // 字符串 / 引用标识符
      const quote = ch;
      i += 1;
      while (i < n) {
        if (sql[i] === '\\' && quote !== '`') { i += 2; continue; }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { i += 2; continue; }
          i += 1;
          break;
        }
        i += 1;
      }
      out += quote === "'" ? " '?' " : ' _id_ ';
      continue;
    }
    if (ch === '[') { // SQL Server 式标识符（SQLite 也认）
      i += 1;
      while (i < n && sql[i] !== ']') i += 1;
      i += 1;
      out += ' _id_ ';
      continue;
    }
    if (ch === '$') { // PostgreSQL 美元引用 $tag$…$tag$
      const match = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i));
      if (match) {
        const tag = match[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? n : end + tag.length;
        out += " '?' ";
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 任何位置出现即拒的写 / 危险关键词（INSERT/REPLACE 作字符串函数时除外，见下）。 */
const FORBIDDEN_KEYWORDS = [
  'UPDATE', 'DELETE', 'DROP', 'ALTER', 'CREATE', 'TRUNCATE', 'GRANT', 'REVOKE',
  'VACUUM', 'ATTACH', 'DETACH', 'PRAGMA', 'COPY', 'CALL', 'MERGE', 'REINDEX',
  'INTO', 'OUTFILE', 'DUMPFILE', 'HANDLER', 'LOCK', 'UNLOCK', 'SET', 'USE',
  'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'EXEC', 'EXECUTE', 'PREPARE',
  'CHECKPOINT', 'CLUSTER', 'COMMENT', 'DO', 'LOAD', 'INSTALL', 'RESET',
  // 能读 / 写任意文件的函数
  'LOAD_FILE', 'READFILE', 'WRITEFILE', 'LOAD_EXTENSION',
  'PG_READ_FILE', 'PG_READ_BINARY_FILE', 'PG_LS_DIR', 'LO_IMPORT', 'LO_EXPORT', 'DBLINK',
];

/**
 * 只读 SQL 校验（纯函数）。通过返回清理后的单条 SQL（去掉结尾分号），
 * 不通过抛 BAD_REQUEST。只许 SELECT / WITH…SELECT / EXPLAIN [选项] SELECT|WITH /
 * SHOW / DESCRIBE / DESC；多语句（分号后还有内容）一律拒。
 */
function validateReadonlySql(sql) {
  const raw = typeof sql === 'string' ? sql.trim() : '';
  if (!raw) throw fail('BAD_REQUEST', '需要 sql');
  if (raw.length > MAX_SQL_LENGTH) throw fail('BAD_REQUEST', 'sql 太长');
  const code = stripSqlNoise(raw);
  const trimmedCode = code.trim().replace(/;+\s*$/, '');
  if (!trimmedCode) throw fail('BAD_REQUEST', '需要 sql');
  if (trimmedCode.includes(';')) throw fail('BAD_REQUEST', '只许一条只读语句，不许多语句');
  // 反斜杠命令（psql 元命令 \copy 等）与 sqlite3 点命令不许混进来
  if (/^\s*[\\.]/.test(raw)) throw fail('BAD_REQUEST', '只许 SELECT 等只读语句');

  const words = trimmedCode.toUpperCase().match(/[A-Z_][A-Z0-9_]*/g) || [];
  const first = words[0] || '';
  const allowedFirst = new Set(['SELECT', 'WITH', 'EXPLAIN', 'SHOW', 'DESCRIBE', 'DESC']);
  if (!allowedFirst.has(first)) {
    throw fail('BAD_REQUEST', '只许只读查询（SELECT / WITH…SELECT / EXPLAIN SELECT / SHOW / DESCRIBE）');
  }
  if (first === 'WITH' && !words.includes('SELECT')) {
    throw fail('BAD_REQUEST', 'WITH 后面必须是 SELECT 查询');
  }
  if (first === 'EXPLAIN') {
    // 跳过 EXPLAIN [ (选项) ] [ANALYZE|VERBOSE|QUERY PLAN] 后必须是 SELECT / WITH
    const rest = trimmedCode.replace(/^EXPLAIN\b/i, '').trim().replace(/^\([^)]*\)/, '').trim();
    const restWords = rest.toUpperCase().match(/[A-Z_][A-Z0-9_]*/g) || [];
    let idx = 0;
    while (['ANALYZE', 'VERBOSE', 'QUERY', 'PLAN', 'COSTS', 'BUFFERS', 'FORMAT'].includes(restWords[idx])) idx += 1;
    if (!['SELECT', 'WITH'].includes(restWords[idx])) {
      throw fail('BAD_REQUEST', 'EXPLAIN 只许跟 SELECT 查询');
    }
  }
  const upper = ` ${trimmedCode.toUpperCase()} `;
  for (const keyword of FORBIDDEN_KEYWORDS) {
    // SHOW CREATE TABLE 是只读查看建表语句，放行这一处 CREATE。
    if (keyword === 'CREATE' && first === 'SHOW') continue;
    // ANALYZE 只在 EXPLAIN ANALYZE SELECT 里合法，已由上面的 EXPLAIN 判定兜住；
    // 其余位置的 ANALYZE（写统计信息）由 first 不在白名单 / 下面的检查拒掉。
    if (new RegExp(`\\b${keyword}\\b`).test(upper)) {
      throw fail('BAD_REQUEST', `只读查询不许出现 ${keyword}`);
    }
  }
  if (first !== 'EXPLAIN' && /\bANALYZE\b/.test(upper)) {
    throw fail('BAD_REQUEST', '只读查询不许出现 ANALYZE');
  }
  // INSERT / REPLACE 作 MySQL 字符串函数 INSERT(a,b,c,d) / REPLACE(a,b,c) 合法，
  // 作语句（后面不跟左括号）一律拒。
  for (const keyword of ['INSERT', 'REPLACE']) {
    const re = new RegExp(`\\b${keyword}\\b(\\s*\\()?`, 'g');
    let match;
    while ((match = re.exec(upper)) !== null) {
      if (!match[1]) throw fail('BAD_REQUEST', `只读查询不许出现 ${keyword}`);
    }
  }
  return raw.replace(/;+\s*$/, '').trim();
}

/* ------------------------------------------------------------------ CSV */

/** 单个单元格的 CSV 文本：含逗号 / 引号 / 换行才加引号，内部引号双写。 */
function csvCell(value) {
  if (value === null || value === undefined) return '';
  let textValue;
  if (value && typeof value === 'object' && value.type === 'blob' && typeof value.base64 === 'string') {
    textValue = value.base64;
  } else if (typeof value === 'object') {
    textValue = JSON.stringify(value);
  } else {
    textValue = String(value);
  }
  return /[",\r\n]/.test(textValue) ? `"${textValue.replace(/"/g, '""')}"` : textValue;
}

/**
 * columns + rows → CSV 文本（纯函数，CRLF 行尾）。rows 可为数组套数组，
 * 也可为对象数组（按 columns 取值）。
 */
function toCsv(columns, rows) {
  const lines = [(columns || []).map(csvCell).join(',')];
  for (const row of rows || []) {
    const cells = Array.isArray(row) ? row : (columns || []).map((col) => row && row[col]);
    lines.push(cells.map(csvCell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

/** RFC 4180 CSV 解析（psql --csv 输出用）：返回数组套数组。 */
function parseCsv(textValue) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  const src = String(textValue || '');
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i += 1; } else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else if (ch !== '\r') cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/* ------------------------------------------------------------------ 连接配置 */

function connectionsFile() {
  return path.join(dshHome(), 'devtools-db.json');
}

/** 只挑白名单字段，顺带保证回包 / 落盘永远不带密码类字段。 */
function publicConnection(entry) {
  const out = {};
  for (const field of CONNECTION_FIELDS) {
    if (entry && entry[field] !== undefined && entry[field] !== '') out[field] = entry[field];
  }
  return out;
}

function readConnections() {
  let raw;
  try {
    raw = fs.readFileSync(connectionsFile(), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw fail('DB_UNAVAILABLE', '读不到数据库连接配置');
  }
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : parsed.connections;
    if (!Array.isArray(list)) throw new Error('shape');
    return list.filter((entry) => entry && entry.id && TYPES.has(entry.type)).map(publicConnection);
  } catch {
    throw fail('DB_UNAVAILABLE', '数据库连接配置损坏，回电脑上检查 devtools-db.json');
  }
}

function writeConnections(list) {
  const file = connectionsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ connections: list.map(publicConnection) }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows 等无权限位 */ }
}

/** 路径是否落在某个已注册工作区目录内（realpath 后判定，防软链逃逸）。 */
function workspaceDirectories(ctx) {
  const dirs = [];
  for (const workspace of listWorkspaces(ctx)) {
    for (const dir of workspace.directories || [workspace.path]) {
      if (dir) dirs.push(dir);
    }
  }
  return dirs;
}

function isInsideDir(filePath, dir) {
  const rel = path.relative(dir, filePath);
  return rel !== '' && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel);
}

function realpathOrResolve(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/**
 * SQLite 路径归属校验：绝对路径直接判；相对路径按各工作区目录依次试，
 * 优先已存在的文件。返回落定的绝对路径，不在任何工作区内抛 PATH_OUTSIDE。
 */
function resolveSqlitePath(ctx, value) {
  const raw = text(value);
  if (!raw) throw fail('BAD_REQUEST', 'SQLite 连接需要 path');
  const dirs = workspaceDirectories(ctx);
  if (!dirs.length) throw fail('WORKSPACE_UNAVAILABLE', '取不到工作区清单，稍后再试');
  const candidates = path.isAbsolute(raw)
    ? [path.resolve(raw)]
    : dirs.map((dir) => path.resolve(dir, raw));
  let fallback = null;
  for (const candidate of candidates) {
    const realCandidate = realpathOrResolve(candidate);
    const inside = dirs.some((dir) => isInsideDir(realCandidate, realpathOrResolve(dir)));
    if (!inside) continue;
    if (fs.existsSync(candidate)) return candidate;
    if (!fallback) fallback = candidate;
  }
  if (fallback) return fallback;
  throw fail('PATH_OUTSIDE', 'SQLite 文件必须在已注册工作区目录内');
}

function cleanField(value, label, maxLength = 255) {
  const cleaned = text(value);
  if (cleaned.length > maxLength || /[\u0000-\u001f\u007f]/.test(cleaned)) {
    throw fail('BAD_REQUEST', `${label} 不合法`);
  }
  return cleaned;
}

/** 保存入参校验 + 归一化（不含 id/时间戳，由 handler 补）。 */
function validateConnectionInput(ctx, body) {
  if (body && ('password' in body || 'passwd' in body || 'pwd' in body)) {
    throw fail('BAD_REQUEST', '密码不经此接口保存：请在 Companion 里配置凭据，这里只填 credentialRef');
  }
  const name = cleanField(body && body.name, 'name', 64);
  if (!name) throw fail('BAD_REQUEST', '需要 name');
  const type = text(body && body.type).toLowerCase();
  if (!TYPES.has(type)) throw fail('BAD_REQUEST', 'type 只许 sqlite / mysql / postgres');
  const credentialRef = cleanField(body && body.credentialRef, 'credentialRef', 128);
  if (credentialRef && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(credentialRef)) {
    throw fail('BAD_REQUEST', 'credentialRef 只许字母、数字、点、下划线、连字符');
  }
  const entry = { name, type };
  if (credentialRef) entry.credentialRef = credentialRef;
  if (type === 'sqlite') {
    entry.path = resolveSqlitePath(ctx, body && body.path);
    let stat;
    try { stat = fs.statSync(entry.path); } catch { throw fail('NOT_FOUND', '这个 SQLite 文件不存在'); }
    if (!stat.isFile()) throw fail('BAD_REQUEST', 'SQLite path 必须是文件');
    return entry;
  }
  const host = cleanField(body && body.host, 'host') || '127.0.0.1';
  if (!/^[A-Za-z0-9._:\-[\]]+$/.test(host)) throw fail('BAD_REQUEST', 'host 不合法');
  const database = cleanField(body && body.database, 'database', 128);
  if (!database) throw fail('BAD_REQUEST', '需要 database');
  const user = cleanField(body && body.user, 'user', 128);
  if (!user) throw fail('BAD_REQUEST', '需要 user');
  let port = body && body.port !== undefined && body.port !== '' ? Number(body.port) : DEFAULT_PORTS[type];
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail('BAD_REQUEST', 'port 不合法');
  entry.host = host;
  entry.port = port;
  entry.database = database;
  entry.user = user;
  return entry;
}

function findConnection(body) {
  const id = text(body && (body.connectionId || body.id));
  if (!id) throw fail('BAD_REQUEST', '需要 connectionId');
  const entry = readConnections().find((item) => item.id === id);
  if (!entry) throw fail('NOT_FOUND', '没有这个数据库连接');
  return entry;
}

/* ------------------------------------------------------------------ 凭据 */

/** 按 credentialRef 从 dshHome 凭据文件取密码；取不到返回 null（值绝不外泄）。 */
function readCredentialPassword(credentialRef) {
  const home = dshHome();
  const fromValue = (value) => {
    if (typeof value === 'string' && value) return value;
    if (value && typeof value.password === 'string' && value.password) return value.password;
    return null;
  };
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(home, 'credentials.json'), 'utf8'));
    const table = parsed && parsed.credentials && typeof parsed.credentials === 'object' ? parsed.credentials : parsed;
    const found = table && fromValue(table[credentialRef]);
    if (found) return found;
  } catch { /* 文件不在或损坏，继续试单文件约定 */ }
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(home, 'credentials', `${credentialRef}.json`), 'utf8'));
    const found = fromValue(parsed);
    if (found) return found;
  } catch { /* 继续 */ }
  try {
    const plain = fs.readFileSync(path.join(home, 'credentials', credentialRef), 'utf8').trim();
    if (plain) return plain;
  } catch { /* 没有 */ }
  return null;
}

/** 连接的密码：没配 credentialRef 返回 null（无密码连接）；配了读不到抛 AUTH_FAILED。 */
function passwordFor(connection) {
  if (!connection.credentialRef) return null;
  const password = readCredentialPassword(connection.credentialRef);
  if (password === null) {
    throw fail('AUTH_FAILED', `读不到凭据「${connection.credentialRef}」，请在 Companion 里配置这个数据库的密码`);
  }
  return password;
}

/* ------------------------------------------------------------------ 执行层 */

/** 跑一个 CLI，统一 { code, stdout, stderr, error }；error: UNAVAILABLE / TIMEOUT / TOO_LARGE。 */
function runCli(command, args, { env, input, timeoutMs = QUERY_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const child = execFile(command, args, {
      env: env || process.env,
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'utf8',
      windowsHide: true,
    }, (error, stdout, stderr) => {
      const out = typeof stdout === 'string' ? stdout : '';
      const err = typeof stderr === 'string' ? stderr : '';
      if (!error) return resolve({ code: 0, error: null, stdout: out, stderr: err });
      if (error.code === 'ENOENT') return resolve({ code: -1, error: 'UNAVAILABLE', stdout: out, stderr: err });
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return resolve({ code: -1, error: 'TOO_LARGE', stdout: out, stderr: err });
      if (error.killed) return resolve({ code: -1, error: 'TIMEOUT', stdout: out, stderr: err });
      return resolve({ code: typeof error.code === 'number' ? error.code : -2, error: null, stdout: out, stderr: err });
    });
    if (input !== undefined) {
      child.stdin.on('error', () => { /* 子进程已退出 */ });
      child.stdin.end(input);
    }
  });
}

function clampLimit(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_LIMIT;
  return Math.min(Math.floor(parsed), MAX_LIMIT);
}

/** 把驱动错误翻成契约错误码；message 只取首行并截断，绝不带密码。 */
function classifyDbFailure(connection, stderr, password) {
  let message = String(stderr || '').split('\n').map((line) => line.trim()).filter(Boolean)[0] || '';
  if (password) message = message.split(password).join('***');
  message = message.slice(0, 300);
  if (/access denied|authentication failed|password authentication|no password supplied|permission denied/i.test(message)) {
    return fail('AUTH_FAILED', '数据库拒绝了登录，检查 Companion 里配置的凭据');
  }
  if (/can't connect|could not connect|connection refused|unknown host|name or service not known|no route to host|timed out|server has gone away|unknown database|does not exist/i.test(message)) {
    return fail('DB_UNAVAILABLE', message || '连不上数据库');
  }
  return fail('DB_QUERY_FAILED', message || '查询失败');
}

/**
 * node:sqlite 子进程 runner：stdin 收 { path, sql, limit, allowPragma }，
 * stdout 回一行 JSON { columns, rows }（rows 已多取一行供判 truncated）。
 * readOnly 打开 + authorizer 只放行 SELECT/READ/FUNCTION/RECURSIVE
 * （内部 schema 查询额外放行 PRAGMA），readfile/writefile/load_extension 函数拒。
 * node:sqlite 不可用时以退出码 42 告知父进程退 sqlite3 CLI。
 */
const SQLITE_RUNNER = `
'use strict';
let DatabaseSync; let constants;
try { ({ DatabaseSync, constants } = require('node:sqlite')); }
catch { process.exit(42); }
let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  try {
    const { path: file, sql, limit, allowPragma } = JSON.parse(input);
    const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
    try { if (db.enableDefensive) db.enableDefensive(true); } catch {}
    const allowed = new Set([constants.SQLITE_SELECT, constants.SQLITE_READ,
      constants.SQLITE_FUNCTION, constants.SQLITE_RECURSIVE, constants.SQLITE_TRANSACTION]);
    if (allowPragma) allowed.add(constants.SQLITE_PRAGMA);
    db.setAuthorizer((action, arg1, arg2) => {
      if (action === constants.SQLITE_FUNCTION
        && /^(readfile|writefile|load_extension)$/i.test(String(arg2 || ''))) return constants.SQLITE_DENY;
      return allowed.has(action) ? constants.SQLITE_OK : constants.SQLITE_DENY;
    });
    const stmt = db.prepare(sql);
    stmt.setReturnArrays(true);
    try { stmt.setReadBigInts(true); } catch {}
    const columns = stmt.columns().map((col) => col.name);
    const rows = [];
    for (const row of stmt.iterate()) {
      rows.push(row.map((value) => {
        if (typeof value === 'bigint') {
          return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
            ? Number(value) : String(value);
        }
        if (value instanceof Uint8Array) return { type: 'blob', base64: Buffer.from(value).toString('base64') };
        return value;
      }));
      if (rows.length > limit) break;
    }
    db.close();
    process.stdout.write(JSON.stringify({ columns, rows }));
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: String((error && error.message) || error) }));
    process.exitCode = 3;
  }
});
`;

async function runSqlite(connection, sql, limit, { allowPragma = false } = {}) {
  const result = await runCli(process.execPath, ['-e', SQLITE_RUNNER], {
    input: JSON.stringify({ path: connection.path, sql, limit, allowPragma }),
  });
  if (result.error === 'TIMEOUT') throw fail('TIMEOUT', '查询超时了（10 秒），缩小范围再试');
  if (result.error === 'TOO_LARGE') throw fail('DB_QUERY_FAILED', '结果太大，缩小范围再试');
  if (result.code !== 42 && result.error !== 'UNAVAILABLE') {
    let parsed = null;
    try { parsed = JSON.parse(result.stdout); } catch { /* 下面统一报错 */ }
    if (parsed && !parsed.error) return parsed;
    throw classifyDbFailure(connection, (parsed && parsed.error) || result.stderr, null);
  }
  // node:sqlite 不可用 → 系统 sqlite3 CLI 兜底（-readonly 只读打开，-json 输出）
  const cli = await runCli('sqlite3', ['-readonly', '-json', '-batch', '--', connection.path, sql]);
  if (cli.error === 'UNAVAILABLE') {
    throw fail('DB_UNAVAILABLE', '这台电脑上没有可用的 SQLite 驱动（需要 Node 22+ 或 sqlite3 命令）');
  }
  if (cli.error === 'TIMEOUT') throw fail('TIMEOUT', '查询超时了（10 秒），缩小范围再试');
  if (cli.code !== 0) throw classifyDbFailure(connection, cli.stderr, null);
  let objects = [];
  try { objects = cli.stdout.trim() ? JSON.parse(cli.stdout) : []; } catch { throw fail('DB_QUERY_FAILED', '查询结果解析失败'); }
  const columns = objects.length ? Object.keys(objects[0]) : [];
  const rows = objects.slice(0, limit + 1).map((obj) => columns.map((col) => (obj[col] === undefined ? null : obj[col])));
  return { columns, rows };
}

/** mysql --xml 输出解析：<row><field name="c">v</field><field name="n" xsi:nil="true"/></row> */
function parseMysqlXml(xml) {
  const decode = (value) => value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const columns = [];
  const rows = [];
  const rowRe = /<row>([\s\S]*?)<\/row>/g;
  let rowMatch;
  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const fields = [];
    const fieldRe = /<field name="([^"]*)"(?:\s+xsi:nil="true"\s*\/>|>([\s\S]*?)<\/field>)/g;
    let fieldMatch;
    while ((fieldMatch = fieldRe.exec(rowMatch[1])) !== null) {
      if (rows.length === 0) columns.push(decode(fieldMatch[1]));
      fields.push(fieldMatch[2] === undefined ? null : decode(fieldMatch[2]));
    }
    rows.push(fields);
  }
  return { columns, rows };
}

async function runMysql(connection, sql, limit) {
  const password = passwordFor(connection);
  const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
  if (password !== null) env.MYSQL_PWD = password;
  else delete env.MYSQL_PWD;
  const result = await runCli('mysql', [
    '--protocol=TCP',
    `--host=${connection.host}`,
    `--port=${connection.port || DEFAULT_PORTS.mysql}`,
    `--user=${connection.user}`,
    `--database=${connection.database}`,
    '--connect-timeout=5',
    '--init-command=SET SESSION TRANSACTION READ ONLY',
    '--xml', '--batch',
    '--execute', sql,
  ], { env });
  if (result.error === 'UNAVAILABLE') throw fail('DB_UNAVAILABLE', '这台电脑上没有 mysql 命令，装了 MySQL 客户端才能查');
  if (result.error === 'TIMEOUT') throw fail('TIMEOUT', '查询超时了（10 秒），缩小范围再试');
  if (result.error === 'TOO_LARGE') throw fail('DB_QUERY_FAILED', '结果太大，缩小范围再试');
  if (result.code !== 0) throw classifyDbFailure(connection, result.stderr, password);
  const parsed = parseMysqlXml(result.stdout);
  return { columns: parsed.columns, rows: parsed.rows.slice(0, limit + 1) };
}

const PG_NULL_MARKER = '__DSH_NULL__';

async function runPostgres(connection, sql, limit) {
  const password = passwordFor(connection);
  const env = {
    ...process.env,
    LC_ALL: 'C',
    LANG: 'C',
    PGCONNECT_TIMEOUT: '5',
    PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=10000',
  };
  if (password !== null) env.PGPASSWORD = password;
  else delete env.PGPASSWORD;
  const result = await runCli('psql', [
    '-X', '--no-psqlrc',
    `--host=${connection.host}`,
    `--port=${connection.port || DEFAULT_PORTS.postgres}`,
    `--username=${connection.user}`,
    `--dbname=${connection.database}`,
    '-v', 'ON_ERROR_STOP=1',
    '--csv',
    '-P', `null=${PG_NULL_MARKER}`,
    '--command', sql,
  ], { env });
  if (result.error === 'UNAVAILABLE') throw fail('DB_UNAVAILABLE', '这台电脑上没有 psql 命令，装了 PostgreSQL 客户端才能查');
  if (result.error === 'TIMEOUT') throw fail('TIMEOUT', '查询超时了（10 秒），缩小范围再试');
  if (result.error === 'TOO_LARGE') throw fail('DB_QUERY_FAILED', '结果太大，缩小范围再试');
  if (result.code !== 0) throw classifyDbFailure(connection, result.stderr, password);
  const parsed = parseCsv(result.stdout);
  if (!parsed.length) return { columns: [], rows: [] };
  const [columns, ...dataRows] = parsed;
  const rows = dataRows.slice(0, limit + 1)
    .map((row) => columns.map((_, index) => (row[index] === PG_NULL_MARKER || row[index] === undefined ? null : row[index])));
  return { columns, rows };
}

/**
 * 在一个连接上跑一条已校验（或内部生成）的只读 SQL。
 * 返回 { columns, rows, truncated }，rows 已按 limit 截断。
 * SQLite 每次使用前复核文件仍在已注册工作区内。
 */
async function runQuery(ctx, connection, sql, limit, options = {}) {
  let result;
  if (connection.type === 'sqlite') {
    const checked = { ...connection, path: resolveSqlitePath(ctx, connection.path) };
    result = await runSqlite(checked, sql, limit, options);
  } else if (connection.type === 'mysql') {
    result = await runMysql(connection, sql, limit);
  } else {
    result = await runPostgres(connection, sql, limit);
  }
  const truncated = result.rows.length > limit;
  return { columns: result.columns, rows: result.rows.slice(0, limit), truncated };
}

/** SQL 字符串字面量转义（内部拼 information_schema 查询用）。 */
function sqlLiteral(value) {
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

/* ------------------------------------------------------------------ handlers */

async function handleDbConnectionsList(ctx, req, res) {
  sendJson(res, 200, { ok: true, connections: readConnections().map(publicConnection) });
}

async function handleDbConnectionSave(ctx, req, res) {
  const body = await bodyJson(req);
  const entry = validateConnectionInput(ctx, body);
  const list = readConnections();
  const now = new Date().toISOString();
  const requestedId = text(body && body.id);
  const existingIndex = requestedId ? list.findIndex((item) => item.id === requestedId) : -1;
  if (requestedId && existingIndex === -1) throw fail('NOT_FOUND', '没有这个数据库连接');
  const nameTaken = list.some((item, index) => index !== existingIndex
    && item.name.toLowerCase() === entry.name.toLowerCase());
  if (nameTaken) throw fail('BAD_REQUEST', '已有同名连接，换个名字');
  let saved;
  if (existingIndex >= 0) {
    saved = { ...entry, id: requestedId, createdAt: list[existingIndex].createdAt || now, updatedAt: now };
    list[existingIndex] = saved;
  } else {
    saved = { ...entry, id: crypto.randomBytes(8).toString('hex'), createdAt: now, updatedAt: now };
    list.push(saved);
  }
  writeConnections(list);
  sendJson(res, 200, { ok: true, connection: publicConnection(saved) });
}

async function handleDbConnectionDelete(ctx, req, res) {
  const body = await bodyJson(req);
  const id = text(body && (body.id || body.connectionId));
  if (!id) throw fail('BAD_REQUEST', '需要 id');
  const list = readConnections();
  const next = list.filter((item) => item.id !== id);
  if (next.length === list.length) throw fail('NOT_FOUND', '没有这个数据库连接');
  writeConnections(next);
  sendJson(res, 200, { ok: true, deleted: id, connections: next.map(publicConnection) });
}

async function handleDbTables(ctx, req, res) {
  const body = await bodyJson(req);
  const connection = findConnection(body);
  let tables;
  if (connection.type === 'sqlite') {
    const { rows } = await runQuery(ctx, connection,
      "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
      MAX_LIMIT);
    tables = rows.map(([name, type]) => ({ name, type }));
  } else if (connection.type === 'mysql') {
    const { rows } = await runQuery(ctx, connection,
      'SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME',
      MAX_LIMIT);
    tables = rows.map(([name, type]) => ({ name, type: /VIEW/i.test(String(type)) ? 'view' : 'table' }));
  } else {
    const { rows } = await runQuery(ctx, connection,
      "SELECT schemaname, tablename, 'table' FROM pg_catalog.pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') "
      + "UNION ALL SELECT schemaname, viewname, 'view' FROM pg_catalog.pg_views WHERE schemaname NOT IN ('pg_catalog', 'information_schema') "
      + 'ORDER BY 1, 2',
      MAX_LIMIT);
    tables = rows.map(([schema, name, type]) => ({ name, schema, type }));
  }
  sendJson(res, 200, { ok: true, tables });
}

async function handleDbSchema(ctx, req, res) {
  const body = await bodyJson(req);
  const connection = findConnection(body);
  const table = cleanField(body && body.table, 'table', 255);
  if (!table) throw fail('BAD_REQUEST', '需要 table');
  let columns;
  if (connection.type === 'sqlite') {
    // 先确认表在清单里，再拼 PRAGMA（标识符双引号转义），不拿用户输入直接拼。
    const { rows: tableRows } = await runQuery(ctx, connection,
      "SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
      MAX_LIMIT);
    const found = tableRows.find(([name]) => name === table);
    if (!found) throw fail('NOT_FOUND', '没有这张表');
    const quoted = `"${table.replace(/"/g, '""')}"`;
    const { rows } = await runQuery(ctx, connection, `PRAGMA table_info(${quoted})`, MAX_LIMIT, { allowPragma: true });
    columns = rows.map(([, name, type, notNull, defaultValue, pk]) => ({
      name,
      type: type || '',
      nullable: !notNull,
      defaultValue: defaultValue === undefined ? null : defaultValue,
      primaryKey: Number(pk) > 0,
    }));
    sendJson(res, 200, { ok: true, table, columns, definition: found[1] || null });
    return;
  }
  if (connection.type === 'mysql') {
    const { rows } = await runQuery(ctx, connection,
      'SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA '
      + 'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() '
      + `AND TABLE_NAME = ${sqlLiteral(table)} ORDER BY ORDINAL_POSITION`,
      MAX_LIMIT);
    if (!rows.length) throw fail('NOT_FOUND', '没有这张表');
    columns = rows.map(([name, type, nullable, defaultValue, key]) => ({
      name,
      type: type || '',
      nullable: String(nullable).toUpperCase() === 'YES',
      defaultValue: defaultValue === undefined ? null : defaultValue,
      primaryKey: String(key).toUpperCase() === 'PRI',
    }));
  } else {
    const dot = table.lastIndexOf('.');
    const schema = dot > 0 ? table.slice(0, dot) : null;
    const tableName = dot > 0 ? table.slice(dot + 1) : table;
    const schemaFilter = schema ? ` AND table_schema = ${sqlLiteral(schema)}` : '';
    const { rows } = await runQuery(ctx, connection,
      'SELECT column_name, data_type, is_nullable, column_default '
      + 'FROM information_schema.columns '
      + `WHERE table_name = ${sqlLiteral(tableName)}${schemaFilter} `
      + "AND table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY ordinal_position",
      MAX_LIMIT);
    if (!rows.length) throw fail('NOT_FOUND', '没有这张表');
    columns = rows.map(([name, type, nullable, defaultValue]) => ({
      name,
      type: type || '',
      nullable: String(nullable).toUpperCase() === 'YES',
      defaultValue: defaultValue === undefined ? null : defaultValue,
      primaryKey: false,
    }));
  }
  sendJson(res, 200, { ok: true, table, columns });
}

async function handleDbQuery(ctx, req, res) {
  const body = await bodyJson(req);
  const connection = findConnection(body);
  const sql = validateReadonlySql(body && body.sql);
  const limit = clampLimit(body && body.limit);
  const result = await runQuery(ctx, connection, sql, limit);
  sendJson(res, 200, {
    ok: true,
    columns: result.columns,
    rows: result.rows,
    rowCount: result.rows.length,
    truncated: result.truncated,
    limit,
  });
}

async function handleDbExport(ctx, req, res) {
  const body = await bodyJson(req);
  const connection = findConnection(body);
  const sql = validateReadonlySql(body && body.sql);
  const limit = clampLimit(body && body.limit === undefined ? MAX_LIMIT : body.limit);
  const result = await runQuery(ctx, connection, sql, limit);
  sendJson(res, 200, {
    ok: true,
    csv: toCsv(result.columns, result.rows),
    rows: result.rows.length,
    columns: result.columns,
    truncated: result.truncated,
  });
}

module.exports = {
  handleDbConnectionsList: handle(handleDbConnectionsList),
  handleDbConnectionSave: handle(handleDbConnectionSave),
  handleDbConnectionDelete: handle(handleDbConnectionDelete),
  handleDbTables: handle(handleDbTables),
  handleDbSchema: handle(handleDbSchema),
  handleDbQuery: handle(handleDbQuery),
  handleDbExport: handle(handleDbExport),
  // 纯函数（测试 / 复用）
  validateReadonlySql,
  stripSqlNoise,
  toCsv,
  parseCsv,
  parseMysqlXml,
  clampLimit,
};
