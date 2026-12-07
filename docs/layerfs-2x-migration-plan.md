# Shadow LayerFS 2.x Full-Replacement Migration Plan

> **Status:** Design & migration plan (pre-implementation)  
> **Direction:** Direct full replacement of Shadow's LayerFS v1.1.x integration with LayerFS 2.x (no 1.x runtime coexistence, no 1.x home/Store migration)  
> **Upstream repository:** `https://github.com/Ephemeral-AI-Lab/layerfs`  
> **Baseline audited:** Shadow pinned `73d974dea8a8d0b056a16dc6b2380d89438ce484` (v1.1.x) vs upstream `v2.0.0-rc.2` (`ae1fa30241e98bcff202131723e5717a315cc158`) and `main` HEAD (`03bf420c395a68d52d17d14d13ba7a3a001c8365`, 92 calls)

---

## 1. Goals & Non-Goals

### 1.1 Primary Goals

1. **Full replacement of v1.1.x LayerFS runtime & SDK layer**
   - Remove all `@layerfs/runtime`, `@layerfs/agent`, and `@layerfs/backend` dependencies and assumptions.
   - Remove v1.1.x operational workarounds: external `ManagedLayerFS` HTTP bridge, `endpoint.json` host-PID probing, 8 injected `LAYERFS_*` environment variables, hardcoded `/var/lib/docker/volumes/<vol>/_data/global/store.sqlite` paths, strict `DockerRootDir === '/var/lib/docker'` checks, `api/node_modules/@layerfs/src` mirroring, exact `node v22.23.2` binary extraction from Docker images, macOS OrbStack bridge patches, and `setsid` POSIX cancel wrappers.
2. **Adopt LayerFS 2.x unified call surface (`@layerfs/node`, 10 families / 92 calls)**
   - Move to `LAYERFS_ROOT` (layout 4), `<store>/<project>` addressing, `detail: true` long-form receipts, keyset cursor pagination, and `LayerFSError` (13 standardized codes + `fix` + flat structured fields).
   - Unlock 2.x capabilities directly in Shadow's tools:
     - Regex `file.grep` with `include`, `exclude`, and context lines.
     - `file.edit` with `replace_all: true` (enabling `write(..., { flag: 'g' })`).
     - `file.read` explicit binary detection (`{ binary: true, size }`).
     - `file.history` and `project.export`.
     - Native `workspace.exec` `cwd`/`env` + cgroup-backed `workspace.cancel(ws, { exec })`.
3. **Unified cross-platform execution architecture**
   - **macOS (local):** Native `@layerfs/node` supporting `macos-host` (loopback NFS, zero Docker/VM required) by default, with `docker` / `apple-container` / `lima` as optional machines.
   - **Linux (local):** Native `@layerfs/node` supporting `linux-host` (`namespaces` + FUSE or non-root `--host`) and `docker` machine.
   - **Windows (local & Remote Windows Child):** Drive a persistent LayerFS 2.x Linux Node helper inside WSL2 (`host = linux`) over `wsl.exe` NDJSON-RPC, because upstream 2.x does not natively compile or implement Sandbox/WSL2-Docker on Windows.
4. **Preserve Shadow's host safety & authority invariants**
   - Retain `ToolNoEffectError` vs `ToolOutcomeUnknownError` crash-safety distinction and no-blind-replay discipline.
   - Retain SQLite/JSONL operation coordination locks (`coordination.ts`), direct owner Web authority for install/runtime/resource management, authenticated remote Child service verification, and strictly non-activating read-only `v:layerfs/` / status / list views.

### 1.2 Non-Goals

- **No 1.x coexistence or automatic migration:** Upstream 2.x strictly refuses v1.1.0 homes and SQLite schema v1 Stores (`SchemaVersion1` / `Unsupported`) with no converter. Shadow will isolate v2 state/catalog directories and reject historical v2/v3 `layerfs:...` workspace bindings with an actionable rebuild message, without deleting or modifying legacy user directories.
- **No binary/image byte read over LayerFS:** LayerFS 2.x `file.read` reports `{ binary: true, size }` without returning bytes. Shadow continues rejecting binary/image reads on LayerFS with a clearer error.
- **No live streaming stdout/stderr during `workspace.exec`:** Upstream 2.x currently buffers exec output until command exit (last 1 MiB inline + spill file readable via `sandbox.files`). Shadow must design around buffered post-exit delivery and `on_progress` exec-ID cancellation.
- **No UI file explorer / Git / Quick Actions parity in this migration:** Existing UI/HTTP route boundaries (`501` / `409` on LayerFS folders, `app/src/folders-client.ts` badge/parsing, zero `desktop/` coupling) remain unchanged.

