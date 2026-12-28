'use strict';

/**
 * Git 面板补全（除 push）：status / diff / add / commit / log / GitHub Actions。
 *
 * 口径与 git-pull.js 一致：workspaceId 必须在宿主已注册工作区清单里，
 * 仓库根必须是 git-repos.js 识别出的根之一（resolveTarget 在本文件复制一份，
 * 不改 git-pull.js）；所有 git 调用走 git-exec 的 runGit + withRepoLock，
 * 参数数组、不拼 shell，路径一律 repoTargetPath 校验后放在 `--` 之后。
 *
 * 远程绑定口径：remote 只读展示（name + 掩码后的 url），**不提供改 remote /
 * 填凭据接口**——绑远程、配凭据回电脑或 Companion 里做，手机端不碰。
 * Actions 数据优先走 Companion 本机 MCP（github_actions_runs/dispatch，
 * 令牌在 Companion 加密保险库，扩展读不到约定文件——与 Gitee 同病同修，
 * 2026-12-27）；Companion 连不上时回落约定文件 token 直调（readGithubToken，
 * mock 测试用）。token 不进日志、不进回包、不进命令行。
 *
 * push 不在本文件：见 git-push.js（并行任务）。
 */

const { readFile } = require('node:fs/promises');
const { devNull } = require('node:os');
const { isAbsolute, join, resolve } = require('node:path');

const { sendJson, handle, fail, text, query, bodyJson, repoTargetPath, dshHome } = require('./util.js');
const { describeProjectGit } = require('./git-repos.js');
const { parseStatusZ } = require('./git-parse.js');
const { runGit, withRepoLock } = require('./git-exec.js');
const { findWorkspace } = require('./workspaces.js');

const DIFF_MAX_BYTES = 256 * 1024;
const COMMIT_MESSAGE_MAX_BYTES = 4 * 1024;
const ADD_MAX_PATHS = 100;
const LOG_DEFAULT_LIMIT = 30;
const LOG_MAX_LIMIT = 100;
const GITHUB_TIMEOUT_MS = 10 * 1000;

/**
 * 把请求落到一个具体的仓库根上（复制 git-pull.js 的 resolveTarget，
 * 两处口径必须一致：改一处记得改另一处，或由协调者抽共用）。
 */
async function resolveTarget(ctx, params) {
  const item = findWorkspace(ctx, params && params.workspaceId);
  const candidates = item.directories;
  let projectPath = '';
  let marker = null;
  for (const dir of candidates) {
    // eslint-disable-next-line no-await-in-loop
    const found = await describeProjectGit(dir);
    if (found.isRepo) {
      projectPath = dir;
      marker = found;
      break;
    }
  }
  if (!marker) throw fail('NOT_A_REPO', '这个项目没有 Git 仓库');
  const requested = text(params && params.repo);
  if (requested && !isAbsolute(requested)) throw fail('FORBIDDEN', '仓库根要用绝对路径');
  const repoRoot = requested ? resolve(requested) : marker.root;
  if (!marker.repos.some((repo) => repo.root === repoRoot)) {
    throw fail('FORBIDDEN', '这个仓库不在该项目的识别结果里');
  }
  return { projectPath, repoRoot, marker };
}

/** runGit 失败翻译：git 没装 / 超时单独成码，其余带 stderr 摘要报 GIT_FAILED。 */
function gitFailure(result, fallbackMessage) {
  if (result.error === 'GIT_UNAVAILABLE') return fail('GIT_UNAVAILABLE', '这台电脑上没有可用的 git');
  if (result.error === 'TIMEOUT') return fail('TIMEOUT', 'git 超时了，稍后再试');
  const detail = String(result.stderr || '').trim().split('\n').slice(0, 3).join(' ').slice(0, 512);
  return fail('GIT_FAILED', detail || fallbackMessage || 'git 操作失败，回电脑上看一下具体原因');
}

async function gitStrict(root, args, options) {
  const result = await runGit(root, args, options);
  if (result.code !== 0) throw gitFailure(result);
  return result;
}

/**
 * remote url 掩码：http(s)://user:pass@host、http(s)://token@host 里的
 * 凭据段整段换成 ***；查询串里的 token 类参数同样掩掉。
 * ssh 写法 git@github.com:owner/repo 的 git 是固定用户名，不是凭据，保留。
 */
