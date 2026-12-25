'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../lib/db.js');
const search = require('../lib/search.js');

let root;
let workspaceDir;
let ctx;
let sqliteId;

function fakeCtx(dirs) {
  const registry = {
    list: () => dirs.map((dir, index) => ({
      id: `ws-${index}`,
      title: path.basename(dir),
      path: dir,
    })),
    environments: new Map(),
  };
  return { get: (key) => (key === 'workspaceRegistry' ? registry : null) };
}

/** 把 handler 跑成 { status, body }，与 devtools.test.cjs 同口径。 */
async function call(handler, { method = 'GET', url = '/', body } = {}) {
  const req = { method, url, body, headers: {}, on() {} };
  let status = 0;
  let text = '';
  const res = {
    headersSent: false,
    writeHead(code) { status = code; this.headersSent = true; },
    end(chunk) { text = chunk ? String(chunk) : ''; },
  };
  await handler(ctx, req, res);
  return { status, body: text ? JSON.parse(text) : null };
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-devtools-db-search-'));
  workspaceDir = path.join(root, 'ws');
  fs.mkdirSync(path.join(workspaceDir, 'sub'), { recursive: true });
  process.env.DSH_HOME = path.join(root, 'dsh-home');
  ctx = fakeCtx([workspaceDir]);

  // SQLite 样例库：建表插数据（用 node:sqlite，与被测驱动同一条路）
  const { DatabaseSync } = require('node:sqlite');
  const sample = new DatabaseSync(path.join(workspaceDir, 'sample.db'));
  sample.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT)');
  const insert = sample.prepare('INSERT INTO users (id, name, note) VALUES (?, ?, ?)');
  insert.run(1, 'Alice', 'plain');
  insert.run(2, 'Bob, Jr.', 'has "quote"');
  insert.run(3, 'Carol', 'line1\nline2');
  sample.close();

  // 搜索样例文件
  fs.writeFileSync(path.join(workspaceDir, 'a.js'), 'const needle = 1;\n// needle again\n');
  fs.writeFileSync(path.join(workspaceDir, 'b.txt'), 'needle in text\n');
  fs.writeFileSync(path.join(workspaceDir, 'sub', 'c.js'), 'needle in sub\n');
  fs.writeFileSync(path.join(workspaceDir, 'sub', 'd.md'), 'nothing here\n');
});

after(() => {
  delete process.env.DSH_HOME;
  fs.rmSync(root, { recursive: true, force: true });
});

test('db: 保存 SQLite 连接 / 列表不含密码 / 配置文件 0600', async () => {
  const saved = await call(db.handleDbConnectionSave, {
    method: 'POST',
    body: { name: '样例库', type: 'sqlite', path: path.join(workspaceDir, 'sample.db') },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.ok, true);
  sqliteId = saved.body.connection.id;
  assert.ok(sqliteId);

  const listed = await call(db.handleDbConnectionsList);
  assert.equal(listed.body.connections.length, 1);
  assert.equal(listed.body.connections[0].name, '样例库');
  assert.ok(!('password' in listed.body.connections[0]));

  const configFile = path.join(process.env.DSH_HOME, 'devtools-db.json');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
  }
  assert.ok(!fs.readFileSync(configFile, 'utf8').includes('password'));
});

test('db: 保存校验——密码字段拒、工作区外路径拒、同名拒', async () => {
  let res = await call(db.handleDbConnectionSave, {
    method: 'POST',
    body: { name: 'x', type: 'mysql', host: '127.0.0.1', database: 'd', user: 'u', password: 'secret' },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'BAD_REQUEST');

  const outside = path.join(root, 'outside.db');
  fs.writeFileSync(outside, '');
  res = await call(db.handleDbConnectionSave, {
    method: 'POST',
    body: { name: 'outside', type: 'sqlite', path: outside },
  });
  assert.equal(res.body.error.code, 'PATH_OUTSIDE');

  res = await call(db.handleDbConnectionSave, {
    method: 'POST',
    body: { name: '样例库', type: 'sqlite', path: 'sample.db' },
  });
  assert.equal(res.body.error.code, 'BAD_REQUEST');
});

test('db: tables / schema / query / limit 截断', async () => {
  let res = await call(db.handleDbTables, { method: 'POST', body: { connectionId: sqliteId } });
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.tables, [{ name: 'users', type: 'table' }]);

  res = await call(db.handleDbSchema, { method: 'POST', body: { connectionId: sqliteId, table: 'users' } });
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.columns.map((col) => col.name), ['id', 'name', 'note']);
  assert.equal(res.body.columns[0].primaryKey, true);
  assert.equal(res.body.columns[1].nullable, false);

  res = await call(db.handleDbSchema, { method: 'POST', body: { connectionId: sqliteId, table: 'nope' } });
  assert.equal(res.body.error.code, 'NOT_FOUND');

  res = await call(db.handleDbQuery, {
    method: 'POST',
    body: { connectionId: sqliteId, sql: 'SELECT id, name FROM users ORDER BY id' },
  });
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.columns, ['id', 'name']);
  assert.deepEqual(res.body.rows, [[1, 'Alice'], [2, 'Bob, Jr.'], [3, 'Carol']]);
  assert.equal(res.body.truncated, false);

  res = await call(db.handleDbQuery, {
    method: 'POST',
    body: { connectionId: sqliteId, sql: 'SELECT id FROM users ORDER BY id', limit: 2 },
  });
  assert.equal(res.body.rows.length, 2);
  assert.equal(res.body.truncated, true);
});

