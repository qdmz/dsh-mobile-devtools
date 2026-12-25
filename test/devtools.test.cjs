'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const snapshots = require('../lib/snapshots.js');
const { handleGitPull } = require('../lib/git-pull.js');
const { listWorkspaces } = require('../lib/workspaces.js');

let root;
let workspaceDir;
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

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-devtools-test-'));
  workspaceDir = path.join(root, 'ws');
  fs.mkdirSync(workspaceDir, { recursive: true });
  process.env.DSH_MOBILE_SNAPSHOTS = path.join(root, 'snapshots');
  ctx = fakeCtx([workspaceDir]);
});

after(() => {
  delete process.env.DSH_MOBILE_SNAPSHOTS;
  fs.rmSync(root, { recursive: true, force: true });
});

test('workspaces: registry 直读', () => {
  const items = listWorkspaces(ctx);
  assert.equal(items.length, 1);
  assert.equal(items[0].workspaceId, 'ws-0');
  assert.equal(items[0].path, workspaceDir);
});

test('snapshots: 打点/list/diff/restore 全流程', async () => {
  fs.writeFileSync(path.join(workspaceDir, 'a.txt'), 'one\n');
  const created = await call(snapshots.handleSnapshotCreate, {
    method: 'POST', body: { workspaceId: 'ws-0', label: '第一版' },
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.ok, true);
  const id = created.body.snapshot.id;

  fs.writeFileSync(path.join(workspaceDir, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(workspaceDir, 'b.txt'), 'new\n');

  const listed = await call(snapshots.handleSnapshotList, { url: '/?workspaceId=ws-0' });
  assert.equal(listed.body.snapshots.length, 1);
  assert.equal(listed.body.config.autoSnapshot, true);

  const diff = await call(snapshots.handleSnapshotDiff, {
    url: `/?workspaceId=ws-0&id=${id}&path=a.txt`,
  });
  assert.equal(diff.body.ok, true);
  assert.deepEqual(diff.body.files.map((f) => f.path).sort(), ['a.txt', 'b.txt']);
  assert.match(diff.body.diff, /two/);

  const restored = await call(snapshots.handleSnapshotRestore, {
    method: 'POST', body: { workspaceId: 'ws-0', id },
  });
  assert.equal(restored.body.ok, true);
  assert.equal(fs.readFileSync(path.join(workspaceDir, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(fs.existsSync(path.join(workspaceDir, 'b.txt')), false);
  // 回滚前自动打点在列表里
  const afterRestore = await call(snapshots.handleSnapshotList, { url: '/?workspaceId=ws-0' });
  assert.equal(afterRestore.body.snapshots.length, 2);
  assert.equal(afterRestore.body.snapshots[0].auto, true);
});

test('snapshots: auto 打点受 config 控制且内容没变跳过', async () => {
  const first = await call(snapshots.handleSnapshotCreate, {
    method: 'POST', body: { workspaceId: 'ws-0', auto: true },
  });
  assert.equal(first.body.ok, true);
  const second = await call(snapshots.handleSnapshotCreate, {
    method: 'POST', body: { workspaceId: 'ws-0', auto: true },
  });
  assert.equal(second.body.snapshot, null);
  assert.equal(second.body.skipped, true);

  await call(snapshots.handleSnapshotConfig, {
    method: 'POST', body: { workspaceId: 'ws-0', autoSnapshot: false },
  });
  fs.writeFileSync(path.join(workspaceDir, 'a.txt'), 'three\n');
  const third = await call(snapshots.handleSnapshotCreate, {
    method: 'POST', body: { workspaceId: 'ws-0', auto: true },
  });
  assert.equal(third.body.skipped, true);
  await call(snapshots.handleSnapshotConfig, {
    method: 'POST', body: { workspaceId: 'ws-0', autoSnapshot: true },
  });
});

test('snapshots: 未注册工作区 FORBIDDEN', async () => {
  const res = await call(snapshots.handleSnapshotList, { url: '/?workspaceId=nope' });
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'FORBIDDEN');
});

test('git pull: 快进 / 脏 / 无上游 / 分叉', async () => {
  const remote = path.join(root, 'remote.git');
  const seed = path.join(root, 'seed');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(seed, { recursive: true });
  git(seed, ['init', '-q', '-b', 'main']);
  git(seed, ['config', 'user.email', 't@t.local']);
  git(seed, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(seed, 'f.txt'), 'v1\n');
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-qm', 'v1']);
  git(root, ['clone', '-q', '--bare', seed, remote]);
  git(root, ['clone', '-q', remote, repo]);
  git(repo, ['config', 'user.email', 't@t.local']);
  git(repo, ['config', 'user.name', 't']);

  const savedCtx = ctx;
  ctx = fakeCtx([repo]);
  try {
    // 已是最新
    let res = await call(handleGitPull, { method: 'POST', body: { workspaceId: 'ws-0' } });
    assert.equal(res.body.ok, true);
    assert.equal(res.body.changedFiles, 0);

    // 远端前进 → 快进
    fs.writeFileSync(path.join(seed, 'f.txt'), 'v2\n');
    git(seed, ['commit', '-qam', 'v2']);
    git(seed, ['push', '-q', remote, 'main']);
    res = await call(handleGitPull, { method: 'POST', body: { workspaceId: 'ws-0' } });
    assert.equal(res.body.ok, true);
    assert.equal(res.body.changedFiles, 1);
    assert.equal(fs.readFileSync(path.join(repo, 'f.txt'), 'utf8'), 'v2\n');

    // 脏工作区拒绝
    fs.writeFileSync(path.join(repo, 'f.txt'), 'dirty\n');
    res = await call(handleGitPull, { method: 'POST', body: { workspaceId: 'ws-0' } });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'DIRTY');
    git(repo, ['checkout', '-q', '--', 'f.txt']);

    // 分叉拒绝
    fs.writeFileSync(path.join(repo, 'local.txt'), 'local\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'local']);
    fs.writeFileSync(path.join(seed, 'f.txt'), 'v3\n');
    git(seed, ['commit', '-qam', 'v3']);
    git(seed, ['push', '-q', remote, 'main']);
    res = await call(handleGitPull, { method: 'POST', body: { workspaceId: 'ws-0' } });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'DIVERGED');
  } finally {
    ctx = savedCtx;
  }

  // 无上游
  const lonely = path.join(root, 'lonely');
  fs.mkdirSync(lonely, { recursive: true });
  git(lonely, ['init', '-q', '-b', 'main']);
  git(lonely, ['config', 'user.email', 't@t.local']);
  git(lonely, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(lonely, 'x.txt'), 'x\n');
  git(lonely, ['add', '-A']);
  git(lonely, ['commit', '-qm', 'x']);
  ctx = fakeCtx([lonely]);
  try {
    const res = await call(handleGitPull, { method: 'POST', body: { workspaceId: 'ws-0' } });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'NO_UPSTREAM');
  } finally {
    ctx = savedCtx;
  }
});
