'use strict';

/**
 * browser-cdp.js + git-panel.js 的测试：
 * - 临时 git 仓走 status/add/commit/log/diff 全流程（含 remote 掩码）；
 * - cookie 掩码 / 环形缓冲 / remote url 掩码 / GitHub remote 解析纯函数；
 * - CDP 不可达（指向空端口）报 BROWSER_UNAVAILABLE；
 * - Actions 无凭据报 AUTH_FAILED（不真调 GitHub）。
 *
 * 浏览器真机验收（eval 改标题、console 抓日志、cookie 删除）不在这里：
 * 需协调者在 demo4 部署后连真服务器浏览器做。
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const browser = require('../lib/browser-cdp.js');
const panel = require('../lib/git-panel.js');

let root;
let repo;
let ctx;

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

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

/** 把 handler 跑成 { status, body }，req 只给 url/method/body 三样。 */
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

/** 拿一个空端口（监听后立刻关掉），保证 CDP 连接被拒。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-devtools-panel-test-'));
  repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.email', 't@t.local']);
  git(repo, ['config', 'user.name', 't']);
  ctx = fakeCtx([repo]);
});

after(() => {
  browser.closeConnection();
  delete process.env.DSH_BROWSER_CDP;
  delete process.env.DSH_GITHUB_CREDENTIAL_FILE;
  fs.rmSync(root, { recursive: true, force: true });
});

test('git panel: status/add/commit/log/diff 全流程', async () => {
  // 空仓库：log 回空列表，status 分支 main、无上游
  let res = await call(panel.handleGitLog, { url: '/?workspaceId=ws-0' });
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.commits, []);
  res = await call(panel.handleGitPanelStatus, { url: '/?workspaceId=ws-0' });
  assert.equal(res.body.ok, true);
  assert.equal(res.body.branch, 'main');
  assert.equal(res.body.upstream, null);
  assert.equal(res.body.ahead, null);
  assert.deepEqual(res.body.files, []);
  assert.deepEqual(res.body.remotes, []);

  // 未跟踪文件：status 标 untracked，diff 能看到全文新增
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  res = await call(panel.handleGitPanelStatus, { url: '/?workspaceId=ws-0' });
  assert.equal(res.body.dirtyCount, 1);
  assert.deepEqual(
    res.body.files.map((f) => [f.path, f.stage]),
    [['a.txt', 'untracked']],
  );
  res = await call(panel.handleGitDiff, { url: '/?workspaceId=ws-0&path=a.txt' });
  assert.equal(res.body.ok, true);
  assert.match(res.body.diff, /\+one/);
  assert.equal(res.body.truncated, false);

  // 没有已暂存就 commit：NOTHING_TO_COMMIT（不自动 add）
  res = await call(panel.handleGitCommit, { method: 'POST', body: { workspaceId: 'ws-0', message: 'first' } });
  assert.equal(res.body.ok, false);
  assert.equal(res.body.error.code, 'NOTHING_TO_COMMIT');

  // add → staged → commit → log
  res = await call(panel.handleGitAdd, { method: 'POST', body: { workspaceId: 'ws-0', paths: ['a.txt'] } });
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.added, ['a.txt']);
  res = await call(panel.handleGitPanelStatus, { url: '/?workspaceId=ws-0' });
  assert.deepEqual(
    res.body.files.map((f) => [f.path, f.stage, f.status]),
    [['a.txt', 'staged', 'A.']],
  );
  res = await call(panel.handleGitDiff, { url: '/?workspaceId=ws-0&path=a.txt&staged=1' });
  assert.match(res.body.diff, /\+one/);

  res = await call(panel.handleGitCommit, { method: 'POST', body: { workspaceId: 'ws-0', message: 'first commit' } });
  assert.equal(res.body.ok, true);
  assert.match(res.body.hash, /^[0-9a-f]{40}$/);
  assert.equal(res.body.subject, 'first commit');

  res = await call(panel.handleGitLog, { url: '/?workspaceId=ws-0' });
  assert.equal(res.body.commits.length, 1);
  assert.equal(res.body.commits[0].subject, 'first commit');
  assert.equal(res.body.commits[0].author, 't');
  assert.ok(res.body.commits[0].time);

  // 改文件：unstaged diff；再 add+commit，log limit 生效
  fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  res = await call(panel.handleGitPanelStatus, { url: '/?workspaceId=ws-0' });
  assert.deepEqual(
    res.body.files.map((f) => [f.path, f.stage, f.status]),
    [['a.txt', 'unstaged', '.M']],
  );
  res = await call(panel.handleGitDiff, { url: '/?workspaceId=ws-0&path=a.txt' });
  assert.match(res.body.diff, /-one/);
  assert.match(res.body.diff, /\+two/);
  await call(panel.handleGitAdd, { method: 'POST', body: { workspaceId: 'ws-0', paths: ['a.txt'] } });
  res = await call(panel.handleGitCommit, { method: 'POST', body: { workspaceId: 'ws-0', message: 'second' } });
  assert.equal(res.body.ok, true);
  res = await call(panel.handleGitLog, { url: '/?workspaceId=ws-0&limit=1' });
  assert.equal(res.body.commits.length, 1);
  assert.equal(res.body.commits[0].subject, 'second');
  res = await call(panel.handleGitLog, { url: '/?workspaceId=ws-0&limit=9999' });
  assert.equal(res.body.commits.length, 2);
});

test('git panel: 参数校验（空 message / 路径穿越 / 空 paths）', async () => {
  let res = await call(panel.handleGitCommit, { method: 'POST', body: { workspaceId: 'ws-0', message: '  ' } });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'BAD_REQUEST');

  res = await call(panel.handleGitDiff, { url: '/?workspaceId=ws-0&path=../outside.txt' });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'PATH_OUTSIDE');

  res = await call(panel.handleGitAdd, { method: 'POST', body: { workspaceId: 'ws-0', paths: [] } });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'BAD_REQUEST');

  res = await call(panel.handleGitAdd, { method: 'POST', body: { workspaceId: 'ws-0', paths: ['/etc/passwd'] } });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'PATH_OUTSIDE');
});

test('git panel: remote 只读展示且凭据掩码；Actions 无凭据 AUTH_FAILED', async () => {
  git(repo, ['remote', 'add', 'origin', 'https://someuser:s3cr3tpass@github.com/someowner/somerepo.git']);
  try {
    const res = await call(panel.handleGitPanelStatus, { url: '/?workspaceId=ws-0' });
    assert.equal(res.body.ok, true);
    assert.equal(res.body.remotes.length, 1);
    assert.equal(res.body.remotes[0].name, 'origin');
    assert.equal(res.body.remotes[0].url, 'https://***@github.com/someowner/somerepo.git');
    assert.ok(!JSON.stringify(res.body).includes('s3cr3tpass'));

    // 凭据文件指到不存在的路径：AUTH_FAILED，且提示去 Companion 配置
    process.env.DSH_GITHUB_CREDENTIAL_FILE = path.join(root, 'no-such-credential.json');
    const actions = await call(panel.handleGitActions, { url: '/?workspaceId=ws-0' });
    assert.equal(actions.status, 403);
    assert.equal(actions.body.error.code, 'AUTH_FAILED');
    assert.match(actions.body.error.message, /Companion/);

    const dispatch = await call(panel.handleGitActionsDispatch, {
      method: 'POST',
      body: { workspaceId: 'ws-0', workflow: 'ci.yml', ref: 'main' },
    });
    assert.equal(dispatch.body.error.code, 'AUTH_FAILED');
  } finally {
    delete process.env.DSH_GITHUB_CREDENTIAL_FILE;
    git(repo, ['remote', 'remove', 'origin']);
  }
});

test('纯函数: maskCookie / pushRing / maskRemoteUrl / parseGithubRemote', () => {
  const masked = browser.maskCookie({
    name: 'session', value: 'abcdef123456', domain: '.example.com', path: '/', expires: 1893456000,
  });
  assert.deepEqual(masked, {
    name: 'session',
    domain: '.example.com',
    path: '/',
    expires: 1893456000,
    valueMasked: 'abcd****',
  });
  // 短 value 整体掩掉；session cookie expires 回 null；value 全文不出现
  const short = browser.maskCookie({ name: 'a', value: 'xy', domain: 'example.com', path: '/', expires: -1 });
  assert.equal(short.valueMasked, '****');
  assert.equal(short.expires, null);
  assert.ok(!('value' in short));

  const ring = [];
  for (let i = 0; i < 205; i += 1) browser.pushRing(ring, i, 200);
  assert.equal(ring.length, 200);
  assert.equal(ring[0], 5);
  assert.equal(ring[199], 204);

  assert.equal(
    panel.maskRemoteUrl('https://user:pass@github.com/o/r.git'),
    'https://***@github.com/o/r.git',
  );
  assert.equal(
    panel.maskRemoteUrl('https://tokenonly@github.com/o/r.git'),
    'https://***@github.com/o/r.git',
  );
  assert.equal(panel.maskRemoteUrl('git@github.com:o/r.git'), 'git@github.com:o/r.git');
  assert.equal(
    panel.maskRemoteUrl('https://example.com/r.git?access_token=abc123&x=1'),
    'https://example.com/r.git?access_token=***&x=1',
  );

  assert.deepEqual(panel.parseGithubRemote('https://github.com/o/r.git'), { owner: 'o', repo: 'r' });
  assert.deepEqual(panel.parseGithubRemote('git@github.com:o/r.git'), { owner: 'o', repo: 'r' });
  assert.deepEqual(panel.parseGithubRemote('ssh://git@github.com/o/r'), { owner: 'o', repo: 'r' });
  assert.equal(panel.parseGithubRemote('https://gitlab.com/o/r.git'), null);
  assert.equal(panel.parseGithubRemote('/tmp/local.git'), null);
});

test('browser: CDP 不可达报 BROWSER_UNAVAILABLE', async () => {
  const port = await freePort();
  process.env.DSH_BROWSER_CDP = `http://127.0.0.1:${port}`;
  try {
    for (const [handler, options] of [
      [browser.handleBrowserConsole, {}],
      [browser.handleBrowserNetwork, {}],
      [browser.handleBrowserCookies, {}],
      [browser.handleBrowserEval, { method: 'POST', body: { expression: 'document.title' } }],
      [browser.handleBrowserCookieDelete, { method: 'POST', body: { name: 'session' } }],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await call(handler, options);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.error.code, 'BROWSER_UNAVAILABLE');
      // util STATUS 加 503 映射前 handle() 按 500 出包；两种都接受。
      assert.ok([500, 503].includes(res.status), `status=${res.status}`);
    }
  } finally {
    delete process.env.DSH_BROWSER_CDP;
    browser.closeConnection();
  }
});
