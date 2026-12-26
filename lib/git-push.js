'use strict';

/**
 * Git 状态预览 + push：`/api/dsh-mobile-devtools/git/status`（GET，只读预览）与
 * `/api/dsh-mobile-devtools/git/push`（POST）。
 *
 * 与 git-pull.js 同口径：不收分支名 / 远端名 / 任何开关，接口不接收密码 / token，
 * 凭据走宿主机器上现有的 git 配置（SSH 密钥、credential helper）；永不 --force，
 * 不提供强推入口。推送前先 fetch 上游所在远端刷新远程跟踪分支，再判定：
 * 远端领先（无论本地是否也领先）一律 409 NON_FAST_FORWARD，绝不自动合并 /
 * 变基，冲突留给电脑；没有可推的提交回 ok 且 pushedCommits 为 0。
 * 脏工作区不挡推送（push 只推已提交的），预览里带 dirtyCount 供前端提醒
 * 「未提交的改动不会被推上去」。
 *
 * 归属校验与 pull 共用 resolveTarget：workspaceId 必须在宿主已注册工作区清单
 * 里，仓库根必须是 git-repos.js 识别出的根之一。写操作按仓库串行（withRepoLock）。
 */

const { sendJson, handle, fail, query, bodyJson } = require('./util.js');
const read = require('./git-read.js');
const { runGit, withRepoLock } = require('./git-exec.js');
const { resolveTarget, classifyPullFailure } = require('./git-pull.js');

/** HEAD 是否存在：空仓库（还没有第一个提交）时没有可推的东西。 */
async function hasHead(root) {
  const result = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { timeoutMs: 4000 });
  return result.code === 0;
}

async function headOf(root, ref) {
  const rev = await runGit(root, ['rev-parse', '--verify', '--quiet', ref], { timeoutMs: 4000 });
  return rev.code === 0 ? rev.stdout.trim() : '';
}

/**
 * 把 push 的失败翻译成契约错误码，口径与 pull 对齐，另补两类推送专属：
 * NON_FAST_FORWARD（远端有本地没有的提交，先拉取）、PUSH_REJECTED
 * （远端钩子 / 受保护分支拒绝，与「先拉取」是两回事，不要混报）。
 * stderr 只用来分类，不下发（里面可能带远端地址）。
 */
function classifyPushFailure(stderr) {
  const value = String(stderr || '');
  if (/no upstream branch|has no upstream branch|set-upstream|no tracking information/i.test(value)) {
    return fail('NO_UPSTREAM', '这条分支还没有上游分支：先在电脑上推一次建立跟踪');
  }
  if (/non-fast-forward|fetch first|tip of your current branch is behind/i.test(value)) {
    return fail('NON_FAST_FORWARD', '远端有你还没拉取的提交，先拉取再推（不会自动合并，也不会强推）');
  }
  if (/\[remote rejected\]|protected branch|pre-receive hook declined|hook declined/i.test(value)) {
    return fail('PUSH_REJECTED', '远端拒绝了这次推送（受保护分支或远端钩子），回电脑上看一下');
  }
  if (/\[rejected\]/i.test(value)) {
    return fail('NON_FAST_FORWARD', '远端有你还没拉取的提交，先拉取再推（不会自动合并，也不会强推）');
  }
  // 地址 / 网络先判：这类 stderr 末尾也会跟一句 "Please make sure you have the
  // correct access rights"，先判凭据会把「地址写错」说成「没配凭据」。
  if (/does not appear to be a git repository|could not resolve host|unable to access|connection (refused|timed out)|network is unreachable|no such remote/i.test(value)) {
    return fail('REMOTE_UNAVAILABLE', '连不上远端仓库，检查一下网络或远端地址');
  }
  if (/authentication failed|could not read username|could not read password|permission denied \(publickey\)|terminal prompts disabled|invalid username or password|the requested url returned error: 40[13]/i.test(value)) {
    return fail('AUTH_FAILED', '这台电脑上没有可用的远端凭据，回电脑上处理');
  }
  return fail('GIT_FAILED', '推送失败，回电脑上看一下具体原因');
}

/** 预览形状：分支 / 上游 / 远端名 / 领先落后 / 脏文件数。ahead/behind 基于本地远程跟踪分支，可能过期。 */
function previewOf(summary) {
  return {
    branch: summary.branch,
    detached: summary.detached,
    head: summary.head,
    upstream: summary.upstream,
    remote: summary.upstream ? summary.upstream.split('/')[0] : null,
    ahead: summary.ahead,
    behind: summary.behind,
    dirtyCount: summary.dirtyCount,
    conflictedCount: summary.conflictedCount,
  };
}

