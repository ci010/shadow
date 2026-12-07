# LayerFS 2.x in Shadow

Shadow integrates directly with **LayerFS 2.x** (`@layerfs/node`, `LAYERFS_ROOT` layout 4, SQLite schema v3) as a full replacement of the legacy v1.1.x integration. Legacy v1.1.x installations (`layerfs-managed.json`), v1 catalogs (`layerfs-catalog/`), and v2/v3 workspace bindings are unsupported, rejected with actionable guidance (`layerfs_v1_unsupported`), and left untouched on disk.

## Architecture

```text
Shadow Tools / VFS / FolderRegistry / RemoteLayerFSGateway
  (read, write, search, exec, workspace_fork, layerfs_*, v:layerfs/*)
        │
        ▼
LayerFSResources (Project orchestration, lazy activation, layerfs-v2-catalog, SQLite coordination)
        │
        ▼
LayerFSClient (Typed client over 9 LayerFS 2.x families: home, machine, store, project, branch, commit, file, sandbox, workspace)
  ├── LocalNodeTransport  (macOS / Linux: persistent worker via process.execPath + ELECTRON_RUN_AS_NODE=1)
  └── WslNodeTransport    (Windows local & Remote Child: persistent Linux worker inside WSL2 over wsl.exe NDJSON-RPC)
        │
        ▼
LayerFS 2.x (@layerfs/node + layerfs.node, LAYERFS_ROOT layout 4, SQLite schema v3)
```

### Key Properties
- **Pinned upstream baseline:** `https://github.com/Ephemeral-AI-Lab/layerfs` commit `03bf420c395a68d52d17d14d13ba7a3a001c8365` (`layerfs 2.0.0`, Rust `1.85.1`), defined in `src/execution/layerfs/bootstrap-pins.ts`.
- **Platform defaults:**
  - **Windows (local & Remote Windows Child):** WSL2 `linux-host` (`namespaces` + FUSE) backed by a sealed Linux bundle (`tools/linux_bundle.py`) and a Linux `node` binary extracted from the pinned runtime image. Requires WSL2 kernel ≥ 5.14, glibc ≥ 2.39 (Ubuntu 24.04+), cgroup v2 (`cgroup.kill`), `/dev/fuse`, ext4/xfs/btrfs local filesystem, `0755` (`o+x`) traversable `LAYERFS_ROOT`, and `iptables DOCKER-USER` rules admitting `lfs+` on Docker hosts.
  - **macOS:** Native `macos-host` (loopback NFS, zero Docker/VM required) via `tools/worktree.py --platform macos`.
  - **Linux:** Native `linux-host` (or optional `docker` machine).
- **Crash-safety & error mapping (`src/execution/layerfs/errors.ts`):**
  - `NotFound` → `LayerFSFileNotFoundError` (file reads) or `LayerFSNoEffectError`.
  - Definite refusal codes (`InvalidInput`, `Unsupported`, `Exists`, `Conflict`, `Dirty`, `InUse`, `Busy`, `Capacity`, `Unavailable`, `Unresolved`) → `LayerFSNoEffectError` (`ToolNoEffectError`), preserving `code`, `fix`, and structured fields.
  - `Unknown`, any error with `attempted: true`, mutating `Failed`, or mid-call worker crash during a mutation → `LayerFSOutcomeUnknownError` (`ToolOutcomeUnknownError`), retaining SQLite/JSONL reservations and prohibiting blind replay.
- **Workspace Identity v4 (`src/execution/layerfs/workspace-identity.ts`):**
  - `{ version: 4, store, project, branch, machine, ownerProject, runtimeId, resourceId }`, encoded as `layerfs:<base64url>` (~267 chars, well under the 1024-char UI cap).
  - Legacy v2/v3 bindings throw `LayerFSV1UnsupportedError` (`layerfs_v1_unsupported`).