---

## 2. Upstream LayerFS 2.x Realities & Constraints

These verified upstream facts govern every design decision in this plan:

| Area | Verified 2.x Fact | Design Consequence for Shadow |
| --- | --- | --- |
| **Release status** | `v2.0.0-rc.2` is source-only (0 assets); CI disabled since 2026-12-02; `main` is 130 commits ahead (92 calls, regex grep, cursor paging, Python removed). No cross-platform prebuilt npm packages exist. | Pin an exact tested `main` commit SHA and build from source via `tools/worktree.py` (+ `tools/linux_bundle.py` when container/namespaces sandboxes are used). |
| **Windows support** | `control/SUPPORT.json` and `limitations.md`: Windows has no Sandbox backend, `docker` via WSL2 is *"not designed yet"*, Rust crates do not compile natively on Windows (`std::os::unix`). | Windows Main & Windows Remote Child must run Linux 2.x artifacts **inside WSL2** (where `host = linux`) via a persistent `wsl.exe` NDJSON-RPC helper. |
| **Linux / Docker `NOT_RUN`** | Upstream release notes mark `linux-host` namespaces and D-8 `docker` machine as `NOT_RUN` live. | **Stage 0 real WSL2 verification is mandatory** before locking the default Windows machine (`linux-host` vs `docker`) and pinning the commit SHA. |
| **Runtime & Store** | Single `LAYERFS_ROOT` (`layout: 4`), SQLite schema v3 (`WAL` + `synchronous=NORMAL`) or PostgreSQL; `machine start/stop` is explicit (no auto-start of stopped guest machines); `--host` daemon idle-exits after 60s. | Isolate v2 `LAYERFS_ROOT` per `(projectId, runtimeId)`; handle explicit `machine.start` in `runtimeStart` / `runtimeRecover` / controlled lazy activation; never assume power-loss durability beyond upstream's WAL `NORMAL` guarantee. |
| **Sandbox & Capacity** | Named project-agnostic Sandboxes; 1 `layerfs-daemon` per Store inside a Sandbox; default capacity `K = 16` mounted workspaces per Store daemon (`Capacity` when exceeded); no automatic idle close on named Sandboxes. | Pool named Sandboxes per `(runtimeId, machine, image)` and spill to `-2`, `-3`, ... on `Capacity`. On `macos-host` / non-root Linux `--host`, mount directly via `{ host: true }`. |
| **Exec & Output** | `workspace.exec` emits `on_progress({ phase: 'start', exec: 'exec-...' })`, runs `bash -c` with no timeout, returns up to 1 MiB inline + `stdout_file`/`stderr_file` (deleted on `workspace.unmount`). | Capture `exec` ID immediately for `workspace.cancel(ws, { exec })`; read any spill file via `sandbox.files` **before** `workspace.unmount`. |
| **Linux Host Checks** | `linux-host` namespaces requires root, kernel ≥ 5.14, cgroup v2 (`cgroup.kill`), `clone3`, `/dev/fuse`, local ext4/xfs/btrfs (not 9p `/mnt/c`), glibc ≥ 2.39, `net.ipv4.ip_forward=1`, compatible nftables `FORWARD` policy, reachable IPv4 DNS. Non-root `--host` requires `fusermount3` and refuses root. | Bootstrap preflight checks must explicitly validate the prerequisites for the selected machine instead of checking v1.1 DockerRootDir/glibc 2.36. |

---

## 3. Target Architecture

```text
Shadow Tools / VFS / FolderRegistry / RemoteLayerFSGateway
  (read, write, search, exec, workspace_fork, layerfs_*, v:layerfs/*)
        │
        ▼
LayerFSResources (Project orchestration, lazy activation, ResourceCatalog, Coordination)
        │
        ▼
LayerFSClient (Typed TypeScript interface over ~30 LayerFS 2.x calls)
  ├── LocalNodeTransport  (macOS / Linux: persistent child process running worker-script
  │                        via process.execPath + ELECTRON_RUN_AS_NODE=1 loading @layerfs/node)
  └── WslNodeTransport    (Windows local & Remote Child: persistent child process running
                           wsl.exe ... node worker-script inside WSL2 loading Linux @layerfs/node)
        │
        ▼
LayerFS 2.x (@layerfs/node + layerfs.node, LAYERFS_ROOT layout 4, SQLite schema v3)
```

