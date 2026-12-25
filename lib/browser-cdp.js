'use strict';

/**
 * 服务器浏览器增强：经 CDP 接入宿主上已经打开的服务器浏览器会话。
 *
 * 只连本机 CDP（env `DSH_BROWSER_CDP`，缺省 http://127.0.0.1:9223，与
 * Demo3 服务器浏览器的 CDP 口径一致），不启动浏览器、不碰用户手机浏览器。
 * 维护一条 WebSocket 单连接 + console / network 环形缓冲（各上限 200 条），
 * 供 App 原生页看日志、查请求、执行表达式、管理 cookie。
 *
 * 安全口径：
 * - cookie 只回 name/domain/path/expires 与 value 前 4 字符掩码，value 全文
 *   永不下发；
 * - eval 结果序列化截断 64KB，超时 10s；
 * - CDP 不可达统一报 BROWSER_UNAVAILABLE（需协调者在 util.js 的
 *   STATUS_BY_CODE 里加 `BROWSER_UNAVAILABLE: 503`，另建议
 *   `BROWSER_ERROR: 502`、`EVAL_FAILED: 400`；未加之前 handle() 按 500 出包，
 *   code 不变）。
 *
 * WebSocket 用 Node 内置实现（Node 22+ 全局 WebSocket），不引入依赖；
 * 运行时没有全局 WebSocket 时同样报 BROWSER_UNAVAILABLE。
 */

const { sendJson, handle, fail, text, bodyJson } = require('./util.js');

const DEFAULT_CDP_BASE = 'http://127.0.0.1:9223';
const RING_LIMIT = 200;
const EVAL_TIMEOUT_MS = 10 * 1000;
const EVAL_MAX_BYTES = 64 * 1024;
const CONNECT_TIMEOUT_MS = 5 * 1000;
const TEXT_MAX = 4096;

/** CDP HTTP 基址：每次连接时读 env，方便测试与宿主改口不用重启插件。 */
function cdpBase() {
  const raw = text(process.env.DSH_BROWSER_CDP) || DEFAULT_CDP_BASE;
  return raw.replace(/\/+$/, '');
}

/** 环形缓冲追加：超过上限从头丢最旧的。原地修改并返回同一数组。 */
function pushRing(ring, item, limit = RING_LIMIT) {
  ring.push(item);
  if (ring.length > limit) ring.splice(0, ring.length - limit);
  return ring;
}

/**
 * cookie 下发形状：value 只留前 4 字符 + 掩码，短 value 整体掩掉，
 * 避免「前 4 字符」把短 token 全漏出去。
 */
function maskCookie(cookie) {
  const source = cookie && typeof cookie === 'object' ? cookie : {};
  const value = typeof source.value === 'string' ? source.value : '';
  return {
    name: typeof source.name === 'string' ? source.name : '',
    domain: typeof source.domain === 'string' ? source.domain : '',
    path: typeof source.path === 'string' ? source.path : '/',
    // CDP 的 expires 是秒级 epoch；session cookie 为 -1 或缺省，一律回 null。
    expires: typeof source.expires === 'number' && source.expires > 0 ? source.expires : null,
    valueMasked: value.length > 4 ? `${value.slice(0, 4)}****` : '****',
  };
}

function clip(value, max = TEXT_MAX) {
  const str = typeof value === 'string' ? value : String(value ?? '');
  return str.length > max ? `${str.slice(0, max)}…` : str;
}

/** 单连接状态。缓冲跨重连保留：断线重连后还能看到断线前的日志。 */
const state = {
  ws: null,
  base: '',
  target: null, // { id, url, title }
  nextId: 1,
  pending: new Map(), // id -> { resolve, reject, timer }
  connecting: null,
  consoleEntries: [],
  networkEntries: [],
  networkById: new Map(), // requestId -> entry（与 networkEntries 同一批对象）
};

function unavailable(message) {
  return fail('BROWSER_UNAVAILABLE', message || '服务器浏览器不可达，先在电脑上打开服务器浏览器再试');
}

