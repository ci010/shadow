---
name: layerfs-worker
description: "Work and test in an assigned LayerFS 2.x branch with ordinary workspace tools and official FS operations."
metadata:
  category: tools
---

# LayerFS 2.x worker

Use the assigned registered workspace selector with ordinary `read`, `write`,
`search`, `exec`, or `workspace_use`. Children inherit the selected workdir.
Read applicable AGENTS.md before editing. Workspace display paths are not host paths.
For workspace creation/integration use `v:skills/layerfs-manager`; missing runtime
or resource bindings go to the owner, not a host-filesystem fallback.

## Official LayerFS 2.x workflow: `file.*` for edits, Workspace for Bash

- **Cheap, targeted file work (`read`, `write`, `search`, `layerfs_fs_*`):** runs
  directly against the Store's committed state with no Sandbox mount. Every write
  or batch makes one atomic Commit on your Branch.
  - Binary/image reads are rejected cleanly (`{ binary: true, size }`).
  - `write` supports full overwrite, exact-unique `match` edit, and global `match`
    edit (`flag: "g"` / `replace_all: true`); append (`flag: "a"`) is unsupported.
  - Read `v:tools/layerfs_fs_mkdir`, `layerfs_fs_rm`, `layerfs_fs_cp`, `layerfs_fs_mv`,
    `layerfs_fs_apply`, `layerfs_fs_blame`, `layerfs_fs_history`, or
    `layerfs_commit_diff` for lazy contracts. Both relative (`src/app.ts`) and
    leading-`/` (`/src/app.ts`) paths are accepted; mutating calls accept optional
    `message` and `expected` (optimistic head commit) parameters.
  - `layerfs_fs_apply` publishes 1–100 ordered changes (`write`, `edit` with
    `old_string`/`new_string`/`replace_all`, `mkdir`, `rm`, `cp`, `mv`, `chmod`)
    atomically in one commit (up to 512 KiB).
  - `search` supports `file.glob` and regex `file.grep` with optional `include`
    glob filter and keyset cursor pagination (`next_cursor`).
  - `main` is readonly.
- **Bash commands (`exec`):** mounts the branch into a Workspace (host mode via
  `{ host: true }` or a pooled named Sandbox rolling over to `-2`, `-3`, ... on
  `Capacity` at 16 mounts per Store daemon), runs once, captures `on_progress`
  exec IDs for cgroup-backed `workspace.cancel(ws, { exec })`, collects any
  `stdout_file`/`stderr_file` spill output before unmount, commits **even on
  nonzero exit** with `exec (exit <code>): <command>`, and unmounts without
  `discard`. Use relative paths inside commands.
- **Generated state (`/.lww`):** when merging branches that touch generated files
  (`node_modules`, lockfiles, build output), consider `/.lww` (e.g. `%include .gitignore`)
  per LayerFS 2.x merge rules; never list source files.

## Coordination and reporting

Read `v:layerfs/overview` for read-only branch/history/immutable-diff inspection.
Follow the exec wait-window/background contract; inspect owned output at `v:bg`.
Independent branches can overlap; same-branch operations are reserved in SQLite.
Unknown or cancelled operations retain journals and are not rollback evidence.
Do not replay uncertain mutations, clear reservations, or mutate coordinated
branches concurrently through external SDK clients.

Report workspace/branch, changed files, actual tests, checkpoint receipts, and any
retained UNKNOWN/background execution ID. LayerFS working state is not a backup.
