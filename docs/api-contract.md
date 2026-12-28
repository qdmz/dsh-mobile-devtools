# dsh-mobile-devtools 接口契约

前缀：`/api/dsh-mobile-devtools/`（宿主 webServer 路由，第三方插件自有命名空间；`/api/mobile` 是宿主保留区，第三方 `allow` 前缀会被移动插件拒绝，所以不能与移动插件版同路径）。

手机到达方式（二选一，响应形状相同）：

1. 扩展页 `fetch('/api/dsh-mobile-devtools/…')`，App 经扩展数据通道转发；
2. App 原生页 `POST /api/mobile/v1/extension/data`，body `{ service?: 'dsh-mobile-devtools', path: '/api/dsh-mobile-devtools/…', method, body?, contentType? }`，回包 `{ ok, status, headers, body }`，`body` 是本插件响应的 JSON 文本。

权限（移动插件通道判定）：未配对设备 401；非 GET 需 `files.write`；GET 只需基础查看权限（比移动插件版 list/diff 的 `files.read` 宽一档，通道口径）。

错误形状统一：`{ ok: false, error: { code, message } }`，HTTP 状态随 code（见下表）。前端只认 `code`。

## 安装 / 装载 / 验证（运维口径）

- 前提：DSH `>=0.2.0`、电脑有可用 `git`、同 profile 已装 `dsh-mobile-plugin`（鉴权与通道在它那边）。
- 本插件暂未上 npm / 公开 Release：tgz 放持久目录 `~/.dsh/packages/`（profile 重装靠它重装，勿放临时目录），`dsh plugin --profile web add ~/.dsh/packages/dsh-mobile-devtools-0.1.0.tgz` 装进 DSH 实际运行的 profile；安卓仓一键脚本 `--with-devtools`（Windows `-WithDevtools`）同口径自动完成。
- 装载条件：包名必须登记进 `~/.dsh/profiles/<profile>/package.json` 的 `dsh.profile.bundles`，只进 `node_modules` 不登记不会装载；装完以 profile 方式重启 DSH（`dsh web`）。
- 验证：启动日志有 `[dsh-mobile-devtools] 已装载，路由前缀 /api/dsh-mobile-devtools`；未登录直连 `GET /api/dsh-mobile-devtools/workspaces` 回 401 = 路由已注册，回 404 = 没装载（查 bundles 登记 / profile 是否对）；手机扩展页刷新出现「快照与拉取」，打一次手动快照看差异通即全链路正常。
- 快照口径：影子 git 仓库（与移动插件版共用同一份影子库），不碰工作区自己的 `.git`，非 git 工作区可用；`.gitignore` 生效，另排除 `node_modules/`、`.venv/`、工具链/包缓存等大目录，被排除目录回滚时不受影响；回滚前自动打点，手动快照永不自动删，auto 快照按保留数（默认 20，1–200）清理；自动打点由 App 发消息前显式 `auto: true` 触发，内容未变跳过。

## 接口

### GET /workspaces

已注册工作区清单（直读宿主 `workspaceRegistry`）。

```json
{ "ok": true, "workspaces": [{ "workspaceId": "…", "title": "…", "path": "/abs/dir", "directories": ["/abs/dir"] }] }
```

### POST /snapshots/create

`{ workspaceId, label?, auto? }` → `{ ok: true, snapshot: { id, createdAt, label, auto, fileCount } }`

`auto: true` 为任务开始前自动打点：受工作区 `autoSnapshot` 配置控制，内容没变跳过，回 `{ ok: true, snapshot: null, skipped: true }`。

### GET /snapshots/list?workspaceId=

→ `{ ok: true, snapshots: [ …新→旧 ], config: { autoSnapshot, retention } }`

### GET /snapshots/diff?workspaceId=&id=&path?

比「快照 → 当前工作区」。→ `{ ok: true, files: [{ path, status, additions, deletions }] }`，`status` ∈ `added|modified|deleted|renamed`。带 `path` 时另回 `{ path, diff, truncated }`，单文件 diff 上限 256KB。

