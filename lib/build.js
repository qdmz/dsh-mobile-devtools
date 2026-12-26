'use strict';

/**
 * 远端构建 + 子代理任务面板（二期）：
 *   POST /build/run    { workspaceId, kind?: auto }
 *   GET  /build/status?jobId=&offset=
 *   GET  /subagents?workspaceId=
 *
 * build 是白名单命令表（execFile/spawn 不经 shell，参数写死）：
 *   android：./gradlew assembleDebug（wrapper 存在且可执行才跑）
 *   harmony：./hvigorw assembleHap（同上）
 *   maven：mvn package -DskipTests -B（mvn 在 PATH 才跑）
 *   node：npm run build（package.json 有 build 脚本才跑）
 * auto 按 android → harmony → maven → node 顺序挑第一个可跑的；
 * 都跑不了抛 BUILD_UNAVAILABLE 并说明原因。任务表只存内存（宿主重启即丢，
 * status 查不到回 NOT_FOUND），日志留尾部 256KB，轮询用 offset 增量取
 * （流式口径 = 轮询增量；offset 落在已截断区时回 truncated:true）。
 * 产物只收工作区内、本次构建期间新生成的文件（apk/aab/hap/jar/war 与
 * dist/ 下文件）；APK/AAB/HAP 做 zip 中央目录结构检查（条目清单 +
 * AndroidManifest 存在性），不解析二进制 manifest 全量。
 *
 * subagents：宿主没有公开的任务记录接口，这里只探查 dshHome() 下名字带
 * task/job/subagent/agent 的记录文件（.json/.jsonl），有就如实归一化回，
 * 没有就回空列表 + note，绝不编造；失败重试无数据源，不提供。
 */

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { sendJson, dshHome, handle, fail, text, query, bodyJson } = require('./util.js');
const snapshots = require('./snapshots.js');
const { detectProject, readRel, existsRel, parseJsonSafe } = require('./project.js');
const { findInPath, isExecutable } = require('./deps.js');

const BUILD_TIMEOUT_MS = 30 * 60 * 1000;
const LOG_KEEP_BYTES = 256 * 1024;
const JOBS_KEEP = 20;
const ARTIFACTS_MAX = 50;
const ZIP_ENTRIES_MAX = 100;

/** jobId → job。job: { id, workspaceId, kind, command, status, log, logStart, startedAt, finishedAt, exitCode, artifacts } */
const jobs = new Map();

function pruneJobs() {
  const finished = [...jobs.values()].filter((job) => job.status !== 'running');
  finished.sort((a, b) => String(a.finishedAt).localeCompare(String(b.finishedAt)));
  while (finished.length > JOBS_KEEP) {
    jobs.delete(finished.shift().id);
  }
}

/**
 * 按 kind 组装构建命令；auto 逐个候选试。组装不了抛 BUILD_UNAVAILABLE。
 * 返回 { kind, command, args, display }。
 */
function planBuild(root, requestedKind) {
  const unavailable = (message) => fail('BUILD_UNAVAILABLE', message);
  const candidates = {
    android: () => {
      const wrapper = path.join(root, 'gradlew');
      if (!isExecutable(wrapper)) throw unavailable('工作区根没有可执行的 gradlew，跑不了 Android 构建');
      return { kind: 'android', command: wrapper, args: ['assembleDebug', '--console=plain'], display: './gradlew assembleDebug' };
    },
    harmony: () => {
      const wrapper = path.join(root, 'hvigorw');
      if (!isExecutable(wrapper)) throw unavailable('工作区根没有可执行的 hvigorw，跑不了 Harmony 构建');
      return { kind: 'harmony', command: wrapper, args: ['assembleHap', '--no-daemon'], display: './hvigorw assembleHap' };
    },
    maven: () => {
      if (!existsRel(root, 'pom.xml')) throw unavailable('这个工作区没有 pom.xml');
      if (!findInPath('mvn')) throw unavailable('这台电脑上没有 mvn');
      return { kind: 'maven', command: 'mvn', args: ['package', '-DskipTests', '-B'], display: 'mvn package -DskipTests' };
    },
    node: () => {
      const pkg = parseJsonSafe(readRel(root, 'package.json') || '');
      if (!pkg) throw unavailable('这个工作区没有可读的 package.json');
      if (!pkg.scripts || !text(pkg.scripts.build)) {
        throw unavailable('package.json 没有 build 脚本');
      }
      if (!findInPath('npm')) throw unavailable('这台电脑上没有 npm');
      return { kind: 'node', command: 'npm', args: ['run', 'build'], display: 'npm run build' };
    },
  };

  if (requestedKind && requestedKind !== 'auto') {
    const plan = candidates[requestedKind];
    if (!plan) throw fail('BAD_REQUEST', 'kind 只许 auto / android / harmony / maven / node');
    return plan();
  }
  const { types } = detectProject(root);
  const order = ['android', 'harmony', 'maven', 'node']
    .filter((kind) => types.includes(kind));
  if (!order.length) {
    throw unavailable('没识别出可构建的项目类型（Android/Harmony/Maven/Node）');
  }
  const reasons = [];
  for (const kind of order) {
    try {
      return candidates[kind]();
    } catch (error) {
      reasons.push(error.message);
    }
  }
  throw unavailable(reasons.join('；'));
}

