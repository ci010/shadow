---
name: project-actions
description: Manage Project Quick Actions (named shell commands and package.json scripts) via v:tools/project_action.
---

# Project Quick Actions

Use `v:tools/project_action` via `invoke_tool` to list, discover `package.json` scripts, create, patch, or delete reusable Quick Actions in the current Project.

## Workflow

1. Read `v:tools/project_action` for the live argument schema and rules.
2. Read `v:project/workspaces` to find the registered `folderId` (UUID) for the target workspace.
3. Call `invoke_tool({ name: "project_action", args: { action: ... } })`:
   - `list` — inspect existing actions and their IDs.
   - `scripts` — discover runnable `package.json` scripts for a registered `folderId`.
   - `create` — add a named shell command (`definition: { name, command, folderId, pinned? }`).
   - `patch` — update an existing action by `id`.
   - `delete` — remove an existing action by `id`.

## Constraints

- Requires an owning local durable Web session in the current Project (not `call` mode or a remote workdir).
- `command` is literal shell code, not a conversation prompt.
- Saving an action never runs it; execution is owner-controlled in the Quick Actions UI.
