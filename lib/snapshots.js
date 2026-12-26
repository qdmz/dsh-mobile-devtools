'use strict';

/**
 * 工作区快照与回滚：`/api/dsh-mobile-devtools/snapshots/*` 的 handler。
 *
 * 本文件自 dsh-mobile-plugin 的同名模块抽出（独立扩展版）：接口形状不变，
 * 只是挂载前缀换成本插件自己的命名空间，工作区清单改直读宿主
 * workspaceRegistry（见 workspaces.js），不再依赖移动插件的 apiProxy 桥。
 *
 * 实现是影子 git 仓库：每个工作区在宿主数据目录
 * （`$DSH_HOME/storages/mobile-plugin/snapshots/<工作区指纹>/repo.git`，
 * 与移动插件版共用同一份影子库，两边打的点互相可见；
 * `DSH_MOBILE_SNAPSHOTS` 可覆盖根目录）下有一份独立 git-dir，操作时以
 * `--git-dir <影子库> --work-tree <工作区>` 打点。工作区本身是不是 git 仓库都走
 * 这条路，用户仓库的 `.git` 一概不碰（影子库的 info/exclude 也把 `.git/` 挡在外）。
 *
 * 每个快照是影子库里的一个 commit，并有一条 `refs/dsh-snapshots/<时间戳>-<短哈希>`
 * 引用钉住它；列表以引用为准，保留策略删最旧 auto 快照就是删引用（对象留给 git
 * 自己回收）。标签 / auto 标记 / 文件数写在 commit message 的 subject 与
 * `DSH-Snapshot-*` trailer 里，不另维护一份元数据文件，免得两边对不上。
 *
 * 排除口径：工作区自己的 `.gitignore` 照常生效（影子库 add 时读工作区里的
 * .gitignore），外加影子库 info/exclude 的固定大目录清单（见 EXCLUDE_PATTERNS）。
 * 被排除的文件不进快照，回滚也不会动它们。
 *
 * 归属校验与 git.js 同口径：workspaceId 必须在本设备已注册工作区清单里，目录取
 * 清单给的第一个存在的目录；快照不要求工作区是 git 仓库，所以不走 resolveTarget
 * 那道「必须是识别出的仓库根」的校验。所有写操作按影子库串行（withRepoLock），
 * 避免并发撞 index.lock。
 */

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { sendJson, dshHome, handle, fail, text, query, bodyJson, repoTargetPath } = require('./util.js');
const { runGit, withRepoLock } = require('./git-exec.js');
const { findWorkspace } = require('./workspaces.js');

/** 影子库固定排除的大目录 / 噪声文件（工作区 .gitignore 之外再兜一层）。 */
const EXCLUDE_PATTERNS = [
  '.git/',
  'node_modules/',
  '.venv/',
  'venv/',
  '__pycache__/',
  '.next/',
  '.nuxt/',
  '.cache/',
  // 工作区可能是家目录本身（Demo3 ubuntu 实测 5.3G/15 万文件）：工具链、
  // 包缓存与 agent 状态目录不进快照，否则首次全量 add 超过中转 30s 回包时限。
  '.local/',
  '.npm/',
  '.nvm/',
  '.yarn/',
  '.pnpm-store/',
  '.bun/',
  '.deno/',
  '.rustup/',
  '.cargo/registry/',
  '.gradle/',
  '.m2/repository/',
  '.vscode/',
  '.idea/',
  '.openclaw/',
  // 家目录工作区别把凭据打进快照。
  '.ssh/',
  '.gnupg/',
  '.aws/',
  '.npmrc',
  '.netrc',
  '.mozilla/',
  'snap/',
  'target/',
  '.terraform/',
  '.DS_Store',
  'Thumbs.db',
];

const DEFAULT_CONFIG = { autoSnapshot: true, retention: 20 };
const MAX_RETENTION = 200;
const LABEL_MAX_CHARS = 200;
/** 单文件 diff 文本上限：超了截断并带 truncated 标记，别把整份大文件塞给手机。 */
const DIFF_TEXT_MAX_BYTES = 256 * 1024;

function snapshotsRoot() {
  return process.env.DSH_MOBILE_SNAPSHOTS
    || path.join(dshHome(), 'storages', 'mobile-plugin', 'snapshots');
}