// ---------------------------------------------------------------- 产物检查

/**
 * 解析 zip 中央目录（APK/AAB/HAP 都是 zip）：只读 EOCD + 中央目录，
 * 不解压、不解析二进制 AndroidManifest。
 */
function inspectZip(absPath) {
  let fd;
  try {
    fd = fs.openSync(absPath, 'r');
    const size = fs.fstatSync(fd).size;
    const tailSize = Math.min(size, 64 * 1024 + 22);
    const tail = Buffer.alloc(tailSize);
    fs.readSync(fd, tail, 0, tailSize, size - tailSize);
    let eocd = -1;
    for (let i = tailSize - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd === -1) return { format: 'zip', error: '找不到 zip 中央目录（EOCD）' };
    const entryCount = tail.readUInt16LE(eocd + 10);
    const centralSize = tail.readUInt32LE(eocd + 12);
    const centralOffset = tail.readUInt32LE(eocd + 16);
    if (centralSize > 16 * 1024 * 1024 || centralOffset + centralSize > size) {
      return { format: 'zip', entryCount, error: 'zip 中央目录超出文件范围' };
    }
    const central = Buffer.alloc(centralSize);
    fs.readSync(fd, central, 0, centralSize, centralOffset);
    const entries = [];
    let cursor = 0;
    let hasAndroidManifest = false;
    let hasClassesDex = false;
    while (cursor + 46 <= centralSize && central.readUInt32LE(cursor) === 0x02014b50) {
      const nameLength = central.readUInt16LE(cursor + 28);
      const extraLength = central.readUInt16LE(cursor + 30);
      const commentLength = central.readUInt16LE(cursor + 32);
      const name = central.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
      if (name === 'AndroidManifest.xml' || name.endsWith('/AndroidManifest.xml')) hasAndroidManifest = true;
      if (/^classes\d*\.dex$/.test(name)) hasClassesDex = true;
      if (entries.length < ZIP_ENTRIES_MAX) entries.push(name);
      cursor += 46 + nameLength + extraLength + commentLength;
    }
    return {
      format: 'zip',
      entryCount,
      entries,
      entriesTruncated: entryCount > entries.length,
      hasAndroidManifest,
      hasClassesDex,
    };
  } catch (error) {
    return { format: 'zip', error: `结构检查失败：${error.message}` };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* 已关 */ } }
  }
}

const ARTIFACT_EXTS = new Set(['.apk', '.aab', '.hap', '.jar', '.war']);
const SCAN_SKIP_DIRS = new Set(['node_modules', '.git', '.gradle', '.idea', '.hvigor']);

/**
 * 扫本次构建新生成的产物：工作区内、mtime 不早于构建开始、限深度与数量。
 * 软链指向工作区外的文件不收（产物路径限工作区内）。
 */
function collectArtifacts(root, sinceMs) {
  const artifacts = [];
  const rootReal = (() => { try { return fs.realpathSync(root); } catch { return root; } })();
  const walk = (dir, relDir, depth) => {
    if (depth > 6 || artifacts.length >= ARTIFACTS_MAX) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (artifacts.length >= ARTIFACTS_MAX) return;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SCAN_SKIP_DIRS.has(entry.name)) walk(abs, rel, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      const inDist = rel === 'dist' || rel.startsWith('dist/');
      if (!ARTIFACT_EXTS.has(ext) && !inDist) continue;
      let stat;
      try {
        stat = fs.statSync(abs);
        const real = fs.realpathSync(abs);
        if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) continue;
      } catch {
        continue;
      }
      if (stat.mtimeMs < sinceMs - 1000) continue;
      const artifact = { path: rel, size: stat.size };
      if (ext === '.apk' || ext === '.aab' || ext === '.hap') {
        artifact.inspection = inspectZip(abs);
      }
      artifacts.push(artifact);
    }
  };
  walk(root, '', 0);
  return artifacts.sort((a, b) => a.path.localeCompare(b.path));
}

