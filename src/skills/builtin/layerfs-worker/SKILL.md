---
name: layerfs-worker
description: "Work and test in an assigned LayerFS 2.x branch with ordinary workspace tools and lazy official FS operations."
metadata:
  category: tools
---

# LayerFS 2.x worker

Use the assigned registered workspace selector with ordinary `read`, `write`,
`search`, `exec`, or `workspace_use`. Children inherit the selected workdir.
Read applicable AGENTS.md before editing. Workspace display paths are not host paths.
For workspace creation/integration use `v:skills/layerfs-manager`; missing runtime
or resource bindings go to the owner, not a host-filesystem fallback.

## Files and inspection

Files use LayerFS 2.x committed-state `@layerfs/node` APIs (`file.*`).
Binary/image reads are rejected cleanly (`{ binary: true, size }`).
Writes (64 KiB maximum) support full overwrite, exact-unique `match` edit, and
global `match` edit (`flag: "g"` / `replace_all: true`), committing automatically;
append (`flag: "a"`) is unsupported. `main` is readonly.

Read `v:tools/layerfs_fs_mkdir`, `layerfs_fs_rm`, `layerfs_fs_cp`, `layerfs_fs_mv`,
`layerfs_fs_apply`, `layerfs_fs_blame`, `layerfs_fs_history`, or
`layerfs_commit_diff` for lazy contracts, then invoke with the registered workspace
selector. `layerfs_fs_apply` publishes 1–100 ordered changes (`write`, `edit` with
`old_string`/`new_string`/`replace_all`, `mkdir`, `rm`, `cp`, `mv`, `chmod`)
atomically in one commit.

Search supports `file.glob` and regex `file.grep` with optional `include` glob
filter and keyset cursor pagination (`next_cursor`).
Read `v:layerfs/overview` for read-only branch/history/immutable-diff inspection.

## Exec and coordination

Exec supports `sh`/`bash`, args, and relative `cwd`. Each call mounts the branch
in a pooled named Sandbox (rolling over to `-2`, `-3`, ... on `Capacity` at 16
mounts per Store daemon) or via `{ host: true }` in `host` mode, runs once,
captures `on_progress` exec IDs for cgroup-backed `workspace.cancel(ws, { exec })`,
collects any `stdout_file`/`stderr_file` spill output before unmount, checkpoints
**even on nonzero exit**, and unmounts without `discard`. Sandboxes are reused
across calls.

Follow the exec wait-window/background contract; inspect owned output at `v:bg`.
Independent branches can overlap; same-branch operations are reserved in SQLite.
Unknown or cancelled operations retain journals and are not rollback evidence.
Do not replay uncertain mutations, clear reservations, or mutate coordinated
branches concurrently through external SDK clients.

Report workspace/branch, changed files, actual tests, checkpoint receipts, and any
retained UNKNOWN/background execution ID. LayerFS working state is not a backup.