/**
 * 工作区 → 影子库目录。指纹由 workspaceId + 目录路径算：同一工作区换了目录
 * （用户把项目搬走）就换一份新影子库，旧快照留在原地不串。
 */
function shadowDirFor(workspaceId, workspacePath) {
  const fingerprint = createHash('sha256')
    .update(`${workspaceId}\n${workspacePath}`)
    .digest('hex')
    .slice(0, 24);
  return path.join(snapshotsRoot(), fingerprint);
}

/**
 * 把请求落到一个已注册工作区的目录上（与 git.js resolveTarget 同一口径的
 * workspace.list 校验，只是不要求它是 git 仓库）。
 */
async function resolveWorkspace(ctx, params) {
  const item = findWorkspace(ctx, params && params.workspaceId);
  const workspaceId = item.workspaceId;
  const candidates = item.directories;
  const workspacePath = candidates.find((dir) => {
    try { return fs.statSync(dir).isDirectory(); } catch { return false; }
  });
  if (!workspacePath) throw fail('NOT_FOUND', '这个工作区的目录在电脑上不存在了');
  return { workspaceId, workspacePath, shadowDir: shadowDirFor(workspaceId, workspacePath) };
}

/** 影子库 git 参数前缀：git-dir 在数据目录，work-tree 是工作区。 */
function shadowArgs(target, args) {
  return [
    '--git-dir', path.join(target.shadowDir, 'repo.git'),
    '--work-tree', target.workspacePath,
    ...args,
  ];
}

async function shadowGit(target, args, options = {}) {
  const result = await runGit(target.workspacePath, shadowArgs(target, args), {
    timeoutMs: 60000,
    maxBytes: 16 * 1024 * 1024,
    ...options,
  });
  if (result.error === 'GIT_UNAVAILABLE') throw fail('GIT_UNAVAILABLE', '这台电脑上没有可用的 git');
  if (result.error === 'TIMEOUT') throw fail('TIMEOUT', '快照操作超时了，稍后再试');
  return result;
}

async function shadowGitStrict(target, args, options) {
  const result = await shadowGit(target, args, options);
  if (result.code !== 0) throw fail('GIT_FAILED', '快照操作失败，回电脑上看一下');
  return result;
}

/** 影子库不存在就建：init + 写固定排除清单。已存在时只补排除清单（口径升级能跟上）。 */
async function ensureShadowRepo(target) {
  const gitDir = path.join(target.shadowDir, 'repo.git');
  fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'info', 'exclude'), `${EXCLUDE_PATTERNS.join('\n')}\n`);
  if (!fs.existsSync(path.join(gitDir, 'HEAD'))) {
    await shadowGitStrict(target, ['init', '-q', '-b', 'main']);
    // init 可能重写 info/exclude，补写一遍保证排除口径在。
    fs.writeFileSync(path.join(gitDir, 'info', 'exclude'), `${EXCLUDE_PATTERNS.join('\n')}\n`);
  }
}

function configPath(target) {
  return path.join(target.shadowDir, 'config.json');
}

