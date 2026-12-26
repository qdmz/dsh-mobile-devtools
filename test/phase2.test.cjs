'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const project = require('../lib/project.js');
const deps = require('../lib/deps.js');
const memory = require('../lib/memory.js');
const build = require('../lib/build.js');
const snapshots = require('../lib/snapshots.js');

let root;
let ctx;
const dirs = {};

function fakeCtx(list) {
  const registry = {
    list: () => list.map((dir, index) => ({
      id: `ws-${index}`,
      title: path.basename(dir),
      path: dir,
    })),
    environments: new Map(),
  };
  return { get: (key) => (key === 'workspaceRegistry' ? registry : null) };
}

async function call(handler, { method = 'GET', url = '/', body } = {}) {
  const req = { method, url, body, headers: {}, on() {} };
  let status = 0;
  let payload = '';
  const res = {
    headersSent: false,
    writeHead(code) { status = code; this.headersSent = true; },
    end(chunk) { payload = chunk ? String(chunk) : ''; },
  };
  await handler(ctx, req, res);
  return { status, body: payload ? JSON.parse(payload) : null };
}

function write(dir, rel, content) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-devtools-phase2-'));
  process.env.DSH_HOME = path.join(root, 'dsh-home');
  process.env.DSH_MOBILE_SNAPSHOTS = path.join(root, 'snapshots');

  dirs.node = path.join(root, 'node-proj');
  write(dirs.node, 'package.json', `${JSON.stringify({
    name: 'demo-node',
    version: '1.2.3',
    productName: '演示应用',
    scripts: {
      build: 'node -e "require(\'fs\').mkdirSync(\'dist\',{recursive:true});'
        + 'require(\'fs\').writeFileSync(\'dist/out.txt\',\'built\');'
        + 'console.log(\'build-ok\')"',
    },
    dependencies: { leftpad: '^1.0.0' },
    devDependencies: { eslint: '^9.0.0' },
  }, null, 2)}\n`);
  write(dirs.node, 'package-lock.json', '{"lockfileVersion":3}\n');
  write(dirs.node, '.dsh/skills/local-skill/SKILL.md',
    '---\nname: local-skill\ndescription: 工作区技能\n---\n正文\n');

  dirs.python = path.join(root, 'py-proj');
  write(dirs.python, 'pyproject.toml', [
    '[build-system]',
    'requires = ["setuptools"]',
    '',
    '[project]',
    'name = "demo-py"',
    'version = "0.4.0"',
    'dependencies = [',
    '  "requests>=2.31",',
    '  "click==8.1",',
    ']',
    '',
  ].join('\n'));
  write(dirs.python, 'requirements.txt', '# 注释\nflask>=3.0\n-r other.txt\nuvicorn[standard]==0.30\n');

  dirs.android = path.join(root, 'android-proj');
  write(dirs.android, 'settings.gradle', "rootProject.name = 'DemoApp'\ninclude ':app'\n");
  write(dirs.android, 'app/build.gradle', [
    'android {',
    '    namespace "com.example.demo"',
    '    defaultConfig {',
    '        applicationId "com.example.demo"',
    '        versionName "2.0.1"',
    '    }',
    '}',
    'dependencies {',
    "    implementation 'androidx.core:core-ktx:1.13.1'",
    '    testImplementation("junit:junit:4.13.2")',
    "    implementation project(':lib')",
    '}',
    '',
  ].join('\n'));
  write(dirs.android, 'app/src/main/AndroidManifest.xml',
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example.demo">'
    + '<application android:label="@string/app_name" /></manifest>\n');
  write(dirs.android, 'app/src/main/res/values/strings.xml',
    '<resources><string name="app_name">演示安卓</string></resources>\n');

  dirs.maven = path.join(root, 'maven-proj');
  write(dirs.maven, 'pom.xml', [
    '<project>',
    '  <artifactId>demo-maven</artifactId>',
    '  <version>3.1.0</version>',
    '  <properties><junit.version>5.10.0</junit.version></properties>',
    '  <dependencies>',
    '    <dependency><groupId>org.junit</groupId><artifactId>junit</artifactId>',
    '      <version>${junit.version}</version><scope>test</scope></dependency>',
    '  </dependencies>',
    '</project>',
    '',
  ].join('\n'));

  dirs.harmony = path.join(root, 'harmony-proj');
  write(dirs.harmony, 'oh-package.json5',
    '{\n  "name": "demo-harmony",\n  "version": "1.0.0",\n  "dependencies": {}\n}\n');
  write(dirs.harmony, 'entry/src/main/module.json5',
    '{\n  "module": { "name": "entry", "type": "entry" }\n}\n');
  write(dirs.harmony, 'AppScope/app.json5',
    '{\n  "app": { "bundleName": "com.example.harmony", "versionName": "1.0.0", "label": "$string:app_name" }\n}\n');

  // 宿主侧技能（dshHome/skills）
  write(process.env.DSH_HOME, 'skills/global-skill/SKILL.md',
    '---\nname: global-skill\ndescription: >-\n  全局技能说明\n---\n正文\n');

  ctx = fakeCtx([dirs.node, dirs.python, dirs.android, dirs.maven, dirs.harmony]);
});