function maskRemoteUrl(url) {
  let value = String(url || '');
  value = value.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/@]+)@/i, (match, scheme, authority) => (
    /^(https?|ftp):\/\//i.test(scheme) ? `${scheme}***@` : match
  ));
  value = value.replace(/([?&](?:access_token|token|password|passwd|secret)=)[^&#]*/gi, '$1***');
  return value;
}

/** 从 remote url 解析 GitHub owner/repo；不是 github.com 的远程回 null。 */
function parseGithubRemote(url) {
  const value = String(url || '').trim();
  const patterns = [
    /^(?:https?|ssh|git):\/\/(?:[^/@]+@)?github\.com(?::\d+)?\/([^/]+)\/(.+?)(?:\.git)?\/?$/i,
    /^[^/@\s]+@github\.com:([^/]+)\/(.+?)(?:\.git)?\/?$/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(value);
    if (!match) continue;
    const owner = match[1];
    const repo = match[2];
    if (/^[A-Za-z0-9_.-]+$/.test(owner) && /^[A-Za-z0-9_.-]+$/.test(repo)) {
      return { owner, repo };
    }
    return null;
  }
  return null;
}

/** 远程列表：[{ name, url }]，url 已掩码。原始 url 只在本机内部用（解析 GitHub 用）。 */
async function remotesOf(root) {
  const result = await runGit(root, ['remote', '-v'], { timeoutMs: 4000 });
  if (result.code !== 0) throw gitFailure(result);
  const byName = new Map();
  for (const line of String(result.stdout || '').split('\n')) {
    const match = /^(\S+)\t(\S+) \((fetch|push)\)$/.exec(line.trim());
    if (!match) continue;
    const [, name, url, kind] = match;
    if (kind === 'fetch' || !byName.has(name)) byName.set(name, url);
  }
  return [...byName.entries()].map(([name, url]) => ({ name, url, maskedUrl: maskRemoteUrl(url) }));
}

/** porcelain v2 条目 → 面板文件清单（已暂存/未暂存分开列，与 git-read 同口径）。 */
function panelFiles(entries) {
  const files = [];
  for (const entry of entries) {
    const base = { path: entry.path, ...(entry.oldPath ? { oldPath: entry.oldPath } : {}) };
    if (entry.conflicted) {
      files.push({ ...base, stage: 'conflicted', status: `${entry.x}${entry.y}`, x: entry.x, y: entry.y });
      continue;
    }
    if (entry.untracked) {
      files.push({ ...base, stage: 'untracked', status: '??', x: '?', y: '?' });
      continue;
    }
    if (entry.x !== '.' && entry.x !== ' ') {
      files.push({ ...base, stage: 'staged', status: `${entry.x}.`, x: entry.x, y: '.' });
    }
    if (entry.y !== '.' && entry.y !== ' ') {
      files.push({ ...base, stage: 'unstaged', status: `.${entry.y}`, x: '.', y: entry.y });
    }
  }
  return files;
}

/**
 * GET /git/panel/status?workspaceId=&repo=
 * → { ok, repo, branch, detached, head, upstream, ahead, behind, dirtyCount,
 *     files: [{ path, oldPath?, stage, status, x, y }],
 *     remotes: [{ name, url（掩码） }] }
 */
async function handleGitPanelStatus(ctx, req, res) {
  const params = query(req);
  const target = await resolveTarget(ctx, {
    workspaceId: params.get('workspaceId'),
    repo: params.get('repo'),
  });
  const result = await withRepoLock(target.repoRoot, async () => {
    const status = await gitStrict(target.repoRoot, [
      'status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all',
    ], { timeoutMs: 8000, maxBytes: 8 * 1024 * 1024 });
    const { entries, branch } = parseStatusZ(status.stdout);
    const remotes = await remotesOf(target.repoRoot);
    return {
      repo: target.repoRoot,
      branch: branch.head,
      detached: !branch.head,
      head: branch.oid ? branch.oid.slice(0, 7) : null,
      upstream: branch.upstream || null,
      ahead: branch.upstream ? branch.ahead : null,
      behind: branch.upstream ? branch.behind : null,
      dirtyCount: entries.length,
      files: panelFiles(entries),
      remotes: remotes.map(({ name, maskedUrl }) => ({ name, url: maskedUrl })),
    };
  });
  sendJson(res, 200, { ok: true, ...result });
}

/**
 * GET /git/diff?workspaceId=&repo=&path=&staged=
 * 单文件 diff，上限 256KB（超出截断并置 truncated）。
 * 未跟踪文件没有索引可比，用 --no-index 跟空文件比，面板里能看到全文新增。
 */
async function handleGitDiff(ctx, req, res) {
  const params = query(req);
  const target = await resolveTarget(ctx, {
    workspaceId: params.get('workspaceId'),
    repo: params.get('repo'),
  });
  const filePath = repoTargetPath(params.get('path'));
  const staged = ['1', 'true', 'yes'].includes(text(params.get('staged')).toLowerCase());
  const result = await withRepoLock(target.repoRoot, async () => {
    const args = ['diff', ...(staged ? ['--cached'] : []), '--', filePath];
    let diff = await runGit(target.repoRoot, args, {
      timeoutMs: 15000,
      maxBytes: DIFF_MAX_BYTES + 64 * 1024,
    });
    if (diff.error && diff.error !== 'TOO_LARGE') throw gitFailure(diff);
    if (diff.code !== 0 && diff.error !== 'TOO_LARGE') throw gitFailure(diff);
    if (!staged && !diff.stdout) {
      const tracked = await runGit(target.repoRoot, ['ls-files', '--error-unmatch', '--', filePath], { timeoutMs: 4000 });
      if (tracked.code !== 0) {
        // 未跟踪（或不存在）：--no-index 有差异时退出码 1 是常态，只认输出。
        const noIndex = await runGit(target.repoRoot, ['diff', '--no-index', '--', devNull, filePath], {
          timeoutMs: 15000,
          maxBytes: DIFF_MAX_BYTES + 64 * 1024,
        });
        if (noIndex.stdout) diff = noIndex;
      }
    }
    let textOut = String(diff.stdout || '');
    let truncated = diff.error === 'TOO_LARGE' || diff.truncated === true;
    if (Buffer.byteLength(textOut, 'utf8') > DIFF_MAX_BYTES) {
      textOut = Buffer.from(textOut, 'utf8').subarray(0, DIFF_MAX_BYTES).toString('utf8');
      truncated = true;
    }
    return { path: filePath, staged, diff: textOut, truncated };
  });
  sendJson(res, 200, { ok: true, ...result });
}

/** POST /git/add { workspaceId, repo?, paths[] }：只暂存点名的文件，不做 add -A。 */
async function handleGitAdd(ctx, req, res) {
  const body = await bodyJson(req);
  const target = await resolveTarget(ctx, body);
  if (!Array.isArray(body.paths) || body.paths.length === 0) {
    throw fail('BAD_REQUEST', '需要 paths（要暂存的文件列表）');
  }
  if (body.paths.length > ADD_MAX_PATHS) {
    throw fail('BAD_REQUEST', `一次最多暂存 ${ADD_MAX_PATHS} 个文件`);
  }
  const paths = [...new Set(body.paths.map((item) => repoTargetPath(item)))];
  await withRepoLock(target.repoRoot, async () => {
    await gitStrict(target.repoRoot, ['add', '--', ...paths], { timeoutMs: 30000 });
  });
  sendJson(res, 200, { ok: true, added: paths });
}

/**
 * POST /git/commit { workspaceId, repo?, message }
 * 只提交已暂存的（不自动 add）；message 非空、上限 4KB。
 * 没有已暂存改动报 NOTHING_TO_COMMIT（需协调者在 util STATUS 加 409 映射，
 * 未加之前 handle() 按 500 出包，code 不变）。
 */
async function handleGitCommit(ctx, req, res) {
  const body = await bodyJson(req);
  const target = await resolveTarget(ctx, body);
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) throw fail('BAD_REQUEST', '需要提交说明（message）');
  if (Buffer.byteLength(message, 'utf8') > COMMIT_MESSAGE_MAX_BYTES) {
    throw fail('BAD_REQUEST', '提交说明太长（上限 4KB）');
  }
  const result = await withRepoLock(target.repoRoot, async () => {
    const staged = await runGit(target.repoRoot, ['diff', '--cached', '--quiet'], { timeoutMs: 8000 });
    if (staged.error) throw gitFailure(staged);
    if (staged.code === 0) {
      throw fail('NOTHING_TO_COMMIT', '没有已暂存的改动，先在面板里暂存要提交的文件');
    }
    const committed = await runGit(target.repoRoot, ['commit', '-m', message], { timeoutMs: 60000 });
    if (committed.code !== 0) {
      const stderr = String(committed.stderr || '');
      if (/nothing to commit|no changes added to commit/i.test(stderr)) {
        throw fail('NOTHING_TO_COMMIT', '没有已暂存的改动，先在面板里暂存要提交的文件');
      }
      if (/please tell me who you are|unable to auto-detect email/i.test(stderr)) {
        throw fail('GIT_FAILED', '这台电脑还没配 git 提交身份（user.name / user.email），回电脑上配一次');
      }
      throw gitFailure(committed, '提交失败（可能是钩子拒绝），回电脑上看一下');
    }
    const head = await gitStrict(target.repoRoot, ['rev-parse', 'HEAD'], { timeoutMs: 4000 });
    const hash = head.stdout.trim();
    return { hash, shortHash: hash.slice(0, 7), subject: message.split('\n')[0] };
  });
  sendJson(res, 200, { ok: true, ...result });
}

