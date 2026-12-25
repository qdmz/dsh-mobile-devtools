'use strict';

/**
 * Git 只读摘要（pull 判定要用的最小子集），自 dsh-mobile-plugin lib/git/read.js
 * 抽出 repoOf / statusOf 两条，形状与原版一致。
 */

const { basename } = require('node:path');

const { runGit, runGitStrict } = require('./git-exec.js');
const { parseStatusZ, parseNumstatZ } = require('./git-parse.js');

/** 仓库摘要：分支、是否 detached、上游、领先落后、脏文件数。 */
async function repoOf(root) {
  const { stdout } = await runGitStrict(root, [
    'status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all',
  ], { timeoutMs: 8000 });
  const { entries, branch } = parseStatusZ(stdout);
  return {
    isRepo: true,
    root,
    name: basename(root),
    branch: branch.head,
    detached: !branch.head,
    head: branch.oid ? branch.oid.slice(0, 7) : null,
    upstream: branch.upstream || null,
    ahead: branch.upstream ? branch.ahead : null,
    behind: branch.upstream ? branch.behind : null,
    dirtyCount: entries.length,
    conflictedCount: entries.filter((entry) => entry.conflicted).length,
  };
}

/** 变更清单：已暂存 / 未暂存 / 未跟踪 / 冲突四组（pull 只判前三组是否为空）。 */
async function statusOf(root) {
  const [statusResult, unstagedResult, stagedResult] = await Promise.all([
    runGitStrict(root, ['status', '--porcelain=v2', '-z', '--untracked-files=all'], { timeoutMs: 8000 }),
    runGit(root, ['diff', '--numstat', '-z', '--find-renames'], { timeoutMs: 8000 }),
    runGit(root, ['diff', '--cached', '--numstat', '-z', '--find-renames'], { timeoutMs: 8000 }),
  ]);
  const { entries } = parseStatusZ(statusResult.stdout);
  const unstagedStats = new Map(parseNumstatZ(unstagedResult.stdout).map((item) => [item.path, item]));
  const stagedStats = new Map(parseNumstatZ(stagedResult.stdout).map((item) => [item.path, item]));

  const staged = [];
  const unstaged = [];
  const untracked = [];
  const conflicted = [];
  for (const entry of entries) {
    const base = { path: entry.path, ...(entry.oldPath ? { oldPath: entry.oldPath } : {}) };
    if (entry.conflicted) {
      conflicted.push({ ...base, status: 'U', additions: 0, deletions: 0, binary: false, stage: 'unstaged' });
      continue;
    }
    if (entry.untracked) {
      untracked.push({ ...base, status: '?', additions: 0, deletions: 0, binary: false, stage: 'untracked' });
      continue;
    }
    if (entry.x !== '.' && entry.x !== ' ') {
      const stats = stagedStats.get(entry.path) || {};
      staged.push({
        ...base,
        status: entry.x,
        additions: stats.additions ?? 0,
        deletions: stats.deletions ?? 0,
        binary: Boolean(stats.binary),
        stage: 'staged',
      });
    }
    if (entry.y !== '.' && entry.y !== ' ') {
      const stats = unstagedStats.get(entry.path) || {};
      unstaged.push({
        ...base,
        status: entry.y,
        additions: stats.additions ?? 0,
        deletions: stats.deletions ?? 0,
        binary: Boolean(stats.binary),
        stage: 'unstaged',
      });
    }
  }
  return { staged, unstaged, untracked, conflicted };
}

module.exports = { repoOf, statusOf };
