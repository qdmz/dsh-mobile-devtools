/**
 * dsh-mobile-devtools 入口：工作区快照/回滚 + git pull（仅 fast-forward）/ push（永不强推）。
 *
 * 与 dsh-mobile-plugin 并存的独立插件：自己在宿主 webServer 上注册
 * `/api/dsh-mobile-devtools/` 前缀路由，手机侧经移动插件的扩展数据通道
 * （POST /api/mobile/v1/extension/data，声明见 package.json 的
 * dshMobileDataServices）或扩展页 fetch 到达。设备鉴权与写权限判定在
 * 那条通道上完成（未配对 401、非 GET 需 files.write），本插件不自建鉴权，
 * 也不碰 `/api/mobile` 命名空间（宿主保留区，第三方 allow 前缀会被拒）。
 *
 * 路由表（形状与移动插件版一致，只是前缀不同）：
 *   GET  /api/dsh-mobile-devtools/workspaces
 *   POST /api/dsh-mobile-devtools/snapshots/create   { workspaceId, label?, auto? }
 *   GET  /api/dsh-mobile-devtools/snapshots/list?workspaceId=
 *   GET  /api/dsh-mobile-devtools/snapshots/diff?workspaceId=&id=&path?
 *   POST /api/dsh-mobile-devtools/snapshots/restore  { workspaceId, id }
 *   POST /api/dsh-mobile-devtools/snapshots/config   { workspaceId, autoSnapshot?, retention? }
 *   POST /api/dsh-mobile-devtools/git/pull           { workspaceId, repo? }
 *   GET  /api/dsh-mobile-devtools/git/status?workspaceId=&repo?  （推送前预览，只读）
 *   POST /api/dsh-mobile-devtools/git/push           { workspaceId, repo? }
 *   数据库只读 /db/*、代码搜索 GET /search、服务器浏览器增强 /browser/*、
 *   Git 面板 /git/panel/status|diff|add|commit|log|actions（详见 docs/api-contract.md）
 *   Gitee /gitee/*（含 POST /gitee/clone 一键克隆）、GitHub POST /github/clone、
 *   SSH 密钥 GET /ssh/status、POST /ssh/generate|test
 */

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const snapshots = require('./lib/snapshots.js')
const { handleGitPull } = require('./lib/git-pull.js')
const { handleGitStatus, handleGitPush } = require('./lib/git-push.js')
const { listWorkspaces } = require('./lib/workspaces.js')
const db = require('./lib/db.js')
const { handleSearch } = require('./lib/search.js')
const browserCdp = require('./lib/browser-cdp.js')
const gitPanel = require('./lib/git-panel.js')
const project = require('./lib/project.js')
const deps = require('./lib/deps.js')
const memory = require('./lib/memory.js')
const build = require('./lib/build.js')
const gitee = require('./lib/gitee.js')
const sshKeys = require('./lib/ssh-keys.js')
const repoClone = require('./lib/repo-clone.js')
const { sendJson, handle } = require('./lib/util.js')

export const name = 'dsh-mobile-devtools'
export const inject = ['webServer']

const PREFIX = '/api/dsh-mobile-devtools'

const handleWorkspaces = handle(async (ctx, req, res) => {
  sendJson(res, 200, { ok: true, workspaces: listWorkspaces(ctx) })
})

