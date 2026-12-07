---
name: layerfs-manager
description: "Create and assign LayerFS 2.x workspaces from registered immutable resources; integrate with explicit @layerfs/node scripts."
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

## Inspect and integrate

Read `v:layerfs/overview` to discover registered workspaces, live branches,
commit history, and immutable commit diffs using keyset cursors (`next_cursor`).
These observations require an already-running runtime and never activate, mount,
merge, or publish.

For merge/publication, use a same-Project direct authorized session's
`layerfs_runtime_context` launcher (`{ layerfs, client, root, args }`) or the
resource service's `merge`/`publish` actions with `detail: true` receipts:

```js
// Read-only history / diff (keep paging while next_cursor is present):
console.log(JSON.stringify(await client.commit.list("default/demo", "feature-a", { limit: 100 })));
console.log(JSON.stringify(await client.commit.diff("default/demo", "feature-a", { from: "main", with: ["patch"] })));
```

```js
// Merge into a new integration branch when requested:
const merged = await client.branch.merge("default/demo", "feature-a", "feature-b", {
  into: "integration-1",
  detail: true,
  message: "Reviewed integration",
});
if (!["merged", "fast_forward", "unchanged"].includes(merged.outcome)) {
  throw new Error("Merge not confirmed; inspect receipt");
}
console.log(JSON.stringify(merged));
```

```js
// Separately authorized publication to main:
const receipt = await client.branch.publish("default/demo", "integration-1", { detail: true });
if (!["published", "unchanged"].includes(receipt.outcome)) {
  throw new Error("Publication not confirmed; do not replay");
}
console.log(JSON.stringify(receipt));
```

Publish updates LayerFS `main` only, never host source files. Use
owner-authorized `layerfs_project_export` (`project.export`) when explicitly
exporting a committed tree to a host directory.
Registration baselines remain fixed after publication. Report tests actually run.