function dropConnection(error) {
  const ws = state.ws;
  state.ws = null;
  state.target = null;
  for (const pending of state.pending.values()) {
    clearTimeout(pending.timer);
    pending.reject(error || unavailable());
  }
  state.pending.clear();
  if (ws) {
    try { ws.close(); } catch { /* 已经断了 */ }
  }
}

/** RemoteObject → 一行可读文本（console 参数预览用）。 */
function previewArg(arg) {
  if (!arg || typeof arg !== 'object') return '';
  if (arg.value !== undefined) {
    return typeof arg.value === 'string' ? arg.value : clip(JSON.stringify(arg.value) ?? String(arg.value));
  }
  return clip(arg.description || arg.type || '');
}

function onConsoleEvent(method, params) {
  if (method === 'Runtime.consoleAPICalled') {
    pushRing(state.consoleEntries, {
      level: text(params.type) || 'log',
      text: clip((Array.isArray(params.args) ? params.args : []).map(previewArg).join(' ')),
      source: 'console',
      timestamp: typeof params.timestamp === 'number' ? params.timestamp : Date.now(),
    });
    return;
  }
  if (method === 'Log.entryAdded' && params.entry) {
    const entry = params.entry;
    pushRing(state.consoleEntries, {
      level: text(entry.level) || 'info',
      text: clip(entry.text || ''),
      source: text(entry.source) || 'log',
      ...(entry.url ? { url: clip(entry.url, 2048) } : {}),
      timestamp: typeof entry.timestamp === 'number' ? entry.timestamp : Date.now(),
    });
  }
}

function onNetworkEvent(method, params) {
  if (method === 'Network.requestWillBeSent') {
    const request = params.request || {};
    const entry = {
      requestId: String(params.requestId || ''),
      url: clip(request.url || '', 2048),
      method: text(request.method) || 'GET',
      resourceType: text(params.type) || '',
      status: null,
      statusText: '',
      mimeType: '',
      failed: false,
      errorText: '',
      timestamp: typeof params.wallTime === 'number' ? Math.round(params.wallTime * 1000) : Date.now(),
    };
    if (state.networkEntries.length >= RING_LIMIT) {
      const evicted = state.networkEntries[0];
      if (evicted) state.networkById.delete(evicted.requestId);
    }
    pushRing(state.networkEntries, entry);
    if (entry.requestId) state.networkById.set(entry.requestId, entry);
    return;
  }
  const entry = state.networkById.get(String(params.requestId || ''));
  if (!entry) return;
  if (method === 'Network.responseReceived' && params.response) {
    entry.status = typeof params.response.status === 'number' ? params.response.status : null;
    entry.statusText = clip(params.response.statusText || '', 256);
    entry.mimeType = clip(params.response.mimeType || '', 256);
  } else if (method === 'Network.loadingFailed') {
    entry.failed = true;
    entry.errorText = clip(params.errorText || 'loading failed', 512);
  } else if (method === 'Network.loadingFinished') {
    entry.finished = true;
    if (typeof params.encodedDataLength === 'number') entry.encodedDataLength = params.encodedDataLength;
  }
}

function onMessage(raw) {
  let message;
  try {
    message = JSON.parse(typeof raw === 'string' ? raw : String(raw));
  } catch {
    return;
  }
  if (message.id !== undefined && state.pending.has(message.id)) {
    const pending = state.pending.get(message.id);
    state.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(fail('BROWSER_ERROR', clip(message.error.message || '浏览器执行失败', 512)));
    } else {
      pending.resolve(message.result || {});
    }
    return;
  }
  const params = message.params || {};
  if (message.method === 'Runtime.consoleAPICalled' || message.method === 'Log.entryAdded') {
    onConsoleEvent(message.method, params);
  } else if (typeof message.method === 'string' && message.method.startsWith('Network.')) {
    onNetworkEvent(message.method, params);
  }
}