test('db: 写语句经 handler 拦截且数据未被改', async () => {
  for (const sql of [
    'INSERT INTO users VALUES (9, \'x\', \'y\')',
    'DROP TABLE users',
    'SELECT 1; DELETE FROM users',
    '/* disguise */ UPDATE users SET name = \'x\'',
  ]) {
    const res = await call(db.handleDbQuery, { method: 'POST', body: { connectionId: sqliteId, sql } });
    assert.equal(res.body.ok, false, sql);
    assert.equal(res.body.error.code, 'BAD_REQUEST', sql);
  }
  const check = await call(db.handleDbQuery, {
    method: 'POST',
    body: { connectionId: sqliteId, sql: 'SELECT COUNT(*) AS n FROM users' },
  });
  assert.deepEqual(check.body.rows, [[3]]);
});

test('db: validateReadonlySql 纯函数——拦截与放行', () => {
  const blocked = [
    'INSERT INTO t VALUES (1)',
    'insert into t values (1)',
    'UPDATE t SET a = 1',
    'DELETE FROM t',
    'DROP TABLE t',
    'ALTER TABLE t ADD COLUMN c INT',
    'CREATE TABLE t (a INT)',
    'TRUNCATE TABLE t',
    'GRANT ALL ON t TO u',
    'REPLACE INTO t VALUES (1)',
    'VACUUM',
    'ATTACH \'other.db\' AS other',
    'PRAGMA journal_mode = WAL',
    'SELECT 1; SELECT 2',
    'SELECT 1; DROP TABLE t',
    '-- comment\nDELETE FROM t',
    '# comment\nUPDATE t SET a = 1',
    '/* outer /* inner */ still comment */ DELETE FROM t',
    'WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x',
    'WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x',
    'EXPLAIN DELETE FROM t',
    'EXPLAIN ANALYZE UPDATE t SET a = 1',
    'SELECT * INTO OUTFILE \'/tmp/x\' FROM t',
    'SELECT load_file(\'/etc/passwd\')',
    'SELECT readfile(\'/etc/passwd\')',
    '\\copy t TO \'/tmp/x\'',
    '',
    '   ',
  ];
  for (const sql of blocked) {
    assert.throws(() => db.validateReadonlySql(sql),
      (error) => error.code === 'BAD_REQUEST', sql);
  }
  const allowed = [
    'SELECT * FROM users',
    'select id from users where name = \'delete; drop table users\'',
    'SELECT * FROM users;',
    '-- leading comment\nSELECT 1',
    '/* comment */ SELECT 1',
    'WITH x AS (SELECT 1 AS a) SELECT * FROM x',
    'EXPLAIN SELECT * FROM users',
    'EXPLAIN QUERY PLAN SELECT * FROM users',
    'EXPLAIN ANALYZE SELECT * FROM users',
    'SHOW TABLES',
    'SHOW CREATE TABLE users',
    'DESCRIBE users',
    'DESC users',
    'SELECT REPLACE(name, \'a\', \'b\') FROM users',
    'SELECT * FROM "users" WHERE "name" = \'x\'',
  ];
  for (const sql of allowed) {
    assert.equal(typeof db.validateReadonlySql(sql), 'string', sql);
  }
  assert.equal(db.validateReadonlySql('SELECT 1;'), 'SELECT 1');
});

test('db: toCsv 转义与 export 回包', async () => {
  assert.equal(
    db.toCsv(['a', 'b'], [[1, 'x,y'], [2, 'say "hi"'], [3, 'l1\nl2'], [4, null]]),
    'a,b\r\n1,"x,y"\r\n2,"say ""hi"""\r\n3,"l1\nl2"\r\n4,\r\n',
  );
  const res = await call(db.handleDbExport, {
    method: 'POST',
    body: { connectionId: sqliteId, sql: 'SELECT id, name, note FROM users ORDER BY id' },
  });
  assert.equal(res.body.ok, true);
  assert.equal(res.body.rows, 3);
  assert.match(res.body.csv, /^id,name,note\r\n/);
  assert.match(res.body.csv, /"Bob, Jr\."/);
  assert.match(res.body.csv, /"has ""quote"""/);
  assert.match(res.body.csv, /"line1\nline2"/);
});