### Why a Single Persistent Worker Process per Runtime (instead of in-process N-API import)
1. **Crash isolation:** `layerfs.node` is a native Rust N-API addon spawning OS threads and FUSE/NFS handles. Running it in a dedicated helper process prevents native panics/aborts from crashing Shadow Main or Electron.
2. **Transport symmetry:** `LocalNodeTransport` (macOS/Linux) and `WslNodeTransport` (Windows) share the exact same NDJSON-RPC protocol and worker script—only the spawn command differs.
3. **Concurrent calls + instant cancellation:** `@layerfs/node` dispatches each call on its own Rust OS thread and reserves a dedicated control thread for `workspace.cancel`. Multiplexing over one persistent stdio channel avoids per-call process cold starts and delivers `on_progress` `exec` IDs in real time so `workspace.cancel` can fire while `workspace.exec` is blocked.
4. **Clean shutdown:** Sending a single `close` RPC runs `layerfs.close()` in the worker before process exit, cleanly releasing Store leases.

---

## 4. Detailed Module Design

### 4.1 Module A — Pins, Preflight & Bootstrap
**Files:**
- **Add:** `src/execution/layerfs/bootstrap-pins.ts`
- **Rewrite:** `src/execution/layerfs/bootstrap-script.ts`, `src/execution/layerfs/bootstrap-macos.ts`, `src/execution/layerfs/bootstrap.ts`, `src/execution/layerfs/native-source.ts`
- **Keep/Update:** `src/execution/layerfs/bootstrap-command.ts`

**Design:**
- **`bootstrap-pins.ts`:** Centralizes pinned `repository`, 40-hex `revision`, `toolchain: '1.85.1'`, and digest-pinned `{ build, runtime, sandbox }` images.
- **New `installationSchema` (`version: 2`, persisted at `<config>/layerfs-managed-v2.json`):**
  - `platform: 'win32-wsl'`: `{ version: 2, platform: 'win32-wsl', distribution, wslUser: 'root' | 'default', linuxNode, apiRoot, nativeAddon, cliBin, daemonBin, helperBin, linuxBundleDir?, defaultMachine: 'linux-host' | 'docker', sandboxImage?, revision }`
  - `platform: 'darwin' | 'linux'`: `{ version: 2, platform: 'darwin' | 'linux', apiRoot, nativeAddon, cliBin, daemonBin, helperBin?, linuxBundleDir?, defaultMachine: 'macos-host' | 'linux-host' | 'docker' | 'apple-container' | 'lima', sandboxImage?, revision }`
- **Legacy detection:** If `<config>/layerfs-managed.json` exists and `layerfs-managed-v2.json` does not, `layerfs_doctor` explicitly reports that v1.x installation artifacts are unsupported by LayerFS 2.x and guides the owner to re-run `layerfs_bootstrap_plan` / `layerfs_bootstrap` or `layerfs_setup`.
- **Build pipeline:**
  - **Windows (WSL2 Linux):** Preflight verifies WSL2 kernel ≥ 5.14, cgroup v2, `/dev/fuse`, glibc ≥ 2.39, ext4/xfs/btrfs local FS, Node ≥ 22, Python ≥ 3.9, `git` (+ Docker if `docker` machine or `linux_bundle.py` is required; + `ip_forward`/nftables/DNS if `linux-host` namespaces is selected). Runs `tools/worktree.py register/prepare/build --platform linux --profile release` to verify `layerfs`, `layerfs-daemon`, `layerfs-sandbox-helper`, `layerfs.node`, `api/package.json`, `api/node/*`, and `manifest.json`. When container/namespaces sandboxes need `sandbox-image.tar`, runs `tools/linux_bundle.py daemon → worker → helper → runtime → seal` and verifies `bundle.json`.
  - **macOS:** Builds native arm64/x64 `layerfs`, `layerfs-daemon`, `layerfs.node`, `api/node/*` via `tools/worktree.py --platform macos --profile release` (no Docker required for `macos-host`). Optionally builds `linux_bundle` only if the user selects `docker` / `apple-container` / `lima`.
  - **Linux:** Native `tools/worktree.py --platform linux --profile release`, plus optional `tools/linux_bundle.py` for namespaces/docker sandboxes.