/**
 * GET /git/log?workspaceId=&repo=&limit=（默认 30，最大 100）
 * → { ok, commits: [{ hash, shortHash, author, time, subject }] }
 * 空仓库（还没有第一个提交）回空列表，不报错。
 */
async function handleGitLog(ctx, req, res) {
  const params = query(req);
  const target = await resolveTarget(ctx, {
    workspaceId: params.get('workspaceId'),
    repo: params.get('repo'),
  });
  const parsedLimit = Number.parseInt(params.get('limit') || '', 10);
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
    ? Math.min(parsedLimit, LOG_MAX_LIMIT)
    : LOG_DEFAULT_LIMIT;
  const commits = await withRepoLock(target.repoRoot, async () => {
    const head = await runGit(target.repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'], { timeoutMs: 4000 });
    if (head.error) throw gitFailure(head);
    if (head.code !== 0) return [];
    const log = await gitStrict(target.repoRoot, [
      'log', `-n${limit}`, '--format=%H%x1f%an%x1f%aI%x1f%s%x1e',
    ], { timeoutMs: 15000, maxBytes: 4 * 1024 * 1024 });
    return String(log.stdout || '')
      .split('\x1e')
      .map((block) => block.replace(/^\n/, '').trim())
      .filter(Boolean)
      .map((block) => {
        const [hash, author, time, subject] = block.split('\x1f');
        return {
          hash: hash || '',
          shortHash: (hash || '').slice(0, 7),
          author: author || '',
          time: time || '',
          subject: subject || '',
        };
      })
      .filter((commit) => commit.hash);
  });
  sendJson(res, 200, { ok: true, commits });
}

/**
 * Companion 凭据库约定文件里 credentialRef=github 的 token。
 *
 * 约定（协调者确认后以此为准）：env `DSH_GITHUB_CREDENTIAL_FILE` 指到文件时
 * 只读它；否则依次试 $DSH_HOME/credentials/github.json、
 * $DSH_HOME/companion/credentials/github.json、
 * /var/lib/dsh-companion/credentials/github.json、$DSH_HOME/credentials.json。
 * 文件形状兼容：纯文本 token、{ token|value|secret|password }、
 * { credentialRef: 'github', token }、以 github 为键的映射、条目数组
 * （credentialRef/id/name === 'github'）。
 *
 * 读不到 / 解析不出回 null，调用方报 AUTH_FAILED 提示去 Companion 配置。
 * token 只在本函数与请求头里出现，不进日志、回包、命令行。
 */
async function readGithubToken() {
  const override = text(process.env.DSH_GITHUB_CREDENTIAL_FILE);
  const candidates = override
    ? [override]
    : [
      join(dshHome(), 'credentials', 'github.json'),
      join(dshHome(), 'companion', 'credentials', 'github.json'),
      '/var/lib/dsh-companion/credentials/github.json',
      join(dshHome(), 'credentials.json'),
    ];
  for (const file of candidates) {
    let raw;
    try {
      // eslint-disable-next-line no-await-in-loop
      raw = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    const token = extractToken(raw);
    if (token) return token;
  }
  return null;
}

function tokenFromEntry(entry) {
  if (typeof entry === 'string') return entry.trim() || null;
  if (!entry || typeof entry !== 'object') return null;
  for (const key of ['token', 'value', 'secret', 'password', 'accessToken']) {
    if (typeof entry[key] === 'string' && entry[key].trim()) return entry[key].trim();
  }
  return null;
}

function extractToken(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // 不是 JSON 就当纯文本 token 文件（单行、无空格才认，防误读别的文本）。
    return /^\S+$/.test(trimmed) ? trimmed : null;
  }
  if (typeof parsed === 'string') return parsed.trim() || null;
  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      if (entry && typeof entry === 'object'
        && [entry.credentialRef, entry.id, entry.name].some((value) => value === 'github')) {
        const token = tokenFromEntry(entry);
        if (token) return token;
      }
    }
    return null;
  }
  if (parsed && typeof parsed === 'object') {
    if (parsed.github !== undefined) {
      const token = tokenFromEntry(parsed.github);
      if (token) return token;
    }
    if (parsed.credentials && typeof parsed.credentials === 'object') {
      return extractToken(JSON.stringify(parsed.credentials));
    }
    // 单条目文件：credentialRef 缺省或就是 github 才认。
    if (parsed.credentialRef === undefined || parsed.credentialRef === 'github') {
      return tokenFromEntry(parsed);
    }
  }
  return null;
}

