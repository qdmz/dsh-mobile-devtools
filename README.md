# dsh-mobile-devtools

工作区**快照 / 回滚**与 **git pull（仅 fast-forward）**，给 DSH 手机 App 用的独立插件，与 `dsh-mobile-plugin` 并存、互不覆盖：移动插件每日升级只换它自己那一份，本插件的路由与数据不受影响。

当前版本：**0.1.0**

## 功能

- **快照打点 / 列表 / 差异 / 回滚 / 配置**：影子 git 仓库实现，每个工作区一份独立 git-dir（`$DSH_HOME/storages/mobile-plugin/snapshots/<指纹>/repo.git`，与移动插件版共用同一份影子库，两边打的点互相可见）。工作区是不是 git 仓库都能打点，用户仓库的 `.git` 一概不碰；`.gitignore` 照常生效，另排除 `node_modules/`、`.venv/` 等大目录。回滚前自动打点；手动快照永不自动删，auto 快照按保留数（默认 20）清理。
- **git pull**：只做 fast-forward。不收分支名 / 远端名 / 开关；脏工作区 `409 DIRTY`、无上游 `409 NO_UPSTREAM`、已分叉 `409 DIVERGED`、凭据问题 `AUTH_FAILED`、网络问题 `REMOTE_UNAVAILABLE`；冲突与合并留给电脑，绝不自动合并。
- **手机扩展页**「快照与拉取」：选工作区、打快照、看差异、回滚、拉取，装上插件后在 App 扩展页刷新即可安装，右栏也有入口。

## 它怎么被手机调到

本插件在宿主 `webServer` 上注册 `/api/dsh-mobile-devtools/` 前缀路由，并在 `package.json` 声明 `dshMobileDataServices`。手机侧两条路都通：

1. **扩展页**直接 `fetch('/api/dsh-mobile-devtools/…')`，App 自动经扩展数据通道转发；
2. **App 原生页**调 `POST /api/mobile/v1/extension/data`，body `{ path: '/api/dsh-mobile-devtools/…', method, body }`。

设备鉴权与权限判定在移动插件那条通道上完成：未配对设备 401，非 GET 请求需要 `files.write` 权限位。注意读接口（list/diff/workspaces）经这条通道只需要基础查看权限，比移动插件版的 `files.read` 档宽一档——这是通道本身的口径，本插件改不了。

接口形状与移动插件版 `/api/mobile/v1/snapshots/*`、`/api/mobile/v1/git/pull` 一致，只是前缀不同；完整契约见 [docs/api-contract.md](docs/api-contract.md)。App 端要改的只有请求落点（见契约末尾清单）。

## 自动快照

独立插件挂不到移动插件的 `session/send` 路径，宿主也没有公开的「一轮开始」事件给第三方插件。所以自动打点由 **App 在发消息前显式调用** `snapshots/create` 带 `auto: true`：受工作区配置 `autoSnapshot`（默认开）控制，内容与上一个快照点相同则跳过（回 `snapshot: null, skipped: true`），标记为 auto 快照受保留策略约束。桌面端直接发起的轮次覆盖不到，与移动插件版同一限制。

## 安装

按正常 DSH 插件方式装进 profile（插件管理添加本地包 / npm 包名），并确认包名已登记进 `~/.dsh/profiles/<profile>/package.json` 的 `dsh.profile.bundles` 数组——只把包放进 `node_modules` 不登记，插件不会被装载。装好后手机扩展页下拉刷新，「快照与拉取」出现在可安装清单里。

要求：DSH `>=0.2.0`，电脑上有可用 `git`。

## 版本记录

- **0.1.0**（2026-12-25）：首版。自 dsh-mobile-plugin 分支 `feat/snapshot-git-pull` 抽出快照 + git pull 为独立插件：路由前缀 `/api/dsh-mobile-devtools/`，工作区清单直读宿主 `workspaceRegistry`，自动打点改 App 显式 `auto: true`，附带手机扩展页与接口契约。
