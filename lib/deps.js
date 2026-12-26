'use strict';

/**
 * 依赖面板（二期）：GET /deps/list、POST /deps/run。
 *
 * list 只读解析清单文件，不跑任何命令：
 *   npm：package.json 的 dependencies/devDependencies/peer/optional + lock 存在性
 *   pip：requirements.txt 行 + pyproject.toml [project] dependencies
 *   gradle：build.gradle(.kts) dependencies 行 + libs.versions.toml（有才读）
 *   maven：pom.xml <dependency>（${属性} 用 <properties> 展开）
 * 回 { ecosystems:[{ kind, file, lockFile, lockExists, deps:[{name,version,scope}] }] }。
 *
 * run 是白名单命令表，execFile 不经 shell，参数写死、不收外部传参：
 *   verify：npm ls --depth=0 / pip check / ./gradlew dependencies / mvn dependency:tree
 *   update：只许 npm update、pip install -U -r requirements.txt（gradle/maven 不支持）
 * 超时 120s、日志截断 64KB（留尾部）；命令不存在抛 DEPS_UNAVAILABLE；
 * 命令跑完非零退出不抛错，回 { ok:false, exitCode, log } 让 App 展示日志。
 * update 回包带 changedFiles（改前改后比对候选文件哈希得出的实际改动）。
 */

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { sendJson, handle, fail, text, query, bodyJson } = require('./util.js');
const snapshots = require('./snapshots.js');
const { readRel, existsRel, firstFile, parseJsonSafe } = require('./project.js');

const RUN_TIMEOUT_MS = 120 * 1000;
const LOG_MAX_BYTES = 64 * 1024;
const DEPS_MAX = 1000;

/** 在 PATH 里找可执行文件；找不到回 null。 */
function findInPath(command) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* 继续找 */ }
  }
  return null;
}

function isExecutable(abs) {
  try {
    fs.accessSync(abs, fs.constants.X_OK);
    return fs.statSync(abs).isFile();
  } catch {
    return false;
  }
}

/** 跑白名单命令：不抛错，统一回 { exitCode, log, truncated, timedOut, unavailable }。 */
function runCommand(cwd, command, args, timeoutMs = RUN_TIMEOUT_MS) {
  return new Promise((resolve) => {
    execFile(command, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, CI: 'true', LC_ALL: 'C', LANG: 'C' },
    }, (error, stdout, stderr) => {
      const raw = `${stdout || ''}${stderr || ''}`;
      const buf = Buffer.from(raw, 'utf8');
      const truncated = buf.length > LOG_MAX_BYTES;
      const log = truncated ? buf.subarray(buf.length - LOG_MAX_BYTES).toString('utf8') : raw;
      if (!error) {
        resolve({ exitCode: 0, log, truncated, timedOut: false, unavailable: false });
        return;
      }
      if (error.code === 'ENOENT' || error.code === 'EACCES') {
        resolve({ exitCode: -1, log, truncated, timedOut: false, unavailable: true });
        return;
      }
      if (error.killed) {
        resolve({ exitCode: -1, log, truncated, timedOut: true, unavailable: false });
        return;
      }
      const exitCode = typeof error.code === 'number' ? error.code : -2;
      resolve({ exitCode, log, truncated, timedOut: false, unavailable: false });
    });
  });
}

// ---------------------------------------------------------------- list 解析

function npmEcosystem(root) {
  const file = firstFile(root, ['package.json']);
  if (!file) return null;
  const pkg = parseJsonSafe(file.content) || {};
  const deps = [];
  const scopes = [
    ['dependencies', 'dependencies'],
    ['devDependencies', 'dev'],
    ['peerDependencies', 'peer'],
    ['optionalDependencies', 'optional'],
  ];
  for (const [key, scope] of scopes) {
    const table = pkg[key];
    if (!table || typeof table !== 'object') continue;
    for (const [name, version] of Object.entries(table)) {
      deps.push({ name, version: text(version), scope });
    }
  }
  const locks = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb'];
  const lockFile = locks.find((rel) => existsRel(root, rel)) || 'package-lock.json';
  return {
    kind: 'npm', file: file.rel, lockFile,
    lockExists: existsRel(root, lockFile), deps: deps.slice(0, DEPS_MAX),
  };
}

