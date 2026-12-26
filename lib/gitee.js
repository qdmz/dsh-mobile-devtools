'use strict';

/**
 * Gitee 面板接口（只读）：status / repos / pulls / issues / pipelines。
 *
 * 口径与 git-panel.js 的 GitHub Actions 一致：token 从 Companion 凭据库约定文件读
 * （credentialRef=gitee，候选路径同款，见 readGiteeToken），token 不进日志、
 * 不进回包、不进命令行；调 Gitee OpenAPI v5（https://gitee.com/api/v5，
 * env `DSH_GITEE_API_BASE` 或 `COMPANION_GITEE_API` 可覆盖，mock 测试用），
 * 私人令牌按官方口径走 access_token 参数（设置 → 安全设置 → 私人令牌，
 * scope 建议 user_info/projects/pull_requests/issues/notes）。
 *
 * 流水线（Gitee Go）无公开 OpenAPI v5 端点：官方帮助中心只有产品/配置文档，
 * OpenAPI swagger 里没有 pipelines；gitee-cli 走的是未公开的内部网关
 * （/gitee-go/ipipe/rest/v5…），不拿来当公开接口用。故 /gitee/pipelines
 * 回 { supported:false, note, url }，App 侧给跳转链接 + 状态占位。
 *
 * 路由（协调者在 index.js 集成，本文件只导出 handler）：
 *   GET /gitee/status
 *   GET /gitee/repos?page=&perPage=
 *   GET /gitee/pulls?owner=&repo=&state=&page=&perPage=
 *   GET /gitee/issues?owner=&repo=&state=&page=&perPage=
 *   GET /gitee/pipelines?owner=&repo=
 */

const { readFile } = require('node:fs/promises');
const { join } = require('node:path');

const { sendJson, handle, fail, text, query, dshHome } = require('./util.js');

const GITEE_TIMEOUT_MS = 10 * 1000;
const NAME_RE = /^[A-Za-z0-9_.-]+$/;

/** 从 git remote url 解析 Gitee owner/repo；不是 gitee.com 的远程回 null。支持 https / ssh 两种写法。 */
function parseGiteeRemote(url) {
  const value = String(url || '').trim();
  const patterns = [
    /^(?:https?|ssh|git):\/\/(?:[^/@]+@)?gitee\.com(?::\d+)?\/([^/]+)\/(.+?)(?:\.git)?\/?$/i,
    /^[^/@\s]+@gitee\.com:([^/]+)\/(.+?)(?:\.git)?\/?$/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(value);
    if (!match) continue;
    const owner = match[1];
    const repo = match[2];
    if (NAME_RE.test(owner) && NAME_RE.test(repo)) return { owner, repo };
    return null;
  }
  return null;
}

/**
 * Gitee API 失败分类 → 本扩展错误码（纯函数，供测试）。
 * 入参可以是 HTTP 状态码数字、带 status 的 Error，或网络异常（无状态码）。
 * 注意：RATE_LIMITED 目前不在 util.js 的 STATUS_BY_CODE 里，协调者集成时需补
 * `RATE_LIMITED: 429` 映射，否则 handle() 会回落成 500（code 本身仍是 RATE_LIMITED）。
 */
function classifyGiteeError(error) {
  const status = typeof error === 'number'
    ? error
    : (error && typeof error.status === 'number' ? error.status : 0);
  if (status === 401 || status === 403) return 'AUTH_FAILED';
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'RATE_LIMITED';
  if (status === 400 || status === 422) return 'BAD_REQUEST';
  return 'REMOTE_UNAVAILABLE';
}

function giteeFailure(status) {
  const code = classifyGiteeError(status);
  const message = {
    AUTH_FAILED: 'Gitee 凭据被拒：去「连接器」页检查 Gitee 私人令牌的 scope（user_info/projects/pull_requests/issues/notes）',
    NOT_FOUND: 'Gitee 上找不到这个仓库或资源',
    RATE_LIMITED: 'Gitee API 限流了（429），稍后再试',
    BAD_REQUEST: 'Gitee 拒绝了这次请求（参数可能不对）',
    REMOTE_UNAVAILABLE: status ? `Gitee 返回 ${status}，稍后再试` : '连不上 Gitee，检查一下这台电脑的网络',
  }[code];
  return fail(code, message);
}

