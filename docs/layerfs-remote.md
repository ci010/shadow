# Remote Windows LayerFS 2.x Service (`layerfs-service-v2`)

When Shadow Main runs on macOS/Linux and targets a paired Windows Child device for LayerFS 2.x execution, all LayerFS state, WSL2 workers, and executions stay on the Windows Child. Main never evaluates Windows/WSL paths locally.

## Protocol & Feature Gate

- **Operation:** `layerfs.service` (`LAYERFS_REMOTE_OPERATION`).
- **Feature flag:** `layerfs-service-v2` (`LAYERFS_REMOTE_FEATURE`). Legacy `layerfs-service-v1` peers are rejected fast on capability mismatch.
- **Workspace Identity:** Requires LayerFS 2.x `version: 4` bindings (`store`, `project`, `branch`, `machine`, `ownerProject`, `runtimeId`, `resourceId`) bound to the remote `projectScope`.

## Supported Actions

- **Installation & lifecycle (owner-authorized):** `doctor`, `setup_plan`, `setup`, `bootstrap_plan`, `bootstrap`, `bootstrap_status`, `bootstrap_cancel`, `bootstrap_reconcile`, `reconcile`, `contexts_revoke`.
- **Runtime & resource management:** `runtime_plan`, `runtime_start`, `runtime_recover`, `runtime_status`, `runtime_context`, `resource_register`, `resource_list`, `resource_inspect`, `workspace_create`, `workspace_fork`.
- **Branch & observation operations:** `ensure_ready`, `read`, `write`, `search`, `exec`, `status`, `mkdir`, `rm`, `cp`, `mv`, `apply`, `blame`, `file_history`, `commit_diff`, `project_export`, `branches`, `history`, `diff_commits`.

## Security & Durability Invariants

- Every remote call is signed with a short-lived host authority payload hash (`validateRemoteLayerFSCall`) and validated before target admission (`validateRemoteLayerFSInput`).
- Mutating calls record durable per-`requestId` receipts on the target (`dispatched → completed | unknown`); lost responses are inspected via `layerfs_reconcile` and never replayed.
- Remote bootstrap reserves a durable Main Project deletion guard (`v:project/remote-layerfs-jobs`) released only via verified terminal evidence (`layerfs_bootstrap_reconcile`).
- `runtime_context` launchers are scoped by a time-bounded lease invalidated on disconnect, re-pairing, or `contexts_revoke`.