### POST /snapshots/restore

`{ workspaceId, id }` → `{ ok: true, restored: {…}, preRestore: {…} }`。回滚前自动打点；被排除目录（`node_modules/` 等）不受影响。

### POST /snapshots/config

`{ workspaceId, autoSnapshot?, retention? }`（retention 1–200）→ `{ ok: true, config }`。手动快照永不自动删。

### POST /git/pull

`{ workspaceId, repo? }` → `{ ok: true, branch, before, after, changedFiles }`。仅 fast-forward；已是最新时 `before == after`、`changedFiles: 0`。`repo` 不给用主仓库，给了必须是识别出的仓库根之一（绝对路径）。

### GET /git/status?workspaceId=&repo?

推送前状态预览（只读，不 fetch、不改任何东西）→
`{ ok: true, branch, detached, head, upstream, remote, ahead, behind, dirtyCount, conflictedCount }`。
`upstream` 形如 `origin/main`，`remote` 是它所在的远端名；无上游时 `upstream`/`remote`/`ahead`/`behind` 为 `null`。
`ahead`/`behind` 相对本地远程跟踪分支，上次 fetch 后远端若有新提交这里看不到——只作确认弹窗参考，`git/push` 本身会先 fetch 再判定。
`dirtyCount` 是未提交改动数：推送不带未提交改动，前端应在确认里提醒。

### POST /git/push

`{ workspaceId, repo? }` → `{ ok: true, branch, upstream, remote, before, after, pushedCommits, ahead, behind }`。
只推当前分支到已有上游：不收分支名 / 远端名 / 任何开关，**永不 `--force`**（无强推入口），接口不接收密码/token，凭据走宿主现有 git 配置。
推送前先 fetch 上游所在远端刷新判定：远端领先（无论本地是否也领先）回 `409 NON_FAST_FORWARD`，不自动合并/变基；
远端钩子/受保护分支拒绝回 `409 PUSH_REJECTED`。`before` 是推送前上游指向、`after` 是 HEAD（完整哈希）；
没有可推的提交回 ok 且 `pushedCommits: 0`、`before == after`。脏工作区不挡推送。

### 数据库只读（一期第二版）

- `GET /db/connections` / `POST /db/connections` `{name,type:sqlite|mysql|postgres,path?,host?,port?,database?,user?,credentialRef?}` / `POST /db/connections/delete` `{id}`：配置存 `$DSH_HOME/devtools-db.json`（0600），只存白名单字段、绝不存密码（带 password 字段直接拒）；SQLite path 必须在已注册工作区内。密码经 credentialRef 从凭据文件读（`$DSH_HOME/credentials.json` / `credentials/<ref>.json` / `credentials/<ref>`），配了读不到回 `AUTH_FAILED`。
- `POST /db/tables` `{connectionId}` → `{tables:[{name,type}]}`；`POST /db/schema` `{connectionId,table}` → `{columns:[{name,type,nullable,defaultValue,primaryKey}]}`。
- `POST /db/query` `{connectionId,sql,limit?}` → `{columns,rows,rowCount,truncated,limit}`：只读三层强制（SQL 解析只许 SELECT/WITH…SELECT/EXPLAIN SELECT/SHOW/DESCRIBE，多语句与写语句拦截；驱动只读会话；limit 默认 200 最大 1000，超时 10s）。
- `POST /db/export` 同 query 入参 → `{csv,rows,columns,truncated}`。

### 代码搜索

`GET /search?workspaceId=&q=&type=&dir=&limit=&regex=` → `{results:[{path,line,text}],truncated,engine}`。ripgrep 优先、grep 兜底；dir 必须在工作区内；limit 默认 200 最大 500；超时 8s 回部分结果标 truncated。

### 服务器浏览器增强