/** 经 CDP HTTP /json/list 找第一个 page target。找不到一律 BROWSER_UNAVAILABLE。 */
async function findPageTarget(base) {
  let response;
  try {
    response = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(3000) });
  } catch {
    throw unavailable();
  }
  if (!response.ok) throw unavailable();
  let targets;
  try {
    targets = await response.json();
  } catch {
    throw unavailable();
  }
  const page = (Array.isArray(targets) ? targets : []).find(
    (target) => target && target.type === 'page' && typeof target.webSocketDebuggerUrl === 'string' && target.webSocketDebuggerUrl,
  );
  if (!page) throw unavailable('服务器浏览器里没有打开的页面，先打开一个页面再试');
  return page;
}

async function connect() {
  if (typeof WebSocket !== 'function') {
    throw unavailable('这台电脑的 Node 没有内置 WebSocket（需 Node 22+），浏览器增强不可用');
  }
  const base = cdpBase();
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    throw unavailable('DSH_BROWSER_CDP 不是合法地址');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw unavailable('DSH_BROWSER_CDP 只接受 http(s) 地址');
  }
  const page = await findPageTarget(base);
  const ws = await new Promise((resolve, reject) => {
    let socket;
    try {
      socket = new WebSocket(page.webSocketDebuggerUrl);
    } catch {
      reject(unavailable());
      return;
    }
    const timer = setTimeout(() => {
      try { socket.close(); } catch { /* 已断 */ }
      reject(unavailable());
    }, CONNECT_TIMEOUT_MS);
    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolve(socket);
    }, { once: true });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(unavailable());
    }, { once: true });
  });
  state.ws = ws;
  state.base = base;
  state.target = { id: page.id || '', url: page.url || '', title: page.title || '' };
  ws.addEventListener('message', (event) => onMessage(event.data));
  ws.addEventListener('close', () => {
    if (state.ws === ws) dropConnection(unavailable());
  });
  ws.addEventListener('error', () => {
    if (state.ws === ws) dropConnection(unavailable());
  });
  // 打开事件域；个别域开不起来不挡主功能（console/network 少一路而已）。
  await Promise.allSettled([
    call('Runtime.enable', {}, CONNECT_TIMEOUT_MS),
    call('Log.enable', {}, CONNECT_TIMEOUT_MS),
    call('Network.enable', {}, CONNECT_TIMEOUT_MS),
  ]);
  return state.target;
}

/** 确保单连接可用；env 改了地址就断开重连。并发调用共用同一次连接。 */
async function ensureConnected() {
  const base = cdpBase();
  if (state.ws && state.ws.readyState === 1 && state.base === base) return state.target;
  if (state.ws && state.base !== base) dropConnection(unavailable());
  if (!state.connecting) {
    state.connecting = connect().finally(() => { state.connecting = null; });
  }
  return state.connecting;
}

/** 发一条 CDP 命令并等响应；超时 TIMEOUT，连接断了 BROWSER_UNAVAILABLE。 */
async function call(method, params = {}, timeoutMs = EVAL_TIMEOUT_MS) {
  await ensureConnected();
  const ws = state.ws;
  if (!ws || ws.readyState !== 1) throw unavailable();
  const id = state.nextId;
  state.nextId += 1;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      reject(fail('TIMEOUT', '浏览器执行超时了'));
    }, timeoutMs);
    state.pending.set(id, { resolve, reject, timer });
    try {
      ws.send(JSON.stringify({ id, method, params }));
    } catch {
      clearTimeout(timer);
      state.pending.delete(id);
      reject(unavailable());
    }
  });
}

function targetSummary() {
  return state.target ? { url: state.target.url, title: state.target.title } : null;
}