/** 找 GitHub 远程（优先 origin），解析不出报 NOT_FOUND。 */
async function githubTarget(root) {
  const remotes = await remotesOf(root);
  const ordered = [...remotes].sort((a, b) => (a.name === 'origin' ? -1 : b.name === 'origin' ? 1 : 0));
  for (const remote of ordered) {
    const parsed = parseGithubRemote(remote.url);
    if (parsed) return { ...parsed, remote: remote.name };
  }
  throw fail('NOT_FOUND', '这个仓库没有 GitHub 远程，Actions 无从查起（绑远程回电脑上做）');
}

/**
 * 经 Companion 本机 MCP 调 github 工具（github_actions_runs/dispatch）。
 * 成功回解析结果；Companion 连不上回 null（回落直调）；工具报错抛分类 fail。
 * env DSH_GITHUB_API_BASE 显式设置时跳过 MCP（mock 测试直调口径）；
 * DSH_GITHUB_MCP_URL 覆盖 MCP 地址。
 */
async function companionGithub(tool, args = {}) {
  if (text(process.env.DSH_GITHUB_API_BASE) || text(process.env.DSH_GITHUB_CREDENTIAL_FILE)) return null;
  const url = text(process.env.DSH_GITHUB_MCP_URL) || 'http://127.0.0.1:8932/mcp/github';
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  let payload;
  try {
    payload = await response.json();
  } catch {
    return null;
  }
  const result = payload && payload.result;
  const first = result && Array.isArray(result.content) ? result.content[0] : null;
  const body = first && typeof first.text === 'string' ? first.text : '';
  if (!result || result.isError || (payload && payload.error)) {
    const detail = body || (payload && payload.error && payload.error.message) || '';
    if (/401|403|unauthorized|forbidden|未连接|还没有连接|no token|not configured/i.test(detail)) {
      throw fail('AUTH_FAILED', '还没有连接 GitHub：去「连接器」页连接 GitHub 后再看 Actions');
    }
    if (/404|not found/i.test(detail)) throw fail('NOT_FOUND', 'GitHub 上找不到这个仓库或 workflow');
    if (/422/i.test(detail)) throw fail('BAD_REQUEST', 'GitHub 拒绝了这次请求（workflow 或 ref 可能不对）');
    throw fail('REMOTE_UNAVAILABLE', 'Companion 的 GitHub 通道暂时不可用，稍后再试');
  }
  try {
    return JSON.parse(body);
  } catch {
    throw fail('REMOTE_UNAVAILABLE', 'Companion 的 GitHub 回包解析不了，稍后再试');
  }
}

