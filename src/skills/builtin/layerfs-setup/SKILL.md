---
name: layerfs-setup
description: "Owner workflow: approved LayerFS 2.x installation/runtime and one-step native project onboarding."
metadata:
  category: tools
---

# LayerFS 2.x setup

Read `v:skills/layerfs/setup.md` for the complete guide. Do not stop at
installation: onboard the project, create a workspace, run the requested checks,
and continue the original task.

1. `layerfs_doctor`: inspect LayerFS 2.x installation without activating a worker;
   reports legacy v1.1 `layerfs-managed.json` if present (unsupported by 2.x).
2. If absent, `layerfs_bootstrap_plan` followed by its exact recorded human
   installation decision and `layerfs_bootstrap` (`allowDownloads` and
   `allowRootWorker` consent remain required).
   - **Windows (WSL2):** Builds pinned LayerFS 2.x via `tools/worktree.py` +
     `tools/linux_bundle.py`, extracts Linux `node`, and defaults to `linux-host`.
   - **macOS:** Builds native arm64/x64 binaries via `tools/worktree.py --platform macos`
     for `macos-host` (loopback NFS, zero Docker/VM required).
3. Reuse approved artifacts: `layerfs_runtime_plan`, `layerfs_runtime_start` once.
4. **Onboard a host folder in one step:** invoke `layerfs_project_init` with
   `{ runtimeId, name, sourceFolder, source: { repository, commit } }` (optional:
   `store` defaults to `"default"`, `layerfsProject` defaults to `name`, `machine`
   defaults to the installation's `defaultMachine`, `sandboxMode` defaults to `"host"`).
   This ensures the Store exists, runs `client.project.init` (`detail: true`), and
   registers the immutable resource baseline automatically.
   - To register an already-imported `<store>/<project>` instead, use
     `layerfs_resource_register` (verifies `baselineRef` via `commit.get`).
   - For custom `@layerfs/node` scripts, `layerfs_runtime_context` remains
     available as an escape hatch.

Do not replay unknown provisioning or silently migrate legacy v1.1 directories.
