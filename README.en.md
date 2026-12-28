# dsh-mobile-devtools

Workspace **snapshots / rollback** and **git pull (fast-forward only) / push (never force)** for the DSH mobile app, as a standalone plugin that coexists with `dsh-mobile-plugin`: the mobile plugin's daily updates only replace its own package, never this one's routes or data.

Current version: **0.3.3**

## Features

- **Snapshot create / list / diff / restore / config**: implemented with a shadow git repository per workspace (`$DSH_HOME/storages/mobile-plugin/snapshots/<fingerprint>/repo.git`, shared with the mobile-plugin build so snapshots taken by either side are visible to both). Works whether or not the workspace is a git repo; the user's own `.git` is never touched. `.gitignore` is honoured, plus fixed exclusions for `node_modules/`, `.venv/`, and toolchain/package caches (`.local/`, `.npm/`, `.nvm/`, etc.), so a home-directory workspace still checkpoints within the relay time limit Restore takes an automatic pre-restore snapshot first; manual snapshots are never auto-deleted, auto snapshots are pruned to the retention count (default 20).
- **git pull**: fast-forward only. No branch/remote/flag parameters; dirty tree `409 DIRTY`, no upstream `409 NO_UPSTREAM`, diverged `409 DIVERGED`, credential problems `AUTH_FAILED`, network problems `REMOTE_UNAVAILABLE`. Conflicts and merges stay on the computer; nothing is auto-merged.
- **git push + status preview**: `GET git/status` is a read-only preview of branch / upstream / ahead-behind / uncommitted count (based on local remote-tracking refs, may be stale); `POST git/push` pushes only the current branch to its existing upstream — never `--force`, no branch/remote/flag parameters, and the endpoint never accepts passwords or tokens (credentials come from the computer's existing git config). It fetches first to refresh the verdict: remote ahead returns `409 NON_FAST_FORWARD` (no automatic merge), remote hook / protected branch `409 PUSH_REJECTED`, no upstream `NO_UPSTREAM`, credentials `AUTH_FAILED`, network `REMOTE_UNAVAILABLE`. A dirty tree does not block pushing (only committed work is pushed; the preview warns about uncommitted changes); nothing to push returns ok with `pushedCommits: 0`.
- **Phone extension page** "Snapshots & Pull": pick a workspace, snapshot, diff, restore, pull, push (the Git section is bilingual zh/en, with a pre-push preview and a confirmation showing branch / ahead count / upstream). Appears in the app's extension list after installing the plugin, with a right-rail entry.

- **Read-only database / code search / server-browser devtools / Git panel** (0.3.0): SQLite/MySQL/PostgreSQL read-only queries (writes blocked in three layers, CSV export, passwords via credential store, never in the app); ripgrep full-text search; CDP JS eval/console/network/cookies (masked); Git status/diff/add/commit/log and GitHub Actions view/dispatch.
- **Project / dependencies / memory / build** (0.3.0): project detection and info editing (auto-snapshot first), dependency lists and verify/update for four ecosystems, project memory and skills, remote build log polling with artifact structure checks, subagent task probing.
- **Gitee connector** (0.3.0): repos/PRs/issues via Companion local MCP, token never leaves the vault; Gitee Go pipelines have no public OpenAPI, link-out only.
- **One-tap clone + SSH keys** (0.3.3): clone Gitee/GitHub repos into `~/code/<repo>` (SSH key first, HTTPS for public repos, private repos return the public key to add); SSH key generate/status/test (one key per platform, private key never leaves the host).

## How the phone reaches it

The plugin registers an `/api/dsh-mobile-devtools/` prefix route on the host `webServer` and declares `dshMobileDataServices` in `package.json`. Two paths from the phone:

1. The **extension page** fetches `/api/dsh-mobile-devtools/…` directly; the app forwards it through the extension-data channel.
2. **Native app pages** call `POST /api/mobile/v1/extension/data` with `{ path: '/api/dsh-mobile-devtools/…', method, body }`.

Device authentication and permission checks happen on that channel in the mobile plugin: unpaired devices get 401, non-GET requests require the `files.write` permission. Note that read endpoints (list/diff/workspaces) only need the base view permission through this channel, one notch wider than the mobile-plugin build's `files.read` tier — that is the channel's own policy and cannot be tightened from here.

Response shapes match the mobile-plugin build's `/api/mobile/v1/snapshots/*`, `/api/mobile/v1/git/pull` and `/api/mobile/v1/git/push`; only the prefix differs (the non-fast-forward code is `NON_FAST_FORWARD` here vs `REJECTED` in the mobile-plugin build; the app understands both). Full contract: [docs/api-contract.md](docs/api-contract.md), including the exact list of app-side changes.

## Auto snapshots

A standalone plugin cannot hook the mobile plugin's `session/send` path, and the host exposes no public "turn started" event to third-party plugins. Auto snapshots are therefore taken by the **app explicitly calling** `snapshots/create` with `auto: true` before sending a message: gated by the workspace `autoSnapshot` config (default on), skipped when content is unchanged (`snapshot: null, skipped: true`), and subject to retention as auto snapshots. Turns started from the desktop are not covered — the same limitation as the mobile-plugin build.

## Install

Requires DSH `>=0.2.0` and a working `git` on the computer; phone access also needs `dsh-mobile-plugin` in the same profile (device auth and the extension-data channel live there).

This plugin is not on npm or a public release yet; install from a local tgz:

1. Put `dsh-mobile-devtools-0.3.3.tgz` in the persistent `~/.dsh/packages/` directory on the computer (not `/tmp` or another temp folder — profile reinstalls/upgrades reinstall from this copy).
2. Add it to the profile DSH actually runs (`web` below; substitute your profile name — installing into a profile that isn't running makes it invisible to the phone):

   ```bash
   dsh plugin --profile web add ~/.dsh/packages/dsh-mobile-devtools-0.3.3.tgz
   ```

   Or let the Android repo's one-click script do it with `--with-devtools` (Windows: `-WithDevtools`); it picks the newest tgz in `~/.dsh/packages/` and verifies the registration.
3. Make sure the package name is listed in `dsh.profile.bundles` in `~/.dsh/profiles/web/package.json` — a package sitting in `node_modules` without that entry is never loaded:

   ```bash
   node -e 'console.log(require(process.env.HOME+"/.dsh/profiles/web/package.json").dsh.profile.bundles)'
   ```
4. Restart DSH with the profile (`dsh web`, not headless `node host.js`).

### Verify it loaded

- The DSH startup log shows `[dsh-mobile-devtools] 已装载，路由前缀 /api/dsh-mobile-devtools`.
- An unauthenticated direct request to the route returns 401 (DSH session auth, meaning the route is registered; 404 means it never loaded — check the bundles entry and that you installed into the running profile):

  ```bash
  curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080/api/dsh-mobile-devtools/workspaces
  ```
- Pull-to-refresh the phone app's extension page; "Snapshots & Pull" appears in the installable list. Install it, take a manual snapshot of a workspace and open its diff — if that works, the whole path is healthy. Without this plugin the app-side channel returns `service-unknown`, which the app shows as "not installed" rather than retrying as a network error.

## Changelog

- **Unreleased fix** (2026-12-26): `GET /build/status` without a jobId now returns the workspace's latest build, or `status:"idle"` when none — fixes the app's "jobId required" 400 on entering the Build page; contract updated.
- **0.3.3** (2026-12-27): one-tap clone for Gitee/GitHub into the workspace (SSH key first, HTTPS for public repos, private repos return the public key to add); SSH key setup APIs (generate/status/test, one key per platform); GitHub Actions now go through the Companion local MCP channel (token lives in the encrypted vault — same fix as Gitee).
- **0.3.2** (2026-12-27): build status without jobId returns latest/idle instead of 400; build kind contract aligned with Android.
- **0.3.0** (2026-12-25): Phase 1 part 2 + phase 2 + Gitee — read-only database, code search, server-browser devtools, Git panel, project info, dependencies, project memory/skills, remote build, subagent probing, Gitee connector APIs; tests 44/44.
- **0.2.0** (2026-12-25): Added git push (never force, fetch pre-check before pushing) and the `GET git/status` preview; extension page Git section gains a push button with preview and confirmation (bilingual zh/en); new error codes `NON_FAST_FORWARD` / `PUSH_REJECTED`; fixed the `npm test` script (glob instead of a bare directory).

- **0.1.0** (2026-12-25): First release. Extracted snapshots + git pull from the dsh-mobile-plugin `feat/snapshot-git-pull` branch into a standalone plugin: `/api/dsh-mobile-devtools/` route prefix, workspace list read directly from the host `workspaceRegistry`, auto snapshots via explicit app-side `auto: true`, bundled phone extension page and API contract.