CDP 地址 env `DSH_BROWSER_CDP` 缺省 `http://127.0.0.1:9223`，仅服务器浏览器会话。
`POST /browser/eval` `{expression}`；`GET /browser/console` / `GET /browser/network`（环形缓冲各 200 条）；`GET /browser/cookies`（value 只回掩码）；`POST /browser/cookies/delete` `{name,domain?,path?}`。CDP 不可达回 `BROWSER_UNAVAILABLE`。

### Git 面板补全

`GET /git/panel/status?workspaceId=&repo=`（分支/upstream/ahead/behind/改动列表/远程只读展示凭据掩码）；`GET /git/diff?workspaceId=&repo=&path=&staged=`；`POST /git/add` `{workspaceId,repo?,paths[]}`；`POST /git/commit` `{workspaceId,repo?,message}`（不自动 add）；`GET /git/log?workspaceId=&repo=&limit=`；`GET /git/actions?workspaceId=&repo=` / `POST /git/actions/dispatch` `{workspaceId,repo?,workflow,ref}`（GitHub token 从凭据文件 credentialRef=github 读，读不到 `AUTH_FAILED`；不提供改 remote/填凭据接口）。

### 二期：项目 / 依赖 / 记忆 / 构建 / 子代理

- `GET /project/info?workspaceId=` → `{types,name,packageName,version,appName}`（Android/Harmony/Node/Python/Maven 识别）；`POST /project/update` `{workspaceId,field:appName|version|packageName,value}` 改前自动打快照。
- `GET /deps/list?workspaceId=` → `{ecosystems:[{kind,lockExists,deps:[{name,version,scope}]}]}`；`POST /deps/run` `{workspaceId,kind,action:verify|update}` 命令白名单、超时 120s、日志尾部 64KB。
- `GET /memory/list?workspaceId=&q=` / `POST /memory/save` / `POST /memory/delete`；`GET /skills/list?workspaceId=` 只读扫 SKILL.md。
- `POST /build/run` `{workspaceId,kind?}`（kind 只许 auto/android/harmony/maven/node 白名单，不收任意命令）→ `{jobId}`；`GET /build/status?jobId=&offset=` 日志增量轮询+产物结构检查（zip 条目，不解析二进制 manifest）。无 `jobId` 带 `workspaceId` 时回该工作区最近一次构建，没构建过回 `status:"idle"` 空状态（App 进构建页拉最近状态用，不再 400）。
- `GET /subagents?workspaceId=` 探查宿主任务记录，无源回空列表+note、`retrySupported:false`。

### Gitee 连接器

`GET /gitee/status`（未连接回 `{connected:false}` 不报错）；`GET /gitee/repos`；`GET /gitee/pulls?owner=&repo=&state=`；`GET /gitee/issues?owner=&repo=&state=`；`GET /gitee/pipelines?owner=&repo=` → `{supported:false,note,url}`（Gitee Go 流水线无公开 OpenAPI，只给跳转）。数据经 Companion 本机 MCP（令牌在 Companion 加密保险库，不进日志/回包）；Companion 不在时回落约定文件直调。

### 一键克隆与 SSH 密钥（0.3.3）

`POST /gitee/clone` / `POST /github/clone` `{owner,repo}` → 克隆到 `~/code/<repo>`（env `DSH_GITEE_CLONE_DIR`/`DSH_GITHUB_CLONE_DIR` 覆盖），成功回 `{path,owner,repo,via:"ssh"|"https",head}`。有 SSH 钥匙先试 SSH，否则 HTTPS（公开仓直接成功）；私有仓鉴权失败回 `AUTH_FAILED`，error 带 `publicKey/settingsUrl/hint`（公钥加到平台设置页后再点克隆）；目录已存在非空回 `ALREADY_CLONED`（409），error 带 `path`。错误包形状 `{ok:false,error:{code,message,...data}}`。

