# LayerFS 2.x: installation, official exec workflows, and registration

Canonical guide for LayerFS 2.x (`@layerfs/node`, `LAYERFS_ROOT` layout 4, SQLite schema v3).
Read flattened `v:tools/<name>` contracts before invocation. This guide does not
grant installation or publication permission.

## 1. Installation and Project-scoped runtime management

- `layerfs_doctor` inspects LayerFS 2.x installation state without starting a
  worker. If a legacy v1.1 `<config>/layerfs-managed.json` exists without a v2
  `<config>/layerfs-managed-v2.json`, `layerfs_doctor` reports `legacyV1Detected: true`
  and leaves legacy directories untouched.
- For missing v2 artifacts, call `layerfs_bootstrap_plan`; pass its exact
  `approvalRequest` to `ask`. After explicit human approval, invoke
  `layerfs_bootstrap` with `{ plan, approval, approved: true, allowRootWorker: true, allowDownloads: true }`.
- For an existing trusted v2 installation, `layerfs_setup` accepts a schema-validated
  v2 installation record (`version: 2`, `platform: "win32-wsl" | "darwin" | "linux"`,
  `apiRoot`, `nativeAddon`, `cliBin`, `daemonBin`, `defaultMachine`, `revision`,
  plus WSL2 `distribution`/`wslUser`/`linuxNode`/`linuxBundleDir` on Windows).

### Platform execution models
- **Windows (local & Remote Windows Child):** Runs a persistent Linux Node worker
  inside WSL2 over `wsl.exe` NDJSON-RPC (`WslNodeTransport`), defaulting to
  `linux-host` (`namespaces` + FUSE). Prerequisites: WSL2 kernel ≥ 5.14, glibc ≥ 2.39
  (Ubuntu 24.04+), cgroup v2 (`cgroup.kill`), `/dev/fuse`, ext4/xfs/btrfs local FS,
  `o+x` (`0755`) traversable `LAYERFS_ROOT`, `iptables DOCKER-USER` rules admitting
  `lfs+` on Docker hosts, and a sealed Linux bundle (`tools/linux_bundle.py`).
- **macOS (local):** Native `@layerfs/node` via `LocalNodeTransport` (`ELECTRON_RUN_AS_NODE=1`)
  using `macos-host` (loopback NFS, zero Docker/VM required) by default.
- **Linux (local):** Native `@layerfs/node` via `LocalNodeTransport` using
  `linux-host` (or optional `docker` machine).

### Runtime reuse
- `layerfs_runtime_plan { runtimeId: "repos-1" }`
- `layerfs_runtime_start { runtimeId: "repos-1" }` — starts the persistent worker,
  runs idempotent `home.init()`, updates `linux-host` daemon to the sealed bundle
  daemon when configured, starts stopped guest machines (`docker`/`apple-container`/`lima`),
  and ensures the `default` Store exists.
- `layerfs_runtime_status { runtimeId: "repos-1" }` — strictly read-only, never activates.
- `layerfs_runtime_recover { runtimeId: "repos-1" }` — restarts transport and runs
  `home.doctor()` / `store.doctor()` after owner loss.
- `layerfs_runtime_context { runtimeId: "repos-1" }` — writes a private launcher
  exposing `{ layerfs, client, root, defaultStore, defaultMachine, args }` for
  `@layerfs/node` scripts and automatically calls `layerfs.close()` on exit.

## 2. Project onboarding & resource registration

### One-step native onboarding (recommended)
Call `layerfs_project_init` directly on a ready runtime:
```json
{
  "runtimeId": "repos-1",
  "name": "my-repo",
  "sourceFolder": "/abs/source/dir",
  "source": { "repository": "https://github.com/org/repo", "commit": "<40-hex-commit>" }
}
```
Optional fields: `store` (default `"default"`), `layerfsProject` (default `name`),
`machine` (default installation `defaultMachine`), `sandboxMode` (`"host"` default,
or `"sandbox"` with an immutable sha256 `image`). This ensures the Store exists,
imports `sourceFolder` via `client.project.init("<store>/<layerfsProject>", sourceFolder, { detail: true })`,
and registers the immutable resource baseline in one call.

### Registering an existing project / custom SDK scripts (escape hatch)
If you need to register an already-imported `<store>/<layerfsProject>`, call
`layerfs_resource_register` (verifies `baselineRef` via `client.commit.get`).
For custom `@layerfs/node` scripts (such as `v:skills/layerfs/sdk-init.mjs`),
run with the launcher returned by `layerfs_runtime_context`:

```sh
ELECTRON_RUN_AS_NODE=1 <executable> <launcher> /path/to/sdk-init.mjs default/my-repo /abs/source/dir sha256:<image-id-or-none> https://github.com/org/repo <40-hex-commit>
```

## 3. Remote Windows target (`layerfs-service-v2`)

When Main runs on macOS and the selected registered Workspace is on Windows,
LayerFS management routes through the authenticated typed Windows service
(`layerfs-service-v2`, refusing v1 peers). Artifacts, WSL paths, and
`runtime_context` launchers belong to that Windows device and are never evaluated
on Main. `layerfs_setup_plan`, `layerfs_bootstrap_cancel`,
`layerfs_bootstrap_reconcile`, and `layerfs_reconcile` preserve durable Main
Project deletion guards and non-replayable target receipts.
