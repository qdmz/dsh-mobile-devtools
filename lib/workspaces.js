'use strict';

/**
 * 工作区清单：直读宿主 `workspaceRegistry` 服务。
 *
 * 独立插件拿不到 dsh-mobile-plugin 自备的 `ctx.apiProxy` 兼容桥（那是它在自己
 * fiber 上 provide 的），但宿主的 workspaceRegistry 是普通 cordis 服务，
 * `ctx.get('workspaceRegistry')` 任何插件都能读 —— 这正是移动插件自己
 * workspace.list 的首选来源（见其 host-bridge/shims.js）。
 *
 * 目录口径分两代：0.3 工作区行有 `path`；0.4 目录搬进环境，
 * 靠 `registry.environments.get(defaultEnvironmentId).resources` 读。
 */

const { fail, text } = require('./util.js');

/** 从 EnvironmentView / Environment 取出有序目录路径。 */
function directoriesFromEnvironment(env) {
  if (!env || !Array.isArray(env.resources)) return null;
  const paths = env.resources
    .filter((resource) => resource && resource.kind === 'dir' && typeof resource.path === 'string' && resource.path.trim())
    .map((resource) => resource.path);
  return paths.length ? paths : null;
}

/** 从宿主内部 registry 读一个工作区对应环境的目录；老宿主没有 defaultEnvironmentId 时返回 null。 */
function registryWorkspaceDirectories(registry, workspace) {
  const id = workspace && workspace.defaultEnvironmentId;
  if (!id || !registry || !registry.environments || typeof registry.environments.get !== 'function') return null;
  return directoriesFromEnvironment(registry.environments.get(id));
}

function registryOf(ctx) {
  try {
    return (ctx && typeof ctx.get === 'function' && ctx.get('workspaceRegistry')) || null;
  } catch {
    return null;
  }
}

/**
 * 全部已注册工作区：[{ workspaceId, title, path, directories }]。
 * registry 不在（宿主还没就绪 / 版本太老）时抛 WORKSPACE_UNAVAILABLE，
 * 不谎报空列表。
 */
function listWorkspaces(ctx) {
  const registry = registryOf(ctx);
  if (!registry || typeof registry.list !== 'function') {
    throw fail('WORKSPACE_UNAVAILABLE', '取不到工作区清单，稍后再试');
  }
  return registry.list().map((workspace) => {
    const dirs = registryWorkspaceDirectories(registry, workspace);
    const directories = dirs && dirs.length ? dirs : [text(workspace.path)].filter(Boolean);
    return {
      workspaceId: workspace.id,
      title: text(workspace.title),
      path: directories[0] || '',
      directories,
    };
  }).filter((item) => item.workspaceId);
}

/** 按 workspaceId 找一个已注册工作区；不在清单里一律 FORBIDDEN。 */
function findWorkspace(ctx, workspaceId) {
  const id = text(workspaceId);
  if (!id) throw fail('BAD_REQUEST', '需要 workspaceId');
  const item = listWorkspaces(ctx).find((entry) => entry.workspaceId === id);
  if (!item) throw fail('FORBIDDEN', '这个工作区不在这台机器上');
  return item;
}

module.exports = {
  directoriesFromEnvironment,
  registryWorkspaceDirectories,
  listWorkspaces,
  findWorkspace,
};