/** 调 GitHub API；失败按口径翻译，错误信息里绝不带 token 与响应原文。 */
async function githubApi(pathname, { method = 'GET', body } = {}) {
  const token = await readGithubToken();
  if (!token) {
    throw fail('AUTH_FAILED', '还没有 GitHub 凭据：去 Companion 凭据库里配置 credentialRef=github 的 token');
  }
  const base = (text(process.env.DSH_GITHUB_API_BASE) || 'https://api.github.com').replace(/\/+$/, '');
  let response;
  try {
    response = await fetch(`${base}${pathname}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'dsh-mobile-devtools',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
  } catch {
    throw fail('REMOTE_UNAVAILABLE', '连不上 GitHub，检查一下这台电脑的网络');
  }
  if (response.status === 401 || response.status === 403) {
    throw fail('AUTH_FAILED', 'GitHub 凭据被拒：去 Companion 里检查 credentialRef=github 的 token 权限');
  }
  if (response.status === 404) throw fail('NOT_FOUND', 'GitHub 上找不到这个仓库或 workflow');
  if (response.status === 422) throw fail('BAD_REQUEST', 'GitHub 拒绝了这次请求（workflow 或 ref 可能不对）');
  if (!response.ok) throw fail('REMOTE_UNAVAILABLE', `GitHub 返回 ${response.status}，稍后再试`);
  if (response.status === 204) return null;
  try {
    return await response.json();
  } catch {
    throw fail('REMOTE_UNAVAILABLE', 'GitHub 回包解析不了，稍后再试');
  }
}

/**
 * GET /git/actions?workspaceId=&repo=
 * → { ok, repository: 'owner/repo', remote, runs: [{ id, name, displayTitle,
 *     runNumber, event, status, conclusion, branch, headSha, htmlUrl,
 *     createdAt, updatedAt, actor }] }
 */
async function handleGitActions(ctx, req, res) {
  const params = query(req);
  const target = await resolveTarget(ctx, {
    workspaceId: params.get('workspaceId'),
    repo: params.get('repo'),
  });
  const github = await withRepoLock(target.repoRoot, () => githubTarget(target.repoRoot));
  const viaCompanion = await companionGithub('github_actions_runs', {
    owner: github.owner, repo: github.repo, perPage: 20,
  });
  if (viaCompanion && Array.isArray(viaCompanion.runs)) {
    sendJson(res, 200, {
      ok: true,
      repository: `${github.owner}/${github.repo}`,
      remote: github.remote,
      runs: viaCompanion.runs,
    });
    return;
  }
  const data = await githubApi(
    `/repos/${encodeURIComponent(github.owner)}/${encodeURIComponent(github.repo)}/actions/runs?per_page=20`,
  );
  const runs = (data && Array.isArray(data.workflow_runs) ? data.workflow_runs : []).map((run) => ({
    id: run.id,
    name: run.name || '',
    displayTitle: run.display_title || '',
    workflowId: run.workflow_id ?? null,
    runNumber: run.run_number ?? null,
    event: run.event || '',
    status: run.status || '',
    conclusion: run.conclusion ?? null,
    branch: run.head_branch || '',
    headSha: run.head_sha || '',
    htmlUrl: run.html_url || '',
    createdAt: run.created_at || '',
    updatedAt: run.updated_at || '',
    actor: run.actor && typeof run.actor.login === 'string' ? run.actor.login : '',
  }));
  sendJson(res, 200, {
    ok: true,
    repository: `${github.owner}/${github.repo}`,
    remote: github.remote,
    runs,
  });
}

/**
 * POST /git/actions/dispatch { workspaceId, repo?, workflow, ref }
 * workflow 是 workflow 文件名（如 ci.yml）或数字 id；ref 是分支/tag 名。
 */
async function handleGitActionsDispatch(ctx, req, res) {
  const body = await bodyJson(req);
  const target = await resolveTarget(ctx, body);
  const workflow = text(body.workflow);
  if (!workflow || workflow.length > 128 || !/^[A-Za-z0-9_.-]+$/.test(workflow)) {
    throw fail('BAD_REQUEST', '需要 workflow（文件名如 ci.yml，或数字 id）');
  }
  const ref = text(body.ref);
  if (!ref || ref.length > 256 || !/^[A-Za-z0-9_./-]+$/.test(ref)
    || ref.startsWith('-') || ref.startsWith('/') || ref.includes('..') || ref.endsWith('.lock')) {
    throw fail('BAD_REQUEST', '需要合法的 ref（分支或 tag 名）');
  }
  const github = await withRepoLock(target.repoRoot, () => githubTarget(target.repoRoot));
  const viaCompanion = await companionGithub('github_actions_dispatch', {
    owner: github.owner, repo: github.repo, workflow, ref,
  });
  if (!viaCompanion) {
    await githubApi(
      `/repos/${encodeURIComponent(github.owner)}/${encodeURIComponent(github.repo)}`
        + `/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
      { method: 'POST', body: { ref } },
    );
  }
  sendJson(res, 200, {
    ok: true,
    dispatched: true,
    repository: `${github.owner}/${github.repo}`,
    workflow,
    ref,
  });
}

module.exports = {
  handleGitPanelStatus: handle(handleGitPanelStatus),
  handleGitDiff: handle(handleGitDiff),
  handleGitAdd: handle(handleGitAdd),
  handleGitCommit: handle(handleGitCommit),
  handleGitLog: handle(handleGitLog),
  handleGitActions: handle(handleGitActions),
  handleGitActionsDispatch: handle(handleGitActionsDispatch),
  // 纯函数导出供测试与协调者复用。
  maskRemoteUrl,
  parseGithubRemote,
  panelFiles,
  extractToken,
};
