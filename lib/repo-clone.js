'use strict';

/**
 * 一键克隆（Gitee / GitHub 对称）：POST /gitee/clone、POST /github/clone，
 * body { owner, repo } → 克隆到 <克隆目录>/<repo>。
 *
 * 凭据口径：连接器令牌在 Companion 加密保险库，扩展拿不到、也不该拿；
 * 私有仓靠宿主机 SSH 钥匙（lib/ssh-keys.js 同一把）。顺序：
 *   1. 有钥匙先试 SSH git@<host>:owner/repo.git；
 *   2. 否则/失败再试 HTTPS（公开仓直接成功）；
 *   3. HTTPS 鉴权失败（私有仓）→ 生成钥匙（已有不覆盖），回 AUTH_FAILED
 *      + data { publicKey, settingsUrl, hint }，用户加公钥后再点克隆。
 * 目标目录已存在且非空 → ALREADY_CLONED + data { path }。
 * env：DSH_<PLATFORM>_CLONE_DIR 覆盖克隆目录（缺省 ~/code）；
 *      DSH_<PLATFORM>_CLONE_BASE 覆盖克隆源基址（测试用本地 bare 仓：
 *      <base>/owner/repo.git 直接克隆，via 回 "base"）。
 * 克隆 execFile git 参数数组、GIT_TERMINAL_PROMPT=0、超时 180 秒，
 * 失败清理半成品目录。成功回 { ok, path, owner, repo, via, head }。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sendJson, handle, fail, text, bodyJson } = require('./util.js');
const { PLATFORMS, keyPath, ensureKey } = require('./ssh-keys.js');
const { runGit } = require('./git-exec.js');

const NAME_RE = /^[A-Za-z0-9_.-]+$/;
const CLONE_TIMEOUT_MS = 180 * 1000;

function cloneDir(platform) {
  return text(process.env[`DSH_${platform.toUpperCase()}_CLONE_DIR`])
    || path.join(os.homedir(), 'code');
}

function isAuthFailure(stderr) {
  return /authentication failed|permission denied|could not read username|terminal prompts disabled|repository not found|not found|403|401/i
    .test(String(stderr || ''));
}

async function tryClone(url, dest, extraEnv) {
  const parent = path.dirname(dest);
  fs.mkdirSync(parent, { recursive: true });
  return runGit(parent, ['clone', '--', url, dest], {
    timeoutMs: CLONE_TIMEOUT_MS,
    env: extraEnv || {},
  });
}

function cleanup(dest) {
  try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* 清不掉也不挡错误回包 */ }
}

async function headOf(dest) {
  const result = await runGit(dest, ['rev-parse', '--short', 'HEAD'], { timeoutMs: 10000 });
  return result.code === 0 ? result.stdout.trim() : '';
}

function makeCloneHandler(platform) {
  const meta = PLATFORMS[platform];
  return handle(async (ctx, req, res) => {
    const body = await bodyJson(req);
    const owner = text(body.owner);
    const repo = text(body.repo);
    if (!NAME_RE.test(owner) || !NAME_RE.test(repo) || repo === '.' || repo === '..') {
      throw fail('BAD_REQUEST', '需要合法的 owner 与 repo');
    }
    const dest = path.join(cloneDir(platform), repo);
    if (fs.existsSync(dest) && fs.readdirSync(dest).length > 0) {
      throw fail('ALREADY_CLONED', `这个仓库已经在宿主机上了：${dest}`, { path: dest });
    }

    const base = text(process.env[`DSH_${platform.toUpperCase()}_CLONE_BASE`]);
    const attempts = [];
    if (base) {
      attempts.push({ via: 'base', url: `${base.replace(/\/+$/, '')}/${owner}/${repo}.git` });
    } else {
      const priv = keyPath(platform);
      if (fs.existsSync(priv)) {
        attempts.push({
          via: 'ssh',
          url: `git@${meta.host}:${owner}/${repo}.git`,
          env: {
            GIT_SSH_COMMAND: `ssh -i ${priv} -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new`,
          },
        });
      }
      attempts.push({ via: 'https', url: `https://${meta.host}/${owner}/${repo}.git` });
    }

    let lastStderr = '';
    for (const attempt of attempts) {
      // eslint-disable-next-line no-await-in-loop
      const result = await tryClone(attempt.url, dest, attempt.env);
      if (result.code === 0) {
        sendJson(res, 200, {
          ok: true, path: dest, owner, repo, via: attempt.via,
          // eslint-disable-next-line no-await-in-loop
          head: await headOf(dest),
        });
        return;
      }
      lastStderr = result.stderr || '';
      cleanup(dest);
      if (result.error === 'GIT_UNAVAILABLE') throw fail('GIT_UNAVAILABLE', '这台电脑上没有可用的 git');
      if (result.error === 'TIMEOUT') throw fail('TIMEOUT', '克隆超时（180 秒），检查网络后重试');
    }

    if (!base && isAuthFailure(lastStderr)) {
      const status = await ensureKey(platform);
      throw fail(
        'AUTH_FAILED',
        `克隆被拒（多半是私有仓库）：把下面这把公钥加到 ${meta.label} 的 SSH 设置页，再点一次克隆`,
        {
          publicKey: status.publicKey,
          fingerprint: status.fingerprint,
          settingsUrl: meta.settingsUrl,
          hint: `打开 ${meta.settingsUrl} 添加公钥后，再点「克隆到工作区」`,
        },
      );
    }
    throw fail('REMOTE_UNAVAILABLE', `克隆失败：${lastStderr.trim().split('\n').filter(Boolean).slice(-1)[0] || '连不上仓库'}`.slice(0, 300));
  });
}

module.exports = {
  makeCloneHandler,
  isAuthFailure,
  handleGiteeClone: makeCloneHandler('gitee'),
  handleGithubClone: makeCloneHandler('github'),
};