/**
 * Companion 凭据库约定文件里 credentialRef=gitee 的 token（与 git-panel 的
 * readGithubToken 同约定，只是换成 gitee）：env `DSH_GITEE_CREDENTIAL_FILE`
 * 指到文件时只读它；否则依次试 $DSH_HOME/credentials/gitee.json、
 * $DSH_HOME/companion/credentials/gitee.json、
 * /var/lib/dsh-companion/credentials/gitee.json、$DSH_HOME/credentials.json。
 * 文件形状兼容：纯文本 token、{ token|value|secret|password|accessToken }、
 * { credentialRef: 'gitee', token }、以 gitee 为键的映射、条目数组
 * （credentialRef/id/name === 'gitee'）。读不到 / 解析不出回 null。
 */
async function readGiteeToken() {
  const override = text(process.env.DSH_GITEE_CREDENTIAL_FILE);
  const candidates = override
    ? [override]
    : [
      join(dshHome(), 'credentials', 'gitee.json'),
      join(dshHome(), 'companion', 'credentials', 'gitee.json'),
      '/var/lib/dsh-companion/credentials/gitee.json',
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
    const token = extractGiteeToken(raw);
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

function extractGiteeToken(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return /^\S+$/.test(trimmed) ? trimmed : null;
  }
  if (typeof parsed === 'string') return parsed.trim() || null;
  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      if (entry && typeof entry === 'object'
        && [entry.credentialRef, entry.id, entry.name].some((value) => value === 'gitee')) {
        const token = tokenFromEntry(entry);
        if (token) return token;
      }
    }
    return null;
  }
  if (parsed && typeof parsed === 'object') {
    if (parsed.gitee !== undefined) {
      const token = tokenFromEntry(parsed.gitee);
      if (token) return token;
    }
    if (parsed.credentials && typeof parsed.credentials === 'object') {
      return extractGiteeToken(JSON.stringify(parsed.credentials));
    }
    if (parsed.credentialRef === undefined || parsed.credentialRef === 'gitee') {
      return tokenFromEntry(parsed);
    }
  }
  return null;
}

function apiBase() {
  return (text(process.env.DSH_GITEE_API_BASE)
    || text(process.env.COMPANION_GITEE_API)
    || 'https://gitee.com/api/v5').replace(/\/+$/, '');
}

/** 调 Gitee API；失败按 classifyGiteeError 翻译，错误信息里绝不带 token、URL 与响应原文。 */
async function giteeApi(pathname, params = {}) {
  const token = await readGiteeToken();
  if (!token) {
    throw fail('AUTH_FAILED', '还没有连接 Gitee：去「连接器」页用私人令牌连接（credentialRef=gitee）');
  }
  const url = new URL(apiBase() + pathname);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  url.searchParams.set('access_token', token);
  let response;
  try {
    response = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'dsh-mobile-devtools' },
      signal: AbortSignal.timeout(GITEE_TIMEOUT_MS),
    });
  } catch {
    throw giteeFailure(0);
  }
  if (!response.ok) throw giteeFailure(response.status);
  try {
    return await response.json();
  } catch {
    throw fail('REMOTE_UNAVAILABLE', 'Gitee 回包解析不了，稍后再试');
  }
}

function pageParams(params) {
  const page = Math.max(1, parseInt(params.get('page'), 10) || 1);
  const perPage = Math.min(100, Math.max(1, parseInt(params.get('perPage'), 10) || 20));
  return { page, per_page: perPage };
}

function ownerRepo(params) {
  const owner = text(params.get('owner'));
  const repo = text(params.get('repo'));
  if (!NAME_RE.test(owner) || !NAME_RE.test(repo)) {
    throw fail('BAD_REQUEST', '需要合法的 owner 与 repo（仓库所属空间 path 与仓库 path）');
  }
  return { owner, repo };
}

function repoLite(r) {
  return {
    fullName: r.full_name || '',
    name: r.name || '',
    owner: (r.owner && r.owner.login) || (r.namespace && r.namespace.path) || '',
    description: r.description || '',
    private: !!r.private,
    defaultBranch: r.default_branch || '',
    language: r.language || '',
    stars: r.stargazers_count ?? null,
    forks: r.forks_count ?? null,
    openIssues: r.open_issues_count ?? null,
    htmlUrl: r.html_url || '',
    updatedAt: r.updated_at || '',
    pushedAt: r.pushed_at || '',
  };
}

