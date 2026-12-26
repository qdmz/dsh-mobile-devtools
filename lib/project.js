'use strict';

/**
 * 项目信息（二期）：GET /project/info、POST /project/update。
 *
 * 识别口径（只看工作区根与常见子目录，不递归扫全仓）：
 *   Android：build.gradle(.kts) / settings.gradle(.kts) / AndroidManifest.xml
 *   Harmony：oh-package.json5 / module.json5（entry/src/main 或根目录）
 *   Node：package.json；Python：pyproject.toml / setup.py / requirements.txt
 *   另加 Maven：pom.xml（构建选命令要用，App 可忽略该 type）
 * 解析不到的字段一律回空串，不报错；files 是识别依据的相对路径清单。
 *
 * update 只改白名单字段 appName / version / packageName，目标文件按
 * 项目类型选（见 planUpdate）；value 先校验防注入（换行 / 引号 / 反斜杠等
 * 一律拒），算好新内容后先打手动快照（复用 snapshots 的 handler，
 * auto:false 不受 autoSnapshot 开关与「内容没变跳过」影响），再落盘。
 */

const fs = require('node:fs');
const path = require('node:path');

const { sendJson, handle, fail, text, query, bodyJson } = require('./util.js');
const snapshots = require('./snapshots.js');

const MAX_FILE_BYTES = 512 * 1024;