/** path+method → handler。写操作只认 POST，读操作只认 GET。 */
const ROUTES = new Map([
  ['GET /workspaces', handleWorkspaces],
  ['POST /snapshots/create', snapshots.handleSnapshotCreate],
  ['GET /snapshots/list', snapshots.handleSnapshotList],
  ['GET /snapshots/diff', snapshots.handleSnapshotDiff],
  ['POST /snapshots/restore', snapshots.handleSnapshotRestore],
  ['POST /snapshots/config', snapshots.handleSnapshotConfig],
  ['POST /git/pull', handleGitPull],
  ['GET /git/status', handleGitStatus],
  ['POST /git/push', handleGitPush],
  ['GET /db/connections', db.handleDbConnectionsList],
  ['POST /db/connections', db.handleDbConnectionSave],
  ['POST /db/connections/delete', db.handleDbConnectionDelete],
  ['POST /db/tables', db.handleDbTables],
  ['POST /db/schema', db.handleDbSchema],
  ['POST /db/query', db.handleDbQuery],
  ['POST /db/export', db.handleDbExport],
  ['GET /search', handleSearch],
  ['POST /browser/eval', browserCdp.handleBrowserEval],
  ['GET /browser/console', browserCdp.handleBrowserConsole],
  ['GET /browser/network', browserCdp.handleBrowserNetwork],
  ['GET /browser/cookies', browserCdp.handleBrowserCookies],
  ['POST /browser/cookies/delete', browserCdp.handleBrowserCookieDelete],
  ['GET /git/panel/status', gitPanel.handleGitPanelStatus],
  ['GET /git/diff', gitPanel.handleGitDiff],
  ['POST /git/add', gitPanel.handleGitAdd],
  ['POST /git/commit', gitPanel.handleGitCommit],
  ['GET /git/log', gitPanel.handleGitLog],
  ['GET /git/actions', gitPanel.handleGitActions],
  ['POST /git/actions/dispatch', gitPanel.handleGitActionsDispatch],
  ['GET /project/info', project.handleProjectInfo],
  ['POST /project/update', project.handleProjectUpdate],
  ['GET /deps/list', deps.handleDepsList],
  ['POST /deps/run', deps.handleDepsRun],
  ['GET /memory/list', memory.handleMemoryList],
  ['POST /memory/save', memory.handleMemorySave],
  ['POST /memory/delete', memory.handleMemoryDelete],
  ['GET /skills/list', memory.handleSkillsList],
  ['POST /build/run', build.handleBuildRun],
  ['GET /build/status', build.handleBuildStatus],
  ['GET /subagents', build.handleSubagents],
  ['GET /gitee/status', gitee.handleGiteeStatus],
  ['GET /gitee/repos', gitee.handleGiteeRepos],
  ['GET /gitee/pulls', gitee.handleGiteePulls],
  ['GET /gitee/issues', gitee.handleGiteeIssues],
  ['GET /gitee/pipelines', gitee.handleGiteePipelines],
  ['POST /gitee/clone', repoClone.handleGiteeClone],
  ['POST /github/clone', repoClone.handleGithubClone],
  ['GET /ssh/status', sshKeys.handleSshStatus],
  ['POST /ssh/generate', sshKeys.handleSshGenerate],
  ['POST /ssh/test', sshKeys.handleSshTest],
])

export function apply(ctx) {
  try {
    console.log(`[dsh-mobile-devtools] 已装载，路由前缀 ${PREFIX}`)
    ctx.effect(() => ctx.webServer.register({
        kind: 'prefix',
        path: PREFIX,
        // 沿用 DSH 登录态：App 经 extension/data 用 launchToken 换的会话进来，
        // 未登录的直连一律 401（与 dsh-mobile-channels 同口径）。
        auth: () => 'required',
        // handler 只收 (req, res) 两个参数（作者手册 10.2 的真机坑）。
        handler: (req, res) => {
          const url = new URL(req.url || '/', 'http://x')
          const sub = url.pathname.slice(PREFIX.length) || '/'
          const method = String(req.method || 'GET').toUpperCase()
          const handler = ROUTES.get(`${method} ${sub}`)
          if (!handler) {
            const known = [...ROUTES.keys()].some((key) => key.endsWith(` ${sub}`))
            sendJson(res, known ? 405 : 404, {
              ok: false,
              error: { code: known ? 'METHOD_NOT_ALLOWED' : 'NOT_FOUND', message: known ? '方法不对' : '没有这条接口' },
            })
            return
          }
          // ctx 用 apply 的那份：workspaceRegistry 等宿主服务从它上面读。
          Promise.resolve(handler(ctx, req, res)).catch((error) => {
            try {
              ctx.logger?.error?.('dsh-mobile-devtools: 请求异常 %s %s: %s', method, sub, String(error?.message || error))
            } catch { /* 日志失败不影响响应 */ }
            if (!res.headersSent) {
              sendJson(res, 500, { ok: false, error: { code: 'internal', message: '操作失败' } })
            }
          })
        },
      }), 'dsh-mobile-devtools: api routes')
  } catch (error) {
    // apply 抛异常会拖垮整个 DSH 启动：只记日志，少一个插件不该让宿主起不来。
    try {
      ctx.logger?.error?.('dsh-mobile-devtools: 装载失败: %s', String(error?.message || error))
    } catch { /* 忽略 */ }
  }
}