function readConfig(target) {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath(target), 'utf8'));
    return {
      autoSnapshot: typeof raw.autoSnapshot === 'boolean' ? raw.autoSnapshot : DEFAULT_CONFIG.autoSnapshot,
      retention: Number.isInteger(raw.retention) && raw.retention > 0
        ? Math.min(raw.retention, MAX_RETENTION)
        : DEFAULT_CONFIG.retention,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function writeConfig(target, config) {
  fs.mkdirSync(target.shadowDir, { recursive: true });
  fs.writeFileSync(configPath(target), `${JSON.stringify(config, null, 2)}\n`);
}

function sanitizeLabel(value, fallback) {
  const label = text(value).replace(/\s+/g, ' ').slice(0, LABEL_MAX_CHARS);
  return label || fallback;
}

/** 解析一条快照引用的 for-each-ref 输出行（字段以 \x1f 分隔，body 含 trailer）。 */
function parseSnapshotRef(line) {
  const [refname, hash, createdAt, subject, body] = line.split('\x1f');
  if (!refname || !hash) return null;
  const trailers = {};
  for (const row of String(body || '').split('\n')) {
    const match = row.match(/^DSH-Snapshot-([A-Za-z-]+):\s*(.*)$/);
    if (match) trailers[match[1].toLowerCase()] = match[2].trim();
  }
  return {
    refname,
    id: hash.slice(0, 12),
    hash,
    createdAt: createdAt || '',
    label: subject || '',
    auto: trailers.auto === 'true',
    fileCount: Number.parseInt(trailers['file-count'], 10) || 0,
  };
}

/** 全部快照，新→旧。引用名带时间戳前缀，字典序即时间序。 */
async function listSnapshots(target) {
  await ensureShadowRepo(target);
  const result = await shadowGit(target, [
    'for-each-ref',
    '--format=%(refname)%1f%(objectname)%1f%(creatordate:iso-strict)%1f%(subject)%1f%(body)%1e',
    'refs/dsh-snapshots/',
  ]);
  if (result.code !== 0) return [];
  return String(result.stdout || '')
    .split('\x1e')
    .map((chunk) => parseSnapshotRef(chunk.trim()))
    .filter(Boolean)
    .sort((a, b) => (a.refname < b.refname ? 1 : -1));
}

function publicSnapshot(snapshot) {
  return {
    id: snapshot.id,
    createdAt: snapshot.createdAt,
    label: snapshot.label,
    auto: snapshot.auto,
    fileCount: snapshot.fileCount,
  };
}

/** 按 id 找快照：只认引用清单里的，删掉的 / 外来的哈希一律 NOT_FOUND。 */
async function findSnapshot(target, id) {
  const raw = text(id).toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(raw)) throw fail('BAD_REQUEST', '快照 id 不合法');
  const snapshots = await listSnapshots(target);
  const found = snapshots.find((snapshot) => snapshot.hash.startsWith(raw));
  if (!found) throw fail('NOT_FOUND', '没有这个快照（可能已被保留策略清理）');
  return found;
}

/**
 * 打一个快照点。调用方须已持有影子库锁。
 * `skipIfUnchanged` 给自动快照用：与上一个快照点内容一模一样就不重复打点。
 */
async function createSnapshotLocked(target, { label, auto, skipIfUnchanged = false }) {
  await ensureShadowRepo(target);
  await shadowGitStrict(target, ['add', '-A']);
  if (skipIfUnchanged) {
    const head = await shadowGit(target, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}']);
    if (head.code === 0) {
      const tree = await shadowGitStrict(target, ['write-tree']);
      if (tree.stdout.trim() === head.stdout.trim()) return null;
    }
  }
  const listed = await shadowGitStrict(target, ['ls-files']);
  const fileCount = String(listed.stdout || '').split('\n').filter(Boolean).length;
  const message = [
    label,
    '',
    `DSH-Snapshot-Auto: ${auto ? 'true' : 'false'}`,
    `DSH-Snapshot-File-Count: ${fileCount}`,
  ].join('\n');
  await shadowGitStrict(target, [
    '-c', 'user.name=DSH Snapshot',
    '-c', 'user.email=snapshot@dsh.local',
    '-c', 'commit.gpgsign=false',
    'commit', '-q', '--allow-empty', '-m', message,
  ]);
  const head = await shadowGitStrict(target, ['rev-parse', 'HEAD']);
  const hash = head.stdout.trim();
  // 时间戳带毫秒：同秒内多个快照也要靠字典序分出新旧（Demo3 实测踩到秒级排序乱序）
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').replace(/Z$/, '');
  await shadowGitStrict(target, ['update-ref', `refs/dsh-snapshots/${stamp}-${hash.slice(0, 12)}`, hash]);
  const snapshots = await listSnapshots(target);
  return snapshots.find((snapshot) => snapshot.hash === hash) || null;
}

/** 保留策略：auto 快照超过 retention 就删最旧的引用；手动快照永不自动删。 */
async function enforceRetentionLocked(target, config) {
  const snapshots = await listSnapshots(target);
  const autos = snapshots.filter((snapshot) => snapshot.auto);
  for (const stale of autos.slice(config.retention)) {
    // eslint-disable-next-line no-await-in-loop
    await shadowGit(target, ['update-ref', '-d', stale.refname]);
  }
}