/** requirements.txt 一行 → {name,version}；注释 / 选项行 / URL 行跳过（回 null）。 */
function parseRequirementLine(line) {
  const stripped = line.split('#')[0].trim();
  if (!stripped || stripped.startsWith('-')) return null;
  const match = stripped.match(/^([A-Za-z0-9][A-Za-z0-9._\-]*)(\[[^\]]*\])?\s*(.*)$/);
  if (!match) return null;
  const version = (match[3] || '').replace(/^@\s*/, '').trim();
  return { name: match[1], version };
}

function pipEcosystem(root) {
  const requirements = firstFile(root, ['requirements.txt']);
  const pyproject = firstFile(root, ['pyproject.toml']);
  if (!requirements && !pyproject) return null;
  const deps = [];
  if (requirements) {
    for (const line of requirements.content.split('\n')) {
      const dep = parseRequirementLine(line);
      if (dep) deps.push({ ...dep, scope: 'requirements' });
    }
  }
  if (pyproject) {
    // [project] dependencies = [ "a>=1", ... ]（可跨行），只截这一段。
    const block = pyproject.content.match(/\[project\][\s\S]*?\ndependencies\s*=\s*\[([\s\S]*?)\]/);
    if (block) {
      for (const quoted of block[1].matchAll(/["']([^"']+)["']/g)) {
        const dep = parseRequirementLine(quoted[1]);
        if (dep) deps.push({ ...dep, scope: 'project' });
      }
    }
  }
  const locks = ['uv.lock', 'poetry.lock', 'Pipfile.lock'];
  const lockFile = locks.find((rel) => existsRel(root, rel)) || '';
  return {
    kind: 'pip',
    file: (requirements && requirements.rel) || pyproject.rel,
    lockFile,
    lockExists: Boolean(lockFile),
    deps: deps.slice(0, DEPS_MAX),
  };
}