test('db: MySQL 凭据读不到 AUTH_FAILED；无凭据连不上 DB_UNAVAILABLE', async () => {
  // 无 MySQL 样例环境：只测凭据缺失与 CLI 缺失/连不上两条报错路径。
  let res = await call(db.handleDbConnectionSave, {
    method: 'POST',
    body: {
      name: 'mysql-cred', type: 'mysql', host: '127.0.0.1', port: 3306,
      database: 'app', user: 'reader', credentialRef: 'mysql-reader',
    },
  });
  assert.equal(res.body.ok, true);
  const credId = res.body.connection.id;
  res = await call(db.handleDbQuery, { method: 'POST', body: { connectionId: credId, sql: 'SELECT 1' } });
  assert.equal(res.body.error.code, 'AUTH_FAILED');
  assert.match(res.body.error.message, /Companion/);

  res = await call(db.handleDbConnectionSave, {
    method: 'POST',
    body: {
      name: 'mysql-nocred', type: 'mysql', host: '127.0.0.1', port: 1,
      database: 'app', user: 'reader',
    },
  });
  const noCredId = res.body.connection.id;
  res = await call(db.handleDbQuery, { method: 'POST', body: { connectionId: noCredId, sql: 'SELECT 1' } });
  assert.equal(res.body.ok, false);
  // 本机无 mysql CLI → DB_UNAVAILABLE；装了 CLI 时连 127.0.0.1:1 被拒同样归 DB_UNAVAILABLE
  assert.equal(res.body.error.code, 'DB_UNAVAILABLE');
});

test('db: 删除连接', async () => {
  const listed = await call(db.handleDbConnectionsList);
  const target = listed.body.connections.find((item) => item.name === 'mysql-nocred');
  let res = await call(db.handleDbConnectionDelete, { method: 'POST', body: { id: target.id } });
  assert.equal(res.body.ok, true);
  assert.ok(!res.body.connections.some((item) => item.id === target.id));
  res = await call(db.handleDbConnectionDelete, { method: 'POST', body: { id: target.id } });
  assert.equal(res.body.error.code, 'NOT_FOUND');
});

test('search: 命中 / type 过滤 / dir 限定 / 上限截断', async () => {
  let res = await call(search.handleSearch, { url: '/?workspaceId=ws-0&q=needle' });
  assert.equal(res.body.ok, true);
  assert.ok(['ripgrep', 'grep'].includes(res.body.engine));
  const paths = res.body.results.map((item) => `${item.path}:${item.line}`).sort();
  assert.deepEqual(paths, ['a.js:1', 'a.js:2', 'b.txt:1', 'sub/c.js:1']);
  assert.equal(res.body.truncated, false);
  assert.match(res.body.results[0].text, /needle/);

  res = await call(search.handleSearch, { url: '/?workspaceId=ws-0&q=needle&type=js' });
  assert.deepEqual(res.body.results.map((item) => item.path).sort(), ['a.js', 'a.js', 'sub/c.js']);

  res = await call(search.handleSearch, { url: '/?workspaceId=ws-0&q=needle&type=.txt' });
  assert.deepEqual(res.body.results.map((item) => item.path), ['b.txt']);

  res = await call(search.handleSearch, { url: '/?workspaceId=ws-0&q=needle&dir=sub' });
  assert.deepEqual(res.body.results.map((item) => item.path), ['sub/c.js']);

  res = await call(search.handleSearch, { url: '/?workspaceId=ws-0&q=needle&limit=2' });
  assert.equal(res.body.results.length, 2);
  assert.equal(res.body.truncated, true);

  res = await call(search.handleSearch, { url: '/?workspaceId=ws-0&q=not-present-anywhere' });
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.results, []);
});

test('search: 参数校验——无 q / dir 逃逸 / 未注册工作区', async () => {
  let res = await call(search.handleSearch, { url: '/?workspaceId=ws-0' });
  assert.equal(res.body.error.code, 'BAD_REQUEST');

  res = await call(search.handleSearch, { url: '/?workspaceId=ws-0&q=needle&dir=../' });
  assert.equal(res.body.error.code, 'PATH_OUTSIDE');

  res = await call(search.handleSearch, {
    url: `/?workspaceId=ws-0&q=needle&dir=${encodeURIComponent(root)}`,
  });
  assert.equal(res.body.error.code, 'PATH_OUTSIDE');

  res = await call(search.handleSearch, { url: '/?workspaceId=nope&q=needle' });
  assert.equal(res.body.error.code, 'FORBIDDEN');
});

test('search: parseRgJson / parseGrepLines 纯函数', () => {
  const rgLines = [
    JSON.stringify({ type: 'begin', data: { path: { text: './a.js' } } }),
    JSON.stringify({
      type: 'match',
      data: { path: { text: './a.js' }, line_number: 3, lines: { text: 'const needle = 1;\n' } },
    }),
    'not json',
    JSON.stringify({
      type: 'match',
      data: { path: { text: 'sub/c.js' }, line_number: 1, lines: { text: 'needle\r\n' } },
    }),
  ];
  assert.deepEqual(search.parseRgJson(rgLines), [
    { path: 'a.js', line: 3, text: 'const needle = 1;' },
    { path: 'sub/c.js', line: 1, text: 'needle' },
  ]);
  assert.deepEqual(search.parseGrepLines('./a.js:3:const needle = 1;\nsub/c.js:1:needle\n'), [
    { path: 'a.js', line: 3, text: 'const needle = 1;' },
    { path: 'sub/c.js', line: 1, text: 'needle' },
  ]);
});