---

### 4.2 Module B — NDJSON-RPC Worker, Client & Error Model
**Files:**
- **Add:** `src/execution/layerfs/protocol.ts`, `src/execution/layerfs/worker-script.ts`, `src/execution/layerfs/errors.ts`, `src/execution/layerfs/client.ts`, `src/execution/layerfs/transport.ts`
- **Delete:** `src/execution/layerfs/bridge.ts`, `src/execution/layerfs/committed-runner.ts`, `src/execution/layerfs/managed-runner.ts`
- **Simplify:** `src/execution/layerfs/sdk-launcher.ts` (slim launcher exporting `{ root, apiRoot, nativeAddon }` for `@layerfs/node` when `layerfs_runtime_context` is invoked)

**Design:**
- **Worker environment:** Strips all inherited `LAYERFS_*` variables and sets only `LAYERFS_ROOT`, `LAYERFS_NATIVE`, and optional `LAYERFS_LOGS_TAG`.
- **Wire protocol (`protocol.ts`):**
  - Requests: `{ id, type: 'call', family, method, args, trackProgress? }`, `{ id, type: 'cancel_signal', targetId }`, `{ id, type: 'close' }`.
  - Responses/events: `{ type: 'ready', pid }`, `{ id, type: 'progress', data }`, `{ id, type: 'result', data }`, `{ id, type: 'error', error: SerializedLayerFSError }`.
  - Binary values (`Uint8Array`/`Buffer`) encoded via explicit `{ __lfsBytesBase64: string }` envelope; bigints preserved safely.
- **Error mapping (`errors.ts`):**
  - `NotFound` → `LayerFSFileNotFoundError` (for file read paths) or `ToolNoEffectError`.
  - `InvalidInput`, `Unsupported`, `Exists`, `Conflict`, `Dirty`, `InUse`, `Busy`, `Capacity`, `Unavailable`, `Unresolved` → `ToolNoEffectError` carrying `code`, `fix`, and structured extra fields (`commit`, `conflicts`, `matches`, etc.).
  - `Unknown` (especially `attempted === true`) or worker crash / unexpected EOF while in-flight → `ToolOutcomeUnknownError` (preserves coordination locks, blocks blind replay).
  - `Failed` → `ToolNoEffectError` for pure read/inspect calls; `ToolOutcomeUnknownError` for mutating/exec calls.
- **`LayerFSClient` (`client.ts`):** Typed wrapper covering:
  - `home`: `init`, `get`, `doctor`
  - `machine`: `list`, `get`, `start`, `stop`, `update`, `images`, `load_image`, `doctor`
  - `store`: `create`, `list`, `get`, `doctor`, `repair_mount_holders`
  - `project`: `init`, `list`, `get`, `export`, `delete`, `doctor`
  - `branch`: `list`, `get`, `fork`, `merge`, `publish`, `remove`
  - `commit`: `list`, `get`, `diff`
  - `file`: `stat`, `list`, `read`, `glob`, `grep`, `history`, `blame`, `write`, `edit`, `mkdir`, `rm`, `cp`, `mv`, `apply`
  - `sandbox`: `create`, `list`, `get`, `remove`, `files`, `doctor`
  - `workspace`: `list`, `mount`, `exec`, `cancel`, `commit`, `unmount`, `status`, `changes`

---

### 4.3 Module C — Runtime Lifecycle, Identity v4, Catalog, Receipts & Coordination
**Files:**
- **Rewrite/Upgrade:** `src/execution/layerfs/managed.ts`, `src/execution/layerfs/workspace-identity.ts`, `src/execution/layerfs/resources.ts`, `src/execution/layerfs/resource-service.ts`, `src/execution/layerfs/workspace-create.ts`, `src/execution/layerfs/publication-receipt.ts`, `src/execution/layerfs/coordination.ts`

**Design:**
- **Isolated v2 runtime roots:**
  - macOS/Linux: `<home>/layerfs-v2/runtimes/<runtimeId>/root`
  - Windows WSL2: `/var/lib/shadow-layerfs-v2/<sha256(home\0projectId\0runtimeId)[0..32]>`
  - Runtime record: `<home>/layerfs-v2-catalog/runtimes/<runtimeId>/runtime.json` (`version: 2`, `phase: 'planned' | 'starting' | 'ready' | 'unknown'`).