// ---------------------------------------------------------------- build 任务

function appendLog(job, chunk) {
  job.log += chunk;
  const buf = Buffer.from(job.log, 'utf8');
  if (buf.length > LOG_KEEP_BYTES) {
    const kept = buf.subarray(buf.length - LOG_KEEP_BYTES).toString('utf8');
    job.logStart += Buffer.byteLength(job.log, 'utf8') - Buffer.byteLength(kept, 'utf8');
    job.log = kept;
  }
}

function startBuild(root, workspaceId, plan) {
  const job = {
    id: randomUUID(),
    workspaceId,
    kind: plan.kind,
    command: plan.display,
    status: 'running',
    log: '',
    logStart: 0,
    startedAt: new Date().toISOString(),
    finishedAt: '',
    exitCode: null,
    artifacts: [],
  };
  jobs.set(job.id, job);
  pruneJobs();
  const startedMs = Date.now();
  let child;
  try {
    child = spawn(plan.command, plan.args, {
      cwd: root,
      windowsHide: true,
      env: { ...process.env, CI: 'true', LC_ALL: 'C', LANG: 'C' },
    });
  } catch (error) {
    job.status = 'failed';
    job.exitCode = -1;
    job.finishedAt = new Date().toISOString();
    appendLog(job, `启动失败：${error.message}\n`);
    return job;
  }
  const timer = setTimeout(() => {
    appendLog(job, `\n[构建超过 ${BUILD_TIMEOUT_MS / 60000} 分钟，已终止]\n`);
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
  }, BUILD_TIMEOUT_MS);
  timer.unref();
  child.stdout.on('data', (chunk) => appendLog(job, chunk.toString('utf8')));
  child.stderr.on('data', (chunk) => appendLog(job, chunk.toString('utf8')));
  child.on('error', (error) => {
    appendLog(job, `启动失败：${error.message}\n`);
  });
  child.on('close', (code) => {
    clearTimeout(timer);
    job.exitCode = typeof code === 'number' ? code : -1;
    job.status = job.exitCode === 0 ? 'succeeded' : 'failed';
    job.finishedAt = new Date().toISOString();
    job.artifacts = collectArtifacts(root, startedMs);
    pruneJobs();
  });
  return job;
}

/** POST /build/run { workspaceId, kind?: auto }：立即回 jobId，进度走 status 轮询。 */
async function handleBuildRun(ctx, req, res) {
  const body = await bodyJson(req);
  const target = await snapshots.resolveWorkspace(ctx, body);
  const plan = planBuild(target.workspacePath, text(body.kind) || 'auto');
  const job = startBuild(target.workspacePath, target.workspaceId, plan);
  sendJson(res, 200, {
    ok: true,
    workspaceId: target.workspaceId,
    jobId: job.id,
    kind: job.kind,
    command: job.command,
    status: job.status,
    startedAt: job.startedAt,
  });
}

/** GET /build/status?jobId=&offset=：offset 是已读到的日志字节位置，增量回 log。
 * 无 jobId 时（App 进构建页先拉最近状态）：带 workspaceId 回该工作区最近一次
 * 构建，没有构建过回 status:idle 空状态，不再 400「需要 jobId」刷屏
 * （2026-12-26 真机反馈：进页即报需要 jobId）。 */
async function handleBuildStatus(ctx, req, res) {
  const params = query(req);
  const jobId = text(params.get('jobId'));
  if (!jobId) {
    const workspaceId = text(params.get('workspaceId'));
    const mine = [...jobs.values()]
      .filter((j) => !workspaceId || j.workspaceId === workspaceId)
      .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
    if (!mine.length) {
      sendJson(res, 200, {
        ok: true, jobId: '', workspaceId, kind: '', command: '',
        status: 'idle', exitCode: null, startedAt: '', finishedAt: '',
        log: '', nextOffset: 0, truncated: false, artifacts: [],
      });
      return;
    }
    params.set('jobId', mine[0].id);
  }
  const job = jobs.get(text(params.get('jobId')));
  if (!job) throw fail('NOT_FOUND', '没有这个构建任务（任务表在内存里，宿主重启后会丢）');
  let offset = Number.parseInt(params.get('offset') || '0', 10);
  if (!Number.isInteger(offset) || offset < 0) offset = 0;
  const totalBytes = job.logStart + Buffer.byteLength(job.log, 'utf8');
  const from = Math.max(offset, job.logStart);
  const slice = Buffer.from(job.log, 'utf8').subarray(from - job.logStart).toString('utf8');
  sendJson(res, 200, {
    ok: true,
    jobId: job.id,
    workspaceId: job.workspaceId,
    kind: job.kind,
    command: job.command,
    status: job.status,
    exitCode: job.exitCode,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    log: slice,
    nextOffset: totalBytes,
    truncated: offset < job.logStart,
    artifacts: job.artifacts,
  });
}

