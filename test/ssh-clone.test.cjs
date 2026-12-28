'use strict';

/**
 * SSH 密钥 + 一键克隆 + GitHub Actions MCP 通道测试：
 * - 本地 bare 仓经 DSH_GITEE_CLONE_BASE / DSH_GITHUB_CLONE_BASE 克隆成功；
 * - 重复克隆 ALREADY_CLONED 带 path；owner 非法 BAD_REQUEST；
 * - ssh generate/status（临时钥匙目录）、classifySshTest 纯函数；
 * - Actions 经 mock Companion MCP（github_actions_runs/dispatch）。
 * 不真连 Gitee/GitHub。
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const sshKeys = require('../lib/ssh-keys.js');
const repoClone = require('../lib/repo-clone.js');
const panel = require('../lib/git-panel.js');

let root;
let bareBase;
let cloneDir;
let keyDir;
let repo;
let ctx;
let mcpServer;
const savedEnv = {};

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function call(handler, { method = 'POST', url = '/', body } = {}) {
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

before(async () => {
  for (const k of ['DSH_GITEE_CLONE_BASE', 'DSH_GITHUB_CLONE_BASE', 'DSH_GITEE_CLONE_DIR',
    'DSH_GITHUB_CLONE_DIR', 'DSH_SSH_KEY_DIR', 'DSH_GITHUB_MCP_URL', 'DSH_GITHUB_API_BASE',
    'DSH_GITHUB_CREDENTIAL_FILE']) savedEnv[k] = process.env[k];

  root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-devtools-clone-test-'));
  bareBase = path.join(root, 'bare');
  cloneDir = path.join(root, 'code');
  keyDir = path.join(root, 'ssh');
  fs.mkdirSync(path.join(bareBase, 'wu'), { recursive: true });

  const seed = path.join(root, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  git(seed, ['init', '-q', '-b', 'main']);
  git(seed, ['config', 'user.email', 't@t.local']);
  git(seed, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(seed, 'README.md'), 'demo\n');
  git(seed, ['add', '.']);
  git(seed, ['commit', '-qm', 'init']);
  git(root, ['clone', '-q', '--bare', seed, path.join(bareBase, 'wu', 'demo.git')]);

  process.env.DSH_GITEE_CLONE_BASE = bareBase;
  process.env.DSH_GITHUB_CLONE_BASE = bareBase;
  process.env.DSH_GITEE_CLONE_DIR = cloneDir;
  process.env.DSH_GITHUB_CLONE_DIR = cloneDir;
  process.env.DSH_SSH_KEY_DIR = keyDir;
  delete process.env.DSH_GITHUB_API_BASE;
  delete process.env.DSH_GITHUB_CREDENTIAL_FILE;

  repo = path.join(root, 'wsrepo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.email', 't@t.local']);
  git(repo, ['config', 'user.name', 't']);
  git(repo, ['remote', 'add', 'origin', 'https://github.com/wu/demo.git']);
  const registry = {
    list: () => [{ id: 'ws-0', title: 'wsrepo', path: repo }],
    environments: new Map(),
  };
  ctx = { get: (key) => (key === 'workspaceRegistry' ? registry : null) };

  mcpServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const tool = body.params.name;
      const data = tool === 'github_actions_runs'
        ? { runs: [{ id: 1, name: 'CI', displayTitle: 'init', status: 'completed', conclusion: 'success', branch: 'main', headSha: 'abc', htmlUrl: 'https://github.com/wu/demo/actions/runs/1', createdAt: '', updatedAt: '', actor: 'wu', workflowId: 2, runNumber: 3, event: 'push' }] }
        : { dispatched: true, workflow: body.params.arguments.workflow, ref: body.params.arguments.ref };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0', id: body.id,
        result: { content: [{ type: 'text', text: JSON.stringify(data) }] },
      }));
    });
  });
  await new Promise((r) => mcpServer.listen(0, '127.0.0.1', r));
  process.env.DSH_GITHUB_MCP_URL = `http://127.0.0.1:${mcpServer.address().port}/mcp/github`;
});

after(() => {
  if (mcpServer) mcpServer.close();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test('gitee clone: 本地 bare 仓克隆成功回 path/head，重复克隆 ALREADY_CLONED 带 path', async () => {
  const r = await call(repoClone.handleGiteeClone, { body: { owner: 'wu', repo: 'demo' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.path, path.join(cloneDir, 'demo'));
  assert.equal(r.body.via, 'base');
  assert.match(r.body.head, /^[0-9a-f]{7,}$/);
  assert.ok(fs.existsSync(path.join(cloneDir, 'demo', 'README.md')));

  const again = await call(repoClone.handleGiteeClone, { body: { owner: 'wu', repo: 'demo' } });
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, 'ALREADY_CLONED');
  assert.equal(again.body.error.path, path.join(cloneDir, 'demo'));
});

test('clone: owner/repo 非法 BAD_REQUEST（gitee/github 同口径）', async () => {
  for (const handler of [repoClone.handleGiteeClone, repoClone.handleGithubClone]) {
    // eslint-disable-next-line no-await-in-loop
    const r = await call(handler, { body: { owner: '../evil', repo: 'demo' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'BAD_REQUEST');
  }
});

test('github clone: 与 gitee 对称（已克隆目录报 ALREADY_CLONED）', async () => {
  const r = await call(repoClone.handleGithubClone, { body: { owner: 'wu', repo: 'demo' } });
  assert.equal(r.body.error.code, 'ALREADY_CLONED');
  assert.equal(r.body.error.path, path.join(cloneDir, 'demo'));
});

test('ssh: generate 生成钥匙对（600）不覆盖，status 回公钥与指纹', async () => {
  const beforeStatus = await call(sshKeys.handleSshStatus, { method: 'GET' });
  assert.equal(beforeStatus.body.platforms.gitee.exists, false);
  assert.equal(beforeStatus.body.platforms.github.settingsUrl, 'https://github.com/settings/keys');

  const gen = await call(sshKeys.handleSshGenerate, { body: { platform: 'gitee' } });
  assert.equal(gen.body.ok, true);
  assert.equal(gen.body.exists, true);
  assert.match(gen.body.publicKey, /^ssh-ed25519 /);
  assert.match(gen.body.fingerprint, /^SHA256:/);
  const priv = path.join(keyDir, 'dsh_gitee_ed25519');
  assert.equal(fs.statSync(priv).mode & 0o777, 0o600);

  const again = await call(sshKeys.handleSshGenerate, { body: { platform: 'gitee' } });
  assert.equal(again.body.publicKey, gen.body.publicKey);

  const bad = await call(sshKeys.handleSshGenerate, { body: { platform: 'gitlab' } });
  assert.equal(bad.body.error.code, 'BAD_REQUEST');
});

test('ssh test 分类: GitHub 成功横幅退出码 1 也算授权，拒绝文案未授权', () => {
  assert.equal(sshKeys.classifySshTest('github', 1,
    "Hi qdmz! You've successfully authenticated, but GitHub does not provide shell access."), true);
  assert.equal(sshKeys.classifySshTest('gitee', 0,
    'Hi qdmz! You have successfully authenticated.'), true);
  assert.equal(sshKeys.classifySshTest('gitee', 255,
    'git@gitee.com: Permission denied (publickey).'), false);
  assert.equal(sshKeys.classifySshTest('github', 255,
    'git@github.com: Permission denied (publickey).'), false);
});

test('actions: 经 Companion MCP 读 runs 与 dispatch（无约定文件 token）', async () => {
  const runs = await call(panel.handleGitActions, { method: 'GET', url: '/?workspaceId=ws-0' });
  assert.equal(runs.status, 200);
  assert.equal(runs.body.repository, 'wu/demo');
  assert.equal(runs.body.runs.length, 1);
  assert.equal(runs.body.runs[0].conclusion, 'success');

  const dispatch = await call(panel.handleGitActionsDispatch, {
    body: { workspaceId: 'ws-0', workflow: 'ci.yml', ref: 'main' },
  });
  assert.equal(dispatch.status, 200);
  assert.equal(dispatch.body.dispatched, true);
});
