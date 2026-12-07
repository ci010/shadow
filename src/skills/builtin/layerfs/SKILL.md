---
name: layerfs
description: "LayerFS 2.x integration: ordinary workspace tools, native project onboarding, branch merge/publish, and @layerfs/node workflows."
metadata:
  category: tools
---

# LayerFS 2.x: choose the scenario

- Assigned workspace: read `v:skills/layerfs-worker`.
- Create/assign workspaces and integrate results: read `v:skills/layerfs-manager`.
- Installation, runtime lifecycle, and project onboarding:
  read `v:skills/layerfs-setup`, then [setup.md](setup.md).

These are workflow scenarios, not role-based tool visibility or permission gates.
Skill reads do not activate the builtin LayerFS factory. No preliminary source
initialization is required. Read exact flattened contracts at `v:tools/<name>`.
For example read `v:tools/layerfs_resource_list`, then
`invoke_tool {name:"layerfs_resource_list",args:{}}`.

A registered LayerFS 2.x resource binds a name, runtime, Store, LayerFS project
(`<store>/<layerfsProject>`), machine (`linux-host`, `macos-host`, `docker`, etc.),
`sandboxMode` (`host` or `sandbox`), immutable baseline commit ID (`baselineRef`),
optional sha256 image ID (required for `sandbox` mode), and repository/commit
provenance. Legacy v1.1 installations and v2/v3 workspace bindings are unsupported
and left untouched on disk.

Read `v:layerfs/overview` for bounded read-only branches/history/immutable diffs
using keyset cursors. Lazy contracts expose:
- **Setup & onboarding:** `layerfs_doctor`, `layerfs_bootstrap_plan`, `layerfs_bootstrap`,
  `layerfs_runtime_plan`, `layerfs_runtime_start`, `layerfs_project_init` (imports and
  registers in one step), `layerfs_resource_list`, `layerfs_resource_inspect`,
  `layerfs_resource_register`, and `layerfs_runtime_context` (advanced `@layerfs/node` escape hatch).
- **Files, history & diffs:** `layerfs_fs_mkdir`, `layerfs_fs_rm`, `layerfs_fs_cp`,
  `layerfs_fs_mv`, `layerfs_fs_apply` (atomic multi-file batch up to 512 KiB),
  `layerfs_fs_blame`, `layerfs_fs_history`, `layerfs_commit_diff`.
- **Integration & export:** `layerfs_branch_merge`, owner-authorized
  `layerfs_branch_publish`, and owner-authorized `layerfs_project_export`.

Workers use ordinary `read`, `write`, `search`, `exec` with registered workspace IDs,
never host paths as LayerFS cwd. All `layerfs_fs_*` tools accept either relative or
leading-`/` paths and support optional `message` and `expected` commit IDs.

No replay of unknown effects, manual lock clearing, or deletion of old resources.
Current boundaries and verification: `docs/layerfs.md`.

Selecting a registered LayerFS workspace and active ordinary/`layerfs_fs_*`/`layerfs_branch_*`
operations lazily reactivate its previously-ready runtime. Selection failure
retains the prior context; session history, listings, status, and read-only
`v:layerfs/` observation never activate.
