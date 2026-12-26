'use strict';

/**
 * Git pull（仅 fast-forward）：`/api/dsh-mobile-devtools/git/pull`。
 *
 * 自 dsh-mobile-plugin lib/mobile/git.js 的 handleGitPull 抽出，判定口径不变：
 * 不收分支名 / 远端名 / 开关；脏工作区 409 DIRTY、无上游 409 NO_UPSTREAM、
 * 分叉 409 DIVERGED、凭据问题 AUTH_FAILED、网络问题 REMOTE_UNAVAILABLE；
 * 冲突与合并一律留给电脑，绝不自动合并。已是最新也回 ok（before == after）。
 *
 * 归属校验两遍：workspaceId 必须在宿主已注册工作区清单里（workspaceRegistry
 * 直读，见 workspaces.js）；仓库根必须是 git-repos.js 识别出的根之一。
 */

const { isAbsolute, resolve } = require('node:path');

const { sendJson, handle, fail, text, bodyJson } = require('./util.js');
const { describeProjectGit } = require('./git-repos.js');
const read = require('./git-read.js');
const { runGit, withRepoLock } = require('./git-exec.js');
const { findWorkspace } = require('./workspaces.js');

/**
 * 把请求落到一个具体的仓库根上。
 *
 * `repo` 可以不给（默认主仓库）；给了就必须是识别结果里的那几个根之一，
 * 而且必须是绝对路径。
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

/** HEAD 是否存在：空仓库（还没有第一个提交）时很多命令的行为不一样。 */
async function hasHead(root) {
  const result = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { timeoutMs: 4000 });
  return result.code === 0;
}

/**
 * 把 pull（fetch 那一段）的失败翻译成契约里的错误码，口径与移动插件一致：
 * 凭据问题 AUTH_FAILED、地址 / 网络 REMOTE_UNAVAILABLE、无上游 NO_UPSTREAM。
 */
function classifyPullFailure(stderr) {
  const value = String(stderr || '');
  if (/no upstream branch|has no upstream branch|no tracking information/i.test(value)) {
    return fail('NO_UPSTREAM', '这条分支还没有上游分支：先在电脑上推一次建立跟踪');
  }
  if (/untracked working tree files would be overwritten|local changes .* would be overwritten/i.test(value)) {
    return fail('DIRTY', '工作区里有会被拉取覆盖的文件，先提交或回电脑上处理');
  }
  if (/does not appear to be a git repository|could not resolve host|unable to access|connection (refused|timed out)|network is unreachable|no such remote/i.test(value)) {
    return fail('REMOTE_UNAVAILABLE', '连不上远端仓库，检查一下网络或远端地址');
  }
  if (/authentication failed|could not read username|could not read password|permission denied \(publickey\)|terminal prompts disabled|invalid username or password/i.test(value)) {
    return fail('AUTH_FAILED', '这台电脑上没有可用的远端凭据，回电脑上处理');
  }
  return fail('GIT_FAILED', '拉取失败，回电脑上看一下具体原因');
}

/**
 * POST git/pull { workspaceId, repo? }：把当前分支的上游拉下来，只做 fast-forward。
 * `changedFiles` 是这次快进改动的文件数，`before` / `after` 是完整提交哈希。
 */
async function handleGitPull(ctx, req, res) {
  const body = await bodyJson(req);
  const target = await resolveTarget(ctx, body);
  const result = await withRepoLock(target.repoRoot, async () => {
    if (!(await hasHead(target.repoRoot))) throw fail('NO_UPSTREAM', '这个仓库还没有第一次提交');
    const summary = await read.repoOf(target.repoRoot);
    if (summary.detached) throw fail('DETACHED', '现在不在任何分支上，回电脑上处理');
    if (!summary.upstream) throw fail('NO_UPSTREAM', '这条分支还没有上游分支：先在电脑上推一次建立跟踪');
    const status = await read.statusOf(target.repoRoot);
    if (status.staged.length > 0 || status.unstaged.length > 0 || status.conflicted.length > 0) {
      throw fail('DIRTY', '还有没提交的改动，先提交或回电脑上处理');
    }
    const headOf = async (ref) => {
      const rev = await runGit(target.repoRoot, ['rev-parse', '--verify', '--quiet', ref], { timeoutMs: 4000 });
      return rev.code === 0 ? rev.stdout.trim() : '';
    };
    const before = await headOf('HEAD');
    // 上游形如 origin/main：fetch 只拉它所在的那个远端，不收外部传进来的远端名。
    const remote = summary.upstream.split('/')[0];
    const fetched = await runGit(target.repoRoot, ['fetch', remote], { timeoutMs: 60000 });
    if (fetched.error === 'GIT_UNAVAILABLE') throw fail('GIT_UNAVAILABLE', '这台电脑上没有可用的 git');
    if (fetched.error === 'TIMEOUT') throw fail('TIMEOUT', '拉取超时了，稍后再试');
    if (fetched.code !== 0) throw classifyPullFailure(fetched.stderr);
    const upstream = await headOf('@{u}');
    if (!upstream) throw fail('NO_UPSTREAM', '这条分支还没有上游分支：先在电脑上推一次建立跟踪');
    if (upstream === before) {
      return { branch: summary.branch, before, after: before, changedFiles: 0 };
    }
    const isAncestor = async (ancestor, descendant) => {
      const check = await runGit(target.repoRoot, ['merge-base', '--is-ancestor', ancestor, descendant], { timeoutMs: 8000 });
      return check.code === 0;
    };
    // 本地领先远端（上游是 HEAD 的祖先）：没有可拉的，同样算已是最新。
    if (await isAncestor(upstream, before)) {
      return { branch: summary.branch, before, after: before, changedFiles: 0 };
    }
    if (!(await isAncestor(before, upstream))) {
      throw fail('DIVERGED', '本地与远端已经分叉，回电脑上处理（不会自动合并）');
    }
    const merged = await runGit(target.repoRoot, ['merge', '--ff-only', '@{u}'], { timeoutMs: 60000 });
    if (merged.error === 'GIT_UNAVAILABLE') throw fail('GIT_UNAVAILABLE', '这台电脑上没有可用的 git');
    if (merged.error === 'TIMEOUT') throw fail('TIMEOUT', '拉取超时了，稍后再试');
    if (merged.code !== 0) throw classifyPullFailure(merged.stderr);
    const after = await headOf('HEAD');
    const changed = await runGit(target.repoRoot, ['diff', '--name-only', before, after], {
      timeoutMs: 15000,
      maxBytes: 8 * 1024 * 1024,
    });
    const changedFiles = String(changed.stdout || '').split('\n').filter(Boolean).length;
    return { branch: summary.branch, before, after, changedFiles };
  });
  sendJson(res, 200, { ok: true, ...result });
}

module.exports = {
  handleGitPull: handle(handleGitPull),
  resolveTarget,
  classifyPullFailure,
};
