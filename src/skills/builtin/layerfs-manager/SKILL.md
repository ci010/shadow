---
name: layerfs-manager
description: "Create and assign LayerFS 2.x workspaces from registered immutable resources; inspect, merge, publish, and export via typed tools."
metadata:
  category: tools
---

# LayerFS 2.x manager

Read `layerfs_resource_list` / `layerfs_resource_inspect` contracts. An existing
registration is identity-checked (`commit.get`), not a claim that dependencies or
tests passed. Missing resources: the authorized owner follows `v:skills/layerfs-setup`.

## Create and assign

Read `v:tools/workspace_fork`, then invoke:
`invoke_tool {name:"workspace_fork",args:{backend:"layerfs",source:"EXACT_RESOURCE_ID",idempotencyKey:"task-stable-key"}}`.
`source` is either the registration's immutable resource UUID or an existing
registered LayerFS workspace selector. Optional `newBranch` names the new branch.
Forking mints an immutable v4 binding (`{ version: 4, store, project, branch, machine, ownerProject, runtimeId, resourceId }`)
and registers a normal workspace ID. Unknown creation cannot be replayed with
another key.

Legacy v2/v3 workspace bindings are rejected with `layerfs_v1_unsupported` and
left untouched on disk; re-register resources under LayerFS 2.x and fork new
workspaces.

## Inspect, merge, publish, and export

- **Observe (read-only):** read `v:layerfs/overview` for registered workspaces,
  live branches, commit history, and immutable commit diffs using keyset cursors
  (`next_cursor`). Or invoke `layerfs_commit_diff` (supports branch names, `path`
  filter, and `withPatch: true`) and `layerfs_fs_history`.
- **Merge branches:** invoke `layerfs_branch_merge` on a registered workspace with
  `{ workspace, from: "<other-branch>", into?: "integration-1", message?, expected? }`.
  Returns a validated `detail: true` receipt (`merged` | `fast_forward` | `unchanged`).
  Never merges directly into `main`; pass `into` when the selected workspace is `main`.
- **Publish to `main` (owner-authorized):** invoke `layerfs_branch_publish` on the
  selected non-main workspace with `{ workspace, at?, expected? }`. Returns a
  validated `detail: true` receipt (`published` | `unchanged`). Do not replay
  uncertain publication receipts.
- **Export to host (owner-authorized):** invoke `layerfs_project_export` with
  `{ workspace, destination, at? }` when explicitly exporting a committed tree to
  a host directory.

Publish updates LayerFS `main` only, never host source files.
Registration baselines remain fixed after publication. Report tests actually run.
For advanced multi-call `@layerfs/node` automation beyond these tools, a direct
authorized session may still obtain a launcher via `layerfs_runtime_context`.