// ---------------------------------------------------------------- 子代理面板

const SUBAGENT_NAME_PATTERN = /subagent|task|job|agent/i;
const SUBAGENT_FILES_MAX = 50;
const SUBAGENT_FILE_MAX_BYTES = 2 * 1024 * 1024;
const SUBAGENTS_MAX = 200;

/** 在 dshHome 顶层与 storages/ 下找名字像任务记录的目录 / 文件。 */
function findSubagentSources() {
  const home = dshHome();
  const sources = [];
  const scanDir = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (sources.length >= SUBAGENT_FILES_MAX) return;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SUBAGENT_NAME_PATTERN.test(entry.name) && depth < 3) scanDir(abs, depth + 1);
        else if (entry.name === 'storages' && depth === 0) scanDir(abs, depth + 1);
      } else if (entry.isFile()
        && /\.(json|jsonl)$/i.test(entry.name)
        && (SUBAGENT_NAME_PATTERN.test(entry.name) || depth > 0)) {
        sources.push(abs);
      }
    }
  };
  scanDir(home, 0);
  return sources;
}

/** 一条原始记录 → 面板形状；认不出 id/title/status 的不硬凑，回 null。 */
function normalizeSubagentRecord(raw, sourceRel) {
  if (!raw || typeof raw !== 'object') return null;
  const id = text(raw.id || raw.taskId || raw.jobId || raw.sessionId);
  const title = text(raw.title || raw.name || raw.label || raw.summary);
  const status = text(raw.status || raw.state);
  if (!id && !title && !status) return null;
  return {
    id,
    title,
    status,
    workspaceId: text(raw.workspaceId || raw.workspace_id),
    createdAt: text(raw.createdAt || raw.created_at || raw.startedAt),
    updatedAt: text(raw.updatedAt || raw.updated_at || raw.finishedAt),
    source: sourceRel,
  };
}

function readSubagentRecords(file) {
  let content;
  try {
    if (fs.statSync(file).size > SUBAGENT_FILE_MAX_BYTES) return [];
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const sourceRel = path.relative(dshHome(), file).split(path.sep).join('/');
  const records = [];
  const push = (raw) => {
    const record = normalizeSubagentRecord(raw, sourceRel);
    if (record) records.push(record);
  };
  if (file.endsWith('.jsonl')) {
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      try { push(JSON.parse(line)); } catch { /* 坏行跳过 */ }
    }
    return records;
  }
  let data;
  try { data = JSON.parse(content); } catch { return []; }
  const list = Array.isArray(data) ? data
    : (data && (data.tasks || data.jobs || data.subagents || data.items)) || null;
  if (Array.isArray(list)) list.forEach(push);
  else if (data && typeof data === 'object') {
    // { id: record } 形状的字典也认。
    const values = Object.values(data).filter((value) => value && typeof value === 'object');
    if (values.length && values.every((value) => !Array.isArray(value))) values.forEach(push);
    else push(data);
  }
  return records;
}

/** GET /subagents?workspaceId=：无任务记录源时回空列表 + note，不编造。 */
async function handleSubagents(ctx, req, res) {
  const params = query(req);
  const target = await snapshots.resolveWorkspace(ctx, { workspaceId: params.get('workspaceId') });
  const sources = findSubagentSources();
  let records = [];
  for (const file of sources) records.push(...readSubagentRecords(file));
  // 记录带 workspaceId 的只回本工作区的；没带的无法归属，如实回并标空。
  records = records
    .filter((record) => !record.workspaceId || record.workspaceId === target.workspaceId)
    .slice(0, SUBAGENTS_MAX);
  sendJson(res, 200, {
    ok: true,
    workspaceId: target.workspaceId,
    subagents: records,
    sources: sources.map((file) => path.relative(dshHome(), file).split(path.sep).join('/')),
    retrySupported: false,
    ...(sources.length
      ? {}
      : { note: '宿主数据目录下没有可读的子代理任务记录源，面板暂无数据（失败重试亦无数据源，未提供）' }),
  });
}

module.exports = {
  handleBuildRun: handle(handleBuildRun),
  handleBuildStatus: handle(handleBuildStatus),
  handleSubagents: handle(handleSubagents),
  // 测试用。
  planBuild,
  inspectZip,
  collectArtifacts,
  jobs,
};