- **Isolated v2 state & catalog:**
  - Installation config: `<config>/layerfs-managed-v2.json`.
  - Resource catalog: `<home>/layerfs-v2-catalog/resources.sqlite` (supports `store`, `machine`, `sandboxMode: 'sandbox' | 'host'`, optional `image` in `host` mode, and `baselineRef` verified via `commit.get`).
  - Runtime roots: `<home>/layerfs-v2/runtimes/<runtimeId>/root` (macOS/Linux) or `/var/lib/shadow-layerfs-v2/<hash>` (Windows WSL2).

## Tools & Virtual Resources

- **Ordinary tools (`src/tools/layerfs-route.ts`):**
  - `read`: text files + directory listings; explicit binary rejection (`{ binary: true, size }`).
  - `write`: full overwrite, unique `match` edit, and global `match` edit (`flag: "g"` → `replace_all: true`); `flag: "a"` refused.
  - `search`: `file.glob` and regex `file.grep` with `include` glob filter and keyset cursor pagination.
  - `exec` (`src/execution/layerfs/exec-engine.ts`): named Sandbox pooling per `(runtimeId, machine, image)` with `-2`/`-3` spillover on `Capacity` (16 mounts per Store daemon), `{ host: true }` routing in `host` mode, real-time `on_progress` exec ID capture + cgroup-backed `workspace.cancel(ws, { exec })`, pre-unmount `sandbox.files` spill reads, unconditional `workspace.commit` checkpoints recording `exec (exit <code>): <command>`, and guaranteed `workspace.unmount`.
- **Setup & onboarding (`src/tools/layerfs-resource.ts`):** `layerfs_project_init` (one-step native onboarding: ensures Store exists, runs `project.init`, registers immutable baseline; defaults to `store="default"`, `sandboxMode="host"`), `layerfs_runtime_plan`, `layerfs_runtime_start`, `layerfs_runtime_recover`, `layerfs_runtime_status`, `layerfs_runtime_context` (advanced `@layerfs/node` escape hatch), `layerfs_resource_register`, `layerfs_resource_list`, `layerfs_resource_inspect`.
- **Extended FS, VCS & integration tools (`src/tools/layerfs-fs.ts`):** `layerfs_fs_mkdir`, `layerfs_fs_rm` (`recursive`), `layerfs_fs_cp`, `layerfs_fs_mv`, `layerfs_fs_apply` (`old_string`/`new_string`/`replace_all` + `chmod`, up to 512 KiB), `layerfs_fs_blame`, `layerfs_fs_history`, `layerfs_commit_diff` (`commit.diff` with optional `from`, `path`, `withPatch`), `layerfs_branch_merge`, owner-only `layerfs_branch_publish`, and owner-only `layerfs_project_export` (`project.export`). All `layerfs_fs_*` tools accept relative or leading-`/` paths and support optional `message` and `expected` commit IDs.
- **Read-only observation (`v:layerfs/`):** `v:layerfs/overview`, `v:layerfs/workspaces[/<offset>]`, `v:layerfs/<id>/branches[/<cursor>]`, `v:layerfs/<id>/history[/<cursor>]`, and `v:layerfs/<id>/diff/<from>/<to>[/<cursor>]`. Strictly read-only and non-activating.

## Verification Status

- **Live WSL2 E2E (Ubuntu 24.04, kernel 6.18.58, glibc 2.39, `linux-host`):** Verified end-to-end through Shadow's `WslNodeTransport`, `ManagedLayerFS`, `LayerFSResources`, `ReadTool`, `WriteTool`, `SearchTool`, `ExecTool`, `v:layerfs/`, `branch.publish`, and restart + lazy reactivation.
- **Unit & integration tests:** `src/execution/layerfs/*_test.ts`, `src/tools/layerfs-*_test.ts`, `src/tools/workspace-fork_test.ts`, `src/vfs/layerfs_test.ts`, `src/folders/layerfs-workspace_test.ts`, `src/skills/layerfs-discovery_test.ts`, and `app/src/folders-client_test.ts`.
- **Not yet verified live:** macOS `macos-host` native build/E2E (tested via unit mocks only; requires a macOS host for live qualification).
