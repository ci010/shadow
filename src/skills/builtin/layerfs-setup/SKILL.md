---
name: layerfs-setup
description: "Owner workflow: approved LayerFS 2.x installation/runtime, project.init preparation, and immutable resource registration."
metadata:
  category: tools
---

# LayerFS 2.x setup

Read `v:skills/layerfs/setup.md` for the complete executable sequence. Do not stop at
installation: register the prepared official resource, create a workspace, run the
requested checks, and continue the original task.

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
4. `layerfs_runtime_context` returns `{ executable, launcher, root, apiRoot, nativeAddon, defaultMachine }`
   for running `@layerfs/node` scripts (such as `v:skills/layerfs/sdk-init.mjs`)
   that call `client.project.init("<store>/<project>", sourceFolder, { detail: true })`.
5. Register `{ name, runtimeId, store, layerfsProject, machine, sandboxMode, baselineRef, image?, source: { repository, commit } }`
   via `layerfs_resource_register`. `baselineRef` is verified via `commit.get`.

Do not replay unknown provisioning or silently migrate legacy v1.1 directories.