`GET /ssh/status` → `{platforms:{gitee:{exists,publicKey,fingerprint,settingsUrl,keyPath},github:{...}}}`（钥匙 `~/.ssh/dsh_<platform>_ed25519`，env `DSH_SSH_KEY_DIR` 覆盖）；`POST /ssh/generate {platform:"gitee"|"github"}` 无则生成 ed25519 无口令（私钥 600，已有不覆盖）回该平台状态；`POST /ssh/test {platform}` 跑 `ssh -T git@<host>` 回 `{authorized,detail,settingsUrl}`。私钥永不回包。

GitHub Actions（`GET /git/actions`、`POST /git/actions/dispatch`）优先经 Companion MCP 工具 `github_actions_runs`/`github_actions_dispatch`，连不上回落约定文件 token 直调。

## 错误码

| code | HTTP | 含义 |
| --- | --- | --- |
| BAD_REQUEST / JSON_BODY_REQUIRED / PATH_OUTSIDE | 400 | 参数不合法 |
| FORBIDDEN | 403 | 工作区/仓库不在这台机器的注册清单里 |
| AUTH_FAILED | 403 | 电脑上没有可用远端凭据 |
| NOT_FOUND / NOT_A_REPO | 404 | 快照不存在 / 项目没有 git 仓库 |
| DIRTY | 409 | 有未提交改动，拒绝拉取 |
| ALREADY_CLONED | 409 | 克隆目标目录已存在且非空，error.path 为已有路径 |
| DETACHED | 409 | 不在任何分支上 |
| NO_UPSTREAM | 409 | 分支没有上游 / 仓库还没有第一次提交 |
| DIVERGED | 409 | 本地与远端已分叉，不自动合并 |
| NON_FAST_FORWARD | 409 | 推送时远端有本地没有的提交，先拉取再推（移动插件版同义码叫 REJECTED） |
| PUSH_REJECTED | 409 | 远端钩子 / 受保护分支拒绝推送 |
| WORKSPACE_UNAVAILABLE / REMOTE_UNAVAILABLE | 502 | 取不到工作区清单 / 连不上远端 |
| GIT_UNAVAILABLE | 503 | 电脑上没有可用 git |
| TIMEOUT | 504 | 操作超时 |
| GIT_FAILED | 500 | 其他 git 失败 |
| DB_UNAVAILABLE / SEARCH_UNAVAILABLE / BROWSER_UNAVAILABLE / DEPS_UNAVAILABLE / BUILD_UNAVAILABLE | 503 | 对应驱动/命令/CDP 不可用 |
| DB_QUERY_FAILED / EVAL_FAILED / PROJECT_UPDATE_UNSUPPORTED | 400 | 查询/表达式/项目字段不合法 |
| BROWSER_ERROR | 502 | CDP 命令报错 |
| NOTHING_TO_COMMIT | 409 | 没有已暂存改动 |
| RATE_LIMITED | 429 | 上游限流（Gitee） |

## App 端要改什么（相对移动插件版原生页）

1. 请求落点：`/api/mobile/v1/snapshots/*`、`/api/mobile/v1/git/pull`、`/api/mobile/v1/git/push` 改为经 `POST /api/mobile/v1/extension/data` 转发到 `/api/dsh-mobile-devtools/…`（或改用随包扩展页，原生页不动）。
2. 回包多一层 `{ ok, status, body }` 信封，`body` 需再 `JSON.parse`；业务错误在 `body.error.code`，通道错误（`service-unknown` = 插件没装、`permission-denied` = 设备缺 `files.write`）在外层 `code`。
3. GET 接口的参数拼进 `path` 查询串（通道不单独传 query）；diff 的 `path` 参数同理，不再走 `X-Dsh-Params`。
4. 自动快照：发消息前显式调 `snapshots/create` 带 `auto: true`（独立插件挂不到 session/send）；失败不要挡发送。
5. 旧宿主/未装本插件时通道回 `service-unknown`，原生页按「未安装」降级提示，不要当网络错误重试。