/**
 * GET git/status?workspaceId=&repo?：推送前状态预览（只读，不 fetch、不改任何东西）。
 * ahead/behind 是相对本地远程跟踪分支的计数，上次 fetch 之后远端若有新提交，
 * 这里看不到——push 本身会先 fetch 再判定，预览只作确认弹窗的参考。
 */
async function handleGitStatus(ctx, req, res) {
  const params = query(req);
  const target = await resolveTarget(ctx, {
    workspaceId: params.get('workspaceId'),
    repo: params.get('repo'),
  });
  const summary = await read.repoOf(target.repoRoot);
  sendJson(res, 200, { ok: true, ...previewOf(summary) });
}

/**
 * POST git/push { workspaceId, repo? }：把当前分支推到它的上游，永不强制。
 * 回 { ok, branch, upstream, remote, before, after, pushedCommits, ahead, behind }，
 * before 是推送前上游（远程跟踪）指向，after 是 HEAD，均为完整提交哈希；
 * 没有可推时 pushedCommits 为 0、before == after。
 */
async function handleGitPush(ctx, req, res) {
  const body = await bodyJson(req);
  const target = await resolveTarget(ctx, body);
  const result = await withRepoLock(target.repoRoot, async () => {
    if (!(await hasHead(target.repoRoot))) throw fail('NO_UPSTREAM', '这个仓库还没有第一次提交');
    const summary = await read.repoOf(target.repoRoot);
    if (summary.detached) throw fail('DETACHED', '现在不在任何分支上，回电脑上处理');
    if (!summary.upstream) throw fail('NO_UPSTREAM', '这条分支还没有上游分支：先在电脑上推一次建立跟踪');
    // 上游形如 origin/main：fetch 只拉它所在的那个远端，不收外部传进来的远端名。
    // 先刷新远程跟踪分支，领先 / 落后判定才不是拿过期数据猜。
    const remote = summary.upstream.split('/')[0];
    const fetched = await runGit(target.repoRoot, ['fetch', remote], { timeoutMs: 60000 });
    if (fetched.error === 'GIT_UNAVAILABLE') throw fail('GIT_UNAVAILABLE', '这台电脑上没有可用的 git');
    if (fetched.error === 'TIMEOUT') throw fail('TIMEOUT', '推送超时了，稍后再试');
    if (fetched.code !== 0) {
      // fetch 段失败口径与 pull 一致，只是兜底文案换成推送。
      const failure = classifyPullFailure(fetched.stderr);
      if (failure.code === 'GIT_FAILED') failure.message = '推送失败，回电脑上看一下具体原因';
      throw failure;
    }
    const fresh = await read.repoOf(target.repoRoot);
    const before = await headOf(target.repoRoot, '@{u}');
    const after = await headOf(target.repoRoot, 'HEAD');
    if (!before) throw fail('NO_UPSTREAM', '这条分支还没有上游分支：先在电脑上推一次建立跟踪');
    const ahead = fresh.ahead ?? 0;
    const behind = fresh.behind ?? 0;
    if (behind > 0) {
      throw fail('NON_FAST_FORWARD', '远端有你还没拉取的提交，先拉取再推（不会自动合并，也不会强推）');
    }
    if (ahead === 0) {
      return {
        branch: fresh.branch, upstream: fresh.upstream, remote,
        before, after, pushedCommits: 0, ahead: 0, behind: 0,
      };
    }
    // 不带任何参数：推当前分支到已配置上游。没有 --force 的入口，也不收外部开关。
    const pushed = await runGit(target.repoRoot, ['push'], { timeoutMs: 60000 });
    if (pushed.error === 'GIT_UNAVAILABLE') throw fail('GIT_UNAVAILABLE', '这台电脑上没有可用的 git');
    if (pushed.error === 'TIMEOUT') throw fail('TIMEOUT', '推送超时了，稍后再试');
    if (pushed.code !== 0) throw classifyPushFailure(pushed.stderr);
    const done = await read.repoOf(target.repoRoot);
    return {
      branch: done.branch, upstream: done.upstream, remote,
      before, after, pushedCommits: ahead,
      ahead: done.ahead ?? 0, behind: done.behind ?? 0,
    };
  });
  sendJson(res, 200, { ok: true, ...result });
}

module.exports = {
  handleGitStatus: handle(handleGitStatus),
  handleGitPush: handle(handleGitPush),
  classifyPushFailure,
};