- **Runtime lifecycle (`managed.ts` + `resource-service.ts`):**
  - `runtimeStart`: Starts `ManagedTransport` → idempotent `home.init()` → `machine.update(defaultMachine, { daemon })` if configured → if guest machine (`docker`/`apple-container`/`lima`) is stopped, calls `machine.start(defaultMachine)` → ensures default Store exists (`store.list()` / `store.create(store, { machine })`) → persists `phase: 'ready'`.
  - `runtimeRecover`: Restarts transport → runs `home.doctor()` + `machine.get(machine, { with: ['live'] })` → starts stopped guest machine if needed → checks `store.doctor(store)` and surfaces `store.repair_mount_holders` guidance if stale mount holders exist.
  - `runtimeStatus`: Strictly read-only, non-activating. Inspects `runtime.json`, `start-lease.json`, and transport/home/machine live state if already connected (never starts a stopped machine or uninitialized runtime).
  - Lazy activation (`ensureWorkspaceRuntime`): Reconnects transport (and starts previously-ready machine if configured) only on active workspace operations (`ensure_ready`, `read`, `write`, `search`, `exec`, `layerfs_fs_*`), never on `status`, listings, or `v:layerfs/`.
- **Workspace Identity v4 (`workspace-identity.ts`):**
  ```ts
  export interface LayerFSBranchWorkspaceV4 {
    version: 4
    store: string         // LayerFS 2.x store name
    project: string       // bare project name; full ref = `${store}/${project}`
    branch: string
    machine: string       // e.g. 'linux-host' | 'docker' | 'macos-host'
    ownerProject: string  // Shadow projectId
    runtimeId: string
    resourceId: string    // Catalog resource UUID
  }
  ```
  - `parseBranchWorkspace` accepts only `version === 4`. Historical `version === 2 | 3` bindings fail immediately with `ToolNoEffectError` (`layerfs_v1_unsupported`) explaining that LayerFS 2.x requires re-registering resources and forking new workspaces.
- **Resource Catalog (`resources.ts`):**
  - Stored in `<home>/layerfs-v2-catalog/resources.sqlite` (tables `scope`, `resources`, `resource_workspaces`), leaving old `layerfs-catalog/` untouched.
  - `resourceSchema` adds `store`, `machine`, `sandboxMode: 'sandbox' | 'host'`; makes `image` optional for `host` mode (`macos-host` / non-root Linux `--host`) and required for `sandbox` mode; validates `baselineRef` as 66-hex commit ID via `client.commit.get(`${store}/${layerfsProject}`, baselineRef)`.
- **Publication & Mutation Receipts (`publication-receipt.ts`):**
  - All mutations pass `{ detail: true }` and validate 2.x long-form receipts:
    - `branch.merge`: `outcome ∈ ['merged', 'fast_forward', 'unchanged']`, `commit`, `branch`, `parent`, `second_parent`, `merge_base`, `root`, `units_count`.
    - `branch.publish`: `outcome ∈ ['published', 'unchanged']`, `commit`, `branch`, `source_commit`, `base`, `root`.
    - `file.*` / `workspace.commit`: `outcome`, `commit`, `branch`, `root`.
- **Coordination (`coordination.ts`):**
  - Retains SQLite `reservations` + `coordination_operations` (`PRAGMA synchronous=FULL`) + `.resources/<sha256>.jsonl` journal settlement and `reconcileReservation`.
  - Scoped per `(runtimeId, store, layerfsProject)`.
  - Removes embedded JS runner string (`coordinationRunner`) and runs the exact reservation → dispatch → receipt settlement → release state machine directly in TypeScript inside `LayerFSResources`.

---

### 4.4 Module D — Exec Engine, Sandbox Pooling & Native Cancellation
**Files:**
- **Add:** `src/execution/layerfs/exec-engine.ts`
- **Update:** `src/tools/shell.ts`, `src/tools/layerfs-route.ts`