/**
 * POST snapshots/create { workspaceId, label?, auto? }
 *
 * `auto: true` 是给 App 的任务开始前打点：受 config.autoSnapshot 控制、
 * 内容没变就跳过（回 snapshot: null + skipped: true），标记为 auto 快照
 * 受保留策略约束。独立插件挂不到移动插件的 session/send 路径上，
 * 自动打点由 App 在发消息前显式调这一条（见 README「自动快照」）。
 */
async function handleSnapshotCreate(ctx, req, res) {
  const body = await bodyJson(req);
  const target = await resolveWorkspace(ctx, body);
  const auto = body.auto === true;
  if (auto && !readConfig(target).autoSnapshot) {
    sendJson(res, 200, { ok: true, snapshot: null, skipped: true });
    return;
  }
  const label = sanitizeLabel(body.label, auto ? '自动快照（任务开始前）' : '手动快照');
  const snapshot = await withRepoLock(target.shadowDir, async () => {
    const created = await createSnapshotLocked(target, { label, auto, skipIfUnchanged: auto });
    if (created) await enforceRetentionLocked(target, readConfig(target));
    return created;
  });
  sendJson(res, 200, {
    ok: true,
    snapshot: snapshot ? publicSnapshot(snapshot) : null,
    ...(snapshot ? {} : { skipped: true }),
  });
}

/** GET snapshots/list?workspaceId= */
async function handleSnapshotList(ctx, req, res) {
  const params = query(req);
  const target = await resolveWorkspace(ctx, { workspaceId: params.get('workspaceId') });
  const snapshots = await withRepoLock(target.shadowDir, () => listSnapshots(target));
  sendJson(res, 200, {
    ok: true,
    snapshots: snapshots.map(publicSnapshot),
    config: readConfig(target),
  });
}

/**
 * GET snapshots/diff?workspaceId=&id=&path?
 *
 * 比的是「快照 → 当前工作区」：先把当前工作区暂存进影子库索引（只动影子库，
 * 不动工作区文件），再 diff --cached。status 取值 added / modified / deleted /
 * renamed，additions / deletions 是行数（二进制文件为 0）。
 * 带 path 时另回该文件的行级 diff 文本，超上限截断并标 truncated。
 */
async function handleSnapshotDiff(ctx, req, res) {
  const params = query(req);
  const target = await resolveWorkspace(ctx, { workspaceId: params.get('workspaceId') });
  const onlyPath = params.get('path') ? repoTargetPath(params.get('path')) : null;
  const result = await withRepoLock(target.shadowDir, async () => {
    const snapshot = await findSnapshot(target, params.get('id'));
    await shadowGitStrict(target, ['add', '-A']);
    const [nameStatus, numstat] = await Promise.all([
      shadowGitStrict(target, ['diff', '--cached', '--name-status', '-M', snapshot.hash]),
      shadowGitStrict(target, ['diff', '--cached', '--numstat', '-M', snapshot.hash]),
    ]);
    const counts = new Map();
    for (const line of String(numstat.stdout || '').split('\n').filter(Boolean)) {
      const [adds, dels, ...rest] = line.split('\t');
      // 改名行形如 "adds\tdels\told => new" 或带花括号的缩写，取新路径那截。
      let filePath = rest.join('\t');
      if (filePath.includes(' => ')) filePath = filePath.split(' => ').pop().replace(/[{}]/g, '');
      counts.set(filePath, {
        additions: Number.parseInt(adds, 10) || 0,
        deletions: Number.parseInt(dels, 10) || 0,
      });
    }
    const STATUS = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'added', T: 'modified' };
    const files = [];
    for (const line of String(nameStatus.stdout || '').split('\n').filter(Boolean)) {
      const parts = line.split('\t');
      const code = parts[0].charAt(0);
      const filePath = parts[parts.length - 1];
      const count = counts.get(filePath) || { additions: 0, deletions: 0 };
      files.push({ path: filePath, status: STATUS[code] || 'modified', ...count });
    }
    const out = { files };
    if (onlyPath) {
      const diff = await shadowGit(target, ['diff', '--cached', '--no-color', snapshot.hash, '--', onlyPath], {
        maxBytes: DIFF_TEXT_MAX_BYTES + 64 * 1024,
      });
      const raw = String(diff.stdout || '');
      out.path = onlyPath;
      out.diff = raw.slice(0, DIFF_TEXT_MAX_BYTES);
      out.truncated = raw.length > DIFF_TEXT_MAX_BYTES || diff.truncated === true;
    }
    return out;
  });
  sendJson(res, 200, { ok: true, ...result });
}

