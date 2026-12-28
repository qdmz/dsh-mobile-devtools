# dsh-mobile-devtools

工作区**快照 / 回滚**与 **git pull（仅 fast-forward）/ push（永不强推）**，给 DSH 手机 App 用的独立插件，与 `dsh-mobile-plugin` 并存、互不覆盖：移动插件每日升级只换它自己那一份，本插件的路由与数据不受影响。

当前版本：**0.3.3**

## 功能

- **快照打点 / 列表 / 差异 / 回滚 / 配置**：影子 git 仓库实现，每个工作区一份独立 git-dir（`$DSH_HOME/storages/mobile-plugin/snapshots/<指纹>/repo.git`，与移动插件版共用同一份影子库，两边打的点互相可见）。工作区是不是 git 仓库都能打点，用户仓库的 `.git` 一概不碰；`.gitignore` 照常生效，另排除 `node_modules/`、`.venv/`、工具链/包缓存（`.local/`、`.npm/`、`.nvm/` 等）大目录，工作区是家目录也能在中转时限内打点。回滚前自动打点；手动快照永不自动删，auto 快照按保留数（默认 20）清理。
- **git pull**：只做 fast-forward。不收分支名 / 远端名 / 开关；脏工作区 `409 DIRTY`、无上游 `409 NO_UPSTREAM`、已分叉 `409 DIVERGED`、凭据问题 `AUTH_FAILED`、网络问题 `REMOTE_UNAVAILABLE`；冲突与合并留给电脑，绝不自动合并。
- **git push + 状态预览**：`GET git/status` 只读预览分支 / 上游 / 领先落后 / 未提交数（基于本地远程跟踪分支，可能过期）；`POST git/push` 只推当前分支到已有上游，永不 `--force`、不收分支/远端/开关、接口不接收密码/token（凭据走电脑现有 git 配置）。推送前先 fetch 刷新判定：远端领先回 `409 NON_FAST_FORWARD`（不自动合并）、远端钩子/受保护分支回 `409 PUSH_REJECTED`、无上游 `NO_UPSTREAM`、凭据 `AUTH_FAILED`、网络 `REMOTE_UNAVAILABLE`；脏工作区不挡推送（只推已提交的，预览会提醒未提交数）；没有可推回 ok 且 `pushedCommits: 0`。
- **手机扩展页**「快照与拉取」：选工作区、打快照、看差异、回滚、拉取、推送（Git 区中英双语，推送前预览 + 二次确认显示分支/领先数/上游），装上插件后在 App 扩展页刷新即可安装，右栏也有入口。

- **数据库只读 / 代码搜索 / 服务器浏览器增强 / Git 面板**（0.3.0）：SQLite/MySQL/PostgreSQL 只读查询（写语句三层拦截、CSV 导出，密码走凭据库不进 App）；ripgrep 全文搜索；CDP JS 执行/控制台/网络/Cookie（掩码）；Git status/diff/add/commit/log 与 GitHub Actions 查看/触发。
- **项目 / 依赖 / 记忆 / 构建**（0.3.0）：项目类型识别与信息修改（改前自动快照）、四生态依赖清单与校验/更新、项目记忆与技能可视化、远端构建日志轮询与产物结构检查、子代理任务探查。
- **Gitee 连接器**（0.3.0）：仓库/PR/Issues 列表（经 Companion 本机 MCP，令牌不出保险库）；流水线 Gitee Go 无公开 OpenAPI，只给跳转。
- **一键克隆 + SSH 密钥**（0.3.3）：Gitee/GitHub 仓库克隆到 `~/code/<repo>`（SSH 钥匙优先、公开仓 HTTPS、私有仓回公钥引导）；SSH 密钥生成/状态/测试连接（每平台一把，私钥不出宿主机）。

## 它怎么被手机调到

本插件在宿主 `webServer` 上注册 `/api/dsh-mobile-devtools/` 前缀路由，并在 `package.json` 声明 `dshMobileDataServices`。手机侧两条路都通：

1. **扩展页**直接 `fetch('/api/dsh-mobile-devtools/…')`，App 自动经扩展数据通道转发；
2. **App 原生页**调 `POST /api/mobile/v1/extension/data`，body `{ path: '/api/dsh-mobile-devtools/…', method, body }`。

设备鉴权与权限判定在移动插件那条通道上完成：未配对设备 401，非 GET 请求需要 `files.write` 权限位。注意读接口（list/diff/workspaces）经这条通道只需要基础查看权限，比移动插件版的 `files.read` 档宽一档——这是通道本身的口径，本插件改不了。