after(() => {
  delete process.env.DSH_HOME;
  delete process.env.DSH_MOBILE_SNAPSHOTS;
  fs.rmSync(root, { recursive: true, force: true });
});

test('project/info: Node/Python/Android/Maven/Harmony 识别', async () => {
  const node = await call(project.handleProjectInfo, { url: '/?workspaceId=ws-0' });
  assert.equal(node.status, 200);
  assert.deepEqual(node.body.types, ['node']);
  assert.equal(node.body.name, 'demo-node');
  assert.equal(node.body.packageName, 'demo-node');
  assert.equal(node.body.version, '1.2.3');
  assert.equal(node.body.appName, '演示应用');
  assert.ok(node.body.files.includes('package.json'));

  const py = await call(project.handleProjectInfo, { url: '/?workspaceId=ws-1' });
  assert.deepEqual(py.body.types, ['python']);
  assert.equal(py.body.name, 'demo-py');
  assert.equal(py.body.version, '0.4.0');
  assert.ok(py.body.files.includes('pyproject.toml'));
  assert.ok(py.body.files.includes('requirements.txt'));

  const android = await call(project.handleProjectInfo, { url: '/?workspaceId=ws-2' });
  assert.deepEqual(android.body.types, ['android']);
  assert.equal(android.body.name, 'DemoApp');
  assert.equal(android.body.packageName, 'com.example.demo');
  assert.equal(android.body.version, '2.0.1');
  assert.equal(android.body.appName, '演示安卓');

  const maven = await call(project.handleProjectInfo, { url: '/?workspaceId=ws-3' });
  assert.deepEqual(maven.body.types, ['maven']);
  assert.equal(maven.body.name, 'demo-maven');
  assert.equal(maven.body.version, '3.1.0');

  const harmony = await call(project.handleProjectInfo, { url: '/?workspaceId=ws-4' });
  assert.deepEqual(harmony.body.types, ['harmony']);
  assert.equal(harmony.body.packageName, 'com.example.harmony');
  assert.equal(harmony.body.version, '1.0.0');
});