/**
 * POST snapshots/restore { workspaceId, id }
 *
 * 回滚前先自动打点（preRestore，auto 标记），再把工作区恢复成目标快照的样子：
 * restore --source 同时处理改动、被删文件与快照之后新增的文件（索引里有、
 * 目标树里没有的会被删掉）。被排除目录（node_modules 等）不在索引里，不受影响。
 */
async function handleSnapshotRestore(ctx, req, res) {
  const body = await bodyJson(req);
  const target = await resolveWorkspace(ctx, body);
  const result = await withRepoLock(target.shadowDir, async () => {
    const snapshot = await findSnapshot(target, body.id);
    const preRestore = await createSnapshotLocked(target, {
      label: `回滚前自动快照（恢复到 ${snapshot.id} 之前）`,
      auto: true,
    });
    await shadowGitStrict(target, ['restore', '--source', snapshot.hash, '--worktree', '--staged', '--', '.']);
    await enforceRetentionLocked(target, readConfig(target));
    return { restored: snapshot, preRestore };
  });
  sendJson(res, 200, {
    ok: true,
    restored: publicSnapshot(result.restored),
    preRestore: publicSnapshot(result.preRestore),
  });
}

/** POST snapshots/config { workspaceId, autoSnapshot?, retention? } */
async function handleSnapshotConfig(ctx, req, res) {
  const body = await bodyJson(req);
  const target = await resolveWorkspace(ctx, body);
  const config = await withRepoLock(target.shadowDir, async () => {
    const next = readConfig(target);
    if (body.autoSnapshot !== undefined) {
      if (typeof body.autoSnapshot !== 'boolean') throw fail('BAD_REQUEST', 'autoSnapshot 要是布尔值');
      next.autoSnapshot = body.autoSnapshot;
    }
    if (body.retention !== undefined) {
      if (!Number.isInteger(body.retention) || body.retention < 1 || body.retention > MAX_RETENTION) {
        throw fail('BAD_REQUEST', `retention 要是 1 到 ${MAX_RETENTION} 的整数`);
      }
      next.retention = body.retention;
    }
    writeConfig(target, next);
    await enforceRetentionLocked(target, next);
    return next;
  });
  sendJson(res, 200, { ok: true, config });
}

/**
 * 自动快照打点（按 workspaceId）：受 config.autoSnapshot 控制，内容没变跳过。
 *
 * 独立插件挂不到移动插件的 session/send 路径，宿主也没有公开的「一轮开始」
 * 事件给第三方插件，所以自动打点由 App 在发消息前显式调用
 * （snapshots/create 带 auto:true，或直接调本函数）。失败一律吞掉：
 * 快照是保险丝，不能挡住用户发消息。
 *
 * @returns {Promise<object|null>} 打了点回快照对象，跳过 / 失败回 null。
 */
async function maybeAutoSnapshot(ctx, workspaceId) {
  try {
    const target = await resolveWorkspace(ctx, { workspaceId });
    if (!readConfig(target).autoSnapshot) return null;
    const snapshot = await withRepoLock(target.shadowDir, async () => {
      const created = await createSnapshotLocked(target, {
        label: '自动快照（任务开始前）',
        auto: true,
        skipIfUnchanged: true,
      });
      if (created) await enforceRetentionLocked(target, readConfig(target));
      return created;
    });
    return snapshot ? publicSnapshot(snapshot) : null;
  } catch {
    return null;
  }
}

module.exports = {
  handleSnapshotCreate: handle(handleSnapshotCreate),
  handleSnapshotList: handle(handleSnapshotList),
  handleSnapshotDiff: handle(handleSnapshotDiff),
  handleSnapshotRestore: handle(handleSnapshotRestore),
  handleSnapshotConfig: handle(handleSnapshotConfig),
  maybeAutoSnapshot,
  // 测试与排障用。
  EXCLUDE_PATTERNS,
  DEFAULT_CONFIG,
  shadowDirFor,
  resolveWorkspace,
};