接口形状与移动插件版 `/api/mobile/v1/snapshots/*`、`/api/mobile/v1/git/pull`、`/api/mobile/v1/git/push` 一致（push 的非快进码本插件叫 `NON_FAST_FORWARD`，移动插件版叫 `REJECTED`，App 两边都认），只是前缀不同；完整契约见 [docs/api-contract.md](docs/api-contract.md)。App 端要改的只有请求落点（见契约末尾清单）。

## 自动快照

独立插件挂不到移动插件的 `session/send` 路径，宿主也没有公开的「一轮开始」事件给第三方插件。所以自动打点由 **App 在发消息前显式调用** `snapshots/create` 带 `auto: true`：受工作区配置 `autoSnapshot`（默认开）控制，内容与上一个快照点相同则跳过（回 `snapshot: null, skipped: true`），标记为 auto 快照受保留策略约束。桌面端直接发起的轮次覆盖不到，与移动插件版同一限制。

## 安装

要求：DSH `>=0.2.0`，电脑上有可用 `git`；手机访问还需同 profile 已装 `dsh-mobile-plugin`（设备鉴权与扩展数据通道在它那边）。

本插件暂未上 npm / 公开 Release，安装口径是本地 tgz：

1. 把 `dsh-mobile-devtools-0.3.3.tgz` 放进电脑持久目录 `~/.dsh/packages/`（别放 `/tmp` 等临时目录——profile 重装/升级时靠这份 tgz 重装，丢了就没了）。
2. 装进 DSH 实际运行的 profile（下例 `web`，用别的 profile 就换名；装进没在跑的 profile 手机探测不到）：

   ```bash
   dsh plugin --profile web add ~/.dsh/packages/dsh-mobile-devtools-0.3.3.tgz
   ```

   也可以用安卓仓一键部署脚本的 `--with-devtools` 开关（Windows：`-WithDevtools`）自动完成这一步，它从 `~/.dsh/packages/` 取最新一份 tgz 并核对登记。
3. 确认包名已登记进 `~/.dsh/profiles/web/package.json` 的 `dsh.profile.bundles` 数组——只把包放进 `node_modules` 不登记，插件不会被装载：

   ```bash
   node -e 'console.log(require(process.env.HOME+"/.dsh/profiles/web/package.json").dsh.profile.bundles)'
   ```
4. 以 profile 方式重启 DSH（`dsh web`，不要用无头 `node host.js`）。

### 装载验证

- DSH 启动日志出现 `[dsh-mobile-devtools] 已装载，路由前缀 /api/dsh-mobile-devtools`。
- 未登录直连路由应回 401（沿用 DSH 登录态，说明路由已注册；404 则是没装载——先查 bundles 登记与 profile 是否对）：

  ```bash
  curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080/api/dsh-mobile-devtools/workspaces
  ```
- 手机 App 扩展页下拉刷新，「快照与拉取」出现在可安装清单里，安装后选一个工作区打一次手动快照、再看差异，能通即全链路正常。未装本插件时 App 侧通道回 `service-unknown`，按「未安装」降级提示，不应当网络错误重试。

## 版本记录

- **未发布修复**（2026-12-26）：`GET /build/status` 无 jobId 时回该工作区最近一次构建 / `status:"idle"`，修 App 进构建页报「需要 jobId」400；契约同步。
- **0.3.3**（2026-12-27）：Gitee/GitHub 一键克隆到工作区（SSH 钥匙优先、公开仓 HTTPS、私有仓回公钥引导添加）；SSH 密钥配置接口（生成/状态/测试连接，Gitee/GitHub 各一把）；GitHub Actions 改走 Companion 本机 MCP（令牌在加密保险库，约定文件读不到的同病修复）。
- **0.3.2**（2026-12-27）：构建状态无 jobId 回最近构建/idle（不再 400），构建类型 kind 契约对齐安卓。
- **0.3.0**（2026-12-25）：一期第二版+二期+Gitee——数据库只读、代码搜索、服务器浏览器增强、Git 面板补全、项目信息、依赖面板、项目记忆/技能、远端构建、子代理探查、Gitee 连接器接口；测试 44/44。
- **0.2.0**（2026-12-25）：新增 git push（永不强推，推送前 fetch 预检）与 `GET git/status` 状态预览；扩展页 Git 区加推送按钮 + 预览 + 二次确认（中英双语）；新错误码 `NON_FAST_FORWARD` / `PUSH_REJECTED`；修 `npm test` 脚本（`node --test test/` 在本机 Node 上找不到模块，改 glob）。

- **0.1.0**（2026-12-25）：首版。自 dsh-mobile-plugin 分支 `feat/snapshot-git-pull` 抽出快照 + git pull 为独立插件：路由前缀 `/api/dsh-mobile-devtools/`，工作区清单直读宿主 `workspaceRegistry`，自动打点改 App 显式 `auto: true`，附带手机扩展页与接口契约。
