# dsh-mobile-devtools

Workspace **snapshots / rollback** and **git pull (fast-forward only)** for the DSH mobile app, as a standalone plugin that coexists with `dsh-mobile-plugin`: the mobile plugin's daily updates only replace its own package, never this one's routes or data.

Current version: **0.1.0**

## Features

- **Snapshot create / list / diff / restore / config**: implemented with a shadow git repository per workspace (`$DSH_HOME/storages/mobile-plugin/snapshots/<fingerprint>/repo.git`, shared with the mobile-plugin build so snapshots taken by either side are visible to both). Works whether or not the workspace is a git repo; the user's own `.git` is never touched. `.gitignore` is honoured, plus fixed exclusions for `node_modules/`, `.venv/`, etc. Restore takes an automatic pre-restore snapshot first; manual snapshots are never auto-deleted, auto snapshots are pruned to the retention count (default 20).
- **git pull**: fast-forward only. No branch/remote/flag parameters; dirty tree `409 DIRTY`, no upstream `409 NO_UPSTREAM`, diverged `409 DIVERGED`, credential problems `AUTH_FAILED`, network problems `REMOTE_UNAVAILABLE`. Conflicts and merges stay on the computer; nothing is auto-merged.
- **Phone extension page** "Snapshots & Pull": pick a workspace, snapshot, diff, restore, pull. Appears in the app's extension list after installing the plugin, with a right-rail entry.

## How the phone reaches it

The plugin registers an `/api/dsh-mobile-devtools/` prefix route on the host `webServer` and declares `dshMobileDataServices` in `package.json`. Two paths from the phone:

1. The **extension page** fetches `/api/dsh-mobile-devtools/…` directly; the app forwards it through the extension-data channel.
2. **Native app pages** call `POST /api/mobile/v1/extension/data` with `{ path: '/api/dsh-mobile-devtools/…', method, body }`.

Device authentication and permission checks happen on that channel in the mobile plugin: unpaired devices get 401, non-GET requests require the `files.write` permission. Note that read endpoints (list/diff/workspaces) only need the base view permission through this channel, one notch wider than the mobile-plugin build's `files.read` tier — that is the channel's own policy and cannot be tightened from here.

Response shapes match the mobile-plugin build's `/api/mobile/v1/snapshots/*` and `/api/mobile/v1/git/pull`; only the prefix differs. Full contract: [docs/api-contract.md](docs/api-contract.md), including the exact list of app-side changes.

## Auto snapshots

A standalone plugin cannot hook the mobile plugin's `session/send` path, and the host exposes no public "turn started" event to third-party plugins. Auto snapshots are therefore taken by the **app explicitly calling** `snapshots/create` with `auto: true` before sending a message: gated by the workspace `autoSnapshot` config (default on), skipped when content is unchanged (`snapshot: null, skipped: true`), and subject to retention as auto snapshots. Turns started from the desktop are not covered — the same limitation as the mobile-plugin build.

## Install

Install into the profile like any DSH plugin (plugin manager, local package or npm name), and make sure the package name is listed in `dsh.profile.bundles` in `~/.dsh/profiles/<profile>/package.json` — a package sitting in `node_modules` without that entry is never loaded. Then pull-to-refresh the phone extension page; "Snapshots & Pull" appears in the installable list.

Requires DSH `>=0.2.0` and a working `git` on the computer.

## Changelog

- **0.1.0** (2026-12-25): First release. Extracted snapshots + git pull from the dsh-mobile-plugin `feat/snapshot-git-pull` branch into a standalone plugin: `/api/dsh-mobile-devtools/` route prefix, workspace list read directly from the host `workspaceRegistry`, auto snapshots via explicit app-side `auto: true`, bundled phone extension page and API contract.