/** 读工作区内相对路径文件；不存在 / 太大 / 不是文件回 null。 */
function readRel(root, rel) {
  try {
    const abs = path.join(root, rel);
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

function existsRel(root, rel) {
  try { return fs.statSync(path.join(root, rel)).isFile(); } catch { return false; }
}

/** 在候选相对路径里找第一个存在的文件，返回 { rel, content } 或 null。 */
function firstFile(root, candidates) {
  for (const rel of candidates) {
    const content = readRel(root, rel);
    if (content !== null) return { rel, content };
  }
  return null;
}

function parseJsonSafe(content) {
  try {
    const value = JSON.parse(content);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** JSON5 宽松取字符串字段：只认 "key": "value" / key: 'value' 形状。 */
function json5String(content, key) {
  if (!content) return '';
  const match = content.match(new RegExp(`["']?${key}["']?\\s*:\\s*["']([^"']*)["']`));
  return match ? match[1].trim() : '';
}

/** pyproject.toml 里某个 section 的字符串字段（[project] / [tool.poetry]）。 */
function tomlSectionString(content, sections, key) {
  if (!content) return '';
  let section = '';
  for (const line of content.split('\n')) {
    const head = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (head) { section = head[1].trim(); continue; }
    if (!sections.includes(section)) continue;
    const match = line.match(new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']*)["']`));
    if (match) return match[1].trim();
  }
  return '';
}

/** Gradle 脚本里取 applicationId / versionName / namespace（Groovy 与 kts 两种写法）。 */
function gradleString(content, key) {
  if (!content) return '';
  const match = content.match(new RegExp(`\\b${key}\\b\\s*=?\\s*["']([^"']+)["']`));
  return match ? match[1].trim() : '';
}

function xmlUnescape(value) {
  return String(value || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&').trim();
}

/**
 * 识别一个工作区目录的项目类型与基本信息。
 * 纯函数（只读文件），deps/build 也复用它选生态与构建命令。
 */
function detectProject(root) {
  const files = [];
  const types = [];
  const note = (rel) => { if (rel && !files.includes(rel)) files.push(rel); };

  const pkgFile = firstFile(root, ['package.json']);
  const pkg = pkgFile ? parseJsonSafe(pkgFile.content) : null;
  if (pkgFile) { types.push('node'); note(pkgFile.rel); }

  const pyproject = firstFile(root, ['pyproject.toml']);
  const setupPy = firstFile(root, ['setup.py']);
  const requirements = firstFile(root, ['requirements.txt']);
  if (pyproject || setupPy || requirements) {
    types.push('python');
    note(pyproject && pyproject.rel); note(setupPy && setupPy.rel); note(requirements && requirements.rel);
  }

  const gradleApp = firstFile(root, ['app/build.gradle', 'app/build.gradle.kts']);
  const gradleRoot = firstFile(root, ['build.gradle', 'build.gradle.kts']);
  const settings = firstFile(root, ['settings.gradle', 'settings.gradle.kts']);
  const manifest = firstFile(root, [
    'app/src/main/AndroidManifest.xml',
    'src/main/AndroidManifest.xml',
    'AndroidManifest.xml',
  ]);
  if (gradleApp || gradleRoot || settings || manifest) {
    types.push('android');
    note(gradleApp && gradleApp.rel); note(gradleRoot && gradleRoot.rel);
    note(settings && settings.rel); note(manifest && manifest.rel);
  }

  const ohPackage = firstFile(root, ['oh-package.json5', 'entry/oh-package.json5']);
  const moduleJson5 = firstFile(root, ['entry/src/main/module.json5', 'module.json5']);
  const appJson5 = firstFile(root, ['AppScope/app.json5', 'app.json5']);
  if (ohPackage || moduleJson5 || appJson5) {
    types.push('harmony');
    note(ohPackage && ohPackage.rel); note(moduleJson5 && moduleJson5.rel); note(appJson5 && appJson5.rel);
  }

  const pom = firstFile(root, ['pom.xml']);
  if (pom) { types.push('maven'); note(pom.rel); }

  // ---- 字段拼装：解析不到给空串，优先级见文件头注释口径 ----
  const gradleContent = (gradleApp && gradleApp.content) || (gradleRoot && gradleRoot.content) || '';
  const settingsName = settings
    ? (settings.content.match(/rootProject\.name\s*=\s*["']([^"']+)["']/) || [])[1] || ''
    : '';
  const manifestPackage = manifest
    ? (manifest.content.match(/<manifest[^>]*\bpackage\s*=\s*"([^"]+)"/) || [])[1] || ''
    : '';
  const manifestLabel = manifest
    ? (manifest.content.match(/android:label\s*=\s*"([^"]+)"/) || [])[1] || ''
    : '';
  let stringsAppName = '';
  const strings = firstFile(root, [
    'app/src/main/res/values/strings.xml',
    'src/main/res/values/strings.xml',
  ]);
  if (strings) {
    const match = strings.content.match(/<string\s+name="app_name"[^>]*>([^<]*)<\/string>/);
    if (match) stringsAppName = xmlUnescape(match[1]);
  }

  const pyName = tomlSectionString(pyproject && pyproject.content, ['project', 'tool.poetry'], 'name')
    || (setupPy ? (setupPy.content.match(/\bname\s*=\s*["']([^"']+)["']/) || [])[1] || '' : '');
  const pyVersion = tomlSectionString(pyproject && pyproject.content, ['project', 'tool.poetry'], 'version')
    || (setupPy ? (setupPy.content.match(/\bversion\s*=\s*["']([^"']+)["']/) || [])[1] || '' : '');

  const pomField = (key) => {
    if (!pom) return '';
    // 只取顶层 artifactId/version：截到 <dependencies> 之前，避免取到依赖的。
    const head = pom.content.split(/<dependencies>/)[0];
    const match = head.match(new RegExp(`<${key}>\\s*([^<]+?)\\s*</${key}>`));
    return match ? match[1].trim() : '';
  };

  const name = settingsName
    || text(pkg && pkg.name)
    || pyName
    || json5String(ohPackage && ohPackage.content, 'name')
    || pomField('artifactId')
    || path.basename(root);
  const packageName = gradleString(gradleContent, 'applicationId')
    || manifestPackage
    || json5String(appJson5 && appJson5.content, 'bundleName')
    || text(pkg && pkg.name)
    || pyName;
  // oh-package 在 app.json5 之前：update 改的是 oh-package，info 要与之对齐。
  const version = gradleString(gradleContent, 'versionName')
    || text(pkg && pkg.version)
    || pyVersion
    || json5String(ohPackage && ohPackage.content, 'version')
    || json5String(appJson5 && appJson5.content, 'versionName')
    || pomField('version');
  const literalLabel = manifestLabel && !manifestLabel.startsWith('@') ? manifestLabel : '';
  const appLabel = json5String(appJson5 && appJson5.content, 'label');
  const appName = stringsAppName
    || literalLabel
    || (appLabel && !appLabel.startsWith('$') ? appLabel : '')
    || text(pkg && (pkg.productName || pkg.displayName))
    || name;

  return { types, name, packageName, version, appName, files };
}

/** GET /project/info?workspaceId= */
async function handleProjectInfo(ctx, req, res) {
  const params = query(req);
  const target = await snapshots.resolveWorkspace(ctx, { workspaceId: params.get('workspaceId') });
  sendJson(res, 200, { ok: true, workspaceId: target.workspaceId, ...detectProject(target.workspacePath) });
}

const UPDATE_FIELDS = new Set(['appName', 'version', 'packageName']);

/**
 * value 校验：防注入。换行 / 引号 / 反斜杠 / 反引号 / $ / <> / ; 一律拒，
 * 再按字段收紧形状（version、packageName 只许标识符字符集）。
 */
function validateValue(field, raw) {
  const value = text(raw);
  if (!value) throw fail('BAD_REQUEST', 'value 不能为空');
  if (value.length > 200) throw fail('BAD_REQUEST', 'value 太长（上限 200 字）');
  if (/[\r\n"'`\\$<>;]/.test(value)) {
    throw fail('BAD_REQUEST', 'value 里不许出现换行、引号、反斜杠等特殊字符');
  }
  if (field === 'version' && !/^[A-Za-z0-9][A-Za-z0-9._+\-]*$/.test(value)) {
    throw fail('BAD_REQUEST', 'version 只许字母、数字与 . _ + -');
  }
  if (field === 'packageName' && !/^(@[a-z0-9][a-z0-9._\-]*\/)?[A-Za-z][A-Za-z0-9._\-]*(\.[A-Za-z][A-Za-z0-9_]*)*$/.test(value)) {
    throw fail('BAD_REQUEST', 'packageName 形状不合法');
  }
  return value;
}

function xmlEscape(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * 算出 update 的目标文件与新内容（不落盘）。找不到可改的位置抛
 * PROJECT_UPDATE_UNSUPPORTED —— 宁可明说不支持，也不乱改文件。
 * 返回 { rel, next, previous }。
 */
function planUpdate(root, field, value) {
  const unsupported = (why) => fail('PROJECT_UPDATE_UNSUPPORTED', why);

  const jsonEdit = (rel, mutate) => {
    const content = readRel(root, rel);
    if (content === null) return null;
    const data = parseJsonSafe(content);
    if (!data) throw unsupported(`${rel} 不是合法 JSON，不敢自动改`);
    const previous = mutate(data);
    return { rel, next: `${JSON.stringify(data, null, 2)}\n`, previous: text(previous) };
  };
  const regexEdit = (candidates, pattern, replacement, previousOf) => {
    for (const rel of candidates) {
      const content = readRel(root, rel);
      if (content === null) continue;
      const match = content.match(pattern);
      if (!match) continue;
      return {
        rel,
        next: content.replace(pattern, replacement),
        previous: previousOf ? previousOf(match) : '',
      };
    }
    return null;
  };

  if (field === 'version') {
    return regexEdit(
      ['app/build.gradle', 'app/build.gradle.kts', 'build.gradle', 'build.gradle.kts'],
      /(\bversionName\b\s*=?\s*["'])[^"']*(["'])/,
      `$1${value}$2`,
      (m) => m[0],
    )
      || jsonEdit('package.json', (data) => { const prev = data.version; data.version = value; return prev; })
      || tomlVersionEdit(root, value)
      || regexEdit(['oh-package.json5', 'entry/oh-package.json5'],
        /(["']?version["']?\s*:\s*["'])[^"']*(["'])/, `$1${value}$2`)
      || regexEdit(['AppScope/app.json5', 'app.json5'],
        /(["']?versionName["']?\s*:\s*["'])[^"']*(["'])/, `$1${value}$2`)
      || (() => { throw unsupported('没找到可改 version 的配置文件（build.gradle versionName / package.json / pyproject.toml / oh-package.json5）'); })();
  }

  if (field === 'packageName') {
    return regexEdit(
      ['app/build.gradle', 'app/build.gradle.kts', 'build.gradle', 'build.gradle.kts'],
      /(\bapplicationId\b\s*=?\s*["'])[^"']*(["'])/,
      `$1${value}$2`,
    )
      || jsonEdit('package.json', (data) => { const prev = data.name; data.name = value; return prev; })
      || regexEdit(['AppScope/app.json5', 'app.json5'],
        /(["']?bundleName["']?\s*:\s*["'])[^"']*(["'])/, `$1${value}$2`)
      || (() => { throw unsupported('没找到可改 packageName 的配置文件（build.gradle applicationId / package.json name / app.json5 bundleName）'); })();
  }

  // appName：Android strings.xml 的 app_name 优先，其次 package.json productName。
  return regexEdit(
    ['app/src/main/res/values/strings.xml', 'src/main/res/values/strings.xml'],
    /(<string\s+name="app_name"[^>]*>)[^<]*(<\/string>)/,
    `$1${xmlEscape(value)}$2`,
  )
    || jsonEdit('package.json', (data) => {
      const prev = data.productName || data.displayName || data.name;
      data.productName = value;
      return prev;
    })
    || (() => { throw unsupported('没找到可改 appName 的位置（strings.xml app_name / package.json productName）'); })();
}

/** pyproject.toml：只改 [project] / [tool.poetry] 段里的 version 行。 */
function tomlVersionEdit(root, value) {
  const content = readRel(root, 'pyproject.toml');
  if (content === null) return null;
  const lines = content.split('\n');
  let section = '';
  for (let i = 0; i < lines.length; i += 1) {
    const head = lines[i].match(/^\s*\[([^\]]+)\]\s*$/);
    if (head) { section = head[1].trim(); continue; }
    if (section !== 'project' && section !== 'tool.poetry') continue;
    const match = lines[i].match(/^(\s*version\s*=\s*["'])[^"']*(["'].*)$/);
    if (match) {
      const previous = tomlSectionString(content, ['project', 'tool.poetry'], 'version');
      lines[i] = `${match[1]}${value}${match[2]}`;
      return { rel: 'pyproject.toml', next: lines.join('\n'), previous };
    }
  }
  return null;
}

/**
 * 改前打手动快照：复用 snapshots 的 handler（auto:false，无条件打点）。
 * 假 res 收包；失败把错误码原样抛回，不带病改文件。
 */
async function snapshotBeforeUpdate(ctx, workspaceId, field) {
  const req = { method: 'POST', url: '/', headers: {}, body: {
    workspaceId, auto: false, label: `项目信息修改前快照（${field}）`,
  }, on() {} };
  let status = 0;
  let payload = '';
  const res = {
    headersSent: false,
    writeHead(code) { status = code; this.headersSent = true; },
    end(chunk) { payload = chunk ? String(chunk) : ''; },
  };
  await snapshots.handleSnapshotCreate(ctx, req, res);
  let body = null;
  try { body = JSON.parse(payload); } catch { /* 下面统一报错 */ }
  if (status !== 200 || !body || body.ok !== true) {
    const code = body && body.error && body.error.code ? body.error.code : 'GIT_FAILED';
    const message = body && body.error && body.error.message
      ? body.error.message : '改前快照失败，已取消修改';
    throw fail(code, message);
  }
  return body.snapshot || null;
}

/** POST /project/update { workspaceId, field, value } */
async function handleProjectUpdate(ctx, req, res) {
  const body = await bodyJson(req);
  const field = text(body.field);
  if (!UPDATE_FIELDS.has(field)) {
    throw fail('BAD_REQUEST', 'field 只许 appName / version / packageName');
  }
  const value = validateValue(field, body.value);
  const target = await snapshots.resolveWorkspace(ctx, body);
  // 先算好改法（不支持就直接拒，不打无用快照），再快照、再落盘。
  const plan = planUpdate(target.workspacePath, field, value);
  const snapshot = await snapshotBeforeUpdate(ctx, target.workspaceId, field);
  fs.writeFileSync(path.join(target.workspacePath, plan.rel), plan.next);
  sendJson(res, 200, {
    ok: true,
    workspaceId: target.workspaceId,
    field,
    value,
    file: plan.rel,
    snapshot,
    info: detectProject(target.workspacePath),
  });
}

module.exports = {
  handleProjectInfo: handle(handleProjectInfo),
  handleProjectUpdate: handle(handleProjectUpdate),
  // 供 deps/build 复用与测试。
  detectProject,
  readRel,
  existsRel,
  firstFile,
  parseJsonSafe,
};
