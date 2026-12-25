# dsh-mobile-devtools 接口契约

前缀：`/api/dsh-mobile-devtools/`（宿主 webServer 路由，第三方插件自有命名空间；`/api/mobile` 是宿主保留区，第三方 `allow` 前缀会被移动插件拒绝，所以不能与移动插件版同路径）。

手机到达方式（二选一，响应形状相同）：

1. 扩展页 `fetch('/api/dsh-mobile-devtools/…')`，App 经扩展数据通道转发；
2. App 原生页 `POST /api/mobile/v1/extension/data`，body `{ service?: 'dsh-mobile-devtools', path: '/api/dsh-mobile-devtools/…', method, body?, contentType? }`，回包 `{ ok, status, headers, body }`，`body` 是本插件响应的 JSON 文本。

权限（移动插件通道判定）：未配对设备 401；非 GET 需 `files.write`；GET 只需基础查看权限（比移动插件版 list/diff 的 `files.read` 宽一档，通道口径）。

错误形状统一：`{ ok: false, error: { code, message } }`，HTTP 状态随 code（见下表）。前端只认 `code`。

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

## 错误码

| code | HTTP | 含义 |
| --- | --- | --- |
| BAD_REQUEST / JSON_BODY_REQUIRED / PATH_OUTSIDE | 400 | 参数不合法 |
| FORBIDDEN | 403 | 工作区/仓库不在这台机器的注册清单里 |
| AUTH_FAILED | 403 | 电脑上没有可用远端凭据 |
| NOT_FOUND / NOT_A_REPO | 404 | 快照不存在 / 项目没有 git 仓库 |
| DIRTY | 409 | 有未提交改动，拒绝拉取 |
| DETACHED | 409 | 不在任何分支上 |
| NO_UPSTREAM | 409 | 分支没有上游 / 仓库还没有第一次提交 |
| DIVERGED | 409 | 本地与远端已分叉，不自动合并 |
| WORKSPACE_UNAVAILABLE / REMOTE_UNAVAILABLE | 502 | 取不到工作区清单 / 连不上远端 |
| GIT_UNAVAILABLE | 503 | 电脑上没有可用 git |
| TIMEOUT | 504 | 操作超时 |
| GIT_FAILED | 500 | 其他 git 失败 |

## App 端要改什么（相对移动插件版原生页）

1. 请求落点：`/api/mobile/v1/snapshots/*`、`/api/mobile/v1/git/pull` 改为经 `POST /api/mobile/v1/extension/data` 转发到 `/api/dsh-mobile-devtools/…`（或改用随包扩展页，原生页不动）。
2. 回包多一层 `{ ok, status, body }` 信封，`body` 需再 `JSON.parse`；业务错误在 `body.error.code`，通道错误（`service-unknown` = 插件没装、`permission-denied` = 设备缺 `files.write`）在外层 `code`。
3. GET 接口的参数拼进 `path` 查询串（通道不单独传 query）；diff 的 `path` 参数同理，不再走 `X-Dsh-Params`。
4. 自动快照：发消息前显式调 `snapshots/create` 带 `auto: true`（独立插件挂不到 session/send）；失败不要挡发送。
5. 旧宿主/未装本插件时通道回 `service-unknown`，原生页按「未安装」降级提示，不要当网络错误重试。
