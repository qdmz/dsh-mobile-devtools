'use strict';

/**
 * dsh-mobile-devtools 共用小件：JSON 出包、请求体读取、错误码映射。
 *
 * 错误形状与 dsh-mobile-plugin 的 git/snapshots 接口保持一致
 * （{ ok:false, error:{ code, message } }），App 端换通道时不用改解析。
 */

const os = require('node:os');
const path = require('node:path');
const { isAbsolute } = require('node:path');

/** DSH 数据目录：DSH_HOME 可覆盖，缺省 ~/.dsh（与宿主口径一致）。 */
function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function sendJson(res, status, body) {
  let text;
  try {
    text = JSON.stringify(body);
  } catch {
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(text);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  if (req && req.body !== undefined && req.body !== null) {
    return Promise.resolve(req.body);
  }
  return new Promise((resolve) => {
    let raw = '';
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > maxBytes) {
        try { req.destroy(); } catch { /* 已断 */ }
        done(null);
      }
    });
    req.on('end', () => {
      if (!raw) return done(null);
      try { done(JSON.parse(raw)); } catch { done(null); }
    });
    req.on('error', () => done(null));
  });
}

/** 错误码 → HTTP 状态。前端只认 code，message 只用于排障与兜底文案。 */
const STATUS_BY_CODE = {
  BAD_REQUEST: 400,
  JSON_BODY_REQUIRED: 400,
  PATH_OUTSIDE: 400,
  FORBIDDEN: 403,
  AUTH_FAILED: 403,
  NOT_FOUND: 404,
  NOT_A_REPO: 404,
  DIRTY: 409,
  DETACHED: 409,
  NO_UPSTREAM: 409,
  DIVERGED: 409,
  NON_FAST_FORWARD: 409,
  PUSH_REJECTED: 409,
  GIT_FAILED: 500,
  WORKSPACE_UNAVAILABLE: 502,
  REMOTE_UNAVAILABLE: 502,
  GIT_UNAVAILABLE: 503,
  TIMEOUT: 504,
  DB_UNAVAILABLE: 503,
  SEARCH_UNAVAILABLE: 503,
  BROWSER_UNAVAILABLE: 503,
  DB_QUERY_FAILED: 400,
  SEARCH_FAILED: 500,
  BROWSER_ERROR: 502,
  EVAL_FAILED: 400,
  NOTHING_TO_COMMIT: 409,
  DEPS_UNAVAILABLE: 503,
  BUILD_UNAVAILABLE: 503,
  PROJECT_UPDATE_UNSUPPORTED: 400,
  RATE_LIMITED: 429,
  ALREADY_CLONED: 409,
};

class DevtoolsError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'DevtoolsError';
    this.code = code;
    // 额外字段（如克隆的 path / publicKey）：handle 并入 error 对象，App 按 code 取用。
    if (data && typeof data === 'object') this.data = data;
  }
}

function fail(code, message, data) {
  return new DevtoolsError(code, message, data);
}

/**
 * handler 包装：业务 handler 签名 (ctx, req, res)，异常统一收成错误包。
 * ctx 是本插件 apply 拿到的 cordis 上下文（读 workspaceRegistry 用）。
 */
function handle(fn) {
  return async (ctx, req, res) => {
    try {
      await fn(ctx, req, res);
    } catch (error) {
      const code = error && typeof error.code === 'string' ? error.code : 'GIT_FAILED';
      const status = STATUS_BY_CODE[code] || 500;
      const message = error && typeof error.message === 'string' && error.message
        ? error.message
        : '操作失败';
      const data = error && error.data && typeof error.data === 'object' ? error.data : {};
      sendJson(res, status, { ok: false, error: { ...data, code, message } });
    }
  };
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function query(req) {
  return new URL(req.url || '/', 'http://x').searchParams;
}

async function bodyJson(req) {
  const body = await readJsonBody(req, 64 * 1024);
  if (!body || typeof body !== 'object') throw fail('JSON_BODY_REQUIRED', '需要 JSON 请求体');
  return body;
}

/** 仓库内的相对路径：绝对路径、盘符、任何一段 `..` 一律拒掉。 */
function repoTargetPath(value) {
  const raw = text(value);
  if (!raw || raw.length > 4096) throw fail('PATH_OUTSIDE', '需要仓库内的相对路径');
  if (isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)) throw fail('PATH_OUTSIDE', '只接受相对仓库根的路径');
  const segments = raw.split(/[\\/]/);
  if (segments.some((segment) => segment === '..')) throw fail('PATH_OUTSIDE', '路径里不许出现 ..');
  const normalized = segments.filter((segment) => segment && segment !== '.').join('/');
  if (!normalized) throw fail('PATH_OUTSIDE', '需要仓库内的相对路径');
  return normalized;
}

module.exports = {
  dshHome,
  sendJson,
  readJsonBody,
  STATUS_BY_CODE,
  DevtoolsError,
  fail,
  handle,
  text,
  query,
  bodyJson,
  repoTargetPath,
};