/** Gradle dependencies 行：implementation 'g:a:v' / implementation("g:a:v") / project(':x')。 */
function parseGradleDeps(content) {
  const deps = [];
  const configs = 'implementation|api|compileOnly|runtimeOnly|testImplementation|testCompileOnly|testRuntimeOnly|androidTestImplementation|debugImplementation|releaseImplementation|kapt|annotationProcessor';
  const pattern = new RegExp(`\\b(${configs})\\b\\s*\\(?\\s*(?:platform\\s*\\(\\s*)?["']([^"']+)["']`, 'g');
  for (const match of content.matchAll(pattern)) {
    const coord = match[2].trim();
    const parts = coord.split(':');
    if (parts.length >= 3) {
      deps.push({ name: `${parts[0]}:${parts[1]}`, version: parts.slice(2).join(':'), scope: match[1] });
    } else {
      deps.push({ name: coord, version: '', scope: match[1] });
    }
  }
  for (const match of content.matchAll(/\b(implementation|api)\b\s*\(?\s*project\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    deps.push({ name: match[2], version: '', scope: match[1] });
  }
  return deps;
}

/** gradle/libs.versions.toml 的 [libraries]：name = "g:a:v" 或 { module = "g:a", version = "v" }。 */
function parseVersionCatalog(content) {
  const deps = [];
  let inLibraries = false;
  for (const line of content.split('\n')) {
    const head = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (head) { inLibraries = head[1].trim() === 'libraries'; continue; }
    if (!inLibraries) continue;
    const plain = line.match(/^\s*([A-Za-z0-9._\-]+)\s*=\s*["']([^"':]+:[^"':]+:[^"']+)["']/);
    if (plain) {
      const parts = plain[2].split(':');
      deps.push({ name: `${parts[0]}:${parts[1]}`, version: parts.slice(2).join(':'), scope: 'catalog' });
      continue;
    }
    const table = line.match(/^\s*([A-Za-z0-9._\-]+)\s*=\s*\{([^}]*)\}/);
    if (table) {
      const moduleName = (table[2].match(/module\s*=\s*["']([^"']+)["']/) || [])[1] || '';
      const group = (table[2].match(/group\s*=\s*["']([^"']+)["']/) || [])[1] || '';
      const artifact = (table[2].match(/name\s*=\s*["']([^"']+)["']/) || [])[1] || '';
      const version = (table[2].match(/version\s*=\s*["']([^"']+)["']/) || [])[1] || '';
      const name = moduleName || (group && artifact ? `${group}:${artifact}` : table[1]);
      deps.push({ name, version, scope: 'catalog' });
    }
  }
  return deps;
}

function gradleEcosystem(root) {
  const files = [
    firstFile(root, ['app/build.gradle', 'app/build.gradle.kts']),
    firstFile(root, ['build.gradle', 'build.gradle.kts']),
  ].filter(Boolean);
  if (!files.length) return null;
  const deps = [];
  for (const file of files) deps.push(...parseGradleDeps(file.content));
  const catalog = firstFile(root, ['gradle/libs.versions.toml']);
  if (catalog) deps.push(...parseVersionCatalog(catalog.content));
  const lockFile = existsRel(root, 'gradle.lockfile') ? 'gradle.lockfile' : '';
  return {
    kind: 'gradle', file: files[0].rel, lockFile,
    lockExists: Boolean(lockFile), deps: deps.slice(0, DEPS_MAX),
  };
}

function mavenEcosystem(root) {
  const file = firstFile(root, ['pom.xml']);
  if (!file) return null;
  const properties = {};
  const propsBlock = file.content.match(/<properties>([\s\S]*?)<\/properties>/);
  if (propsBlock) {
    for (const match of propsBlock[1].matchAll(/<([A-Za-z0-9._\-]+)>\s*([^<]+?)\s*<\/\1>/g)) {
      properties[match[1]] = match[2];
    }
  }
  const expand = (value) => String(value || '').replace(/\$\{([^}]+)\}/g,
    (whole, key) => properties[key] || whole);
  const field = (block, key) => {
    const match = block.match(new RegExp(`<${key}>\\s*([^<]+?)\\s*</${key}>`));
    return match ? expand(match[1].trim()) : '';
  };
  const deps = [];
  // dependencyManagement 段里的依赖标 scope=dependencyManagement，与直依赖区分。
  const managed = file.content.match(/<dependencyManagement>([\s\S]*?)<\/dependencyManagement>/);
  const collect = (xml, defaultScope) => {
    for (const match of xml.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
      const block = match[1];
      const groupId = field(block, 'groupId');
      const artifactId = field(block, 'artifactId');
      if (!groupId && !artifactId) continue;
      deps.push({
        name: groupId && artifactId ? `${groupId}:${artifactId}` : (artifactId || groupId),
        version: field(block, 'version'),
        scope: field(block, 'scope') || defaultScope,
      });
    }
  };
  if (managed) collect(managed[1], 'dependencyManagement');
  collect(file.content.replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/, ''), 'compile');
  return {
    kind: 'maven', file: file.rel, lockFile: '', lockExists: false,
    deps: deps.slice(0, DEPS_MAX),
  };
}

function listEcosystems(root) {
  return [npmEcosystem(root), pipEcosystem(root), gradleEcosystem(root), mavenEcosystem(root)]
    .filter(Boolean);
}

/** GET /deps/list?workspaceId= */
async function handleDepsList(ctx, req, res) {
  const params = query(req);
  const target = await snapshots.resolveWorkspace(ctx, { workspaceId: params.get('workspaceId') });
  sendJson(res, 200, {
    ok: true, workspaceId: target.workspaceId, ecosystems: listEcosystems(target.workspacePath),
  });
}

// ---------------------------------------------------------------- run 白名单

const KIND_ALIASES = { node: 'npm', python: 'pip', gradle: 'gradle', maven: 'maven', npm: 'npm', pip: 'pip' };

function fileHash(root, rel) {
  try {
    return createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex');
  } catch {
    return '';
  }
}

/**
 * 按 kind/action 组装白名单命令；组装不了（文件缺失 / 命令不存在 /
 * 不支持的动作）抛 DEPS_UNAVAILABLE 或 BAD_REQUEST，绝不拼 shell。
 * 返回 { command, args, display, watchFiles }。
 */
function planDepsRun(root, kind, action) {
  const unavailable = (message) => fail('DEPS_UNAVAILABLE', message);
  if (kind === 'npm') {
    if (!existsRel(root, 'package.json')) throw unavailable('这个工作区没有 package.json');
    if (!findInPath('npm')) throw unavailable('这台电脑上没有 npm');
    return action === 'update'
      ? { command: 'npm', args: ['update'], display: 'npm update', watchFiles: ['package.json', 'package-lock.json'] }
      : { command: 'npm', args: ['ls', '--depth=0'], display: 'npm ls --depth=0', watchFiles: [] };
  }
  if (kind === 'pip') {
    if (!existsRel(root, 'requirements.txt') && !existsRel(root, 'pyproject.toml')) {
      throw unavailable('这个工作区没有 requirements.txt / pyproject.toml');
    }
    const pip = findInPath('pip3') || findInPath('pip');
    const python = findInPath('python3') || findInPath('python');
    const base = pip ? { command: pip, prefix: [] }
      : python ? { command: python, prefix: ['-m', 'pip'] } : null;
    if (!base) throw unavailable('这台电脑上没有 pip / python3');
    if (action === 'update') {
      if (!existsRel(root, 'requirements.txt')) {
        throw fail('BAD_REQUEST', 'pip update 只许带 requirements.txt 的受控形式（install -U -r requirements.txt）');
      }
      return {
        command: base.command,
        args: [...base.prefix, 'install', '-U', '-r', 'requirements.txt'],
        display: 'pip install -U -r requirements.txt',
        watchFiles: ['requirements.txt'],
      };
    }
    return {
      command: base.command, args: [...base.prefix, 'check'],
      display: 'pip check', watchFiles: [],
    };
  }
  if (kind === 'gradle') {
    if (action === 'update') throw fail('BAD_REQUEST', 'gradle 不支持 update（只许 npm / pip）');
    const wrapper = path.join(root, 'gradlew');
    if (!isExecutable(wrapper)) throw unavailable('工作区根没有可执行的 gradlew');
    return {
      command: wrapper, args: ['dependencies', '--console=plain'],
      display: './gradlew dependencies', watchFiles: [],
    };
  }
  // maven
  if (action === 'update') throw fail('BAD_REQUEST', 'maven 不支持 update（只许 npm / pip）');
  if (!existsRel(root, 'pom.xml')) throw unavailable('这个工作区没有 pom.xml');
  if (!findInPath('mvn')) throw unavailable('这台电脑上没有 mvn');
  return {
    command: 'mvn', args: ['dependency:tree', '-B'],
    display: 'mvn dependency:tree', watchFiles: [],
  };
}

/** POST /deps/run { workspaceId, kind, action: verify|update } */
async function handleDepsRun(ctx, req, res) {
  const body = await bodyJson(req);
  const kind = KIND_ALIASES[text(body.kind).toLowerCase()];
  if (!kind) throw fail('BAD_REQUEST', 'kind 只许 npm / pip / gradle / maven');
  const action = text(body.action);
  if (action !== 'verify' && action !== 'update') {
    throw fail('BAD_REQUEST', 'action 只许 verify / update');
  }
  const target = await snapshots.resolveWorkspace(ctx, body);
  const root = target.workspacePath;
  const plan = planDepsRun(root, kind, action);
  const before = new Map(plan.watchFiles.map((rel) => [rel, fileHash(root, rel)]));
  const result = await runCommand(root, plan.command, plan.args);
  if (result.unavailable) {
    throw fail('DEPS_UNAVAILABLE', `命令不可用：${plan.display}`);
  }
  const changedFiles = plan.watchFiles.filter((rel) => fileHash(root, rel) !== before.get(rel));
  sendJson(res, 200, {
    ok: result.exitCode === 0,
    workspaceId: target.workspaceId,
    kind,
    action,
    command: plan.display,
    exitCode: result.exitCode,
    log: result.log,
    truncated: result.truncated,
    timedOut: result.timedOut,
    changedFiles,
  });
}

module.exports = {
  handleDepsList: handle(handleDepsList),
  handleDepsRun: handle(handleDepsRun),
  // 供 build 复用与测试。
  listEcosystems,
  runCommand,
  findInPath,
  isExecutable,
  LOG_MAX_BYTES,
  RUN_TIMEOUT_MS,
};
