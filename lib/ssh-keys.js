'use strict';

/**
 * SSH 密钥配置（Gitee / GitHub 各一把，宿主机 ~/.ssh/dsh_<platform>_ed25519）。
 *
 * 为什么需要：连接器令牌在 Companion 加密保险库，扩展拿不到，克隆/推送
 * 私有仓只能靠 SSH。私钥只在宿主机、永不回包；回包只有公钥与指纹，
 * 用户把公钥加到平台 SSH 设置页后克隆/推送即通。
 *
 * 路由：
 *   GET  /ssh/status                 → { ok, platforms: { gitee: {...}, github: {...} } }
 *   POST /ssh/generate { platform }  → 无则生成（已有不覆盖），回该平台状态
 *   POST /ssh/test     { platform }  → ssh -T 判定授权，回 { ok, authorized, detail }
 * env DSH_SSH_KEY_DIR 覆盖钥匙目录（测试用），缺省 ~/.ssh。
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sendJson, handle, fail, text, bodyJson } = require('./util.js');

const PLATFORMS = {
  gitee: {
    host: 'gitee.com',
    settingsUrl: 'https://gitee.com/profile/sshkeys',
    label: 'Gitee',
  },
  github: {
    host: 'github.com',
    settingsUrl: 'https://github.com/settings/keys',
    label: 'GitHub',
  },
};

function keyDir() {
  return text(process.env.DSH_SSH_KEY_DIR) || path.join(os.homedir(), '.ssh');
}

function keyPath(platform) {
  return path.join(keyDir(), `dsh_${platform}_ed25519`);
}

function platformOf(value) {
  const platform = text(value);
  if (!Object.prototype.hasOwnProperty.call(PLATFORMS, platform)) {
    throw fail('BAD_REQUEST', 'platform 只能是 gitee 或 github');
  }
  return platform;
}

function run(file, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    }, (error, stdout, stderr) => {
      resolve({
        code: error && typeof error.code === 'number' ? error.code : (error ? -1 : 0),
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : '',
        enoent: !!(error && error.code === 'ENOENT'),
      });
    });
  });
}

/** 读一把钥匙的状态；不存在回 exists:false。公钥/指纹读不到时留空不报错。 */
async function keyStatus(platform) {
  const priv = keyPath(platform);
  const base = {
    platform,
    exists: false,
    publicKey: '',
    fingerprint: '',
    settingsUrl: PLATFORMS[platform].settingsUrl,
    keyPath: priv,
  };
  if (!fs.existsSync(priv)) return base;
  base.exists = true;
  try {
    base.publicKey = fs.readFileSync(`${priv}.pub`, 'utf8').trim();
  } catch { /* 公钥文件缺失时下面用 ssh-keygen -y 补 */ }
  if (!base.publicKey) {
    const derived = await run('ssh-keygen', ['-y', '-f', priv]);
    if (derived.code === 0) base.publicKey = derived.stdout.trim();
  }
  const fp = await run('ssh-keygen', ['-lf', `${priv}.pub`]);
  if (fp.code === 0) {
    const match = /SHA256:[A-Za-z0-9+/=]+/.exec(fp.stdout);
    if (match) base.fingerprint = match[0];
  }
  return base;
}

/** 无则生成 ed25519 无口令钥匙对（私钥 600）；已有不覆盖。回状态。 */
async function ensureKey(platform) {
  const priv = keyPath(platform);
  if (!fs.existsSync(priv)) {
    fs.mkdirSync(keyDir(), { recursive: true, mode: 0o700 });
    const result = await run('ssh-keygen', [
      '-t', 'ed25519', '-f', priv, '-N', '', '-C', `dsh-mobile-${platform}`,
    ]);
    if (result.enoent) throw fail('REMOTE_UNAVAILABLE', '这台电脑上没有 ssh-keygen，生成不了 SSH 密钥');
    if (result.code !== 0) throw fail('REMOTE_UNAVAILABLE', 'SSH 密钥生成失败，稍后再试');
    try { fs.chmodSync(priv, 0o600); } catch { /* 权限已由 ssh-keygen 设好时忽略 */ }
  }
  return keyStatus(platform);
}

/**
 * ssh -T 授权判定（纯函数供测试）：GitHub 成功横幅 "successfully authenticated"
 * 且退出码 1；Gitee 成功横幅含 "successfully authenticated" 或欢迎语；
 * 明确拒绝文案（Permission denied / not authorized）判未授权。
 */
function classifySshTest(platform, code, output) {
  const textOut = String(output || '');
  if (/successfully authenticated/i.test(textOut)) return true;
  if (platform === 'gitee' && /welcome to gitee|hi .+, you.ve successfully/i.test(textOut)) return true;
  if (/permission denied|not authorized|authentication failed/i.test(textOut)) return false;
  return code === 0;
}

async function handleSshStatus(ctx, req, res) {
  const platforms = {};
  for (const platform of Object.keys(PLATFORMS)) {
    // eslint-disable-next-line no-await-in-loop
    platforms[platform] = await keyStatus(platform);
  }
  sendJson(res, 200, { ok: true, platforms });
}

async function handleSshGenerate(ctx, req, res) {
  const body = await bodyJson(req);
  const platform = platformOf(body.platform);
  const status = await ensureKey(platform);
  sendJson(res, 200, { ok: true, ...status });
}

async function handleSshTest(ctx, req, res) {
  const body = await bodyJson(req);
  const platform = platformOf(body.platform);
  const priv = keyPath(platform);
  if (!fs.existsSync(priv)) {
    sendJson(res, 200, {
      ok: true, platform, authorized: false, exists: false,
      detail: '还没有生成 SSH 密钥，先点生成并把公钥加到平台设置页',
      settingsUrl: PLATFORMS[platform].settingsUrl,
    });
    return;
  }
  const result = await run('ssh', [
    '-T',
    '-i', priv,
    '-o', 'IdentitiesOnly=yes',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'StrictHostKeyChecking=accept-new',
    `git@${PLATFORMS[platform].host}`,
  ], 20000);
  const output = `${result.stdout}\n${result.stderr}`.trim();
  const authorized = classifySshTest(platform, result.code, output);
  sendJson(res, 200, {
    ok: true,
    platform,
    exists: true,
    authorized,
    detail: output.split('\n').filter(Boolean).slice(0, 2).join(' ').slice(0, 300),
    settingsUrl: PLATFORMS[platform].settingsUrl,
  });
}

module.exports = {
  PLATFORMS,
  keyDir,
  keyPath,
  keyStatus,
  ensureKey,
  classifySshTest,
  handleSshStatus: handle(handleSshStatus),
  handleSshGenerate: handle(handleSshGenerate),
  handleSshTest: handle(handleSshTest),
};