**Design:**
- **Mount routing:**
  - `sandboxMode === 'sandbox'`: Reuses named Sandbox `shadow-${runtimeId}-${imageHash8}` via `sandbox.get` / `sandbox.create(name, { machine, image, workspaces: 16 })`. On `Capacity` from `workspace.mount`, rolls over to `-2`, `-3`, ...
  - `sandboxMode === 'host'`: Calls `workspace.mount(projectRef, branch, { host: true })` (returns `host:<name>`).
- **Exec lifecycle:**
  1. `workspace.mount(...)` → `{ workspace: ws, path }`
  2. `workspace.exec(ws, command, { cwd, env, detail: true, on_progress })`
     - On `on_progress` `{ phase: 'start', exec }`, register `exec` ID with Shadow's `execLifecycle`.
     - On abort / timeout / user cancel, invoke `client.workspace.cancel(ws, { exec })` (never kills host PIDs; no `setsid` wrapper needed on Linux namespaces).
  3. Output collection:
     - Capture inline `stdout` / `stderr` (up to 1 MiB each).
     - If `stdout_file` or `stderr_file` is present, read bounded content via `client.sandbox.files(sandbox, filePath, { byte_offset, byte_length })` **before** calling `workspace.unmount(ws)` (since unmount deletes spill files).
  4. `workspace.commit(ws, { message: 'Shadow exec checkpoint', detail: true })` (always commits filesystem edits even when `exit_code !== 0`, matching Shadow's existing contract).
  5. `workspace.unmount(ws)` (never `discard: true`; failure raises `ToolOutcomeUnknownError`).

---

### 4.5 Module E — Tools, Routing, `v:layerfs/` & Remote Windows Child
**Files:**
- **Update:** `src/tools/layerfs.ts`, `src/tools/layerfs-resource.ts`, `src/tools/layerfs-fs.ts`, `src/tools/layerfs-route.ts`, `src/tools/workspace-fork.ts`, `src/vfs/layerfs.ts`
- **Update:** `src/execution/layerfs/remote-contract.ts`, `remote-validation.ts`, `remote-runtime.ts`, `remote-gateway.ts`, `remote-client.ts`, `remote-owner.ts`, `remote-consent.ts`, `remote-jobs.ts`, `remote-bootstrap-journal.ts`, `remote-lease.ts`
- **Update:** `src/runtime/main/project-runtime.ts`, `src/runtime/production-child.ts`

**Design:**
1. **Ordinary tools (`layerfs-route.ts`):**
   - `read` → `file.stat` + `file.list` / `file.read`; handles `{ binary: true, size }` cleanly; maps `NotFound` → `LayerFSFileNotFoundError`.
   - `write` → `file.write` (full overwrite) and `file.edit` (`match`, with `replace_all: flag === 'g'`). Continues rejecting `flag: 'a'`.
   - `search` → `file.glob` and `file.grep` (now supporting regex, `include`, `exclude`, and cursor pagination).
   - `exec` → `exec-engine.ts` (now supporting relative `cwd`, `sh`/`bash`, native `workspace.cancel`).
2. **Extended FS & Project tools (`layerfs-fs.ts`):**
   - Migrate `layerfs_fs_mkdir`, `layerfs_fs_rm` (+ optional `recursive`), `layerfs_fs_cp`, `layerfs_fs_mv`, `layerfs_fs_apply` (`old_string`/`new_string`/`replace_all` + `chmod`), `layerfs_fs_blame` to 2.x `file.*`.
   - Replace `layerfs_fs_diff_files` with `layerfs_commit_diff` (`commit.diff` with `ref`, `from?`, `path?`, `with: ['patch']`; cross-path diff is gone in 2.x).
   - Add `layerfs_fs_history` (`file.history`) and `layerfs_project_export` (`project.export`, owner-authorized).
3. **Runtime / Resource / Fork tools (`layerfs.ts`, `layerfs-resource.ts`, `workspace-fork.ts`):**
   - Keep existing tool names & owner-only guards; update `layerfs_resource_register` to accept `store`, `machine`, `sandboxMode`, optional `image`.
   - `workspace_fork` delegates to `branch.fork(projectRef, newBranch, sourceBranch)` and mints v4 bindings.
4. **`v:layerfs/` (`src/vfs/layerfs.ts`):**
   - Switch branch/history/diff endpoints from numeric `offset` to optional keyset `cursor`:
     - `v:layerfs/overview`
     - `v:layerfs/workspaces[/<offset>]`
     - `v:layerfs/<workspace UUID>/branches[/<cursor>]`
     - `v:layerfs/<workspace UUID>/history[/<cursor>]`
     - `v:layerfs/<workspace UUID>/diff/<from>/<to>[/<cursor>]`
   - Remains strictly read-only and non-activating.
5. **Remote Windows Child (`remote-*.ts`):**
   - Bump `LAYERFS_REMOTE_FEATURE` from `'layerfs-service-v1'` to `'layerfs-service-v2'` so v1 and v2 peers fail fast on mismatch.
   - Sync action list & validation schemas (`commit_diff`, `file_history`, `project_export`, v2 installation/resource schemas).
   - Keep `host-authority.ts`, `remote-service.ts`, `remote-consent.ts`, `remote-jobs.ts`, and `remote-owner.ts` security model intact.
6. **Frontend & Desktop (`app/`, `desktop/`):**
   - Verify v4 `layerfs:<base64url>` binding stays well under the 1024-char cap in `app/src/folders-client.ts` (~250–350 chars).
   - No UI or Electron host code changes required.

---

## 5. File Change Matrix

| Action | Files |
| --- | --- |
| **Delete** | `src/execution/layerfs/bridge.ts`, `committed-runner.ts`, `managed-runner.ts`, `docs/layerfs-patches/*` |
| **Add** | `src/execution/layerfs/bootstrap-pins.ts`, `protocol.ts`, `worker-script.ts`, `errors.ts`, `client.ts`, `transport.ts`, `exec-engine.ts` |
| **Rewrite** | `src/execution/layerfs/bootstrap-script.ts`, `bootstrap-macos.ts`, `managed.ts`, `publication-receipt.ts`, `sdk-launcher.ts`, `src/skills/builtin/layerfs/sdk-init.mjs` |
| **Upgrade** | `src/execution/layerfs/{bootstrap,native-source,workspace-identity,resources,resource-service,workspace-create,coordination,remote-*}.ts`, `src/tools/{layerfs,layerfs-resource,layerfs-fs,layerfs-route,workspace-fork,shell}.ts`, `src/vfs/layerfs.ts`, `src/runtime/main/project-runtime.ts`, `src/runtime/production-child.ts` |
| **Update Docs & Skills** | `src/skills/builtin/layerfs*/SKILL.md`, `src/skills/builtin/layerfs/setup.md`, `docs/layerfs.md`, `docs/layerfs-remote.md` |
| **Update Tests** | All LayerFS `*_test.ts` under `src/execution/layerfs/`, `src/tools/`, `src/vfs/`, `src/folders/`, `src/skills/` |

---

## 6. Phased Execution Plan & Acceptance Gates

### Stage 0 — Live WSL2 Feasibility & Pin Lock (No Shadow code changes)
**Objective:** De-risk the two upstream `NOT_RUN` items on a real Windows WSL2 host before writing integration code.
1. Inspect local WSL2 distro(s): kernel version (≥ 5.14), glibc version (≥ 2.39), cgroup v2, `/dev/fuse`, `ip_forward`, nftables/DNS, Node ≥ 22, Python ≥ 3.9, Docker availability.
2. Clone `Ephemeral-AI-Lab/layerfs` at a candidate `main` commit inside WSL2 ext4, run `tools/worktree.py` (and `tools/linux_bundle.py` if Docker is available).
3. Run a live smoke cycle: `home.init → machine.get/start → store.create → project.init → branch.fork → file.* (read/write/edit/grep/glob) → sandbox.create → workspace.mount/exec/cancel/commit/unmount → branch.merge/publish`.
- **Exit gate:** Recorded exact pinned commit SHA and confirmed default Windows WSL2 machine (`linux-host` vs `docker`).

### Stage 1 — Core 2.x Engine (`protocol`, `worker-script`, `errors`, `client`, `transport`, `publication-receipt`)
**Objective:** Build and unit-test the standalone LayerFS 2.x client & transport stack.
1. Implement `bootstrap-pins.ts`, `protocol.ts`, `worker-script.ts`, `errors.ts`, `client.ts`, `transport.ts`, `publication-receipt.ts`.
2. Create a deterministic fake `@layerfs/node` test fixture covering all 13 `LayerFSError` codes, `detail: true` receipts, `on_progress`, `workspace.cancel`, `sandbox.files` spill reading, and mid-call worker crash.
- **Exit gate:** New unit tests pass cleanly with `pnpm exec node --import tsx --test ...`; zero `ToolOutcomeUnknownError` / crash-safety regressions.

### Stage 2 — Bootstrap, Runtime Lifecycle, Identity v4, Catalog, Coordination & Exec Engine
**Objective:** Replace all v1.1 orchestration internals under `src/execution/layerfs/`.
1. Rewrite `bootstrap-script.ts`, `bootstrap-macos.ts`, `bootstrap.ts`, `managed.ts`, `sdk-launcher.ts`, `native-source.ts`.
2. Upgrade `workspace-identity.ts` (v4 + explicit v2/v3 rejection), `resources.ts` (`layerfs-v2-catalog`), `resource-service.ts`, `workspace-create.ts`, `coordination.ts`, and add `exec-engine.ts`.
3. Remove `bridge.ts`, `committed-runner.ts`, `managed-runner.ts`.
- **Exit gate:** All `src/execution/layerfs/*_test.ts` updated and passing, including v3 rejection, v4 idempotency, 16-mount `Capacity` sandbox spillover, lazy activation, restart/recovery, and coordination reconciliation.

### Stage 3 — Tools, `v:layerfs/`, Runtime Wiring & Remote Child (`layerfs-service-v2`)
**Objective:** Connect all Shadow tools, VFS, folder registry, and remote Windows Child protocol to the 2.x engine.
1. Upgrade `src/tools/layerfs*.ts`, `workspace-fork.ts`, `shell.ts`, `src/vfs/layerfs.ts`.
2. Upgrade `src/execution/layerfs/remote-*.ts` to `layerfs-service-v2` and update `src/runtime/main/project-runtime.ts` and `src/runtime/production-child.ts`.
3. Verify `app/src/folders-client_test.ts` with v4 bindings.
- **Exit gate:** `pnpm typecheck` passes across backend/desktop/app; all LayerFS-related unit/integration tests pass (`src/execution/layerfs/`, `src/tools/`, `src/vfs/`, `src/folders/`, `app/src/folders-client_test.ts`).

### Stage 4 — End-to-End Qualification, Skills & Documentation Cutover
**Objective:** Validate real execution end-to-end and bring operator docs and built-in skills in sync.
1. Run full live WSL2 E2E (and macOS `macos-host` E2E if a macOS host is available): `bootstrap → setup → runtime_plan/start → project.init → resource_register → workspace_fork → read/write/edit(g)/search(regex+include)/exec/cancel → v:layerfs → merge/publish → restart recover`.
2. Update `src/skills/builtin/layerfs*` (including `sdk-init.mjs` using `project.init`), `docs/layerfs.md`, and `docs/layerfs-remote.md`; delete `docs/layerfs-patches/`.
3. Remove or archive this plan once `docs/layerfs.md` reflects the implemented 2.x system (per repository documentation policy in `AGENTS.md`).
- **Exit gate:** Verified E2E report recorded, `pnpm typecheck` and targeted test suites green, no stale v1.1 references left in active docs or skills.

---

## 7. Key Risks & Mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Upstream `linux-host` or `docker` D-8 fails in real WSL2 (`NOT_RUN` upstream) | Blocks Windows execution | Execute **Stage 0** before coding; verify both `linux-host` (namespaces) and `docker` machine on live WSL2 and lock whichever passes cleanly. |
| WSL2 distro has glibc < 2.39 (e.g., Ubuntu 22.04 has glibc 2.35) | `layerfs` / `layerfs.node` fails to load | Detect glibc version in `bootstrap_plan` preflight with clear upgrade guidance (Ubuntu 24.04+ or `docker` machine fallback). |
| `workspace.exec` spill file (`stdout_file`/`stderr_file`) lost on unmount | Truncated/missing large command output | `exec-engine.ts` always reads bounded spill bytes via `sandbox.files` **before** calling `workspace.unmount`. |
| Upstream `main` breaking drift before 2.0.0 GA | Build/API breakage | Pin exact 40-hex commit SHA in `bootstrap-pins.ts` and validate `manifest.json` / `bundle.json` hashes strictly. |
| Stale v3 workspace folders left in existing Shadow Projects | Confusing runtime errors | `parseBranchWorkspace` returns structured `layerfs_v1_unsupported` guidance; `layerfs-v2-catalog` and `layerfs-managed-v2.json` never overwrite v1 files. |