/** POST /browser/eval { expression }：在当前页面执行表达式，回序列化结果。 */
async function handleBrowserEval(ctx, req, res) {
  const body = await bodyJson(req);
  const expression = typeof body.expression === 'string' ? body.expression : '';
  if (!expression.trim()) throw fail('BAD_REQUEST', '需要 expression');
  if (expression.length > 32 * 1024) throw fail('BAD_REQUEST', 'expression 太长（上限 32KB）');
  const outcome = await call('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    timeout: EVAL_TIMEOUT_MS,
  }, EVAL_TIMEOUT_MS);
  if (outcome.exceptionDetails) {
    const detail = outcome.exceptionDetails;
    const message = clip(
      (detail.exception && (detail.exception.description || detail.exception.value))
        || detail.text
        || '表达式执行出错',
      1024,
    );
    throw fail('EVAL_FAILED', message);
  }
  const result = outcome.result || {};
  let value = result.value === undefined ? null : result.value;
  let truncated = false;
  let serialized = '';
  try {
    serialized = JSON.stringify(value) ?? '';
  } catch {
    serialized = String(value);
  }
  if (Buffer.byteLength(serialized, 'utf8') > EVAL_MAX_BYTES) {
    value = Buffer.from(serialized, 'utf8').subarray(0, EVAL_MAX_BYTES).toString('utf8');
    truncated = true;
  }
  sendJson(res, 200, {
    ok: true,
    target: targetSummary(),
    result: {
      type: text(result.type) || 'undefined',
      ...(result.subtype ? { subtype: result.subtype } : {}),
      value,
      ...(result.value === undefined && result.description ? { description: clip(result.description, 1024) } : {}),
      truncated,
    },
  });
}

/** GET /browser/console：环形缓冲里的 console / Log 条目（旧→新）。 */
async function handleBrowserConsole(ctx, req, res) {
  await ensureConnected();
  sendJson(res, 200, { ok: true, target: targetSummary(), entries: [...state.consoleEntries] });
}

/** GET /browser/network：环形缓冲里的网络请求（旧→新，上限 200 条）。 */
async function handleBrowserNetwork(ctx, req, res) {
  await ensureConnected();
  sendJson(res, 200, { ok: true, target: targetSummary(), entries: state.networkEntries.map((entry) => ({ ...entry })) });
}

/** GET /browser/cookies：当前页面 cookie 清单，value 只回前 4 字符掩码。 */
async function handleBrowserCookies(ctx, req, res) {
  let outcome;
  try {
    outcome = await call('Network.getCookies', {});
  } catch (error) {
    // 新版 Chrome 把全量 cookie 挪到 Storage 域；Network 域报错时兜底一次。
    if (error && error.code === 'BROWSER_ERROR') {
      outcome = await call('Storage.getCookies', {});
    } else {
      throw error;
    }
  }
  const cookies = (Array.isArray(outcome.cookies) ? outcome.cookies : []).map(maskCookie);
  sendJson(res, 200, { ok: true, target: targetSummary(), cookies, count: cookies.length });
}

/** POST /browser/cookies/delete { name, domain?, path? }：删一条 cookie。 */
async function handleBrowserCookieDelete(ctx, req, res) {
  const body = await bodyJson(req);
  const name = text(body.name);
  if (!name || name.length > 256) throw fail('BAD_REQUEST', '需要 cookie 名（name）');
  const domain = text(body.domain);
  const cookiePath = text(body.path);
  if (domain.length > 256 || cookiePath.length > 1024) throw fail('BAD_REQUEST', 'domain/path 太长');
  await ensureConnected();
  const params = { name };
  if (domain) params.domain = domain;
  if (cookiePath) params.path = cookiePath;
  // CDP 要求 name 之外再给 url 或 domain+path 定位；都没给就按当前页面删。
  if (!domain && !cookiePath && state.target && state.target.url) params.url = state.target.url;
  await call('Network.deleteCookies', params);
  sendJson(res, 200, {
    ok: true,
    deleted: true,
    name,
    domain: domain || null,
    path: cookiePath || null,
  });
}

/** 断开单连接（测试清理 / 宿主停机用）；缓冲保留。 */
function closeConnection() {
  dropConnection(unavailable());
}

module.exports = {
  handleBrowserEval: handle(handleBrowserEval),
  handleBrowserConsole: handle(handleBrowserConsole),
  handleBrowserNetwork: handle(handleBrowserNetwork),
  handleBrowserCookies: handle(handleBrowserCookies),
  handleBrowserCookieDelete: handle(handleBrowserCookieDelete),
  maskCookie,
  pushRing,
  closeConnection,
  RING_LIMIT,
};