function pullLite(p) {
  return {
    number: p.number ?? null,
    title: p.title || '',
    state: p.state || '',
    user: (p.user && p.user.login) || '',
    head: (p.head && (p.head.ref || p.head.label)) || '',
    base: (p.base && (p.base.ref || p.base.label)) || '',
    draft: !!p.draft,
    comments: p.comments ?? null,
    createdAt: p.created_at || '',
    updatedAt: p.updated_at || '',
    htmlUrl: p.html_url || '',
  };
}

function issueLite(i) {
  return {
    number: i.number ?? null,
    title: i.title || '',
    state: i.state || '',
    user: (i.user && i.user.login) || '',
    labels: (i.labels || []).map((l) => l.name).filter(Boolean),
    comments: i.comments ?? null,
    createdAt: i.created_at || '',
    updatedAt: i.updated_at || '',
    htmlUrl: i.html_url || '',
    repo: (i.repository && i.repository.full_name) || '',
  };
}

function asList(data) {
  if (!Array.isArray(data)) throw fail('REMOTE_UNAVAILABLE', 'Gitee 回包形状不对，稍后再试');
  return data;
}

/** GET /gitee/status → { ok, connected, account?, name? }；未连接 / 令牌被拒都回 connected:false，不报错。 */
async function handleGiteeStatus(ctx, req, res) {
  const token = await readGiteeToken();
  if (!token) {
    sendJson(res, 200, { ok: true, connected: false });
    return;
  }
  try {
    const user = await giteeApi('/user');
    sendJson(res, 200, {
      ok: true,
      connected: true,
      account: (user && user.login) || '',
      name: (user && user.name) || '',
    });
  } catch (error) {
    sendJson(res, 200, {
      ok: true,
      connected: false,
      code: error && typeof error.code === 'string' ? error.code : 'REMOTE_UNAVAILABLE',
    });
  }
}

/** GET /gitee/repos → { ok, repos: [...] }（GET /user/repos）。 */
async function handleGiteeRepos(ctx, req, res) {
  const params = query(req);
  const data = asList(await giteeApi('/user/repos', { ...pageParams(params), type: 'all', sort: 'updated' }));
  sendJson(res, 200, { ok: true, repos: data.map(repoLite) });
}

/** GET /gitee/pulls?owner=&repo=&state= → { ok, owner, repo, state, pulls: [...] }。 */
async function handleGiteePulls(ctx, req, res) {
  const params = query(req);
  const { owner, repo } = ownerRepo(params);
  const state = ['open', 'closed', 'merged', 'all'].includes(params.get('state')) ? params.get('state') : 'open';
  const data = asList(await giteeApi(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
    { state, ...pageParams(params) },
  ));
  sendJson(res, 200, { ok: true, owner, repo, state, pulls: data.map(pullLite) });
}

/** GET /gitee/issues?owner=&repo=&state= → { ok, owner, repo, state, issues: [...] }（repo 作参数，官方口径）。 */
async function handleGiteeIssues(ctx, req, res) {
  const params = query(req);
  const { owner, repo } = ownerRepo(params);
  const state = ['open', 'progressing', 'closed', 'rejected', 'all'].includes(params.get('state'))
    ? params.get('state') : 'open';
  const data = asList(await giteeApi(`/repos/${encodeURIComponent(owner)}/issues`, {
    repo,
    state,
    ...pageParams(params),
  }));
  sendJson(res, 200, { ok: true, owner, repo, state, issues: data.map(issueLite) });
}

/**
 * GET /gitee/pipelines?owner=&repo= → { ok, supported:false, note, url, owner, repo }
 * 流水线无公开 OpenAPI，页面给跳转链接 + 状态占位，不编造端点。
 */
async function handleGiteePipelines(ctx, req, res) {
  const params = query(req);
  const { owner, repo } = ownerRepo(params);
  sendJson(res, 200, {
    ok: true,
    supported: false,
    owner,
    repo,
    note: '流水线（Gitee Go）无公开 OpenAPI，状态暂不可查；点链接去 Gitee 网页看流水线。',
    url: `https://gitee.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/gitee_go`,
  });
}

module.exports = {
  handleGiteeStatus: handle(handleGiteeStatus),
  handleGiteeRepos: handle(handleGiteeRepos),
  handleGiteePulls: handle(handleGiteePulls),
  handleGiteeIssues: handle(handleGiteeIssues),
  handleGiteePipelines: handle(handleGiteePipelines),
  // 纯函数导出供测试与协调者复用。
  parseGiteeRemote,
  classifyGiteeError,
  extractGiteeToken,
};
