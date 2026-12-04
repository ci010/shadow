---
name: project-administration
description: Configure directory BOTs, direct binding permissions and private credentials from an authenticated owner Web conversation.
admin: true
core: true
---
# Project administration

Use the current ordinary durable Web conversation in this Project. Reading this
Skill grants no authority: the backend checks the exact Project, durable local
session, authenticated administrator and direct user turn. Group chats, managed
Bots, temporary tasks/calls and background events cannot request credentials or
BOT deployment. No dedicated management session or role exists.

## Directory BOT deployment (Discord / QQ / Feishu)

Read `v:bots/overview`, `v:bots/connections/index` and `v:bots/deployments/index`
first; expand `v:bots/deployments/<id>/status` and `/listeners`. Read/search are
owner-only, bounded, read-only projections; no connection or source runs. Read
`v:project/workspaces` for registered source Folder IDs. Do not guess IDs or equate a
configured binding/healthy connection with successful processing. Invalid packages
remain visible and fail closed; processing success is unknown.
Use `bot_package` reload through `invoke_tool` in an authenticated owner Web
conversation. Reload snapshots one registered local directory, validates and applies that
content under current owner authority, without a separate approval. Stable BOT
`id` identifies a package, not the source path. No source/revision preflight or
revision arguments are needed for updates. Later source edits are excluded from
the snapshot already read; reload again to apply them. Optional `source` inspects
identity, config path, inherited grants and host-recorded channel origin, including
binding/subscription addresses. Use ordinary `write` to edit BOT.md/its companion
bindings, subscriptions and explicit permissions; preserve other listeners, then
`reload`. No public `link` action exists. Reload centrally enforces Project and
Connection identity, permissions and conflicts even when source was written directly. The old status action remains compatible for
existing inventory callers. Source edits do not activate it.
Never write private deployment storage or activate through general tools.

All three platforms use `BOT.md` with YAML frontmatter (`id`, optional `toolsets`
such as `files.readonly`, `discord`, `feishu`, `watermark`, optional `entry`
JS/TS module exporting `defineTool`/`defineToolSet` from `shadow/sdk`, optional
`agent` for personal/agent-backed assistants, and optional inference overrides
`model`, `temperature`, `maxTokens`, `thinking`, `reasoningEffort`) plus the
prompt body (`mode` and `config: bot.json` are optional). Use provider
capabilities to choose supported settings, not session overrides.
Data-only `bot.json` retains `bindings`, optional `wake: {intervalMinutes, prompt?}`
per binding (reconciled into `CronService` for host-enforced silent periodic
sweeps), optional `readResources` / `discordHistory` / `skills`, and optional
`subscriptions` (when omitted, `binding.enabled` is the single switch). Omitting
`binding.tools` inherits expanded `toolsets` + entry custom tools; explicit
`tools: []` keeps a binding strictly locked down.
Whole legacy packages (header only `id/config`, all behavior fields in JSON) remain
readable temporarily. Never mix formats or duplicate fields, even identical values:
there is no priority/override rule. Format upgrades preserve all raw policy values,
require comparing source and active policy plus a backup outside the package, and
still use the owning Project's authorized publication path. Do not
rewrite private deployment slots/hashes or repair invalid policy as a format change.
Permissions are declared directly in each binding (subject to BOT-level
`readResources` and `discordHistory` ceilings); folders/domains and participants
retain their resource/platform scopes. BOT code imports only `shadow/sdk`, uses
global `fetch` directly for public HTTPS, and can invoke Project tools via
`ctx.tools.<name>(args)` without extra capability lists; see `v:skills/bot-sdk`
for manual old-contract migration and periodic wake + watermark guides. Do not introduce
`capabilityProfiles` or infer grants from old bindings. Web and verified Personal input stay ordinary
sessions. Internal session events/cron are not external BOT subscriptions.

Development source and the deployment copy are independent. Edit the registered
source and reload again; do not reconstruct source from deployment history.
Each proposal deploys one BOT only, not an atomic release across BOTs. Legacy
resource editing, Change/check/scenario/run/profile publication and source
recovery are retired, not alternate BOT configuration paths. Old resource and
review data are left untouched and are not loaded, migrated or authorized.

Connections, credential references, domains and installation must already exist.
Remote folders, initialize hooks, full SDK/npm dependencies, trusted Discord exec
and arbitrary native network/filesystem imports fail closed. No code executes
while importing. Deployment is not an external platform mutation or external
undo. See docs/bots.md for exact formats and operational boundaries.

## Private credentials

Discover `credential_request` in `v:tools` and invoke it with only `secretRef`
and `purpose`. It opens private entry in the requesting owner Web conversation.
Never request/pass secret values through chat, ordinary ask/reply, arguments,
fixtures or source. The receipt contains only saved/cancelled status and a
reference. Saving is separate from granting permissions or deploying a BOT;
respect cancellation. Existing credential and grant-ledger storage locations
remain compatible; never edit them directly or import local credentials.

## Other owner operations

Use `channel_config` schema/list/directory/members to inspect Discord connections,
resolve names, and manage its existing domain/knowledge operations. In directory
mode it cannot publish Agents, bindings or processors: edit the BOT source and
use `bot_package`. Authorized channel managers remain limited to their existing
ceiling; platform administrator status is not Shadow ownership. Participant
restrictions control invocation, not who can read channel replies. Scoped
conversation memory and learning never become global by sharing a BOT.

Shared runtime Skill maintenance uses `read` on `v:skills/.raw/<name>` and `skill_save` after reading
`v:skills/tool-operations`. Editing repository source Skills is a code change,
not a runtime shared Skill update. Neither operation executes scripts or deploys
Bots. `agent_tool_test` remains a bounded synthetic script test helper, not a
publication or live-access tool. Read current on-demand contracts before use;
registration and invalid-argument schema discovery are not authorization.