test('project/update: 改 package.json version 且改前快照存在；注入值被拒', async () => {
  const res = await call(project.handleProjectUpdate, {
    method: 'POST',
    body: { workspaceId: 'ws-0', field: 'version', value: '1.3.0' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.file, 'package.json');
  assert.ok(res.body.snapshot && res.body.snapshot.id);
  assert.equal(res.body.info.version, '1.3.0');
  const pkg = JSON.parse(fs.readFileSync(path.join(dirs.node, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '1.3.0');

  const listed = await call(snapshots.handleSnapshotList, { url: '/?workspaceId=ws-0' });
  assert.ok(listed.body.snapshots.length >= 1);
  assert.match(listed.body.snapshots[0].label, /项目信息修改前快照/);

  const bad = await call(project.handleProjectUpdate, {
    method: 'POST',
    body: { workspaceId: 'ws-0', field: 'version', value: '1.0"\n malicious' },
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'BAD_REQUEST');

  const badField = await call(project.handleProjectUpdate, {
    method: 'POST',
    body: { workspaceId: 'ws-0', field: 'scripts', value: 'x' },
  });
  assert.equal(badField.status, 400);
});

test('project/update: Android versionName 与 appName（strings.xml）', async () => {
  const res = await call(project.handleProjectUpdate, {
    method: 'POST',
    body: { workspaceId: 'ws-2', field: 'version', value: '2.1.0' },
  });
  assert.equal(res.body.ok, true);
  assert.equal(res.body.file, 'app/build.gradle');
  assert.equal(res.body.info.version, '2.1.0');

  const renamed = await call(project.handleProjectUpdate, {
    method: 'POST',
    body: { workspaceId: 'ws-2', field: 'appName', value: '新演示' },
  });
  assert.equal(renamed.body.ok, true);
  assert.equal(renamed.body.info.appName, '新演示');
});

test('project/update: pyproject 与 oh-package 的 version', async () => {
  const py = await call(project.handleProjectUpdate, {
    method: 'POST',
    body: { workspaceId: 'ws-1', field: 'version', value: '0.5.0' },
  });
  assert.equal(py.body.ok, true);
  assert.equal(py.body.file, 'pyproject.toml');
  assert.equal(py.body.info.version, '0.5.0');
  // 依赖行里的版本没被误改
  assert.match(fs.readFileSync(path.join(dirs.python, 'pyproject.toml'), 'utf8'), /requests>=2\.31/);

  const harmony = await call(project.handleProjectUpdate, {
    method: 'POST',
    body: { workspaceId: 'ws-4', field: 'version', value: '1.1.0' },
  });
  assert.equal(harmony.body.ok, true);
  assert.equal(harmony.body.file, 'oh-package.json5');
});

test('deps/list: npm/pip/gradle/maven 清单', async () => {
  const node = await call(deps.handleDepsList, { url: '/?workspaceId=ws-0' });
  const npm = node.body.ecosystems.find((eco) => eco.kind === 'npm');
  assert.ok(npm);
  assert.equal(npm.lockFile, 'package-lock.json');
  assert.equal(npm.lockExists, true);
  assert.deepEqual(npm.deps.map((dep) => dep.name).sort(), ['eslint', 'leftpad']);
  assert.equal(npm.deps.find((dep) => dep.name === 'eslint').scope, 'dev');

  const py = await call(deps.handleDepsList, { url: '/?workspaceId=ws-1' });
  const pip = py.body.ecosystems.find((eco) => eco.kind === 'pip');
  assert.ok(pip);
  const pipNames = pip.deps.map((dep) => dep.name);
  assert.ok(pipNames.includes('flask'));
  assert.ok(pipNames.includes('uvicorn'));
  assert.ok(pipNames.includes('requests'));
  assert.equal(pip.deps.find((dep) => dep.name === 'flask').version, '>=3.0');

  const android = await call(deps.handleDepsList, { url: '/?workspaceId=ws-2' });
  const gradle = android.body.ecosystems.find((eco) => eco.kind === 'gradle');
  assert.ok(gradle);
  assert.equal(
    gradle.deps.find((dep) => dep.name === 'androidx.core:core-ktx').version, '1.13.1');
  assert.equal(gradle.deps.find((dep) => dep.name === 'junit:junit').scope, 'testImplementation');

  const mavenRes = await call(deps.handleDepsList, { url: '/?workspaceId=ws-3' });
  const maven = mavenRes.body.ecosystems.find((eco) => eco.kind === 'maven');
  assert.ok(maven);
  assert.equal(maven.deps[0].name, 'org.junit:junit');
  assert.equal(maven.deps[0].version, '5.10.0');
  assert.equal(maven.deps[0].scope, 'test');
});

test('deps/run: gradle 无 wrapper 报 DEPS_UNAVAILABLE；gradle update 被拒；npm verify 回日志形状', async () => {
  const noWrapper = await call(deps.handleDepsRun, {
    method: 'POST',
    body: { workspaceId: 'ws-2', kind: 'gradle', action: 'verify' },
  });
  assert.equal(noWrapper.body.ok, false);
  assert.equal(noWrapper.body.error.code, 'DEPS_UNAVAILABLE');

  const badUpdate = await call(deps.handleDepsRun, {
    method: 'POST',
    body: { workspaceId: 'ws-2', kind: 'gradle', action: 'update' },
  });
  assert.equal(badUpdate.status, 400);

  // 样例依赖未安装：npm ls 非零退出也回 {ok:false,exitCode,log}，不抛错、不联网。
  const npmVerify = await call(deps.handleDepsRun, {
    method: 'POST',
    body: { workspaceId: 'ws-0', kind: 'npm', action: 'verify' },
  });
  assert.equal(npmVerify.status, 200);
  assert.equal(typeof npmVerify.body.exitCode, 'number');
  assert.equal(typeof npmVerify.body.log, 'string');
  assert.deepEqual(npmVerify.body.changedFiles, []);
});

test('memory: 增删查检索 + skills 清单', async () => {
  const saved = await call(memory.handleMemorySave, {
    method: 'POST',
    body: {
      workspaceId: 'ws-0', title: '部署要点', body: '先跑 npm run build 再发布', tags: ['发布', 'node'],
    },
  });
  assert.equal(saved.status, 200);
  const id = saved.body.entry.id;
  assert.ok(id);

  await call(memory.handleMemorySave, {
    method: 'POST',
    body: { workspaceId: 'ws-0', title: '无关条目', body: '别的', tags: [] },
  });

  const all = await call(memory.handleMemoryList, { url: '/?workspaceId=ws-0' });
  assert.equal(all.body.entries.length, 2);

  const byBody = await call(memory.handleMemoryList, {
    url: `/?workspaceId=ws-0&q=${encodeURIComponent('npm run build')}`,
  });
  assert.equal(byBody.body.entries.length, 1);
  assert.equal(byBody.body.entries[0].id, id);

  const byTag = await call(memory.handleMemoryList, {
    url: `/?workspaceId=ws-0&q=${encodeURIComponent('发布')}`,
  });
  assert.equal(byTag.body.entries.length, 1);

  const updated = await call(memory.handleMemorySave, {
    method: 'POST',
    body: { workspaceId: 'ws-0', id, title: '部署要点 v2', body: '改过', tags: ['发布'] },
  });
  assert.equal(updated.body.entry.title, '部署要点 v2');
  assert.equal(updated.body.entry.createdAt, saved.body.entry.createdAt);

  // 别的 workspace 看不到（按 workspaceId 哈希分文件）
  const other = await call(memory.handleMemoryList, { url: '/?workspaceId=ws-1' });
  assert.equal(other.body.entries.length, 0);

  const deleted = await call(memory.handleMemoryDelete, {
    method: 'POST', body: { workspaceId: 'ws-0', id },
  });
  assert.equal(deleted.body.ok, true);
  const again = await call(memory.handleMemoryDelete, {
    method: 'POST', body: { workspaceId: 'ws-0', id },
  });
  assert.equal(again.status, 404);

  const skills = await call(memory.handleSkillsList, { url: '/?workspaceId=ws-0' });
  assert.equal(skills.body.ok, true);
  const global = skills.body.skills.find((skill) => skill.name === 'global-skill');
  const local = skills.body.skills.find((skill) => skill.name === 'local-skill');
  assert.ok(global && global.source === 'dsh');
  assert.equal(global.description, '全局技能说明');
  assert.ok(local && local.source === 'workspace');
});

test('build: npm 样例跑通 + status 轮询增量 + 产物', async () => {
  const started = await call(build.handleBuildRun, {
    method: 'POST', body: { workspaceId: 'ws-0', kind: 'auto' },
  });
  assert.equal(started.status, 200);
  assert.equal(started.body.ok, true);
  assert.equal(started.body.kind, 'node');
  const jobId = started.body.jobId;
  assert.ok(jobId);

  let status = null;
  let offset = 0;
  let log = '';
  for (let i = 0; i < 100; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    status = await call(build.handleBuildStatus, { url: `/?jobId=${jobId}&offset=${offset}` });
    assert.equal(status.body.ok, true);
    log += status.body.log;
    offset = status.body.nextOffset;
    if (status.body.status !== 'running') break;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  assert.equal(status.body.status, 'succeeded');
  assert.equal(status.body.exitCode, 0);
  assert.match(log, /build-ok/);
  assert.ok(status.body.artifacts.some((artifact) => artifact.path === 'dist/out.txt'));

  const missing = await call(build.handleBuildStatus, { url: '/?jobId=nope' });
  assert.equal(missing.status, 404);

  // 无 jobId（App 进构建页拉最近状态）：回该工作区最近一次，不再 400 需要 jobId
  const latest = await call(build.handleBuildStatus, { url: '/?workspaceId=ws-0' });
  assert.equal(latest.status, 200);
  assert.equal(latest.body.jobId, jobId);
  assert.equal(latest.body.status, 'succeeded');
  // 没构建过的工作区回 idle 空状态
  const idle = await call(build.handleBuildStatus, { url: '/?workspaceId=ws-never-built' });
  assert.equal(idle.status, 200);
  assert.equal(idle.body.status, 'idle');
  assert.equal(idle.body.jobId, '');
});

test('build: 无可跑命令报 BUILD_UNAVAILABLE；zip 结构检查', async () => {
  // Android 样例没有 gradlew，auto 也无其它生态可跑。
  const res = await call(build.handleBuildRun, {
    method: 'POST', body: { workspaceId: 'ws-2', kind: 'auto' },
  });
  assert.equal(res.body.ok, false);
  assert.equal(res.body.error.code, 'BUILD_UNAVAILABLE');

  // 手工拼一个最小 zip（只含中央目录结构）验证 inspectZip。
  const names = ['AndroidManifest.xml', 'classes.dex', 'res/layout/main.xml'];
  const centrals = [];
  let offset = 0;
  for (const name of names) {
    const nameBuf = Buffer.from(name, 'utf8');
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(nameBuf.length, 28);
    centrals.push(Buffer.concat([header, nameBuf]));
    offset += 46 + nameBuf.length;
  }
  const central = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(0, 16);
  const apkPath = path.join(root, 'fake.apk');
  fs.writeFileSync(apkPath, Buffer.concat([central, eocd]));
  const inspection = build.inspectZip(apkPath);
  assert.equal(inspection.entryCount, 3);
  assert.equal(inspection.hasAndroidManifest, true);
  assert.equal(inspection.hasClassesDex, true);
  assert.ok(inspection.entries.includes('classes.dex'));
  void offset;
});

test('subagents: 无记录源回空+note；有记录文件如实读', async () => {
  const empty = await call(build.handleSubagents, { url: '/?workspaceId=ws-0' });
  assert.equal(empty.body.ok, true);
  // dsh-home 里只有 skills/，没有任务记录源。
  assert.deepEqual(empty.body.subagents, []);
  assert.match(empty.body.note, /没有可读的子代理任务记录源/);
  assert.equal(empty.body.retrySupported, false);

  write(process.env.DSH_HOME, 'tasks/records.json', JSON.stringify([
    { id: 't1', title: '样例任务', status: 'done', workspaceId: 'ws-0' },
    { id: 't2', title: '别的工作区', status: 'running', workspaceId: 'ws-99' },
  ]));
  const listed = await call(build.handleSubagents, { url: '/?workspaceId=ws-0' });
  assert.equal(listed.body.subagents.length, 1);
  assert.equal(listed.body.subagents[0].id, 't1');
  assert.equal(listed.body.subagents[0].source, 'tasks/records.json');
});
