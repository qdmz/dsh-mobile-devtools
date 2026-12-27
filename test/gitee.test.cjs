'use strict';

/**
 * lib/gitee.js 测试：本地 http server 模拟 Gitee OpenAPI v5（env 覆盖基址），
 * 测 repos/pulls/issues 请求构造（路径 + 参数 + access_token）、错误分类、
 * 无 token 未连接、流水线无公开 API 的占位回包、parseGiteeRemote 纯函数。
 * 不真调 Gitee（无真令牌；Wu 经连接器页填令牌后复测真 API）。
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const gitee = require('../lib/gitee.js');

const TOKEN = 'test-token-xyz';
let server;
let base;
let credFile;
let requests;

function mockGitee(req, res) {
  const url = new URL(req.url, 'http://x');
  requests.push({ pathname: url.pathname, params: Object.fromEntries(url.searchParams) });
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (url.searchParams.get('access_token') !== TOKEN) return send(401, { message: 'bad token' });
  if (url.pathname.includes('/authfail')) return send(401, { message: 'unauthorized' });
  if (url.pathname.includes('/forbidden')) return send(403, { message: 'forbidden' });
  if (url.pathname.includes('/notfound')) return send(404, { message: 'not found' });
  if (url.pathname.includes('/ratelimit')) return send(429, { message: 'too many' });
  if (url.pathname === '/user') return send(200, { login: 'wu', name: 'Wu' });
  if (url.pathname === '/user/repos') {
    return send(200, [{
      full_name: 'wu/demo', name: 'demo', owner: { login: 'wu' }, description: 'd',
      private: true, default_branch: 'main', language: 'Kotlin', stargazers_count: 3,
      forks_count: 1, open_issues_count: 2, html_url: 'https://gitee.com/wu/demo',
      updated_at: '2026-12-25T00:00:00+08:00', pushed_at: '2026-12-25T00:00:00+08:00',
    }]);
  }
  if (/^\/repos\/[^/]+\/[^/]+\/pulls$/.test(url.pathname)) {
    return send(200, [{
      number: 7, title: 'fix', state: 'open', user: { login: 'wu' },
      head: { ref: 'feat' }, base: { ref: 'main' }, draft: false, comments: 2,
      created_at: '2026-12-24T00:00:00+08:00', updated_at: '2026-12-25T00:00:00+08:00',
      html_url: 'https://gitee.com/wu/demo/pulls/7',
    }]);
  }
  if (/^\/repos\/[^/]+\/[^/]+\/issues$/.test(url.pathname)) {
    return send(200, [{
      number: 3, title: 'bug', state: 'open', user: { login: 'wu' },
      labels: [{ name: 'bug' }], comments: 0,
      created_at: '2026-12-24T00:00:00+08:00', updated_at: '2026-12-25T00:00:00+08:00',
      html_url: 'https://gitee.com/wu/demo/issues/3', repository: { full_name: 'wu/demo' },
    }]);
  }
  return send(404, { message: 'unknown path' });
}

async function call(handler, url) {
  const req = { method: 'GET', url, headers: {}, on() {} };
  let status = 0;
  let text = '';
  const res = {
    headersSent: false,
    writeHead(code) { status = code; this.headersSent = true; },
    end(chunk) { text = chunk ? String(chunk) : ''; },
  };
  await handler({}, req, res);
  assert.ok(!text.includes(TOKEN), '回包里不许出现 token');
  return { status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  requests = [];
  server = http.createServer(mockGitee);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  credFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gitee-test-')), 'gitee.json');
  fs.writeFileSync(credFile, JSON.stringify({ credentialRef: 'gitee', token: TOKEN }));
  process.env.DSH_GITEE_API_BASE = base;
  process.env.DSH_GITEE_CREDENTIAL_FILE = credFile;
});

after(async () => {
  delete process.env.DSH_GITEE_API_BASE;
  delete process.env.DSH_GITEE_CREDENTIAL_FILE;
  await new Promise((resolve) => server.close(resolve));
});

test('parseGiteeRemote: https / ssh 两种写法，非 gitee 回 null', () => {
  assert.deepEqual(gitee.parseGiteeRemote('https://gitee.com/wu/demo.git'), { owner: 'wu', repo: 'demo' });
  assert.deepEqual(gitee.parseGiteeRemote('https://gitee.com/wu/demo'), { owner: 'wu', repo: 'demo' });
  assert.deepEqual(gitee.parseGiteeRemote('git@gitee.com:wu/demo.git'), { owner: 'wu', repo: 'demo' });
  assert.deepEqual(gitee.parseGiteeRemote('ssh://git@gitee.com/wu/my-repo_1.git'), { owner: 'wu', repo: 'my-repo_1' });
  assert.equal(gitee.parseGiteeRemote('https://github.com/wu/demo.git'), null);
  assert.equal(gitee.parseGiteeRemote('git@github.com:wu/demo.git'), null);
  assert.equal(gitee.parseGiteeRemote('https://gitee.com/wu/demo/extra'), null);
  assert.equal(gitee.parseGiteeRemote(''), null);
});

test('classifyGiteeError: 401/403→AUTH_FAILED、404→NOT_FOUND、429→RATE_LIMITED、网络→REMOTE_UNAVAILABLE', () => {
  assert.equal(gitee.classifyGiteeError(401), 'AUTH_FAILED');
  assert.equal(gitee.classifyGiteeError(403), 'AUTH_FAILED');
  assert.equal(gitee.classifyGiteeError(404), 'NOT_FOUND');
  assert.equal(gitee.classifyGiteeError(429), 'RATE_LIMITED');
  assert.equal(gitee.classifyGiteeError(500), 'REMOTE_UNAVAILABLE');
  assert.equal(gitee.classifyGiteeError(new Error('fetch failed')), 'REMOTE_UNAVAILABLE');
  assert.equal(gitee.classifyGiteeError(Object.assign(new Error('x'), { status: 404 })), 'NOT_FOUND');
});

test('status: 有 token 时 connected + account', async () => {
  const r = await call(gitee.handleGiteeStatus, '/gitee/status');
  assert.equal(r.status, 200);
  assert.deepEqual(
    { connected: r.body.connected, account: r.body.account },
    { connected: true, account: 'wu' },
  );
  const last = requests.at(-1);
  assert.equal(last.pathname, '/user');
  assert.equal(last.params.access_token, TOKEN);
});

test('repos: GET /user/repos 请求构造与字段映射', async () => {
  const r = await call(gitee.handleGiteeRepos, '/gitee/repos?perPage=5');
  assert.equal(r.status, 200);
  assert.equal(r.body.repos[0].fullName, 'wu/demo');
  assert.equal(r.body.repos[0].owner, 'wu');
  assert.equal(r.body.repos[0].private, true);
  const last = requests.at(-1);
  assert.equal(last.pathname, '/user/repos');
  assert.equal(last.params.per_page, '5');
  assert.equal(last.params.access_token, TOKEN);
});

test('pulls: GET /repos/{owner}/{repo}/pulls，state 透传、非法 state 回落 open', async () => {
  const r = await call(gitee.handleGiteePulls, '/gitee/pulls?owner=wu&repo=demo&state=merged');
  assert.equal(r.status, 200);
  assert.equal(r.body.pulls[0].number, 7);
  assert.equal(r.body.pulls[0].head, 'feat');
  let last = requests.at(-1);
  assert.equal(last.pathname, '/repos/wu/demo/pulls');
  assert.equal(last.params.state, 'merged');

  await call(gitee.handleGiteePulls, '/gitee/pulls?owner=wu&repo=demo&state=bogus');
  last = requests.at(-1);
  assert.equal(last.params.state, 'open');
});

test('issues: GET /repos/{owner}/{repo}/issues（官方口径）', async () => {
  const r = await call(gitee.handleGiteeIssues, '/gitee/issues?owner=wu&repo=demo&state=progressing');
  assert.equal(r.status, 200);
  assert.equal(r.body.issues[0].number, 3);
  assert.deepEqual(r.body.issues[0].labels, ['bug']);
  const last = requests.at(-1);
  assert.equal(last.pathname, '/repos/wu/demo/issues');
  assert.equal(last.params.repo, undefined);
  assert.equal(last.params.state, 'progressing');
});

test('pipelines: 无公开 OpenAPI，回 supported:false + 跳转链接，不打上游', async () => {
  const beforeCount = requests.length;
  const r = await call(gitee.handleGiteePipelines, '/gitee/pipelines?owner=wu&repo=demo');
  assert.equal(r.status, 200);
  assert.equal(r.body.supported, false);
  assert.match(r.body.note, /无公开 OpenAPI/);
  assert.equal(r.body.url, 'https://gitee.com/wu/demo/gitee_go');
  assert.equal(requests.length, beforeCount);
});

test('错误分类落到 handler 回包 code', async () => {
  const cases = [
    ['authfail', 'AUTH_FAILED'],
    ['forbidden', 'AUTH_FAILED'],
    ['notfound', 'NOT_FOUND'],
    // RATE_LIMITED 尚未进 util.js STATUS_BY_CODE（协调者集成时补 429 映射），这里只断言 code。
    ['ratelimit', 'RATE_LIMITED'],
  ];
  for (const [owner, code] of cases) {
    // eslint-disable-next-line no-await-in-loop
    const r = await call(gitee.handleGiteePulls, `/gitee/pulls?owner=${owner}&repo=demo`);
    assert.equal(r.body.ok, false, owner);
    assert.equal(r.body.error.code, code, owner);
  }
});

test('owner/repo 非法报 BAD_REQUEST', async () => {
  const r = await call(gitee.handleGiteePulls, '/gitee/pulls?owner=&repo=demo');
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'BAD_REQUEST');
});

test('无 token: status 回未连接不报错，其余报 AUTH_FAILED 提示去连接器页', async () => {
  process.env.DSH_GITEE_CREDENTIAL_FILE = path.join(os.tmpdir(), 'gitee-test-no-such-file.json');
  try {
    const s = await call(gitee.handleGiteeStatus, '/gitee/status');
    assert.equal(s.status, 200);
    assert.equal(s.body.connected, false);

    const r = await call(gitee.handleGiteeRepos, '/gitee/repos');
    assert.equal(r.body.ok, false);
    assert.equal(r.body.error.code, 'AUTH_FAILED');
    assert.match(r.body.error.message, /连接器/);
  } finally {
    process.env.DSH_GITEE_CREDENTIAL_FILE = credFile;
  }
});

test('网络不通报 REMOTE_UNAVAILABLE', async () => {
  process.env.DSH_GITEE_API_BASE = 'http://127.0.0.1:1';
  try {
    const r = await call(gitee.handleGiteeRepos, '/gitee/repos');
    assert.equal(r.body.ok, false);
    assert.equal(r.body.error.code, 'REMOTE_UNAVAILABLE');
  } finally {
    process.env.DSH_GITEE_API_BASE = base;
  }
});

test('Companion MCP 通道: 无约定文件 token 也能读 status/repos（真机口径）', async () => {
  const mcp = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const tool = body.params.name;
      const data = tool === 'gitee_user'
        ? { login: 'qdmz', name: 'qdmz' }
        : [{ full_name: 'qdmz/demo', name: 'demo', owner: 'qdmz', private: false, default_branch: 'main', stars: 3, forks: 1, open_issues: 2, url: 'https://gitee.com/qdmz/demo', updated_at: '', pushed_at: '' }];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(data) }] } }));
    });
  });
  await new Promise((r) => mcp.listen(0, '127.0.0.1', r));
  const savedBase = process.env.DSH_GITEE_API_BASE;
  const savedCred = process.env.DSH_GITEE_CREDENTIAL_FILE;
  delete process.env.DSH_GITEE_API_BASE;
  process.env.DSH_GITEE_CREDENTIAL_FILE = path.join(os.tmpdir(), 'gitee-test-no-such-file.json');
  process.env.DSH_GITEE_MCP_URL = `http://127.0.0.1:${mcp.address().port}/mcp/gitee`;
  try {
    const s = await call(gitee.handleGiteeStatus, '/gitee/status');
    assert.equal(s.body.connected, true);
    assert.equal(s.body.account, 'qdmz');
    const r = await call(gitee.handleGiteeRepos, '/gitee/repos');
    assert.equal(r.body.ok, true);
    assert.equal(r.body.repos[0].fullName, 'qdmz/demo');
    assert.equal(r.body.repos[0].owner, 'qdmz');
    assert.equal(r.body.repos[0].stars, 3);
    assert.equal(r.body.repos[0].htmlUrl, 'https://gitee.com/qdmz/demo');
  } finally {
    process.env.DSH_GITEE_API_BASE = savedBase;
    process.env.DSH_GITEE_CREDENTIAL_FILE = savedCred;
    delete process.env.DSH_GITEE_MCP_URL;
    mcp.close();
  }
});
