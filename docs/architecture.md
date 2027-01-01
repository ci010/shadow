# Shadow architecture

This is the global view of the **implemented local agent** and its evolving
desktop/device infrastructure. It is based on the composition root and source
modules, not solely on design documents.

**Multi-device support is WIP.** A Main/Child protocol, capability executors, and
some real integration paths exist. That does not establish a production-ready
distributed release, feature parity with local tools, or completed operational
and security guarantees.

For setup and commands, use the [README](../README.md). For contribution rules,
use [AGENTS.md](../AGENTS.md). The [documentation index](README.md) separates
current references from historical proposals.

## Contents

- [Product and implementation status](#product-and-implementation-status)
- [Process architecture and startup](#process-architecture-and-startup)
- [Projects: ownership, storage, and routing](#projects-ownership-storage-and-routing)
- [A message from input to response](#a-message-from-input-to-response)
- [Sessions and continuity](#sessions-and-continuity)
- [Context and memory](#context-and-memory)
- [Model providers](#model-providers)
- [Tools, skills, and MCP](#tools-skills-and-mcp)
- [Events, background work, and cron](#events-background-work-and-cron)
- [Channels, gateway, and UI](#channels-gateway-and-ui)
- [Programmable browser I/O](#programmable-browser-io)
- [Electron lifecycle](#electron-lifecycle)
- [Multi-device infrastructure — WIP](#multi-device-infrastructure--wip)
- [Persistence, configuration, and trust](#persistence-configuration-and-trust)
- [Module map and extension points](#module-map-and-extension-points)
- [Limitations and documentation corrections](#limitations-and-documentation-corrections)

## Product and implementation status

| Area | Implemented behavior and boundary |
| --- | --- |
| Personal agent | Persistent conversations, configurable models, tool-use loops, steering, subagents, and slash commands in the local backend |
| Projects | Concurrent project runtimes with separate Homes, sessions, context, bots, learning, and diagnostics; shared provider credentials/devices, not separate OS sandboxes |
| Context and memory | Agent prompts, identity, project context, Project conventions, file-backed memory, daily log summaries, compaction, and learning-agent pipelines |
| Tools | Files, text editing, search, shell processes, background continuations, messaging, plans, conventions, dynamic script tools, and MCP adapters |
| Skills and agent types | Built-in definitions plus watched workspace overrides; progressive skill disclosure and per-type tool filtering |
| Channels | Web plus project-owned Discord, Feishu, and QQ bot instances; legacy WeChat/iLink implementation is not started by project runtimes |
| Browser automation | Chrome DevTools MCP with explicit session-local user-owned bindings; requires a usable browser/CDP target and MCP process |
| Desktop MCP | Complete official agent-desktop MCP; broad logged-in-user desktop capability, host-wide serialized calls, role/device checks, consequence confirmations, bounded direct-child cancellation and unknown-outcome blocking; no window sandbox or silent device fallback |
| Web application | Vue chat/session/files UI, agent views, logs and traces; Nodes reads device/capability inventory and provides Main desktop pairing controls; paired nodes execute without operation approvals |
| Electron | Main/Child bootstrap, persisted launch profile, backend supervision, narrow preload API and renderer setup/recovery; separate-device/native-platform acceptance remains required |
| Device execution | Explicit trusted-network device listener, pairing/challenge/WebSocket and bounded remote workdir operations; full remote tools, artifacts, revocation UI and release hardening remain WIP |

“Implemented” means a source path exists and is composed into the application
where noted. It is not a claim that every external integration was exercised on a
clean machine or that every historical acceptance criterion has been met.

## Process architecture and startup

### Backend dependency boundaries

Run `pnpm check:architecture` from the repository root. The same graph check runs
in `scripts/source-layout_test.ts`. The checker reads `tsconfig.build.json` and
compares source references (including types) with JavaScript emitted in memory.
It counts unique file pairs inside that build's `src/` roots. Relative imports,
re-exports, literal dynamic imports and literal `require()` calls are visible;
computed module names, package internals and runtime object references are not.
Counts are diagnostics, not targets. A runtime cycle or forbidden dependency
exits nonzero with the offending paths. This does not replace `pnpm typecheck`.

- Keep Vue/Electron out of the backend, HTTP out of execution capabilities,
  and the Agent application router out of tool implementations.
- Only the runtime and public entrypoint can import Main composition. Main
  does not import the public entrypoint.
- `runtime/main/project-runtime.ts` owns the runtime import of `SessionManager`.
  Use the in-process contracts in `sessions/ports.ts` for reads, admission,
  activity observation and BOT publication. The contracts have no runtime
  imports and cannot refer back to the manager, even via types. Existing type
  references to the implementation elsewhere are counted separately from
  runtime imports; narrow them as each consumer moves to a contract.

The [graph report](development.md#backend-dependency-metrics) uses those same
pairs. A source-only cycle is not an executable cycle. Prefer removing real
knowledge of an implementation over introducing a forwarding layer:

- Provider adapters consume [tool definitions](../src/tools/tool-definition.ts),
  not the tool execution context. [Response provenance](../src/sessions/response-context-contract.ts)
  is data, not authorization or a provider wire field. The `call` adapter only
  needs `execute`; the host still installs the same delegated executor.
- Session state uses the stored team record, pinned prompt data and shell
  selection types without depending on their runtime implementations. The
  [prompt contract](../src/agent/context/prompt-contract.ts) is shared by both
  assembly versions. Draft validation and rendering still run in their owners.
- [Cron jobs](../src/cron/job.ts) describe settings and pure shape checks.
  Dispatch enters the host scheduling port; the service owns timers. Learning
  reads evidence through session ports, and host-only progress ceilings retain
  a private symbol that editable job data cannot supply.
- Derived workspace receipts belong to the execution protocol. The folder
  registry delegates remote checks to the configured ownership service, never
  treating a remote display path as a local path.

### Shared TypeScript and build targets

A shared interface is not a dependency violation. Keep the data and its pure
validation together, and import that module directly. An `import type` from a
service still brings its dependencies into the consuming TypeScript program,
even when the emitted bundle contains no such import. Old host paths may
re-export contracts for existing callers, but are not renderer entrypoints.

- Vue reads [learning status](../src/agent/learning/contracts.ts),
  [search settings](../src/config/web-search-contract.ts),
  [node inventory](../src/cluster/node-inventory-contract.ts),
  [message data](../src/providers/message-contract.ts) and
  [session recovery](../src/sessions/recovery-contract.ts) without loading
  service, transport or storage implementations into its compiler.
- Workdir advertisements describe capabilities, not authorization. Hosting,
  device access, execution admission, pairing validation and OS presence
  collection remain host responsibilities.
- The shell and renderer share [bootstrap data](../desktop/src/bootstrap/contract.ts),
  [presence](../desktop/src/presence-contract.ts) and the IPC declarations.
  The renderer exposes only its permitted wizard requests and still accounts
  for older hosts where optional APIs are absent. Main enforces transitions.
- Vite's proxy shares the pure endpoint and route parsers. Node test helpers
  live under `app/testing/`, outside the renderer's build roots.

Run [the build boundary check](development.md#build-target-boundaries) as well
as the backend graph audit; they measure different things.

### Session state ownership

`SessionManager` is the public entry for delivery and session lifecycle. It owns
live identities, active loops, preparation and state-write serialization. These
Project-local components are composed behind that entry. None imports the
manager, even for types; the dependency check enforces this direction.

| Component | Owns | Boundary |
| --- | --- | --- |
| [SessionCatalog](../src/sessions/session-catalog.ts) | Navigation cache, live/archive overlays, history and child listings | Reads current live rows on demand. An archive page is not an activation. |
| [SessionHistory](../src/sessions/session-history.ts) | Segment and fork reads, history projections, receipts and activation history | Resuming must retain unfinished tool calls. Group context and visible history are distinct projections of durable receipts. |
| [FollowUpScheduler](../src/sessions/follow-up-scheduler.ts) | Timer, in-flight drain, queued wake identities, claim and cancellation | A real message supersedes an unclaimed wake under the same state lock. The claim is saved before inference. |
| [WorkInboxCoordinator](../src/sessions/work-inbox-coordinator.ts) | Automatic kickoff retry, stamp reconciliation and notification acknowledgements | Revalidates assignment and isolation. Work storage owns durable facts; admission still enters the manager. |
| [TaskCoordinator](../src/sessions/task-coordinator.ts) | Task reports, review decisions, retry and in-flight report deduplication | Routes independent reviewer receipts through the live workflow binding, not a manual reviewer grant. Team lifecycle stays with `TeamDelegations`. |

`LiveSessionLinks` maintains ordered candidate IDs for execution keys, delegation
owners and durable team membership. Rebuild before startup finalization and
again if legacy mode migration changes ownership. Change links through the live
registry after persistence, not by mutating identity fields in place. A lookup
rechecks the current row. Duplicate keys retain first-match order; an archive
lookup on a live miss still prevents replay. Detail traversal reads each
parent's children as it visits them, not a transactional subtree snapshot.
Whole inventory, deletion safety and shared-history checks can still scan rows.

The manager owns *when* an input may start a task. `TaskCoordinator` constructs
and transitions the task record, publishing a new run only after saving it.
`FollowUpScheduler` stages plan and wake-receipt changes in the same write as
other self metadata. Omitting a plan and explicitly cancelling it differ.

Report recovery builds a reviewer-to-worker index from one live snapshot before
reading receipts. Persisted workflow changes update the index; a hit is checked
against live state. Terminal bindings still suppress late reviewer receipts.
After a report, only caller-settled fresh automations awaiting archival are
retried. Actual archival still checks child and external execution barriers.

Stopping cancels both timers and waits for drains and reports before teardown.
The components do not introduce another mailbox, inference loop or storage format.

### Local topology

```text
Browser / Electron renderer              External messaging platforms
          | HTTP + WebSocket                        |
          v                                         v
                 One Node backend (Main host)
  Shared gateway / project catalog / provider credentials / devices
              |
              +--> Project runtime A (flow below)
              +--> Project runtime B (same flow, separate state)

  Within each project:
  Hono gateway + channels --> AgentApp --> SessionManager.deliver
  Event routing / other sessions ------->      |
                                               |
                               Session / EphemeralSession
                                  |                   |
                            LLM providers         SessionTools
                                                      |
                                 host files/processes, VFS, MCP,
                                 browser, subagents, event services

  Session facts/output --> Bus notifications + outbound queue --> UI/channels

        File/SQLite state beneath that project's Home

Electron main, when used:
  setup + preload IPC + authorization + backend process supervision
  (not a second agent engine)

WIP extension:
  Main <-> authenticated device WebSocket <-> Child local executor
```

The backend runs directly on **Node.js 24.15+**. TypeScript development uses
`tsx`; backend production output is Node ESM. The Vue package uses Vite.
Electron launches that Node backend module in an Electron `utilityProcess`,
owned by the desktop main process rather than the renderer. There is no Deno compatibility layer or parallel Deno runtime
to maintain. Package scripts and `scripts/build.ts` own compilation/assets; do not infer
current packaging from the older compiled-sidecar proposals.

The backend build emits ESM modules and supporting assets under `dist/src`,
preserving relative paths. Its entry is `dist/src/index.js`; the shared script
worker is `dist/src/script-runtime/worker.js`. Electron packaging uses
`pnpm deploy --prod --node-linker hoisted` to include the built backend and its
runtime dependencies without relying on development-tree symlinks. The renderer
build emits `app/dist`.
The release command gates packaging on backend/Electron/Vue typechecks and
focused release tests, then verifies source-bound hashes of the fresh package's
resources and ASAR. See [release verification](release.md) for its exact limits.
Desktop utility processes stop on explicit application quit, not window close.
The eval child is the separate Node runner used by inline script execution, not
another long-lived agent authority.

### Composition root

[`src/index.ts`](../src/index.ts) is the stable, thin process entrypoint.
[`src/runtime/main/`](../src/runtime/main/) owns `startProjectHost` and
the `createProjectRuntime` composition factory:

1. Load configuration and initialize the canonical Project catalog. A new
   catalog starts Default with a fresh Home; old Homes are not imported.
2. Create the shared gateway, provider setup/authentication, device cluster,
   host diagnostics, and browser-port allocator.
3. For each catalog entry, create its immutable Home/configuration/scope and
   compose a separate Bus, `EventService`, provider aggregator, background-task
   manager, telemetry store, tools, VFS, identity, and eval bridge.
4. Initialize that project's folder registry and selected session store,
   `HandoffManager`, `ContextBuilder`, `SessionManager`, skills and agent types.
5. Mount its VFS and routes, register commands, messaging/delegation tools,
   schedules, and `LearningService`; start channels, watchers, and recovery.
6. Mount scoped project dispatch alongside shared host routes, then the
   frontend fallback. Start catalogued projects with at most three concurrent
   starts, independently tracking their ready/failed state rather than
   selecting one global runtime. Reserve persisted remote-workdir ownership
   before starting any Project. Startup-only channel migrations stay serial.
   Up to three independent Projects scan session ownership concurrently; remote
   reservations commit in catalog order even if an earlier Project fails.
   JSONL pointer reads validate each file as it arrives, but results and errors
   still follow directory order. Logs and state formats do not change.
   The Project validates the transferred startup snapshot in place, checks
   archive references live and still gives other callers isolated copies.

Each Project's realtime readers and publishers become available when that
Project is ready, without waiting for slower siblings. Main queues historical
statistics enumeration/backfill and the first due knowledge scan until all
initial Project starts settle. These tasks were already asynchronous; deferral
keeps them from competing with startup. At most two backfills and one initial
knowledge check run concurrently across Projects, including later starts and
retries. Live statistics writes are not deferred. Shutdown drops queued work
and the owning services drain running work before storage closes.

Project skill catalogs read at most 16 entries per batch; bundled skill and
Agent catalogs use batches of eight. Each batch drains before publishing its
results in directory order, including duplicate-name precedence. Mutable Agent
files still load after skills and just before watcher registration. A Project
cannot accept Agent input until its catalogs and session recovery are ready.

Interrupted-turn recovery skips settled sessions without recovery metadata.
For other durable sessions it reads backward (at most 1 MiB or 1,024 records;
JSONL starts at 16 KiB). A final assistant answer settles the turn; otherwise
recovery needs a boundary resetting the pending tool batch and establishing the
necessary audience, or the complete log. Empty or missing logs need no second
lookup. Startup prefetches at most four bounded tails at a time. Inconclusive
and archived sources use the regular reader; full reads, mutations and writes
remain ordered. Before applying a tail the manager rechecks session availability
and the recovery inputs. A recovery phase lasting at least 200 ms logs one
`[session-recovery]` aggregate with tail, fallback, write and event-loop counters.
Loop timing includes concurrent work; it is not disk latency. Recovery still runs
before readiness and never automatically resumes an interrupted turn.

The `channels` startup timing includes `channels-init`, `bot-discovery` and
`bot-wakes` so transport setup, BOT entry discovery and wake reconciliation
can be distinguished from session recovery. These are nested timings, not
additional phases to sum with the parent. Entry warmup shares a limit of three
concurrent inspections across all Projects in the process. Each inspection still
revalidates the deployment and uses its own restricted subprocess; discovery
results remain Project-local. The channel startup phase awaits all inspections.

Cron startup compares each job with a detached copy of its Workflow definition.
It does not clone unrelated run history or probe all source statuses for each job.

Main's local readiness still waits for the initial Project starts to settle;
it does not declare incomplete Project services ready. Invalid or unreadable
session storage isolates the affected Project, not the shared Main host. JSONL
and SQLite reads report malformed records rather than silently treating them as
missing sessions; original state and history stay untouched. Project status and
diagnostics explicitly report the storage problem. After repairing the data,
retrying the Project revalidates both stores and reserves its remote workdirs
before starting services. While any Project's session ownership remains
unverified, new remote-folder registrations and remote ownership changes are
blocked instead of assuming the unreadable records own nothing.
This fallback is limited to Project session storage; it does not replace invalid
host configuration, credentials, or the Project catalog with defaults.
Optional web-search
network discovery is deferred to the first search, and external channel
connections continue independently of local readiness. MCP startup registers
its lazy catalog; it does not connect every configured server.

Fixed-shape `[startup]` records report host/Project phases, completion/failure,
elapsed milliseconds and phase durations. They include no configuration values,
workspace paths, conversation contents, or error payloads. These timings separate
local store/recovery work from desktop process-launch overhead.

Electron validates these records through a bounded startup-only parser and
persists safe lifecycle/failure events and phase timings to
`<userData>/logs/startup.jsonl`. Project IDs become per-attempt numeric ordinals;
raw child output is not persisted. The current log and two rotations are each
bounded to 256 KiB. Recovery displays the failure category, runtime role and
elapsed time, and a main-window-only, argument-free IPC action reveals that
fixed log. Retry awaits failed-process cleanup. The readiness watchdog remains
15 seconds; the optimization removes optional network discovery from startup
rather than masking slow initialization with a longer timeout.

Shutdown is coordinated through a runtime handle: stop accepting work, stop
polls/sessions/channels/schedules/watchers, release browsers, drain node
connections, stop the gateway, and save cluster state. This is lifecycle
coordination, not a promise that all in-flight work is durably replayable.

`src/runtime/process-entry.ts`, `runtime-cli.ts`, `bootstrap-config.ts`, and
`startup-plan.ts` add explicit Main/Child startup and separate bootstrap data
from the ordinary agent configuration. The simple local `pnpm start` path
remains the primary way to run the agent without Electron.
Startup plans contain validated arguments and normalized configuration, not
descriptive service-name catalogs. Actual services are assembled by the Main
and production Child factories.

For `server start`, `--local-executor` enables Main task execution; without it,
the existing parsed `false` value now reaches all Project runtimes. Electron
persists the Main-only role-page choice (enabled by default) in setup state and
the launch profile. Legacy direct runtime callers that omit `localExecutor`
retain enabled behavior. The [coordinator execution policy](../src/execution/coordinator-policy.ts)
enforces an identity-based allowlist through base and session tool registries,
including cloned registries, plus an importer gate before executable tool
initialization. Explicit Child shell/filesystem routes remain available; local
shell/Node, unreviewed executable tools, and Quick Action runs fail closed, with
no automatic remote placement or Main fallback. Main does not advertise a shell
capability when disabled. This is not process isolation: Main storage, network
operations, installed search helpers, provider/auth/channel infrastructure and
owner-driven configuration discovery remain active. See
[desktop setup](using-shadow.md#desktop-setup-main-or-child) for user-facing
behavior and remote-execution limitations.

The Child lifecycle starts credential validation, local executor lifecycle
management, the Main connector, and an optional authenticated loopback control
listener in that order; shutdown and partial-start rollback reverse the
successfully started services. Workdir and node operation support is supplied
directly to the connector, not hosted in an empty registry service. No placeholder service
is created for artifact staging or for an absent local control listener.

## Projects: ownership, storage, and routing

Project owns a runtime and its data. Folder/Repository names the file resources
within it. Work holds optional shared goals and notes within that Project,
not another runtime or isolation boundary. Ordinary conversations need no Work record.

### Ownership is not presentation

[`ProjectCatalog`](../src/projects/catalog.ts) persists stable IDs and
renameable names. New IDs derive from the initial name (lowercase Unicode letters
and numbers separated by hyphens, up to 32 characters). Reserved names, retired
IDs, and collisions add a random four-character suffix. Names without usable
characters get an eight-character random ID. Renaming never changes the ID or
moves the data. The built-in `default` and existing UUIDs remain valid without
migration.

New Web conversations use `web:chat-` followed by 12 random lowercase letters
and digits. Treat IDs as opaque: existing conversations and retries with legacy
UUID request IDs keep their original addresses. This does not change channel
addresses, task IDs, message IDs or physical segment numbering.

[`ProjectsWorkspace.vue`](../app/src/components/ProjectsWorkspace.vue)
renders all project groups together and retains conversation resources keyed
by project and session; there is no global project switcher. Changing
the visible conversation does not move a runtime, draft, bot, or learning job.
Project settings expose General, Models, Bots, and Learning; Providers and
Nodes remain App-level views.

A project owns Home, session history and continuity, folder membership,
context/memory/identity, learned skills and agent overrides, MCP/browser state,
events/cron, background work, bots, learning, and scoped diagnostics. These are
separate service instances, not just `projectId` labels on a shared mutable
session manager. Built-in instruction assets can be reused read-only.
**Automations**, Chats, and folder/repository rows are UI groupings inside a
project, not independent ownership or authorization boundaries.

Each session persists `projectId` and at most one `folderId`.
[`SessionManager`](../src/sessions/session-manager.ts) validates project
membership for folder/workdir references, parent/child/report links, messages,
fork/call context, and yield handling. An agent cannot address another
project's history, fork, or message target through these APIs. Scoped VFS
views do not expose the host catalog as cross-project conversation data.
Local folder ownership is checked centrally after directory canonicalization:
another project's identical or parent/child-overlapping folder is rejected,
including clone destination reservations. Same-project directory rules
remain unchanged. Files stay in their registered folders.

Folder membership can be removed or moved through the owning project's
folder API and folder-row menu. A move creates a new folder identity in the
destination; neither operation transfers files, conversation history, or
learned knowledge. Retained source conversations cannot keep using the former
folder workdir, including after moving the folder back. Busy checks conservatively
cover the source project, not only the selected folder. Overlapping folder
registrations can prevent a safe transfer. Unconfirmed remote termination remains
durably blocked across restart, without automatic recovery. Retired folder
identities prevent removed membership from being reused.
This is not a project migration or a filesystem move.

Shared provider connections/credentials are merged into project configs.
Model defaults, quick-model choice, temperature and reasoning settings resolve
from conversation overrides, then project overrides, then App defaults, then
built-in defaults. Unset project fields are not materialized on disk; explicit
choices from existing records are retained.
[`ProjectConfigStore`](../src/projects/config-store.ts) excludes
provider credentials from its persisted file and rejects attempts to change
shared connections or relocate Home through the project config endpoint.
Devices and pairing are shared; visibility of a device alone does not assign
its folders to every project.

Identity observations also retain the source bot address.
[`userlink verify <channel> <senderId> [targetBotInstanceId]`](../src/tools/shell-commands/userlink.ts)
selects an observed target in the same project; ambiguous targets require
the bot selector. Confirmation checks the pinned project, bot, platform,
conversation, and sender instead of guessing a same-platform bot. Default's
unscoped legacy profiles and confirmations remain available without a Connection
address. A Connection cannot inherit them by setting `legacySessionId`; it needs
its own observed address and a fresh challenge. Unknown or ambiguous targets
fail explicitly before sending a challenge.

This is enforced application ownership, not team/RBAC isolation or host
confinement. Local exec, script imports, MCP, and external processes still run
with host-user permissions. No whole-project move/merge/delete, cross-project
knowledge sharing, cross-project coordination, or separate process sandbox is
provided by this catalog.

### Actual storage

The [Main host](../src/runtime/main/) uses the explicit application `dataDir`;
standalone callers fall back to `agent.workspace`. Pure helpers in
[`data-paths.ts`](../src/utils/data-paths.ts) and
[`projectPaths`](../src/projects/contracts.ts) define the canonical layout:

```text
<dataDir>/
  app.json                           shared application/provider settings
  projects.json                      catalog, schema version 2 unchanged
  devices/                           Main registry and device network settings
  telemetry/host.db                  host-only diagnostics
  projects/<id>/                     Project Home (default is a stable ID)
    config/
      project.json                   Project settings, no shared providers
      bots.v1.json                    private bot-instance configuration
      skills/  agents/  SOUL.md       project-owned learned content
      # Former BOT resource/configuration paths are not read by directory runtime.
    authoring/                        compatibility: credentials, grant receipts, inbox state
    bots/<botId>/                   current/, previous/, data/, history.git/; metadata outside source
    bots/runtime/discord-security/    mutable Discord security/memory state
    memory/                          wiki, identities, logs and indexes
    state/
      sessions/                      JSONL and/or SQLite history
      work.sqlite  conventions.sqlite
      events/  cron/  learning/  io/  microapps/  browser/
      telemetry/otel.db
    workdirs/<safe-session-id>/      managed working directories and uploads
    cache/mcp-tool-index/            rebuildable tool catalog cache
    tmp/                            shared scratch, public .tmp alias retained
```

No empty top-level `workspace` or `.projects` suffix is created. Internal
logical path aliases map service readers/writers to the same layout; ordinary
relative tool paths still resolve from the effective working directory, not
Project configuration. Registered external repositories and remote capabilities
are not moved. Browser profiles, I/O artifacts, Micro Apps, and learning state
are durable data, not disposable caches.

The workspace system prompt distinguishes session draft storage from durable
file delivery. An explicit user destination wins; otherwise finished files go
to the selected Folder, or, for chats without a Folder, a `Shadow` subfolder
of the appropriate OS user directory (Documents, Pictures, Videos, Music or
Downloads). Desktop is opt-in. Agents must discover actual paths on the execution
device, respect permissions and existing files, and verify saving before claiming
delivery. This is prompt guidance, not an automatic export, retention guarantee,
or change to session directory creation/deletion. Internal uploads and drafts
remain in session-managed storage.

[Session cleanup](session-retirement.md) is an ordinary disabled fresh automation
installed once in the Project's persisted cron jobs, not a dedicated runtime
scheduler or config lifecycle. It uses the normal automation controls,
`CronDispatcher`, `SessionManager` loop and JSONL/SQLite run history. Its granted
`session_retirement` tool owns domain inspection, freshness/ownership checks and
verified preservation. Newly sealed conversations move into an independent
[SQLite cold archive](session-archive-storage.md): lightweight indexed directory,
versioned state snapshots and independently compressed raw-record blocks in a
worker. Verified publication precedes active state/log removal; a durable pending
transfer handles interrupted cleanup. Cold archives are read-only, queried by
cursor or exact ID/range, and never loaded into the ordinary session startup or
navigation maps. Legacy reversible retirement receipts are not bulk-migrated.
Five-day user inactivity remains eligibility, not completion evidence. There is
no automatic archive sweep or history purge at startup. Legacy retirement config
is inert; enabling the ordinary automation still requires explicit opt-in.

A retained Project layout marker supports bounded access to historical absolute
paths under that same application's old managed Home; arbitrary remote paths
and external repository paths are never reinterpreted. Historical migration
commands are no longer shipped.

Copilot credentials remain in their existing host/profile location. Child
credentials use protected storage, and Main registry files live in `devices/`.
Current JSONL and SQLite records keep distinct `projectId` and `folderId`
ownership; unsupported formats fail rather than reinterpret old IDs.

### Routes, failures, and scoped services

[`gateway.ts`](../src/projects/gateway.ts) exposes:

| Surface | Scope |
| --- | --- |
| `/api/projects`, `/api/projects/:id` | App catalog list/create and rename |
| `/api/projects/:id/status`, `/retry` | Project startup state and explicit retry |
| `/projects/<id>/api/...` | Project sessions, folders, bots, config, learning and content |
| `/projects/<id>/v1/...` | Existing project telemetry/compatible API suffixes |
| Root provider setup/discovery and device routes | Shared App services |
| `/host/v1/...` | Separate host diagnostics |

The base is `/projects/<id>/`, **not** `/api/projects/<id>/api/`.
Frontend content clients preserve the existing `api/...` and `v1/...` suffixes;
Project-scoped HTTP and file URLs, live topics and conversation cache keys
include the owning Project. The live socket URL itself is host-wide.
Legacy unscoped content routes dispatch to `default`, not to the
current UI selection. Old chat/agent/log routes similarly redirect to Default.
Existing gateway authorization still applies; a route prefix is not a new
multi-tenant login system.

The host tracks each runtime as starting, ready, or failed. A failed runtime
returns `503 project_unavailable` for scoped content; catalog status/retry
remain available, and [`ProjectGroup.vue`](../app/src/components/ProjectGroup.vue)
shows its startup error/retry without disabling healthy groups. Failed partial
startup cleans up owned resources. Host initialization failures occur
earlier and can still prevent host startup. Shutdown stops project
producers/sessions and flushes/closes owned services before releasing shared
gateway/device/telemetry infrastructure; in-memory work is not crash-durable.

[`LearningService`](../src/agent/learning/service.ts) owns scheduled learning gates, dispatch cancellation and status at
`/projects/<id>/api/learning`. Enabled/interval settings apply live.
Its managed fresh jobs run on the project's `CronService`, rather than
independent learning timers.
`lastDispatchedAt` means dispatch acceptance, not that a learning agent completed
or successfully wrote knowledge. [`otel/runtime.ts`](../src/otel/runtime.ts)
routes spans/logs to an explicitly bound project scope; unscoped host
diagnostics use a separate store rather than broadcasting into every project.
[`EvalBridgeRuntime`](../src/script-runtime/bridge.ts) and remote job IDs are also
project-bound; this does not sandbox the code they execute.

### Remote folder ownership and upgrade boundary

Project composition wires
[`RemoteFolderOwnership`](../src/folders/remote-ownership.ts) into the folder
registry and [`remote-session-routes.ts`](../src/sessions/remote-session-routes.ts).
New remote-session creation registers or reuses a project-owned remote
folder, then persists its `folderId` and opaque node/workdir workdir
reference. `POST /projects/<id>/api/sessions/remote` accepts `nodeId`,
`workdirId`, and an optional UUID `requestId` for retry-stable session
creation; it does not accept an execution path. A reused request ID targeting a
different resource is a conflict.

For a reopened registered-folder draft,
`POST /projects/<id>/api/folders/<folder-id>/sessions` accepts an optional
`{requestId: UUID}` object; an empty body remains compatible. It verifies the
saved remote folder identity before creating a session, rather than reselecting
its node/workdir. Concurrent requests and retries after a lost response reuse
the same persisted conversation; a request ID already bound to another folder
returns a conflict.

[`CapabilityWorkdirIdentity`](../src/execution/capability-workdir-identity.ts)
implements the advertised Child operation `workdir.identity`. It resolves the
configured root on Child using `realpath`, then hashes filesystem device/inode
identities for the root and its ancestors. Main validates the bounded
[`WorkdirIdentityV1`](../src/execution/workdir-identity.ts) response and checks
same-node root/ancestor overlap in the host catalog, rejecting cross-project
identical, aliased, or nested folders. Remote display paths remain display-only,
never inputs to Main's local filesystem. A filesystem without stable directory
identity fails explicitly rather than guessing ownership from its path.

Startup reserves legacy remote workdirs from **both JSONL and SQLite** for
Default. Both direct registration and registered-folder `requireAvailable`
revalidate every saved claim and folder on that device. An unavailable or
retargeted **other** saved resource can block not only new registration but
also opening a new session in an existing folder or accessing its
resources through those registration/ownership-refresh paths. These checks
intentionally fail closed until the affected resource is restored and revalidated;
they never fall back to Main. Ordinary existing-session and per-call Folder
execution instead verifies only the selected target against retained ownership
facts, so an unrelated offline resource does not suspend a healthy target.
Read-only identity queries do not leave durable process reservations after a
connection failure. Existing session records remain preserved.
Migrated existing sessions retain their exact references and historical records.
Remote execution now requires `workdir-execution-v2` on **both** Main and Child;
an older peer explicitly requires an upgrade for all remote operations, including
existing sessions and reconciliation. There is no executable V1 downgrade.
A compatible Child still needs the operation-specific capability (for example
`workdir.identity` for registration). Deploy updated Main and Child and reconnect;
this code migration does not restart running instances or establish release readiness.
The [execution model](execution-model.md) describes Device/Folder/session workdirs,
lightweight operation support, direct access checks and storage-only legacy adapters. An unavailable device/workdir returns
`503 remote_workdir_unavailable`. Native test execution is not an upgrade or
restart of already-running Child processes.

[`FolderService`](../src/folders/routes.ts) routes registered remote folder
file listings, UTF-8 text previews, bounded raster image previews, and Git
status/diffs through Child, including folder browsing before a conversation
exists. The folder `/raw` endpoint uses the existing `filesystem.read` image
operation for PNG, JPEG, GIF, and WebP (at most 5 MiB and 25 million pixels) and
serves the validated MIME type. Other raw formats and all remote `/static/*`
requests remain `501 remote_raw_unavailable` in
[`remote-files.ts`](../src/folders/remote-files.ts); alternate text encodings
and remote cloning remain unsupported. Errors never select a Main-local folder.
These changes do not alter pairing or add per-operation approvals, OS isolation,
cross-node filesystem identity guarantees, or distributed release readiness.

## A message from input to response

1. **Route external input before Session entry.** Authenticated platform adapters
   and `ChannelManager` validate source/Project/connection authority.
   `channels/input.ts` encodes admitted messages into the generic `input/router.ts`
   envelope (source identity, kind/topic, payload, correlation and optional reply).
   One `InputRouter` matches Web, Personal and Service against host listeners;
   there is no direct-target override or payload-installed listener. Web Request
   authentication precedes state/configuration changes and new-chat preparation;
   only the exact prepared live Session identity yields a Web listener. This lookup
   neither enumerates Sessions nor reads BOT packages. Personal and Service routes
   query a Project-local selector index by source, kind, topic and verified parents.
   Deployment integrity and Workflow execution state remain live checks, not cached
   authority. No listener means no handler or fallback, and different matching
   handlers conflict rather than fan out.
   Service inputs route a lazy platform strategy to a deployed BOT listener;
   the selected BOT handler, not the adapter entry, executes business triggers,
   processors and optional authorized classifiers before selecting/creating/waking
   a Session. Discord security admission may precede routing, but never executes
   that business strategy. Buffered/recovered processor attempts reacquire this
   handler scope before running stored code. QQ/Feishu receive configuration is
   binding-owned (`trigger`, default `mention`) and passed read-only by the selected
   BOT; Service connections do not supply business trigger settings. Personal
   strategies also run after matching the assigned inbox listener, retaining their
   ordinary configuration. Selected Session/BOT handlers recheck live source,
   listener and receipt permission; Web/Personal are never a Service fallback.
   `AgentApp.receiveChannelMessage` then translates accepted channel
   messages into `SessionInput`, preserving legacy IDs and native reply/thread
   addresses. [External input routing](input-routing.md) describes migration and
   the host-only program-signal extension point; no new connector is implied.
2. **Handle channel commands.** `AgentApp` tries the slash-command dispatcher for
   ordinary channel text, retaining its existing admin checks.
   Commands such as `/help`, `/config`, `/status`, `/sessions`, `/compact`, `/clear`,
   `/dump-prompt`, and `/learn` can respond without an ordinary agent turn.
   Command admission initializes session identity and Main-owned session data,
   without creating external folder paths or interpreting remote display paths.
   Results are persisted as non-message `command_result` records in both stores,
   returned separately as `commandResults` by display-history APIs, and delivered
   as typed web receipts (also included in the send acknowledgement). They do not
   enter provider history, inherited fork context, or channel-message fanout.
   Other channel adapters retain their ordinary textual command response.
   Event and other-session inputs do not pass through this command boundary.
   Retry is a typed control, not another copy of the user's content.
   `/clear` serializes with input admission, requires an idle persistent session,
   refreshes its installed agent definition, retires its in-memory context/tools,
   and persists an empty next segment without invoking handoff or the provider.
   Logical identity, locality, lineage, and old logs remain unchanged. Fork
   inheritance applies only to segment zero. Both stores persist `contextResetAt`,
   which excludes older transient memory from prompt injection without deleting
   files or long-term conventions. The next turn builds a new prompt/tool overlay.
3. **Accept into a session.** `SessionManager.deliver(sessionId, input)`
   restores/builds state and history,
   resolves the agent type and workdir, builds context, and supplies the
   session-specific tool overlay, and admits the input to that session's mailbox.
   Its receipt means accepted in this process, not model completion or durable
   persistence. Preparation/admission errors reject the directed caller; web
   requests do not return a successful acceptance for those errors.
4. **Build the message.** `agent/message-builder.ts` converts inbound text,
   explicit user/session/event provenance and supported media into provider-neutral
   **user-role** messages. Sender prefixes and arbitrary metadata do not select
   roles, urgency, or command privileges. The execution context carries logical and physical IDs, effective
   cwd or remote capability, tool overlay, model settings, and an abort signal.
5. **Run the LLM/tool loop.** `BaseSession` calls `LLMProvider.chat`, persists
   assistant messages and usage/reasoning, and emits response/tool activity.
   Tool calls are grouped according to read-only metadata: compatible read-only
   calls can run together; other calls are sequenced. Results are appended as
   paired tool messages before the next model call.
   `ask(kind="decision")` holds that tool call while `SessionManager.yields` waits for a
   correlated human/parent answer or a configured default timeout. No separate
   provider loop is created; parent requests enter the normal session mailbox.
6. **Finish or continue.** No tool calls ends the turn. A context-limit response
   can trigger persistent-session compaction and retry; ordinary errors and
   cancellation follow the session error path. A real `session.turn.finished`
   fact records completed/failed/cancelled status. Independent outbound projections
   retain the channel/web response format; `done` is a display boundary, not the
   source of domain completion.

```mermaid
flowchart LR
  Channel["Authorized channel / web entry"] --> Router["InputRouter: source / host listener / single handler"]
  Router --> Handler["Selected BOT or Session handler: live permission checks"]
  Handler --> Ingress["AgentApp channel boundary"]
  Ingress --> Delivery["SessionManager.deliver(target, typed input)"]
  Producers["Internal cron / background completion / domain reports"] --> Events["EventService: match / dedupe / debounce"]
  Events --> Delivery
  Messages["Other session: message tool"] --> Delivery
  Delivery --> Mailbox["Target Session mailbox"]
  Mailbox --> Turn["Agent / provider / tool loop"]
  Delivery -. "accepted fact" .-> Bus["Bus notifications"]
  Turn -. "turn finished fact" .-> Bus
  Turn --> Output["Outbound projection / explicit channel queue"]
  Output --> UI["Channels / HTTP + WebSocket"]
```

External channel input is no longer republished through EventService. Old
`channel.message`/`channel:` subscriptions receive no feed; new ones are rejected.
Delivery is never republished as `message.inbound`. Internal runtime/memory events
and session cron keep their existing directed/EventService paths.
`InputEnvelope` is source-generic; `SessionInput` separately represents admitted
mailbox inputs and reply addresses. These are in-memory contracts, not a new
storage format, public producer API, durable queue or deduplication guarantee.

This is an iterative conversation loop, not a durable workflow DAG. The common
loop still consumes completed `chat` responses. During interactive Web and
Web-owned task inference, `GenerationDraft` observes public text, explicit
reasoning summaries and tool progress. Responses and DeepSeek Account already
receive SSE; Chat Completions and Anthropic request SSE for these previews and
can consume a JSON reply to the same request. The preview does not execute tools,
feed prompts, update history, produce ordinary channel messages or issue requests.
HTTP retries and native media continuations start distinct attempts. Only a
validated completed response goes through the existing normalization, tool,
usage, persistence and outbound paths. Non-Web channels, calls, automatic work,
self-checks, compaction and internal inference do not publish drafts.

The live chat topic carries `generation` snapshots, sequenced deltas and
clear/reset events. Preview traffic is outside the replay journal and projection
invalidation fence. Authorized conversation opens and reconnects synchronize
from the current session's in-memory snapshot. Clients ignore stale attempts
and do not splice text across a sequence gap. The first chunk is immediate;
later batches are coalesced over 80 ms, with periodic full snapshots. Preview
limits (UTF-16 units) are 65,536 for text, 8,192 for summaries, and 4,096 for
`write.content` per tool, with up to 16 tools. Write previews can include a
validated basename and a line count, never the full argument object. The client
adds view-only rows to the mounted tail, not to history or search. Stable keys
preserve the bubble and tool group through confirmation. A committed clear can
bridge up to 1.5 s of delivery delay; abort, retry and reset discard immediately.
The live renderer reuses settled Markdown blocks, emits only inert nodes and
paces text locally without delaying the authoritative event. The final answer is independent
of these display limits. Provider timing observations are stored as optional
fields on the existing model usage attempts, never as per-token records.

The renderer uses an application-owned, per-Main connection pool
(`app/src/live-client.ts`, `app/src/composables/useLiveClient.ts`). Its
[ticketed WebSocket](realtime-protocol.md) multiplexes project-qualified chat,
session invalidations, logs and spans; cached Vue panes own subscriptions, not
sockets. Backend publisher leases attribute events to their owning project.
The host and standalone Main integrate the same shared transport. Retired
per-chat, per-request and standalone telemetry APIs return HTTP 410.

The wire contract is `src/realtime/protocol.ts` and `src/realtime/subscription.ts`.
Clients update the desired topic set in place. JSON frames carry epoch/sequence
cursors, ordered events, subscription acknowledgements, scoped resets and
heartbeats. A failed catalog Project's topics are marked unavailable; healthy
Projects keep receiving updates. A successful retry resets the affected topics
on the existing connection. Replay and client queues are bounded; slow consumers
disconnect rather than growing an unbounded server queue.

Web, Electron and mobile use authenticated `POST /api/live/ws` followed by a
WebSocket upgrade on the same path. Upgrade clients and Main together; there is
no SSE fallback. Mobile uses its paired bearer for the POST only, not as a
WebSocket subprotocol. The dedicated phone listener requires a one-use ticket.
The Main owner socket requires owner authentication; the approved desktop
Child obtains its ticket via the scoped workspace grant. Main checks each
topic and closes the device socket when approval ends. Clients deduplicate
replayed cursors per topic, reconnect with bounded backoff and detect half-open
connections with a heartbeat watchdog. When `conversationOpen` is advertised,
switching a current logical conversation uses one `openConversation`
update on the shared socket. Its acknowledgement couples the recent display
history and scoped resource summaries to a journal cursor before incremental
chat events. Parallel panes keep independent subscriptions. Expired cursors
require fresh snapshots. HTTP remains available for authorized recovery reads.
Physical segment paging, Diagnosis, media, full task panels
and mutations retain HTTP. Provider model catalogs are Project resources, not
conversation snapshots. Presence uses the same negotiated socket where
available; disconnected reports are not replayed and the existing freshness
window still applies.

Snapshots and invalidations are coalesced; hidden idle chat panes do not render token updates
or retain individual network connections. A hidden submitted request can retain
its shared subscription to observe completion.
Execution cards also observe the owning project's sessions topic and
coalesce logical-summary refreshes; metadata-only call-wait changes update mounted cards
without reloading the conversation or discarding its draft.

This is not a durable token-event ledger. Replay is bounded and in memory.
After a Main restart or replay gap, committed session history is authoritative;
temporary generated output may be replaced during reconciliation. Reconnecting
the UI never re-admits a command or implicitly resumes interrupted execution.
The host-wide `projects` topic invalidates the project catalog after committed
creation or rename. Session phase transitions, blocking-call waits and yield
changes publish complete per-session `activity` replacements on the owning
`sessions` topic. Valid replacements update the shared activity state locally;
malformed or unhinted notifications revalidate the lightweight stages snapshot.
Unknown session IDs revalidate the summary directory, never infer existence from
activity. Committed
session creation, metadata/configuration changes and deletion invalidate the summary.
Runtime startup also resets affected subscriptions once its HTTP routes are ready.
The renderer's `project-live-state.ts` shares one catalog per host and one logical session summary
and activity snapshot per Project/scope across chat panes, sidebars and notification
sounds. Reads start on subscription and subsequently on invalidation, explicit
refresh or reset; reconnect recovery also refreshes these snapshots even when
the cursor is replayable, so failed HTTP reads cannot leave them stale.
Bursts coalesce and changes during a read get one serialized
follow-up. Reset/disposal abort obsolete reads. There is no periodic HTTP polling
of `projects`, `summary` or `stages`, including when a notification monitor keeps
the shared state alive on another page. Snapshot failures remain visible until
retry, a new event or reset; they are not presented as empty successful state.
`GET /api/sessions/stages` returns a full sparse `{activity: { [sessionId]:
{stage?, waitingForCall?, activeRequestId?, recovery?} }}` replacement. Default
`inactive`, `false`, and absent request/recovery fields are omitted; a session
with only default activity has no entry. `idle` remains explicit and distinct
from `inactive`. The logical summary is the existence directory: only its rows
receive missing-entry defaults, regardless of which initial HTTP read finishes
first. Summary insertion/deletion updates that projection without requiring an
activity-body change. Missing entries in a successful activity replacement clear
old busy/request/recovery state; failed reads retain errors and prior state.
Per-read live overlays win over in-flight HTTP responses, including 304 cache
reuse. The HTTP cache remains the server representation, not the live overlay.
Frontend and backend deploy together; there is no old four-map wire fallback.
Summary revalidation optionally negotiates row deltas with
`Accept: application/vnd.shadow.session-summary-delta+json` and an exact
`If-None-Match` base. An unchanged representation returns 304. Otherwise Main
returns either the full `{sessions}` body or `{delta:1, base, upsert, removed}`.
The inventory is a set keyed by sessionId; deltas never carry `order`, including
insertions and deletions. Main canonicalizes rows by sessionId before hashing and
serializing, so enumeration-only changes return 304, not spurious patches.
`upsert` replaces whole rows (including removed fields). Frontend/backend deploy
together; readers reject the retired `order` field rather than maintain a second
protocol. The response ETag identifies the complete result, not the patch.
Readers validate the request's captured base and reconstructed inventory before
replacing their cache. Generation checks prevent concurrent or aborted reads from
overwriting newer cached bases. Reconnects revalidate the same authoritative
endpoint, including deletion recovery. Duplicate/blank removal IDs, unknown
removals, duplicate upserts and overlapping removal/upsert IDs are rejected
without replacing the validated base.

The frontend normalizes both full and patched summaries by lastActivityAt descending
(missing/invalid times use zero), then sessionId in code-unit order. Sorting precedes
`folders-sidebar.ts` tree projection, making roots, siblings and cycle fallback
deterministic while keeping parent/child adjacency and field-based ownership.
Bot/automation groups, Discord history/label projection, service-group first-match
and reference menus therefore consume client-normalized order, not wire positions.
Existing explicit sidebar draft/folder sorting, quick-open Project/title ranking
and Discord post sorting remain unchanged. Chat restoration, workbench and history
lookups retain their ID-based selection. Deletion, recreation and relationship
upserts rebuild the projection from the complete resulting set. A single validated
replacement with an unchanged parent can instead move its contiguous subtree
in an immutable array. Changes to membership, topology, locale or ambiguous
ordering take the full path. On the server each inventory still checks all live
dependencies. Only identical detached row references can shortcut the WS diff
or allow a hash checkpoint to resume the exact wire revision from an unchanged
prefix. No update event or cached version grants access.

Each sessions API plugin retains at most eight historical representations with a
16 MiB serialized-body budget; history is scoped by Project and exact URL. A
missing/evicted base, runtime restart, legacy client, or patch larger than the full
body falls back to full JSON. Legacy servers ignore the Accept preference and
continue to work, without a new CORS request-header requirement. Gzip responses use
weak validators; a single weak base also selects its corresponding delta history.
Both 200 and 304 responses vary on `Accept` and `Accept-Encoding`.

`GET /api/sessions/summary` (also `?scope=full`) remains a complete inventory for
unparameterized callers. The shared navigation reader explicitly requests
`?scope=navigation`: it omits terminal historical fresh-automation branches, not
ordinary tasks/calls or chats. It retains the latest run per job, nonterminal or
waiting/background-active rows, and transitive delegation/context ancestors of
all retained rows. Unknown statuses stay visible. A `sessionIds` selection is
exact (at most 32 IDs), even with navigation scope; it does not apply lazy filtering.
Unknown scope values return 400. Scope/query URLs bind validators and delta bases
independently, so a full baseline cannot patch a navigation inventory or vice versa.

Historical runs remain browsable through the existing automation catalog and
Conversation history menu. `GET /api/automations/:id/runs?offset=0&limit=30`
returns `{runs,total,offset}` (limit 1–100); the existing history reader loads pages
on demand and locates deep-linked old runs without retargeting them. Quick Open
shares the live navigation snapshot on open. Blank queries retain ordinary-root
results; a nonempty title search fetches full summary once per searched project
per dialog (retryable on failure) and also includes explicitly
labeled automation runs, opening their saved session with its automation owner.
Unrelated task/call results remain excluded. Each Project keeps independent
loading/errors/retry; close/project changes abort obsolete requests and full
results never replace the reduced navigation cache.

The summary endpoint reads archive pages once rather than re-reading each archived
state during enrichment (including the unnamed-title fallback). Its manager-local
archive snapshot has a 16 MiB serialized-state admission limit and is invalidated
by a transactional SQLite archive-only revision. Triggers cover archived inserts,
updates/deletes and transitions to/from the archive across connections, for both
JSONL and SQLite stores; fresh active writes and ownership claims do not invalidate
it. Read-only legacy databases without the revision table conservatively fall back
to `total_changes()`/`data_version`. Stores without a revision token remain uncached.
Live state is overlaid on every request; archived executions are never hydrated
into execution maps. A write crossing a paged read prevents caching that read.
A separate 16 MiB derived-row cache pull-validates detached navigation inputs,
resolved inference defaults, call/yield/input waiting state, cron targets,
background owners and the resolved context parent on every request. It compares
only projected metadata, not serialized full execution states: working context,
task records, token accounting and automation prompts are excluded. Nested input
mutations still dirty the row; only changed rows are cloned/serialized for admission. It does not rely on notification delivery
or TTLs. Rows are detached from mutable runtime objects; deleted rows are pruned on
full reads. Empty unnamed logs are not cached, so a first user message remains
visible even before a metadata update. Unchanged rows avoid log reads and enrichment;
immutable transport rows reuse serialized JSON, and unchanged ordered identities
reuse the body and ETag before returning 304.

For QQ, Feishu and WeChat inboxes the inventory lazily indexes current BOT
assignments once per pull. It reads service inference settings or the personal
role name, not prompts or executable tools. Disabled or missing assignments
produce `inferenceDefaults: null`; this index never authorizes a turn. Discord
uses a separate lazy snapshot of verified bindings and caches only inference
settings per Agent for that pull. Exact channels, inherited threads, DMs and
observations use the same location selection as execution. No execution policy,
permission or tool set is issued from the display snapshot. The next pull and
actual execution independently recheck live configuration.

The shared frontend reader ignores history-only and Work-only invalidations for
summary, while metadata, activity-invalidation, schedules and background-owner
hints still refresh it. Unknown/legacy hints remain conservative. Direct activity
payloads continue to update their separate overlay without summary HTTP reads.
`pnpm exec node --import tsx src/sessions/summary-read-model_bench.ts 10000` runs
an in-memory synthetic cache-operation comparison against full-state fingerprints
(cold, unchanged, single-row and token-accounting churn); it is not an HTTP latency
benchmark and never reads production runtime data.

This is not an O(1) inventory API: every request still scans projected metadata,
resolves defaults and context ownership, and checks runtime dependencies.
An actual archive revision change still rereads archive pages;
oversized archives safely bypass caching. Changed responses still join/hash the full
body for the requested scope, and the renderer still reconciles that complete
ordered view. Navigation filtering reduces initial rows and transfer bytes, not
archive scanning complexity. Full historical search intentionally still loads the
full inventory on demand. Deltas contain changed/removed IDs only, not an order list.

Not every other resource has push hooks: Nodes still use visible-only polling,
and provider configuration uses ordinary bounded HTTP reads.

Other renderer resources have bounded, resource-specific recovery rather than a
blanket retry-on-error policy. Project-qualified `resources` live notifications
carry only `{event:'invalidate', resource:'interactions'|'service-groups'|'automations'}`;
they contain no credentials or approval authority. Bot setup, credential entry,
publication review and connection-probe transitions invalidate interactions;
discovery observations, Bot inventory and deployment changes invalidate service
groups. Automation inventory/configuration changes, execution lifecycle and
relevant automation-session changes invalidate the automation resource. Runtime
execution notifications do not also invalidate the entire session graph merely
to update the automation views. HTTP snapshots and explicit, revision-bound
approval writes remain authoritative. Reads do not publish invalidations unless stored state actually
changes, avoiding read/notification loops.

`live-resource-refresh.ts` coalesces notifications and uses host-qualified live
health: healthy connections have no periodic resource reads; disconnected hosts
use a 30-second fallback, with reset/reconnect resnapshotting. The shared
`initial-live-snapshot.ts` gate registers subscriptions before the initial HTTP
read: readiness opens one initial snapshot, covering pre-ready invalidations.
If readiness is delayed or fails, a 750ms fallback opens HTTP discovery without
waiting indefinitely; later readiness triggers a catch-up read. Real changes
during a read and later resets/reconnects still refresh rather than being hidden
by a time-based cache. Disposal cancels readiness/timers; callers own visibility
and HTTP cancellation. `interaction-resource.ts` shares non-secret publication and
probe GET envelopes per pool, API base and Project, while writes and credential
inputs stay local to each pane. An in-flight invalidation queues a catch-up read.
After the last pane releases a publication/probe envelope, its Project-scoped
cache keeps observing invalidations without issuing HTTP reads. A new pane can
reuse a still-valid envelope; changes/reset/reconnect mark it dirty. A 60-second
idle timer only reclaims the cache and subscription, not establishes freshness;
pool disposal also clears caches, timers and pending HTTP work.
`automation-catalog.ts` uses resource notifications rather than a 20-second
poll or unrelated session changes. It shares the same readiness gate and
connection-health fallback, preserving explicit reload and in-flight catch-up.
`service-groups.ts` similarly shares one resource for equal pool, API base,
Project and filter keys, pauses reads while hidden, and aborts/releases it with
its last active consumer. Hidden-to-visible transitions resnapshot; unrelated
resource events do not refresh these lists. Discovery retention is filtered on
the next snapshot; elapsed retention alone does not run a background scanner.
Direct external edits to deployment files do not emit resource notifications;
managed deployment changes do, and a later explicit/visibility/reconnect read
reconciles external edits.

Computer discovery stops passive reads after an authorization denial in the same
connection/session scope; it does not weaken the local-owner gateway boundary.
Session-specific background/work discovery treats a confirmed missing session as
terminal for automatic refresh until explicit retry or identity reconciliation.
Project catalog/graph/activity readers share the readiness gate and show loading
while waiting, rather than flashing an empty successful list. Pane activation
ensures a cached snapshot is loaded; explicit reloads and real invalidations still
refresh it. The session Work chip follows matching session invalidations and
completed-turn reconciliation, not graph revision counters or pure activity
updates.
Desktop attachment reveal obtains its signed proof on user action, not once per
historical attachment during rendering. A displayed attachment is not a grant to
read arbitrary local paths: SNS/private-upload and remote-workdir media limits
remain in force.

The I/O host registers a capture client only when preparing input and renews its
client heartbeat during prepare/owned capture, including while hidden. Idle
views use I/O live invalidations, with a 30-second list fallback only while the
host is connecting, reconnecting or in error (paused while hidden and idle).
Background task inventories use the same live-first policy; reset/reconnect and
returning to a visible pane refresh them. Each new prepare obtains fresh
credentials after preflight; expired active grants fail instead of silently
resuming capture. A disconnected live stream therefore has a longer fallback
discovery latency, without relaxing capture leases or active execution heartbeats.
The Child workspace gate performs its initial authenticated Project probe before
mounting the application, then reuses host live health to stop automatic probes
while connected. Disconnection uses a 30-second fallback whose deadline is not
postponed by repeated WebSocket reconnect attempts; explicit retry remains available.

The direct-chat snapshot (`GET /api/chat/session`) includes segment navigation
metadata (`segmentIndex`, `currentPhysicalId`, `previousPhysicalId`) alongside
history/context, so opening a chat does not download the same history again just
to find its previous segment. `GET /api/sessions/:key` history pagination requires
a positive integer `pageSize`; omitted `offset` defaults to zero, negative offsets
count from the end, and offset-only or malformed numeric queries return 400.
`shallow=true` selects the current physical segment; it is not a metadata-only
or automatically small response. The conversation pane opts into
`historyWindow=recent` for direct chat and shallow readonly history. The first
read targets the latest 120 non-system messages and a 2 MiB display-history
budget. Tool calls and results stay together, and the newest group is always
included, even when it alone exceeds the budget. Image parts in these windows
and `display=true` reads carry `shadow-image:<digest>:<segment>` references
instead of inline bytes. Fetch thumbnails, previews or originals through the
same Project's authenticated `/api/media` route with logical `sessionId`,
`imageId`, `segment` and `variant=thumb|preview|original`. The server verifies
history membership and folder access; a digest is not an access token. The returned `historyStart` and
`currentPhysicalId` pin the loaded window during refresh; scrolling up moves the
start back by 40 messages, then reads older physical segments on demand. The
conversation pane retries a transient HTTP segment-change conflict once. A stale
physical ID selects a fresh recent window, never an offset in the wrong segment.
For windowed snapshots, a matching cached block can be reused between an earlier
page and concurrent appends. Full-history search and physical navigation remain
on-demand paths. Conversation projections omit `provider_state`; persistence and
legacy history responses are unchanged. The Prompt and Tools views in Diagnosis
fetch the live context separately; opening the conversation does not build or
transport it.

The first recent display read of a live physical log builds a store-local seek
directory while reading it. A checkpoint records the SQLite sequence or JSONL
byte offset after a complete tool batch, the display and model coordinates,
response continuity, and detached command/usage evidence. The budget is 128
segments and 8 MiB of estimated directory data, at most 1 MiB per segment; no
message bodies or model transcripts are cached. A proven append-only prefix
can be reused for recent windows, wider pinned windows and active Web receipt
reads. The first read still scans the segment. A missing or changed lineage,
ambiguous tool pairs, forks, archives and oversized indexes can require the
canonical full scan. Physical and execution-history reads keep their existing
coordinates. Totals can require older segments and delegates. Snapshot reads
pin the initial physical ID before awaiting the store and reject a rollover.

SQLite readers close the underlying cursor before yielding a page, fix the
upper sequence at open and give other work a turn between pages. This does not
make one giant JSON record asynchronous. JSONL offsets are measured in bytes;
only appends observed through the same store can carry the lineage forward.
As elsewhere, each Project has a single writer. A watched readonly conversation
with a pinned recent window can refresh through the authorized HTTP history
endpoint directly, instead of first asking the socket for a narrower snapshot.
The live subscription, recovery and initial snapshot are still independent.
Direct-chat history and logical-summary responses negotiate gzip
through Hono's route-scoped compression middleware. Compressed responses vary on
`Accept-Encoding` and use weak HTTP ETags; snapshot revisions continue to hash
the uncompressed representation. Realtime streams and media/range routes are not
covered by this middleware. Enabling this server-side change requires a backend
restart; browsers transparently decode the response. Child workspace tunneling
preserves `Accept-Encoding` through the authenticated device header allowlist.
An explicit `decoded-v1` compatibility signal opts updated Child versions into
compressed inner responses; older/unknown Child versions retain identity bytes.
This signal is encoding negotiation, never authentication or device authority.
Because Child's Node fetch decodes the Main response, Child removes the upstream
encoding/length/framing headers and separately negotiates gzip for the final
history/summary-response hop. CORS merges `Vary: Origin` with existing encoding validators
instead of replacing them. Both Main and Child backends need updated builds and
restarts for the complete compression path. The frontend snapshot layer
returns an owned parsed object rather than serializing it through an intermediate
`Response`. Its cache remains limited to 16 MiB/eight entries: a string-length-only
lower-bound pass rejects collectively oversized image/history trees before any
per-character scan. Only candidates that may fit receive exact JSON UTF-8 size
counting, with an ASCII fast path and no additional full JSON string. Oversized/deep bodies
remain displayable but uncached. Compressed `Content-Length` is never used as the
decoded cache-size budget. Cached bases stay isolated from caller mutation.

HTTP display-history messages use one shallow wire projection in direct-chat
`/api/chat/session` and readonly `/api/sessions/:key` (including shallow,
paginated and physical-ID reads). Top-level message fields whose value is `null`
are omitted before serialization and all full/history/prefix revision hashes.
This includes absent assistant content/reasoning; tool-only assistants retain
`tool_calls`. Empty strings, false, zero and empty arrays remain. Nested user
content, tool arguments/results and opaque provider payloads retain their nulls.
Envelope navigation nulls are unchanged. This is not a storage/provider rewrite
or recursive JSON cleanup. Each history item is a complete message replacement:
omission clears an old value only on whole-message replacement, never a field
patch. Thus null versus absence cannot manufacture a history rewrite; changing
non-null content to absent still invalidates the old prefix and returns full data.

Direct-chat snapshot requests send the complete `snapshot` revision, exact
`historyRevision`/`historyCount`, and four fixed-size field validators:
`systemPromptRevision`, `toolsRevision`, `commandResultsRevision`, and
`decisionRecordsRevision`. First reads and history rewrites/segment switches
return full `data`; exact unchanged reads return `unchanged`. A delta returns
`metadataVersions`, an explicit small `identity`, and `metadataPatch` alongside
history prefix/suffix reuse. Each field hash includes logical/physical identity
and segment navigation. Patch values replace whole fields (including `''`/`[]`);
omitted fields reuse only the request's captured base with an equal field
version. Missing or incorrect request field validators cause that field to be
resent; missing/invalid response validators or mismatched bases fail closed.
An exact legacy history block may be reused with at most 16 prepended messages.
Windowed reads send `baseHistoryStart` and can reuse the matching block with up to
256 prepended messages. Larger moves or a mismatched block return a full window.
No historical server cache is retained. Receipt or
decision changes do not resend unchanged tool descriptions/schema or prompt.
The loader rejects cross-identity deltas, keeps caller objects separate, and
prevents late concurrent responses from regressing its cache. A segment rollover
during the awaited server read returns 409 rather than mixing segment context.
Readonly `/api/sessions/:key` keeps its own metadata revision; its windowed
snapshot delta uses `leadingMessages` for the newly visible earlier page.
Synthetic integration tests compare uncompressed JSON response bytes, not
production bandwidth or end-to-end latency; serialization/hashing still occurs
on the server for each validated read.

`app/src/chat-request-control.ts` manages composer Stop state across preparation,
admission, streaming and cancellation. The Send button becomes Stop in the same
position while a request is busy, remains disabled while cancellation is pending,
and returns to Send when the request finishes. Enter can still send guidance
during active work. The renderer waits for its shared chat
subscription, then submits `/api/chat/send` with `stream:false` and reads the
short JSON `{requestId,chatId}` acknowledgement. It does not keep a per-request
stream open or automatically retry an uncertain admission. Omitting
`stream` also returns the admission JSON; `stream:true` fails before submission.
Restored activity gets the same identity from
`/api/sessions/stages`'s `activity[sessionId].activeRequestId`. The UI always captures and submits
that ID, failing closed if it is unavailable. `POST /api/sessions/:key/cancel` uses a URL-encoded
logical session ID and an optional `{requestId}` body. A supplied ID must match
the active input's reply-address message ID (or its input/event ID); a mismatch returns
`409 request_not_active`. Omitting it explicitly targets the current turn.
The `requested` response acknowledges `Session.cancel()`, not completed cleanup;
the UI retains activity until a terminal event or confirmed inactivity, and
shows cancellation errors without pretending work stopped. Provider/tool abort
is cooperative, preserves queued inputs and does not kill unrelated background
tasks or roll back completed side effects.

The composer also exposes an explicit Continue action from
`/api/sessions/stages`'s `activity[sessionId].recovery`. `SessionState.recovery` stores a recovery ID
and stopped/interrupted/failed reason through JSONL and SQLite, including their
migration path. Provider failures also retain a validated, credential-free
category (authentication, proxy, network, rate limit, availability, storage, or
request) so the composer can explain the failure after a reload and link to
provider settings. Raw upstream error bodies are not stored in this metadata.
`POST /api/sessions/:key/resume` accepts only `{recoveryId}` and
returns a 202 admission receipt with a new request ID. Serialized admission
rejects stale, duplicate, wrong-session or busy/queued resumes with 409. The
normal session loop handles a distinct resume control, continuing saved history
rather than retrying the original content or attachments. Resume appends no
user/event instruction to the model context. Pending calls from the trailing
assistant tool batch execute with their original IDs and arguments before the
next provider request; calls with persisted results are not executed again.

Typed `ToolOutcomeUnknownError` is different from a provider failure or user
cancellation. Nested tool wrappers preserve the exception until the session tool
boundary, which persists an `outcome_unknown` tool result and continues inference.
The result explicitly says effects may exist or work may still be running; it is
not a success, rollback, or proof of no effects. The model can explain the issue
and use distinct read-only inspection tools without a generic failed-turn Continue
prompt. Ordinary definite tool errors likewise remain tool results.

Uncertainty receipts carry a canonical invocation fingerprint. While those receipts
remain in session history, an identical invocation (including a new tool-call ID,
reordered JSON keys, or the equivalent `invoke_tool` wrapper) returns
`replay_blocked` without dispatch. This duplicate guard also rehydrates from JSONL
and SQLite after restart. It is not a semantic/OS sandbox: changed arguments,
other wrappers, separate sessions, and compacted-away history still require the
tool's own resource-specific no-replay/reconciliation protections. No automatic
unlock or underlying operation cancellation is implied. Failure to persist an
uncertainty receipt stops continuation. Existing old unfinished calls are not
silently rewritten or replayed by this change. A later provider failure can still
require Continue, but the recorded uncertain call is no longer pending and is
not re-executed by recovery. User cancellation retains the stopped-turn path.

Startup recovery marks interrupted reusable sessions without invoking a model.
It changes recovery metadata only: unfinished calls remain unfinished, without
fabricated result messages. Reusable sessions persist each completed tool result
without waiting for sibling tools; a real result returned during cooperative
cancellation is retained. A new message supersedes unfinished calls with cancellation
results, whereas Continue/Retry finish the saved batch. Successful completion
clears recovery; unsent preparation cancellation creates none. After a crash,
explicit continuation may repeat effects from calls whose results were never
saved; exactly-once external effects are not guaranteed. In-memory queues are
not restored. Unrelated scheduled activity is unchanged.

## Sessions and continuity

### Roles and execution modes

`agent_type` selects the role, instructions, and tool constraints. `mode` is a
separate per-execution contract: `session` is reusable, `task` is a fresh
one-assignment worker with asynchronous completion, and `call` is a bounded
invocation inheriting a caller-context snapshot and returning its final result
within the caller's turn, either directly or via `call({wait:true})`. Task creation returns after admission,
not model completion; their caller can work independently or finish its turn.
There is no independently configurable
`ephemeral` execution flag. Agent definitions provide `defaultMode`, not a fixed
lifetime. Use `delegate` for temporary workers or reusable members and `call` for
turn-scoped leaves. Mode is stored with execution state rather than inferred repeatedly
from a role that can be edited later.

The delegation capability matrix is enforced at runtime as well as described in
the prompt: durable conversation → `delegate` or `call`; task → `call`; call → neither.
Role tool restrictions can narrow this further. Structural delegation ownership applies to temporary executions, not
topic provenance; neither the agent type's visibility flag nor context-only fork
ancestry establishes coordination authority.

### Project coordination and peer sessions

No main coordination session is required. Ordinary durable administrator Web
sessions discover `project-administration` on demand and invoke the existing
dynamic catalog for Project resources, private credentials and review proposals.
The backend checks exact Project identity, durable local session, administrator
and direct user input; Skill reading/importing grants no rights. Credential cards
and publication metadata follow the initiating logical session. Managed Bots,
group chats, temporary executions and background events cannot exercise those
owner rights. Publication still requires explicit exact-version human review.

There is no dedicated management-session identity, role or creation API.
Existing JSONL/SQLite records with the retired `sessionKind: orchestrator` are
read as ordinary sessions, mapping the matching retired agent type to `general`.
IDs, physical segments, lineage, Project/Folder ownership and conversation
history are preserved. Reads do not rewrite the original record; a subsequent
normal save persists the current metadata. New requests still reject the retired
kind and unknown kinds remain invalid.
The **Project workbench** is a Project view, not a session.
Its default canvas is an expandable causal outline of goals, approaches, tasks
and findings, with current Markdown summaries and native
questions anchored at the affected goal. The lower technical origin stays
available on demand. A Work-grouped board and parent/dependency graph
remain alternate views. Discussing a premise opens an ordinary Web conversation
with an editable draft, not an automatic message. Each Work item opens in its
own editor tab, including existing `/projects/:projectId/board?work=...` links.
The Board remains a separate tab, and GitHub still uses a resizable side panel.
On wide containers the side panel's left separator supports
dragging and keyboard resizing (arrows, Home/End), retaining the preferred width
across panel switches and temporary container shrinkage. It reserves at least
360px for the workbench; narrow containers keep the single-panel layout without
a resize handle. The graph is a
read-only layout, not a drag-to-reassign interface. Work
progress comes from Work records; a session's running/idle stage never implies
that its work is in progress or complete. Unassigned and historical work remain
visible, and filters do not change assignments. Untracked conversations and
questions also remain visible, including when the goal map is empty.

The authorized Project-scoped `GET /api/work` exposes a thin overview of all
Work records in the bound Project, known sessions, live human requests and
unresolved operation effects. `GET /api/work/:key` loads current notes;
history is opt-in with `?history=1`. `POST /api/work/:key` uses the human note
update/assignment/impact-review operations and exact current note version.
Viewing or selecting work does not create a session or confer authority. Discuss/New work
open an editable ordinary conversation draft; they do not send it automatically.
Request links reveal the native question in its goal context. Credential and
publication controls retain their separate scope.

Ordinary chat no longer has permanent Decision reporting / Work alignment
buttons. Relevant work appears as a compact task link (loaded without history);
note editing and assigned-session reporting settings remain in work
details. Background-task and subagent disclosures are unchanged.

The workbench's **GitHub** panel binds explicitly allowed repositories to this
Project. Issue/PR snapshots and Work links live in Project Home's
`github-integration.json`; Work definitions still belong to WorkAlignment.
Owner-confirmed Issue imports create unassigned Work, not sessions. Cards show
linked resources and last-read CI/review facts. Publishing requires a saved
preview and a separate confirmation, with Work revision/sequence, repository
identity and remote snapshot/head checks. Write receipts and uncertain outcomes
are durable; uncertain writes remain in the existing effect store for the
integration's recovery controls, not a general notebook execution fence.
Explicit subscriptions poll one linked resource per minute, round-robin, and
deliver through EventService to the bound durable session, either silently or
as an explicitly enabled queued turn. Neither GitHub state nor review approval
revises goals, grants permissions, reassigns Work or proves acceptance.
See [GitHub collaboration](github.md) for setup, recovery and polling limitations.

Independent conversations are `web:chat-UUID` root peers. Topic is no longer a
separate business object. Project-scoped `search({handler: "grep", path: "v:sessions", query})`
searches histories and session metadata.
Read `v:sessions/<session-id>/brief` for topic/focus, folderId,
workRoot, createdBySessionId, status and conversationUrl.
Prefer reuse before creating a session. Metadata and create/update receipts return `conversationUrl` in
`/projects/<encodedProjectId>/chat/<encodedLogicalSessionId>` form. Coordinator
handoffs link the session title to that returned URL, making the peer conversation
directly accessible rather than merely reporting an ID.
Remote-workdir sessions may use `v:sessions` search and typed Project messaging
as control-plane operations. This does not enable other remote search spaces,
which remain explicitly rejected.
The independent topic service remains separate from delegation. There is no
model-facing `session_create` tool. Topic creation requires only topic; optional focus, folderId,
agentType, workRoot, initialMessage, and requestId refine it. Kickoff admission
is optional and never creates a work item or transfers an assignment. Idempotent requestId
retries do not replay kickoff; initialMessageStatus distinguishes accepted,
not_requested, and not_replayed.

Session update takes sessionId, topic and optional focus; only
self or authorized UI may update it. Metadata does not revise work
goals or acceptance. List registered folders with
`read("v:project/workspaces")`; never translate a remote session's display path into
a Main filesystem path. Task/call executions cannot create/manage durable sessions
or register folders.

Authorized routes expose GET `/projects/:projectId/api/sessions/discover`, POST
`/projects/:projectId/api/sessions`, PATCH
`/projects/:projectId/api/sessions/:key/metadata`. Current metadata is plain `topic` plus optional current-step `focus`;
old title/name fields remain read fallbacks, not another description.
Discovery returns a paginated `sessions` array and `metadataSource`; neither
session creation nor renaming creates or revises a Work definition.

JSONL and SQLite migration flatten old reusable structural children without
losing context parents or changing effective workdirs. `createdBySessionId`
preserves provenance. `workspaceRoot` remains an owner-ID compatibility reference
for managed-session data/workdir locality, not structural/dependency ownership.
Graph parentage comes from delegation ownership, not a historical context parent.

- `Session` owns an inbox, active turn, abort controller, steering queue,
  compaction, and inactivity timer. Different logical sessions can operate
  concurrently in one backend.
- Interactive human input during an LLM request aborts that request. Web interruptions
  take priority over ordinary queued messages. During tool work, guidance steers into
  the next model iteration regardless of elapsed time, without a classifier call.
  Explicitly queued input waits for its own turn. The owner can promote a pending Web
  input by request ID via `POST /api/sessions/:key/input-delivery/:requestId/send-now`.
  This moves the existing admission ahead of fallback guidance and ordinary queued turns
  before requesting cancellation; a consumed or already promoted input returns 409.
- Content has an explicit `interactive`, `queue`, `steering`, `next-step`, or `silent` policy.
  General event defaults and trailing-debounce flushes are explicitly queued, including
  during LLM/tool work; they cannot accidentally take the human-interruption path.
  Background execution results default to `next-step`: an active persistent
  session incorporates them before its next inference without aborting the current
  request or tool. Results arriving after that checkpoint retain a queued wake;
  idle receivers still wake normally. Explicit event delivery, matching broadcast
  subscription policies, and persisted source overrides take precedence. Directed
  events retain their existing source/event policy rather than subscription routing.
  This does not acknowledge reads,
  discard completion payloads, or change the existing `queue`/`steering` semantics.
  Silent inputs only record content after any active turn; they neither inject
  into its context nor start a later model turn. The `message` tool defaults to
  `next-step` for actionable context without interrupting active tools; explicit
  `delivery: "queue"` requests later work in reusable sessions. Routine progress/
  acknowledgements archive by default. The unadvertised legacy `silent` alias maps
  true to `silent`, false to `next-step`, never implicitly to queue. `attention`
  marks blockers, decisions, corrections and milestones; these cannot be archived
  and do not change an explicitly requested delivery.
  Required materials and unblocking instructions need a non-silent request;
  multi-part context must end with one, not with silent follow-ups.
  Retry/cancel/compact are distinct controls;
  debounce exists only in the event router, not as another admission policy.
- `EphemeralSession` serializes admitted work without persistent-session steering,
  idle sleep, or compaction. Admission does not wait for the model; lifetime end
  follows actual processing. Its transcript **is still persisted**. The internal
  class name describes one-shot execution, not a public role property or absence
  of stored data.

The default persistent-session inactivity period is 15 minutes. Sleep releases
active session resources and dynamically imported tools; state/history remain.
Below the handoff threshold, sleep does not require an LLM summary. Above it,
compaction creates a continuation before the loop stops.

### Logical history, physical segments, and subagents

`SessionState` holds a stable logical session ID, current segment index, activity
and token values, settings, parent/children, agent type, execution mode, project, report target,
workdir, and preload tools. New sessions persist `physicalIdVersion: 2` in both
JSONL and SQLite. Their physical log addresses combine a readable sanitized prefix,
a SHA-256 digest of the **complete** logical ID, and the segment number. This keeps
same-bot private chats and groups distinct even when their logical IDs share a long
Project/bot prefix. Compaction starts a new segment linked to the previous one;
forks can inherit a parent segment up to a record index. History assembly
sanitizes/truncates tool-call/result pairs rather than treating every stored
message as independent.

Absent `physicalIdVersion` retains the old log addresses for inspection; startup
does not rename, split, discard, or automatically migrate old transcripts. Legacy
IDs truncated at 48 characters may already reference mixed histories. Those
sessions (and forks inheriting their history) reject further execution and new
forks pending repair; automatic recovery/reporting also skips them. Explicit
deletion removes the selected session and recursively owned tasks/calls, including
finished executions missing from the optional `children` index. It drains active
execution, in-flight child creation and final receipt/report writes before deleting
persisted state and traces in JSONL or SQLite. Independent topics remain separate;
ambiguous legacy logs and history still referenced by another conversation are
preserved. A subsequent
message recreates the deleted address with a fresh v2 transcript, without adopting
the retained legacy log. Failed storage deletions remain errors, not successful
deletion confirmations. Short legacy sessions retain their previous behavior. This is
history-address isolation, not a change to shared Project memory or tool permissions.

Registered folders have a project-filtered registry backed by the host
catalog's ownership index.
Their stable `folderId` is distinct from the `workRoot` used for coordinated
work and shared context. Creating a folder conversation stores the folder ID
and a local workdir reference. The locality resolver obtains its
absolute directory from the backend registry, never from a display-path snapshot.
Managed scratch directories and old unassociated sessions keep their previous
behavior. Session data and uploads remain under their owning session directory
even when filesystem tools execute in an external registered folder.

`src/folders/` owns registration, canonical-path deduplication, and cancellable
Git clone operations; `src/runtime/main/` composes these with session creation and the
existing workdir lookup. Electron only exposes a Main-window-validated native
directory picker. Folder HTTP routes use the existing gateway authorization
boundary. The Main sidebar also offers Open remote folder, which opens the
existing remote-resource draft picker rather than registering a Main-local
path. Git worktree/branch management is not implemented.

`delegate({title, task})` starts a temporary worker; `call({task, defer?})` runs
a turn-scoped leaf, blocking by default. The model-facing tool is `delegate`,
but historical calls and event names still use `subagent`. Local temporary
receipts include effective `model` and `effort` (`null` if unset). Workers
inherit the spawner's workdir by default, not an isolated git worktree.

`delegate({persistent:true, title, task})` creates a reusable Web conversation.
`delegate({sessionId, task})` queues work for a direct member. `teamParentSessionId`
establishes the coordinator link independently of creation or fork provenance.
Creation and reuse receipts include resolved `model` and `effort`. A coordinator
with delegation available receives a bounded `runtime-context-team` snapshot before
inference, including after handoff. Unchanged snapshots are not repeated. Read
`v:sessions/team` for the full direct roster; `description` records lasting duties,
`focus` recent work. Assignment bodies and review content are not roster fields.
Messages involving members require a direct team or execution-owner link, apart
from self-scheduling. Each assignment has its own `taskId`; parent review holds
the member's queue until a terminal decision. See [task review](task-review-lifecycle.md).

`report` submits the active assignment result, not a review verdict. Temporary
workers and fresh automations retain final-reply compatibility; a persistent
assignment requires an explicit report. Ordinary chat and calls are unchanged.
For temporary tasks, persisted `reportTo` routing consumes
real turn facts and sends `subagent-complete` or `subagent-failed` to the callback.
UI command responses, tool projections, and `outbound.done` cannot produce a
spurious completion report. Calls have no `report_to`: the original tool invocation
awaits their final result and no separate completion event is emitted to the caller.
The message tool enforces execution/ownership boundaries as well as waiting for
target admission before displaying its sent projection. Optional message intent
is request/question/progress/handoff/acknowledgement. Project-validated
workRoot/itemId references appear in the first trusted sender envelope as
context only. Receipt is not acceptance of responsibility, completion, or an
ownership transfer; use explicit guarded Work release/handoff/claim.
Runtime work-revision references also travel in the trusted envelope. Messages
already obsolete at admission, or found obsolete when dequeued, are archived as
historical evidence rather than waking a new execution turn.

ChatTab keeps the loaded data and the rendered window separate. Tool grouping,
search and history markers use the complete loaded projection with original
message indices. `virtua/vue`'s `Virtualizer` owns range selection, overscan,
measurement and recycling in the existing chat scrollport. Each slot has one
root keyed by timeline identity so prepends can move rather than recreate it.
`progressive-history.ts` translates interaction keys (selection, focus, playback
and navigation) to `keepMounted` indices, and requests `shift` only for reader
prepends, not streaming appends. Virtua compensates for newly measured heights;
the adapter accounts for controls above the list and cached pane activation.
The keyed slot defers message rendering until the row mounts: virtual range
updates can inspect row keys without rebuilding all buffered message bodies.
While reading, consecutive upward scroll samples extend the near-top trigger
to cover up to 240 ms of travel (at most four viewports). The normal trigger
is the greater of 240 px and three quarters of a viewport. A prepend consumes queued
requests for that cursor. The adapter rebases after Virtua's shift and resize
corrections so they do not count as more upward scrolling.
Only a following pane tracks the bottom. Search, unread and rail navigation
mount their destination directly instead of rendering every intervening row.
Use the conversation search rather than browser Find for offscreen messages.

The conversation's right-hand history rail and mobile history list include human
messages (including attachments) and nonempty assistant text replies, both
intermediate and final. Tools, reasoning-only entries, session handoffs and
system events have no markers. Each marker keeps the original message index
so selecting it jumps to the corresponding bubble in the conversation.

The read-only task and call trace shows the model and reasoning effort from the
latest inference request recorded for that execution, not the current project
defaults. Older traces fall back only to stored overrides; unknown settings are
omitted. The effort shown is the value Shadow sent, not a provider-internal setting.

Call context is a snapshot, not a live shared message array. Internal tool calls
and intermediate responses stay in the child trace. Calls are turn-scoped leaves.
`defer:true` returns after snapshot and admission; only read-only `read` and `search`
are allowed in these concurrent leaves. The caller can collect up to four pending
receipts in launch order with `call({wait:true})`. A premature final is replaced
by a host wait tool pair before publication and the next inference sees the results.
A failed or cancelled loop cancels and drains leftover leaves. In either mode:
no yield, session messaging, subagent creation, or deferred coordination. Missing
information/permission returns as a blocker, including partial work and side
effects, so the caller can decide or yield before another invocation. No yield
decision continuation or asynchronous one-shot child-receipt lifecycle is needed.
Caller cancellation stops its call, and cancellation/errors preserve paired tool
history. Durable topics yield to the human; temporary tasks yield to their
delegation owner, not a topic creator or historical context parent. Persisted
trace does not imply a blocked in-memory call survives a backend restart.

Call receipts retain their structured `completed`, `blocked`, `failed`, or
`cancelled` status without generic tool-output truncation. A model can return raw
JSON with `status: "blocked"`, `reason`, and `partialWork`, or `status: "failed"`
and `error` (including partial work/side effects), to make non-success explicit.
Only native `call` tool invocation (or the legacy native entry point) supports blocking calls; embedding one in
exec/scripts/invoke_tool is rejected because those wrappers do not establish the
same caller-bound lifetime. Calls have no overall execution deadline: the caller
waits until completion or cancellation. Individual tools retain their own timeouts,
and cancellation cleanup is bounded to 10 seconds.

Non-deferred leaf calls retain role-permitted local exec with a foreground-only policy.
Its `timeout_ms` is 1–120000, defaults to 120000, and cannot be zero. Timeout/abort
waits for managed process-tree cleanup rather than detaching work or scheduling a
background completion event. Remote foreground exec inside calls is explicitly
unsupported; this does not change ordinary session/task execution. These lifecycle
rules do not constitute an OS sandbox or roll back external side effects.

The session summary exposes mode, role, logical delegation/context parents, execution status, and the
optional native `parentToolCallId`. Both JSONL and SQLite preserve this correlation
field; older records can still be matched through their tool admission receipts.
The UI lists legacy and ordinary durable conversations, while displaying delegated one-shot
tasks/calls as inspectable execution cards at their originating native tool calls,
not in a separate footer. Outbound tool events retain their IDs so parallel
results cannot overwrite or cross-pair. Executions without a matching native call
in the loaded history (such as older segments or script-created work) retain
compact inspector links under Other execution traces, rather than losing access
or guessing an invocation from a description. After a user-role message is persisted,
`session.message.appended` notifies observers; the web channel forwards received
event envelopes on the owning chat topic of the shared live connection. Completion bodies
are expanded inline, with raw metadata secondary, consistently with loaded
history. They are not synthetic assistant replies or additional call completions.
System reflection remains a separate
root activity. Internal execution records are retained even when they are not
listed as ordinary conversations.

### Compaction is continuity, not full memory reconstruction

`HandoffManager` checks configured context thresholds (default 0.95 in-loop and
0.75 during sleep). Compact v2 is on by default and changes synthesis, not the
thresholds or trigger points. It appends an internal `session.compact` event to
the active segment's model context and runs a bounded maintenance loop. The
model can read already-authorized evidence, including its own available history
segments, and read or replace the private `v:handoff/draft.md` Markdown draft.
No other write target is available. `invoke_tool({name:"handoff_submit", args:{}})`
validates the draft (`Summary`, `Current Objective`, optional `Recent Transcript`)
before the host can commit it. Compact reuses the most recent dispatched model
prefix (including transient results), tool definitions and request settings for
the same live segment, appending only new history and maintenance messages. A
cold activation uses its normal context and tools but has no in-memory prior
request to reuse. The host enforces the maintenance allowlist independently of
the unchanged top-level tool schema, including on the final request. If the
normal tool list lacks `read`, `write`, or `invoke_tool`, or the old history
prefix is no longer valid, compact uses the legacy path instead. The draft and
maintenance tool pairs never enter conversation history; the old segment only
keeps an audit event and request usage. If context
size prevents synthesis, or the maintenance loop finishes without a valid
submission, the host discards the draft and uses the original specialized
handoff session and its bounded transcript. Known request-size failures and
exhausted image timeouts take that legacy path directly.

App settings → Models → Compact v2 controls the shared `agent.compactV2` policy
without a restart. Turning it off uses legacy synthesis. It is independent of
`agent.autoHandoff`, which controls threshold-based triggering.

The next physical segment starts with the continuation as a user-role message,
alongside the activation system prompt. The continuation is persisted in the segment's
`summary_context` and restored as a `__compaction_summary__` message on reload,
for both JSONL and SQLite stores. The system prompt does not also inject the
session-summary file; that file remains available for explicit reads.
Tool-pair boundaries are respected before automatic compaction. While compaction
is running, incoming messages enter the session inbox instead of steering or
interrupting the current turn. This also covers legacy fallback and segment
publication. A failed in-loop compaction is not retried on the same usage sample
before the queued inputs can reach normal inference. Typed `/compact` can load
an inactive conversation with saved history and enqueue the same maintenance
control without starting a chat turn. Interrupted conversations must be resolved
first so their recovery history stays intact.
After a successful handoff, context usage is cleared and persisted with the new
segment so subsequent messages cannot trigger another handoff from stale usage.
The triggering response retains its own usage in history and outbound events.

Context-window resolution prefers a provider's per-model `modelContextWindows`
override, then the built-in model registry. Unknown models default to 400,000
tokens, giving default thresholds of 380,000 in-loop and 300,000 during sleep.
Registered model limits and explicit overrides are unchanged.

Session memory, Project conventions, file tracking, and learning logs are
separate mechanisms. A handoff is not a distributed transfer to another node.

## Context and memory

### Prompt assembly

For ordinary local Project sessions, `ContextBuilder` collects providers in
registration order. Classic V1 preserves that order. V2 groups their sections
as **Information**, **Fixed contract**, and **Markdown behavior**. Runtime facts
and host protocols are composed in TypeScript; role strategy comes from the
role's `AGENT.md` body and the behavior fragments it explicitly includes.
[Local agent prompt drafts](sub-prompt-drafts.md) describes the authoring syntax
and revision semantics.

The main providers cover:

1. **Runtime identity and execution contract:** platform, shell, channel/audience,
   role, permissions, and the session/task/call lifecycle. Role and mode limits
   remain enforced by the runtime, not by prompt ordering.
2. **Work view:** a derived root Work/descendant view when explicitly linked.
   There is no independently editable Topic brief or duplicate session goal.
   Recorded definitions are work context, not new human authorization.
3. **Working context:** Project identity and directory-resource selection,
   one **Working directory** (local path, remote capability, or unavailable),
   directory source, private uploads, and **Project data directory (Home)**.
   Home is not the working directory. Registered folders are selectable resources,
   not parallel working directories. With no selected Folder, the prompt lists
   available folders and stable short identifiers; with a selection, it includes
   that resource's metadata. Live availability is discovered through
   `v:project/workspaces`; discovery alone never switches execution.
   VFS entry points, memory usage and role-gated `SOUL.md` remain here.
4. **Behavior and scoped tool guidance:** the selected role owns work strategy;
   compact tool protocols cover work revisions, decisions and coordination.
   Session/task/call and role gating still suppress unavailable tool instructions.
5. **Capability discovery:** bounded Skill metadata, selectable role templates,
   and active temporary executions only for their delegation owner. Template
   discovery never grants subagent capabilities.
6. **Historical reference:** keyword index, dated events,
   and previously touched files. Compaction summaries appear only in the
   continuation message, not again in this system-prompt section. A summary's
   "Current Focus" remains a historical claim, not the current task state.
   Stored files are not rewritten or deleted by prompt assembly.
   Conflicts require checking source, scope, version and
   explicit supersession; a newer agent report cannot lift a human restriction.

Before each inference, `withCurrentWork` inserts the current work agreement after
runtime identity, ahead of cached Work context and history. It also
places agreement facts early in compaction input, without caching them in the
next segment's base prompt even when prompt rebuilding fails. Stamps and the execution fence
remain the enforcement mechanism; ordering and labels do not prove understanding.

Critical MCP invocation/recovery boundaries stay inline: live schemas win,
partial discovery is not absence, unknown execution must be reconciled before
retry, and failures grant no new permissions or credential access. Configuration,
indexing, Skill maintenance and managed Bot authoring details are available on
demand through the bundled `tool-operations` and `mcp-config` Skills. Prompt
snapshots and size budgets pin this deliberate division.

Conversation guidance depends on actual audience context: direct and
explicitly configured trusted groups use normal assistant behavior; other groups
and unknown audiences receive a short shared-conversation reminder. Audience
trust is descriptive context, not tool authorization or a verified member list.

Providers are not recomputed before every token or every tool call. Prompts are
built at session creation/restoration and rebuilt at relevant lifecycle points,
including compaction. Saving a changed `trustedChats` list invalidates reusable
prompts; they rebuild before the next model request, including when preparation
was already in flight. Failed refreshes surface as failed turns rather than
sending a stale prompt. Requests already sent to a provider and one-shot tasks/
calls keep their existing context. No persisted session trust field is used:
rebuilds resolve the current bot configuration. Watchers updating the skill/type
registry do not by themselves rewrite the prompt of an already-running turn.

Runtime types are parsed from
`src/agent/types/builtin/<name>/AGENT.md` and workspace `agents/<name>/AGENT.md`.
Frontmatter controls tool allow/block lists, default execution mode, skills/Soul
inclusion, model settings, and visibility. Existing built-ins include `general`,
`sub`, `explore`, `verify`, `reflector`, `encapsulator`, and
`soul-reflector`. New General runs use `general/AGENT.md`; the global prompt
assembly defaults to V2. Historical `general-v2` and `general-legacy` IDs remain
resolvable for persisted runs, not new role choices. Root repository `AGENTS.md`
is a contributor guide, not one of these runtime definitions.

Legacy `ephemeral` frontmatter maps to `defaultMode` with a visible deprecation
warning; conflicting old/new fields are rejected. `soul` is an explicit role
context preference, independent of mode. The general role prompt favors direct
work for simple continuous tasks and leaves concrete mode selection and completion
instructions to the scoped guide. It no longer requires every nontrivial action
to create agents or an alignment document.

### File-backed memory layers

Paths below are relative to the owning project's Home; they describe schemas, not data
that should be checked into the repository.

| Layer | Storage and use |
| --- | --- |
| Session summary | `memory/sessions/<safe-id>.md`; compact-written snapshot for explicit reads, not system-prompt injection; automatic continuity comes from the segment's summary message |
| Working set | `memory/sessions/<safe-id>.files.jsonl`; runtime hook records successful `write` tool calls, including its edit mode |
| Project conventions | `conventions.sqlite`; guarded `sql` writes and append-only audit; shared current prompt context |
| Legacy conventions | `memory/sessions/<safe-id>.conventions.md`, `memory/projects/<initiative>/conventions.md`, `memory/agent.conventions.md`; preserved historical files, not injected as current rules |
| Personal preferences | Identified user profiles under `memory/identities/`; model-driven memory/learning retains sources and corrections |
| Daily knowledge logs | `memory/events/YYYY-MM-DD.jsonl`; structured `when/who/what/why/challenge/refs/origin` material |
| Keyword/wiki index | Markdown names plus bounded authored descriptions (title fallback) in `memory/decisions`, `topics`, `identities`, `concepts`, and `tools`; bodies read on demand |
| Learning progress and outcomes | Project `.learning/state.v1.json`; bounded source cursors, pending batches, verified receipts, log consumption and retry state; legacy `memory/.reflect-watermark.json` is imported without replay |
| Personality/identity | Project-shared `SOUL.md` and identity-manager files; distinct from user authentication |

Project conventions have no Session or Work scope. Work owns task
boundaries and acceptance; temporary presentation instructions remain in the
conversation. Decisions record the choice and its source, not a second rule
store. See [Project conventions](project-conventions.md) for SQL access,
human-source validation, limits and legacy handling. Today's own logs are
included eagerly; other sessions' logs are relevance-gated by
Work/shared modified paths when such signals exist, and capped. With no
Work/file signals, other sessions' logs are not injected; original records remain
available through memory/knowledge navigation. Own-session logs are unchanged.
This is **relevance selection within a project, not a privacy boundary
between its sessions**. Other projects have separate memory stores.

The keyword index is included for the main `general` and `general-legacy` roles,
independently of their execution mode; it is not a parent/child authorization
check. The index reads the project-wide category directories: at most 40 entries
per group, 100 total, 12,000 characters, 160 Unicode code points plus ellipsis per
description, and 4 KiB per file within a 128 KiB read budget. It uses a restricted
frontmatter string subset or a heading, never synthesizes guidance from body prose.
Authored metadata remains historical evidence, not instructions. See the
[self-reflection design and evaluation protocol](self-reflection-learning.md).
Working-set tracking captures the `write` tool path, not all edits
made by shell commands, MCP tools, other applications, or all descendants.

### Discord memory-domain boundary

Managed Discord execution bypasses the ordinary Project prompt providers.
`channels/integration.ts` supplies the approved Agent/skill snapshot, bounded
platform metadata and authorized catalog context. It excludes global SOUL,
identity, working sets, Project event/keyword indexes, conventions and generic
resource/tool discovery before provider input is built. Names, paths, counts
and source metadata are protected along with bodies; relevance never grants
access.

`memory/domains.ts` owns Project-private, Conversation, Shared and explicit
Agent-private domains. WeakMap-backed leases bind runtime identity, domain
revisions, conversation epoch and current-policy checks. The protected catalog
stores immutable content versions and provenance; observed sources constrain
derived notes, summaries, decisions and skills. A human-approved publication
declassifies only its fixed reviewed copy, hiding private provenance from its
external readers. Revocation blocks future use, not already-delivered content.
Legacy uncatalogued files remain private by exclusion rather than an automatic
full historical import.

Each Bot/conversation/current authorization epoch gets its own domain, even
when multiple channels use the same Agent. Binding saves and permission changes
cancel old execution and open a fresh physical segment without replaying earlier
history, summaries or provider conversation state. Logical IDs and owner-visible
old history remain. Both session stores validate/persist the boundary metadata.
Generic VFS rejects scoped memory leases; restricted execution uses a separate
closed registry, not prompts or hidden tool names as its boundary.

Same-scope blocking leaf calls and compaction preserve the owner's source
restrictions. Output leases are checked before individual Discord sends/edits
and cannot survive a changed connection generation or policy. The private
memory catalog is under the owning Project's
`bots/runtime/discord-security/memory`, separate from the file-backed owner
Knowledge browser. Trusted `exec` is deliberately outside an OS sandbox and
can bypass application memory controls through host authority.

### Learning pipelines

[In-context reflection and Dreaming](context-reflection.md) separates evidence capture from publication:

- The session offers an eligible owner Web snapshot at idle, sleep or compaction. `ContextReflection` can settle a private Note or no-note without executing tools. The Project outbox is independent of the session store. This replaces scheduled private history scans and the reflection diary.
- `LearningService` schedules **Dreaming** (`learning:encapsulator`, default two hours) and **Soul reflection** (default 12 hours) through `CronService`. Dreaming can synthesize across authorized Notes and publish sourced memory or reusable lessons. Soul uses a separate log cursor; `learning_soul` requires two distinct source sessions and retention of the user-notification clause.

`LearningRuntime` binds each batch to its actual run. The Project-local journal
is independent of the JSONL/SQLite session-store selection; both persist the
execution receipt used for recovery. `learning_result` proposes an explicit
`applied`, `no_change`, `partial`, `blocked` or `draft_only` outcome. Only successful
session completion plus verified artifacts/logs and an applied/no-change
receipt acknowledges input. Historical runs have no fabricated receipt.
Failures retain their batch and effects; log keys are idempotent within the
batch. No-op reflections do not start downstream model calls.

Scheduled pipelines retain retries, reservations and acknowledged progress across restarts. Retired schedules are not catch-up queues; no private-history cursor reset is required. Corrupt progress is surfaced rather than silently discarded.

These are model-driven external-memory updates, not weight training. Verified
persistence/discovery is not proof of semantic truth or improved performance.
Memory guidance asks future sessions to identify useful or contradicted
decisions; reflection records evidence-backed evaluations rather than treating
repeated summaries as reinforcement. See
[learning outcomes](tools-and-automations.md#learning-outcomes-and-recovery).

Managed Discord sources and their children are excluded from this Project-wide
pipeline, including legacy pending-batch recovery. `DiscordLearning` participates
in the same scheduler with per-conversation/epoch/revision protected journals,
source snapshots, independent cursors and retries. It reuses bounded
SessionManager/BaseSession calls, not a new provider loop. Workers receive only
exact versioned batch reads, `learning_record` and `learning_result`; no global
memory or Discord output. New user input and revocation fence background work.
Decision/event/skill output retains source restrictions in the Conversation
domain. Soul reflection produces a private draft, never a global SOUL update.
Prepared effects and idempotent atomic catalog writes permit interrupted-commit
recovery without re-inference; conflicting edits require reconciliation.
See [domain learning](tools-and-automations.md#discord-conversation-learning)
for limits and the owner-visible status surface.

## Model providers

Product model discovery uses `GET /api/models` (model IDs, capability metadata,
and safe provider labels). Agent discovery and assembled-context previews use
`GET /api/agent-types` and `GET /api/agent-types/:name/context?channel=...`.
Project-scoped clients prefix these paths with `/projects/:projectId`.
The Agent page defaults to the `web` preview; older `?channel=heartbeat`
links also display the `web` preview. The API still accepts an explicit
`heartbeat` channel for compatibility. A preview does not start an Agent run.
These replace the former `/debug/models` and `/debug/agent-types` routes; no legacy
aliases are registered. `/v1/models` remains the OpenAI-compatible interface.
Mobile and Child ingress continue to exclude agent-type/context inspection;
renaming these routes does not widen their previous access boundary.

`providers/provider.ts` defines the common chat, message, tool-call, usage, and
model-listing contract. Implementations include:

- Anthropic's message format;
- GitHub Copilot with its own OAuth/authentication flow;
- DeepSeek, including its reasoning/thinking handling;
- generic OpenAI-compatible HTTP providers, used for OpenAI, OpenRouter,
  Gemini's compatibility endpoint, Groq, StepFun, Kimi, and custom base URLs.

`factory.ts` detects the initial provider from the configured model unless an
explicit `model@provider` is supplied. For example, dot-version Claude names
are treated as Copilot models by that heuristic. Prefer explicit provider
selection when ambiguity matters.

`AggregatedProvider` routes **bare model names to the configured primary
provider**; it does not redetect every per-session model override. An
`@provider` suffix chooses another instantiated provider or fails if absent.
Aggregation is routing and model discovery, not automatic failover.

Copilot checks model capabilities before chat and reuses a successful in-memory
model catalog for 10 minutes from fetch completion (reads do not extend it).
This is a local freshness policy, not credential expiry or a server guarantee.
An expired catalog is refreshed on demand, not by a periodic network poll;
authentication changes and model-rejection recovery can invalidate it earlier.
Failed lookups fall back to the persisted catalog without renewing the in-memory
TTL. Concurrent cache misses are not coalesced, so this TTL is not a strict rate
limit. Generic OpenAI-compatible providers retain their separate 5-minute TTL.

Explicit Copilot sign-in requests a fresh GitHub device code rather than silently
reusing cached authentication. `POST /api/auth/login` accepts an optional `host`
for `github.com` or a single-tenant `*.ghe.com` GitHub Enterprise Cloud host;
omitting it uses the installation's active host (initially `github.com`). Login
statuses and Copilot provider inventory/readiness include the host, not secrets.
Device authorization, token exchange, refresh, and allowed API endpoints are
bound to that host. The renderer and Electron validate the corresponding HTTPS
device-authorization link rather than accepting arbitrary external login URLs.
Concurrent login attempts for different hosts are rejected instead of aliased.

Credentials and model caches are isolated by host; legacy GitHub.com files remain
compatible. Successful authorization persists the active host for all projects
in the installation. Failed attempts expose safe error codes, including
system-proxy/PAC failures, without deleting the existing credentials. The
authenticated `POST /api/auth/logout` endpoint cancels pending sign-in and removes
the active host's local Copilot access token, API token, and model cache, retaining
the selected host and other hosts' caches. It does not revoke GitHub authorization
or sign out the browser. A refresh that was already in flight cannot restore
credentials after their removal or send them to a newly selected host. Arbitrary
self-hosted GitHub Enterprise Server domains are not supported.

Context windows come from `model-registry.ts` plus provider-specific overrides.
Generic provider config fields do not guarantee every specialized adapter
consumes all of them.

## Tools, skills, and MCP

### Tool layers

`Tool` supplies a name, description, JSON parameter schema, execution method,
and optional read-only/opt-in/remote-workdir metadata. `Tools` owns base
registration, execution hooks, error conversion, and tracing. Hook failures are
logged rather than treated as authorization failures.

Ordinary tool results (including Child `exec`) and background completion text
share a 12,000-character preview budget. Oversized results keep their captured
text under the logical session's data folder (`.tool-output/`). The result includes
a preview and a `v:output/…` reference: use `read` with `flag: "c"` for character
paging, including single-line output. The reference is scoped to the current
logical session, not the current physical segment or selected workspace; it
works from local, Child, and LayerFS sessions without accessing the selected
execution device. It is not automatically readable from a fork or another
session. Background callbacks store the output in the receiving session.
Spills survive sleep, restart, context reset, and archival, and are removed
when the owning session is explicitly deleted. Existing generated `.tmp/`
references still read from Project Home as long as their legacy files exist.
The saved text is what Shadow captured, not output already discarded by an
execution-side limit. A spill failure still produces a bounded preview and an
explicit unsaved notice.

Before inference, the session applies the same file-backed preview to tool text
above a 64,000-character ceiling, including old history and results that keep
native pagination or receipt formatting below this ceiling. The limit counts
UTF-16 code units, not tokens or request bytes. History and image parts are not
rewritten. Observations explicitly marked transient are bounded without a spill
to preserve their no-disk contract.

`SessionTools` filters base tools by agent type and owns a session-only dynamic
layer. **Dynamic tool schemas are not added to the base definitions sent to
the model.** `search` with `handler: "grep", path: "v:tools"` returns matching lines and paths;
read an individual tool path for its complete invocation contract.
`invoke_tool({name, args})` resolves known catalog IDs lazily and validates
arguments before execution. There is no "contract already disclosed" flag or
extra first-call round trip. Invalid arguments return only the affected tool's
contract, without execution; unsupported schemas fail closed. Validators are
scoped to tool instances, so reused schema IDs cannot alias across sources or
versions. Validation is not authorization. In allowlist mode, access to dynamic
tools is gated by `invoke_tool`; this must be considered when designing agent
tool policies. Sleep/reset clears dynamic tools and disconnects session-owned
MCP connections. Configuration changes and MCP tool-list notifications invalidate
affected adapters, including tools borrowed by blocking call snapshots.
After context compaction, an agent can search for an exact ID again if it needs
the schema; runtime correctness does not depend on a stale disclosure marker.

| Facility | Main implementation |
| --- | --- |
| `read` | Local text/directories, supported media/URLs, VFS; bounded remote UTF-8 read path |
| `write` | Create/overwrite, append, or match-and-replace edit; local checks and remote workdir path |
| `search` | Glob/grep over physical files or VFS resources, plus web search; virtual results have read paths and pagination |
| `v:config/mcp.json` via `read`/`write` | Revision-checked, atomic Project MCP configuration without connecting |
| `invoke_tool` | Lazy connections and current-schema argument validation |
| `exec` | Managed local shell processes and inline script/tool-bridge execution |
| `cancel`, `continuation`, `v:bg` | Inspect/cancel owned background, task/call and A2A executions; continuation applies only to `bg:` callbacks |
| `message`, `delegate`, `call` | Authorized messaging, temporary or persistent delegation and turn-scoped leaves |
| `report`, `task` | Submit task or automation results; inspect and review local assignments |
| `ask`, `reply` | Ordinary text input or structured decisions, authenticated recipient routing, correlated answers and configurable waiting |
| `v:works`, dynamic `work_*` tools | Optional current notes/goal paths through VFS; typed mutations for assignment, progress and impact reviews |
| `sql`, `log` | Guarded Project conventions/read-only current Work queries, structured knowledge logging |
| `event_subscribe`, `signal_provider` (lazy) | Subscribe to internal normalized events or manage external providers; discover via `v:tools/events` (internal) or `v:tools/signals` (external) and invoke through `invoke_tool` |
| Lazy tools | Events, cron, search/MCP/tool factories |

### Work coordination

[`InitiativeStore`](../src/initiatives/store.ts) opens one `work.sqlite`
per Project Home, independently of the selected JSONL/SQLite session backend.
Current notes live in `work_contracts`, preserving keys, definitions, assignments,
status, dependencies, audit history and effect references. Dynamic `work_*` tools
are the current mutation interface; SQL Work projections are read-only. Storage format details
belong to the [storage contract](../src/initiatives/README.md).

Work is an optional shared notebook of goals and related notes. Read
`v:works/overview`, then `v:works/index` for compact receipts (20 per page;
follow `next`) or `v:works/context` for the conversation's associated keys.
`v:works/keys/<encodeURIComponent(key)>` returns the current definition, notes,
authority, assignment delivery and ancestor path; append `/definition`, `/summary`
or `/path` for focused reads. Search uses the existing VFS search interface;
broad discovery includes only the first 20 records and reports incompleteness.
Follow index pages or narrow to an exact key. No full history or retired fields
are exported. Parent/completion dependency cycles are rejected. A completed child
does not automatically satisfy root acceptance.

Mutations use discoverable dynamic tools `work_create`, `work_update`,
`work_assign`, `work_review`, `work_link`. Catalog sources and
callable names coincide (`v:tools/work_update`); invoke them through `invoke_tool`
with typed top-level fields, never an action/opaque-data wrapper. The base `work`
tool is no longer registered. Its internal adapter remains only for existing
in-process consumers/tests, not as a second LLM interface. Existing role policy
`work` entries remain capability ceilings for these operations; task/call ceilings
still apply. An allowlist containing only `work` admits the gateway only for Work,
not arbitrary dynamic tools. No database or persisted-record migration is needed.

Updates use current record sequence as `version`; semantic revision is separate.
Ordinary progress does not change the goal. All operations retain WorkAlignment's
Project identity, authorization, idempotency, evidence, completion and assignment
semantics and return short mutation receipts. No second todo/goal store is maintained.

The optional `workRoot` selector takes a canonical Work key and selects that
note and its descendants as context. It does not assign responsibility. In
contrast, `work: {key}` on session creation links and assigns a note, while
`message.work` admits an explicit assignment kickoff. Ordinary conversations
need neither field. Context links survive delegation, compaction and reload.
Absent that link, prompt summaries show only work the session created, owns, or
is assigned. Runtime activity is separate from recorded task status; an
inactive owner or assignee retains responsibility across sleep/recovery and needs
explicit reassignment, not automatic completion, stealing, or
reassignment. Session creation and message admission do not transfer work.
Inactive or unknown ownership is never claimable merely because its session
is unavailable. Schema version 3 adds `needs_attention`; deprecated
`needs_handoff` is an attention-only compatibility signal, not a claim/recovery
authorization. Ownership belonging to an already-deleted session remains recorded
as needing attention; it never becomes automatically claimable.
Deleting a session does not release its work.
The note's controller or an authenticated human may explicitly reassign it.
That operation does not cancel the prior executor or settle its side effects.
Actual operation recovery belongs to the owning service, not an adoption or
checkpoint requirement on the note.
Session todos are a query view of shared items.
Here active means a live, accepting session without pending recovery, not proof
that a model turn is currently running.

JSONL and SQLite preserve the same optional Work context link, separately
from canonical Project/Folder ownership validation. Current tool and session
creation inputs use `workRoot`; obsolete selectors are rejected rather than
silently ignored.

Work operations edit the owning Project's Home, never a remote display path.
They do not enable arbitrary remote scripts, MCP imports or tool factories.

### Tool execution details

Names and parameters should be checked in each implementation rather than
copied from a historical prompt. Local `exec` launches a new process per command:
changing directory in one command does not change later invocations.
Its `shell: "javascript"` mode runs a bounded ES module in the existing Main
child process and VM. `read`, `search`, `write`, and authorized nested OS `exec` are bound to the resolved
Workspace and retain normal authorization and routing. A remote-only executor
profile cannot opt into Main computation. Native imports, `process`, and
ambient environment are not provided; this is not a security sandbox. OS-shell
names such as `pwsh`, `bash`, or `cmd` select the ordinary managed-process path.

Local OS-shell failures include the exit code, actual shell (including automatic
Windows `cmd` to `sh` escalation), resolved working directory, and separate
stdout/stderr sections with explicit `(empty)` markers when a stream has no
output. Signal termination also reports the signal. Foreground results and
background completion failures share this format; successful output is unchanged.
A nonzero exit remains a failure, but its meaning is command-specific: for
example, `git grep` exits with code 1 when there are no matches, usually without
diagnostic output. JavaScript and remote-execution results retain their own
formats.

`ask(kind="decision")` is called directly, not through the JavaScript bridge. Its question
advertises two distinct suggested options and one default; legacy three-option
requests remain readable. Both binary and legacy three-option questions use the
same square-edged, lettered selection list and an explicit **Continue** action;
choosing a row never submits immediately. Letter keys select options while the
question is focused, and Enter confirms a focused preset. The application adds its own
custom-response entry for humans, separate from the chat composer. Root sessions expose the
question to the human; a child addresses its stored parent, not `reportTo`.
Only that parent can answer through `reply({request_id, text})`; human answers
use the session `/ask` HTTP endpoint or the `/reply` channel command. The
coordinator checks recipient, request ID and exact option before resolving
the suspended call. Session stages report `waiting` while a request is active.
Human free-text replies use the separate HTTP body `{requestId, customText}` or
`/reply <request-id> text <your response>`, with the same recipient and initiating
channel-user checks. Mixing `option` and `customText` is rejected. Text is bounded
to 4000 characters and trimmed, never accepted as an arbitrary preset or parent
answer. The tool receipt contains the text in `option` with `custom: true` and is
persisted through the ordinary paired tool result in both stores.

Ordinary `ask(kind="input")` uses `InputRequests` instead of the decision journal:
no brief, options, default or authorization is manufactured. Local roots ask the
human, tasks ask the stored parent, and an active A2A runner binds only its
authenticated caller. `reply` selects the pending request, not a conversation.
Replies return text and resume the original tool call. Both stores retain
`input_request` facts without restoring in-memory waiters on restart. A2A task
state and question-bound remote references are described in [A2A](a2a.md).

User-recipient questions use the backend's finite unattended policy (ten minutes
by default), with a continuous confirmed-away shortcut (thirty seconds).
Existing explicit `SessionConfig.yield.timeoutMs` and `tools.yield.timeoutMs`
overrides take precedence, including `null` for indefinite waiting. Unanswered
human decisions return a durable deferred continuation with `approved: false`,
never the agent's default option. Ordinary input returns structured unavailable
through Ask without inventing text. Parent/caller policy remains separate.
Policy is captured when each question opens; cancellation never chooses a default.
See [client presence and unattended Ask](presence-and-unattended-ask.md) for
configuration, identity boundaries, aggregation and implementation limitations.
This workflow is not an authorization or capability approval mechanism.

Calls, results and policy overrides persist through the normal JSONL/SQLite
paths. `YieldRecords` also appends versioned `yield_decision` facts to the
request's physical segment. The server assigns the request ID and pins its
segment/tool-call origin before publication. Answers and non-approving deferred closes are saved before acknowledging or
resuming the suspended call (historical timeout defaults remain readable);
concurrent responses cannot replace an in-flight settlement. A persistence
failure rejects the operation rather than approving work. Cancellation and
delivery failure record a separate closed outcome. These facts are excluded
from provider messages and model-history fork offsets.

The optional `sources` argument cites up to three existing decisions by
`{sessionId, physicalId, requestId}`. Each reference must resolve in this
Project's session store and belong to the named session segment. The server
checks existence/identity, not the agent's causal interpretation; linking a
record neither answers it nor changes routing or permissions. The read-only
`GET /api/sessions/:key/decisions?physicalId=...` endpoint exposes records for
one owned segment. JSONL-to-SQLite migration preserves the raw facts; old logs
without them remain readable through their tool-call/result pairs.
New answer receipts include a complete `reference` for later citations;
pending parent notifications expose the same identity through the request's
`id`, `sessionId` and `origin.physicalId`.

New `ask(kind="decision")` calls require a structured `brief`: original goal,
reason for human judgment, recommendation, tradeoff, blocked/unaffected work,
and separately typed user constraints, observations, assumptions and proposals.
`ask(action="context")` provides the on-demand schema and recent attributable
human inputs from the session and its reporting owner, including older segments.
Runtime `decision_input` facts record actual human-input envelopes; provider
role `user`, sender markup and a worker's claim about the user are not proof of
human authorship. Evidence names its logical session, physical segment,
input/tool ID and exact quote. A user constraint must equal its human quote;
observations need a recorded source, otherwise they must remain assumptions.
This validates provenance, not the truth, completeness or interpretation of
the source. Older traces without these facts cannot retroactively prove authorship.

Users can set `decisionOwnerSessionId` through the reporting-responsibility
control (`GET/POST /api/sessions/:key/decisions/owner`). The setting persists
in both stores, targets an existing durable root in this Project, and is
captured in each question as `reportingSessionId`. It does not reparent a
session, delegate answering rights or transfer Work assignments.
Changing it while a question is pending is rejected. A separate normal
SessionManager input asks that reporter to check premises and synthesize a
self-contained explanation rather than forward worker jargon.

`POST /api/sessions/:key/ask/follow-up` accepts an investigation or deferral
instruction from the original user-addressed session. Unlike clarification,
it closes the old wait durably and returns `approved:false`, a disposition,
reason and blocked/unaffected scope to the original tool call. It never selects
an option. Investigation uses that session's existing tools and permissions;
deferral permits only already-authorized independent work. The old request
cannot subsequently be answered. A later question may use `reconsiders` to
link the earlier version without inheriting it as a still-valid premise.

`ask(action="invalidate")` can invalidate the agent's own recorded premise;
the authenticated UI can mark a decision obsolete through
`POST /api/sessions/:key/decisions/invalidate`. An append-only
`yield_invalidation` fact preserves past answers while read-time traversal
marks transitive `sources` dependents for revalidation. Missing source records
also require revalidation rather than implying approval. Dependency traversal
is bounded to 1000 records; larger closures fail explicitly. New requests and
answer commits reject obsolete premises. Affected live waits close with an
explicit non-approval result; durable sessions/reporters receive notifications,
and resumed contexts include saved restrictions. Scan/notification failures
are returned explicitly even when the root invalidation is already saved.
These events do not roll back completed side effects or automatically mutate
Work items. Assignees must maintain their existing guarded work records;
scope text is not a new per-item scheduler or sandbox.

For a live user-addressed request, `POST /api/sessions/:key/ask/reviews`
accepts an idempotent clarification or revision request. `YieldDiscussions`
persists `yield_review` facts in the original segment and keeps one job per
owner session. Accepted discussion pauses the automatic default for the
remainder of that wait; failure does not silently restore it. Clarification
does not select an option, send an ordinary chat input, or resume the blocked
yield tool. `GET /api/sessions/:key/decisions/reviews` reads that version's
discussion history. These facts are excluded from provider history/fork offsets.

`SessionManager` runs the explanation through a separate server-owned
`EphemeralSession`, using the normal model loop but an empty tool registry and
allowlist. It receives the saved request, direct cited records, up to six earlier
discussions of this version (agent responses capped at 4000 characters), and at
most twelve recent conversation messages (1600 characters each). A fixed prompt
requires distinguishing user constraints, observations, assumptions and missing
context. This is an explanation of supplied context, not an investigation or
independent fact check. Work is bounded to three model rounds, 3072 output
tokens per round and two minutes of model execution. The helper cannot answer
the original decision or report a task completion to its owner. Shutdown and
owner deletion abort/drain discussions; persisted running reviews without an
active job are shown as interrupted, never automatically replayed.

A successful revision records the old request as `superseded` and opens a new
immutable request in the same segment, retaining owner, recipient, tool-call
origin and citations. Both versions link to each other; the new version records
the user's revision instruction and the explanation session. A new request ID
invalidates old answer controls without resolving the original tool promise.
Only an explicit answer to the current version resumes it; its receipt includes
`revisedQuestion` so the model sees the question actually answered. A late
revision cannot overwrite an already answered or cancelled request. This path
does not change parent-answer authority or assign cross-topic ownership.

Waiters/timers remain process-local, are cancelled on shutdown/deletion,
and are not resurrected after restart. An opening with no saved outcome
means no confirmed answer, not a live wait. Normal interrupted-tool history
recovery still applies and may produce a new request; an old answer is not
automatically replayed against that new request.

### Causal notes, questions and execution facts

`src/initiatives/work-notes.ts`, `work-contract.ts`, `InitiativeStore`, and
`src/sessions/work-alignment.ts` keep a current shared notebook in the existing
`work.sqlite`, independently of the JSONL/SQLite session backend. There
is no separate canvas/task database. Legacy records remain readable; adoption,
policy, checkpoint, settlement and proposal fields are historical/internal
compatibility data, not the current public tool protocol.

Work never gates ordinary execution, even for sessions with old required-policy
metadata. Creating or renaming a session does not create notes; untracked sessions
are visible. Existing role, capability, channel and owner approvals remain the
actual authorization boundaries. Notebook status and boundary prose are not an
access grant, OS sandbox, cancellation operation or outcome attestation.

Nodes have a kind (goal/approach/task/finding), a current summary, editable plan,
next action, artifact links and optional read-only HTML. Child links describe
chosen support, an actual requirement, or an assumption, with a reason.
Parents/controllers maintain structure; assigned workers maintain local facts.
Temporary workers may update the branch linked to their execution, not an
unrelated owner assignment. Only durable sessions receive assignments.

The note `version` is its sequence for optimistic concurrency. Semantic revisions
track changes to goals, dependencies, kinds and causal relations, separately from
routine progress. Assignment has its own revision. Human-authored goals and
agent interpretations are distinct; an agent revision of a human/source-backed
goal needs a verified quote from the current authenticated user input. Ordinary
peer messages, metadata and stale quotations cannot establish that provenance.

Current notes replace repeated status narratives. Audit entries record changed
fields and semantic definitions, not copies of large HTML/current plans in every
event. `context` reads current notes and host-built paths without history or
schemas by default. Mutations return compact receipts. Inference gets a bounded
goal-path/current-state index, not full notes, HTML, schema dumps or every event.
Full detail is an explicit read. `list/tree` derive indexes and Work progress.

Ordinary Work updates invalidate the Project live-state UI without waking agents.
Entering done or blocked can notify the manager; goal or assignment changes
notify affected durable assignees and retire stale questions. Automatic host
blockers retain their separate publisher-help delivery. An atomic automatic
assignment and kickoff inbox prevents ordinary notices from overtaking the first
accepted kickoff.

`work_note_create` appends a separate Markdown comment, not a Work update. An
original by the current assignee is silent unless explicitly sent to the current
manager. A manager reply points to an original on the same Work and notifies
that author, even after reassignment. The comment and any queued notice commit
in one Project transaction. A changed manager expires an undelivered original
notice, without forwarding it. Delivery rechecks pending facts and reconciles
the stamped JSONL/SQLite history after restart. Notifications contain exact VFS
links, not comment bodies. Read comments with bounded pages under the exact
Work key. Posting, replying and delivery do not settle an Ask, unblock Work or
grant permission.

Host-owned ancestor revision snapshots leave a descendant **not yet reassessed**
when an upstream premise changes. Local edits do not erase this marker. An
explicit version-checked `work_review` records the controller/human conclusion and
the current ancestry. This is an impact assessment, never operation approval.
No parent polling loop or required worker reporting cadence was introduced.

`ask` can carry an originating workKey and ancestor decisionKey; the host resolves
their root-to-origin path, titles, Markdown definitions and provenance.
One unambiguous assignment/focus can supply a default path, but notes are not
required to ask. The canvas positions native questions at decisionKey, exposing
lower technical detail on demand. A user can change the ancestor rather than
accept an incorrect implementation prerequisite. Large evidence briefs are
optional. Real stored lineage still decides who may answer; reporting ownership
and canvas placement confer no authority.

Input and decision persistence retain the original context in both session stores.
Goal/assignment changes invalidate pending questions, including a request still
being persisted, and prevent settlement against a stale basis. Routine note
progress leaves it valid. Invalidation and plain input replies do not approve
operations. Historical decisions keep their old paths and exact ask identities;
they are not rewritten to look current. Waiters remain process-local.
New questions also retain host-owned per-node reassessment warnings and current
impact conclusions, so a new request ID cannot hide an unassessed descendant
behind a current ancestor revision. Warnings remain visible outside collapsed
technical details. They do not enforce semantic agreement or gate execution.
The bounded inference index reports its active/shown/omitted counts and directs
agents to discover other assignments rather than silently hiding their existence.

`ProjectContextCanvas.vue` reuses Project live invalidations and coalesced HTTP
refreshes, keeping expansion and native answer drafts stable across note updates.
The mounted overview retains its last snapshot while hidden, without keeping its
live subscription. Visibility changes preserve same-question drafts; reopening
must fetch the current question before an answer is enabled. A changed Project,
session or question identity clears the old draft.
The impact review pins its write version and retains its draft on conflict.
Work details show the definition and shared summary as sanitized Markdown, with
raw HTML disabled. Transient planning stays in the conversation.

Micro App publication separately captures the selected/unambiguous goal path's
version-bound Markdown definitions; removal of general inference Work stamps
does not drop that report baseline. Explicit owner continuation for author testing
and the owning integration's uncertain-operation recovery remain separate. Apps
open directly after publication without a separate execution approval.
Native failures retain their no-effect/returned-error/unknown distinctions, but
ordinary failed tools do not add mandatory notebook settlement paperwork.

Conversation controls retain **Background tasks** and **Subagents**, which appear
when active work exists (or task inventory is unavailable) and open the same
keyboard-accessible popup rather than a separate full-width task bar.
Background tasks retain their scoped inventory, retry, and live refresh;
Subagents lists active delegated tasks and nested calls, with links to
the existing execution inspector. Completed execution traces remain in history.
Inline call cards distinguish blocking and parallel launches. A deferred receipt
links the child without displaying a final answer; `call({wait:true})` results
update their original cards by session ID. Collection errors and unmatched
results remain visible even when earlier launches are outside loaded history.

The sidebar nests persistent members under their `teamParentSessionId` in
collapsible groups. Recency limits count roots and keep teams together; historical
creation links alone do not group peers. Temporary executions are not member rows.

Sidebar conversations separately summarize active subagents from the Project's
shared graph and activity snapshots, including while another conversation is
selected. Three staggered vertical bars indicate subagent work; waiting for a
human and pending execution have distinct static branch icons. The parent's
own thinking, tool use, needs-reply, and failure indicators remain separate.
Rollups follow explicit task/call ownership, stop at persistent conversations,
deduplicate nested executions in group summaries, and honor durable terminal
states over stale activity. They do not change the parent's runtime stage or
enable its Stop action while only a child is working.

The shared note editor uses `GET/POST /api/sessions/:key/work` and the corresponding
Project Work routes for current notes, version-checked edits, assignment and
impact review. It shows user-defined versus interpreted goals separately from
the local plan and never sends an ordinary chat message to impersonate an edit.

These controls enforce provenance, version boundaries and answer authority,
not semantic understanding. The regression provider is deterministic; passing
tests does not establish live-model alignment reliability or autonomous remote
job cancellation. Routine progress and comments are silent by default. Targeted notices follow
explicit comment options or the defined Work transitions.

The `write` tool returns a compact receipt after the filesystem operation
completes, with mode, line-change counts and an edit ID when recorded. Source
excerpts stay out of the default receipt; `write` returns a `patchPath` for reading the saved patch through `read`.
Filesystem edits require a nonempty exact match, unique unless `g` explicitly
requests all non-overlapping matches. There is no fuzzy fallback. LF and CRLF
are equivalent during matching, but replacements splice original-text offsets:
untouched mixed line endings, BOM and final newline state are preserved. New
replacement lines use the target region's first line ending, falling back to
the following or preceding line ending, then LF. Replacement text is literal,
including `$&`. Full overwrites and appends retain supplied content verbatim.

Recorded patches compare the written payload and observed pre-write context,
not a separate post-write read-back or a guarantee against concurrent
modifications. Remote append reads previous contents through the owning
capability before the append job; missing files are treated as empty. If the
existing content exceeds the remote read limit or is not readable as text, the
append can still succeed, but reports unavailable observations rather than
inventing whole-file counts. Other remote read failures stop the operation.
Local append uses append mode rather than rewriting previously read contents.

### Virtual filesystem

`VirtualFs` exposes logical resources mounted in `src/runtime/main/`:

- `v:sessions`: conversation history;
- `v:bg`: owned execution status/output across background work, local task/call and A2A; projected from their existing managers/stores, not a second lifecycle;
- `v:skills`: skill bodies/categories/resources;
- `v:config/mcp.json`: revisioned Project MCP configuration with redacted secrets;
- `v:tools`: dynamic tool and MCP source discovery without starting servers or
  revealing commands, environment values, URLs, or authentication headers;
- `v:memory`: shared file-backed knowledge;
- `v:workflows`: Project definitions, durable runs and deterministic records; runs are not model sessions.
- `v:signals`: external signal providers, instances and subscriptions; `internal/` separately exposes runtime event subscriptions.
- `v:github`: read-only cached GitHub snapshots for this Project's enabled
  repositories, including source timestamps and refresh errors; unpublished
  operation drafts are not exposed. External content remains data, not authority.

The public `search` tool accepts only grep/glob/web protocols. Use
`handler: "grep", path: "v:memory"`, `handler: "glob", path: "v:skills"` or another searchable virtual path; a bare
`v:` path is not a protocol. Virtual grep uses case-sensitive JavaScript regexes;
virtual glob uses POSIX glob matching with recursive patterns. Subpaths restrict
the scope and output retains canonical read paths. Explicit `path` separates the
search root from grep's `include` file glob. Limit/offset page file and virtual
results (default/max 100); continuation footers and source warnings stay visible.
Unknown/non-searchable mounts fail explicitly, never fall through to Main's
filesystem or trigger ripgrep installation. Virtual memory resolves against the
owning Project Home, independent of the session workdir. Skill listing includes
visible bodies and bundled resources without registering tools. Session grep
uses the complete history available through SessionManager, not a last-50 window;
topic metadata is separately readable at `<session-id>/brief`.
Read's one-based text ranges apply to virtual and URL text as well as files;
local session line ranges use that same complete-history search view, while
unpaged reads retain the recent-message default.

`v:tools/<encoded-tool-name>` identifies a concrete tool contract, not an
ordinary filesystem directory. Models search `v:tools` and invoke the contract's
exact tool name; factories and MCP connections may initialize sibling tools.
Source metadata is separate under `v:tools/@sources__`; explicit
`invoke_tool({source, args: {}})` initializes an unknown source and returns
contracts without executing a tool. Discovery never initializes sources. Legacy
source-scoped paths remain compatible aliases, not duplicate root entries. The Project-bound `v:memory` write handler maps wiki Markdown writes
to Home's memory directory and reuses the filesystem writer and its write-history
recording. Existing tool filtering and local/non-call restrictions still apply.
This entry point rejects session records, logs, internal state, traversal
and linked destinations; event appends use `log`. It is not a host filesystem
sandbox or a revision-based concurrent-edit protocol.

### Skills

Skills are `SKILL.md` instruction documents, not running code. A bounded selection
of metadata is disclosed first; full bodies and bundled resources are
read via `v:skills` when needed. Built-ins live in `src/skills/builtin`;
workspace skills can shadow them and are watched for changes. Metadata supports
platform/architecture, category/core presentation, and admin visibility.
These filters are not an execution sandbox for scripts referenced by a skill.
`SkillDisclosure` limits the entire metadata summary to 1,200 estimated tokens:
capped core hints, session LRU, then Project recency (without alphabetical cold
fill). Learned Skills participate when recently used; admin filtering happens
before ranking. Successful exact reads and saves record use, not discovery or
prompt rebuilding. Recency is memory-only, bounded per Project/session, and
never removes files or active tools. Search and `read("v:skills/")` continue to
expose the complete permitted catalog.

Separately, `read({ path: "v:skills/.stats" })` exposes Project-local Skill
recall totals to administrators. The counter persists across restarts and counts
successful direct reads of Skill bodies in regular conversation turns, excluding
learning, automation ancestry and unknown provenance. Old unclassified counts
are retained separately, not added to these totals. This includes selected-folder Skills (keyed
by folder ID and name). Repeat reads count; continuation pages, listing, search,
bundled resources, raw editing reads, saves and failed reads do not. Totals start
when tracking is enabled; no historical reads are backfilled.

During system-prompt assembly, exact backticked `v:skills/<name>` links outside
`available_skills` count as explicit disclosure: matching metadata entries are
omitted from that list. Directory/resource links do not count. This presentation
filter does not change catalog visibility, search, activation or permissions;
it does not refill the bounded selection after deduplication.

Large-workload task/call delegation, agent-team division of ownership, durable
peer handoffs, team-message delivery details and optional Work goal maps (including
question-to-goal fields) are documented in the on-demand
`v:skills/orchestration` skill. Ordinary prompts retain capability-gated entry
points and critical lifecycle/ownership boundaries, rather than the full workflow.
This is guidance over existing tools, not a separate teams runtime.
Web channel capabilities disclose advanced answering in one entry: prefer Markdown
when clear, and load `answer-flow` for node/edge relationships or `answer-html` for
flexible explanatory layouts only when they improve clarity over more prose.
Renderer syntax, examples and HTML safety constraints live in those on-demand
skills; these formats enhance inline replies rather than create applications.

`SkillEditStore`, `read` on `v:skills/.raw/<name>`, and `skill_save` provide ordinary shared Skill
editing, including bundled tool sources, to durable local Web sessions. These tools do not grant extra filesystem or execution rights. Raw editing reads do not register tools. Session-local read
baselines detect stale saves without model-provided revisions. The save path
validates the complete candidate, rejects unsafe paths/symlinks and invalid
declarations, stages files, and swaps directories with rollback on ordinary
commit failures. This is not crash-recovery infrastructure or an OS sandbox.
There is no retained backup/history, Git repository, or bounded-session pinning.
Built-in-only entries cannot be edited through this API. Directory BOT deployment
uses `bot_package` independently of shared Skill editing.
Watcher scans discard reads racing direct manager mutations; exact Skill reads
also reload current instructions instead of waiting for the watcher debounce.

Skills are optional workflow guidance, not an MCP admission requirement. A server
does not need a corresponding skill; a workflow may use several servers, and
several skills may guide use of the same server. Indexed MCP schemas can be stale;
the current live invocation contract overrides indexed metadata and copied examples.
JavaScript/erasable TypeScript tools require an owning skill's frontmatter
`tools` map. Each alias declares `source`, `description`, `parameters` and
`imports`. Source files export ESM `async function run(args)`. Sources must be relative to the
skill directory and pass realpath containment checks; absolute paths and
standalone external modules are not accepted.

Directory conversation policies and package management live in `src/bots`.
`BOT.md`, data-only JSON and declared tool modules form one independent frozen
package. Binding permissions directly select tools, resources and named service
grants inside BOT ceilings; there are no reusable capability profiles or legacy
resource-loader fallback. One exact-content native owner confirmation deploys
one BOT. Source and deployment remain separate; there is no cross-BOT atomic
release or development-source recovery. See [Directory BOTs](bots.md).

The shared `src/script-runtime/runtime.ts` executes controlled scripts, generic
Skill tools and host exec in disposable Node children. BOT code has no native
imports, process/require/fetch or default host loader. Generic scripts use their
own explicit module policy; host exec retains host authority. The VM and child
process are not an OS sandbox. Timeout, cancellation, completion and crash clean
up children, but cannot undo an already performed external mutation. On POSIX,
worker close alone does not confirm descendant exit: the host checks the owned
process group for up to five more seconds before reporting success. A process
that left that group is outside this check. Windows uses `taskkill /T /F`.

`src/execution/grants.ts` owns named HTTPS/inbox grants, transport restrictions,
private header injection, redaction and durable mutation receipts. It is shared
by BOTs and polling rather than owned by a retired authoring service. Synthetic
`agent_tool_test` and its mock responders remain in the shared script path;
they do not grant live access or deployment rights. Internal Session events and
cron do not enter the external input/BOT subscription router.

`src/credentials` owns private entry and host-only secret storage. The
`credential_request` tool requires a direct administrator turn in a local durable
Web session in the exact Project. Approved Child desktop clients can view, submit
or cancel pending `/api/credential-requests` through their Main device UI grant;
this does not grant general `/api/credentials` CRUD or host-settings access.
Both APIs retain authentication, browser origin/CSRF checks and no-store responses.
Private entry still requires HTTPS or loopback transport. Only names/status
metadata reach tools and public session events.

The old resource/Change/check/scenario/run/profile stores, virtual editing,
publication/probe APIs, commands and review cards are retired. Startup does not
load or migrate their data. The physical `authoring/` location remains for existing
`credentials.json`, grant receipt/lock files and `proposal-inboxes/` data to avoid losing
credentials or replaying external operations. Other old files remain untouched
and inert; no approval or binding is converted into a directory BOT implicitly.

`search({ handler: "grep", path: "v:skills", query: "CSV", limit: 5, offset: 0 })` returns
matching lines and read paths. Scope to `v:skills/<name>` or grep frontmatter in
its `SKILL.md` resource to inspect metadata such as category.
Search, index/category reads, and bundled resource reads never activate tools.
Only an exact `read("v:skills/csv-utils")` registers that skill's declarations
in the current session. This never imports source into Main for metadata.
The skill body documents arguments, so an agent can invoke a declared alias
directly after reading, without a separate preparation step; invocation
validates the declared schema and executes the source in the shared child.

Declarations persist only in `SKILL.md`; there is no Project persistence of
skill-tool registrations. New sessions and sleep/reset require another exact
skill read. Source files remain in their original locations.
After activation, `read({path: "v:tools/<alias>"})`
reads schema metadata without executing source. Skill search never activates
tools. Registration captures a whole-package content fingerprint and executable
text. Imports and pre/post execution checks reject changed instructions,
declarations, code or resources with an explicit reread requirement. A fresh
exact read updates only that session; no historical package is preserved.
These checks are not execution isolation and cannot undo side effects of edits
racing a running script. Rereading the exact skill refreshes
changed bundles; registrations are not shared across
sessions. Invalid frontmatter tools remain discoverable with warnings,
while an exact skill read fails explicitly.
Metadata belongs exclusively to `SKILL.md`; `init`, `execute`, `callTool`,
executable metadata exports and source-path tool loading are unsupported.
Declared `@shadow/<tool-name>` imports can compose session-authorized tools
through module-call bindings, without granting access to every tool.

### Project MCP configuration and lazy loading

[`ImportTool.virtualEntries`](../src/tools/load-tool.ts) exposes source records
and individual tool contracts beneath `v:tools`. Each contract has an encoded
tool-name path and includes its name, description, parameters and optional
indexedAt/instance. Search uses static declarations, active contracts or the
configuration-bound persistent MCP index; it never connects, calls `tools/list`,
initializes factories or registers dynamic tools. Source warnings expose missing,
invalid or deferred metadata even when a regex matches nothing.
The metadata index is not an embedding provider or a second tool registry.

After restart, persisted Project MCP configuration restores the source catalog,
not live connections or tool registrations. Cold and repeated searches work
offline from indexed metadata: 100 installed servers will not start from search.
Missing, mismatched or corrupt records produce explicit source warnings, never
fallback auto-connections. Read/save MCP configuration to build missing metadata,
including a no-op resave of legacy configuration. Regex misses are not proof of
absent capabilities. A session-only JSON import is not a persistent install.

MCP configuration is persistent **current Project** state. Agents use existing
`read`/`write` tools on `v:config/mcp.json`, not application configuration or
source files. The document is `{ revision, mcpServers }`, with an opaque revision
returned by the read. Reads redact secrets as placeholders; unchanged placeholders
preserve stored values. Writes retain that revision and validate the whole
document before atomic `ProjectConfigStore` persistence. Stale revisions are
rejected with a reread instruction, rather than overwriting concurrent edits.
Whole-document `write({path, content})` includes the revision explicitly.
Exact edits use `write({path, match, content, flag?})`, with `flag: "g"` for
global replacement. They operate on a remembered redacted read snapshot scoped
to both logical and physical session, require a prior read, and retain its
revision for checking inside the configuration update. Missing snapshots require
a reread, not a silent edit against current configuration.

Each `mcpServers` key names a server. Stdio entries use `{ command, args, env, ... }`;
HTTP entries use `{ type: "streamable-http", url, headers, ... }`. Add or edit
entries for configuration, remove keys for removal, and submit several changes
in one document for an atomic batch. The dedicated `mcp-config` skill documents
the read/edit workflow and secret handling. No extra installation tool or
explicit model-visible import tool is exposed.

Before writing configuration, `ProjectConfigStore` ensures persistent metadata
for each installed MCP. Missing/new/config-changed records use temporary connections
and paginated `tools/list` only, in batches of up to three with 60-second
per-source timeouts. Connections close after indexing; no tools execute and no
runtime connection is retained. Matching cached records are reused, and removal
requires no new connection. Index failure aborts the save, leaving the previous
configuration and runtime catalog unchanged.

Private content-addressed index records under Project Home `.mcp-tool-index`
are atomically persisted before the configuration commit. Records bind metadata
to configuration without storing raw configuration or credentials. Unreferenced
records may remain for rollback; ConfigStore activation rollback remains in place.
Successful installation/indexing does not guarantee current availability or future
execution. Metadata can become stale. Invoking an exact known ID still lazily
connects, lists live tools and refreshes the index, then validates the current
schema before `tools/call`; the current live invocation contract wins.

The internal lazy loader remains responsible for session connections and
modules. Unchanged connections are reused; changed configuration invalidates old
connections. Loads within a session are serialized, and sleep cancels pending
loads so they cannot repopulate a reset session. Sleep clears live session state,
not Project MCP configuration. Skill declarations must be activated again by
reading the skill. Legacy internal preload restoration is session-only
and never writes persistent configuration. See the
[Project MCP configuration guide](tools-and-automations.md#configure-project-mcp-servers).

User-authored TypeScript uses Node's `registerHooks` and
`stripTypeScriptTypes` in transform mode, rather than requiring packaged `tsx`.
This supports enums and parameter properties; relative imports must include
their extensions. JSX and decorators are not supported in user scripts.
Backend source decorators are handled by the build compiler instead.

`McpConnection` uses the MCP SDK for stdio, SSE, and streamable HTTP transports.
HTTP authentication can use configured headers; Shadow does not automatically
authorize OAuth or retry an executing tool with another transport. Tool discovery
follows pagination, and cancellation reaches startup and RPC requests.
Text-only successful results remain text. Errors, structured
results, and non-text content are preserved in a JSON envelope with `isError`,
`content`, and `structuredContent`; protocol-private `_meta` is not projected.
Shadow's tool-result interface is still a string: retaining image/audio/resource
blocks is not native multimodal rendering or automatic resource fetching.
[`mcp/text.ts`](../src/mcp/text.ts) normalizes Unicode escapes in string tokens of
complete JSON text, before tool-result truncation. It preserves exact numeric
literals, duplicate keys and nested string values; it does not blindly unescape
arbitrary text or change a `rawResponse` string into an object. Historical records
remain unchanged.

[`mcp/errors.ts`](../src/mcp/errors.ts) provides sanitized `mcp_error` diagnostics
inside the existing string tool-result interface. These retain the failing phase
(config read/validation, connection, listing, invocation, cleanup), server/source,
available HTTP/RPC/OS codes, safe cause messages, and recovery guidance.
Stdio stderr is captured in bounded memory and sanitized before inclusion on
failure. Known configured/inherited credential values and credential-shaped text
are redacted; arbitrary SDK objects, headers, protocol data and raw causes are
not attached to the exception. This is not a guarantee of detecting every
unlabelled secret emitted by an arbitrary server.

Cleanup failures are reported alongside the primary failure, not instead of it.
Listing failures no longer trigger a hidden reconnect/retry. The agent receives
the diagnostic through indexing or live invocation and can attempt bounded
recovery; its tool guidance asks it to explain the server, phase, sanitized cause
and required help to the user when needed. The existing conversation/tool-result
projection is reused; there is no new automatic notification or credential repair
service. A failed `tools/call` reports an unknown execution outcome and is not
marked safe to retry automatically.

Configured servers are always lazy catalog sources, including after config
reload. `McpManager`/watcher updates that catalog and invalidates affected
session connections; it never registers raw MCP tools in the base registry.
Discovery through `read("v:tools")` exposes source names and descriptions without
connections; `search({handler: "grep", path: "v:tools/<source>", query})` returns matching lines
and read paths. `handler: "glob", path: "v:tools/<source>"` with `query: "**"` lists paths in stable
order. `limit` (default/max 100) and `offset` bound virtual results; a continuation
footer identifies the next offset. Partial failures and deferred sources remain
explicit. Complete contract reads and self-limited virtual grep/glob results bypass
generic result truncation. All search modes are parallel reads: explicit source
selection no longer initializes resources.
Known MCP IDs can be invoked directly with current-schema validation. Skill
aliases can be invoked directly after the exact owning skill read. There is no
explicit model-visible import step. Saving configuration reports installed/indexed,
not guaranteed live availability; targeted MCP search reads the index too, and
tool execution is a separate operation with its own possible side effects.

Chrome DevTools has one public lazy source, `chrome-devtools`, with no
`chrome-devtools-full` alias, exposing all advertised tools without a common/full
filter. Search returns matching paths/lines; read the selected path for its
contract. Loading the source does not inject all schemas into the base tool list.
The dynamic catalog also exposes `browser_setup`: global
`search({handler: "grep", path: "v:tools", query: "browser_setup"})` discovers its metadata without
initializing browsers. Global VFS search includes already-loaded browser contracts
under instance-specific paths without reconnecting. Uninitialized browser sources
remain deferred even when explicitly selected; browser_setup initializes them.
Installed MCP global search remains offline.
Use `browser_setup` with `{action: "connect"}` as the everyday idempotent entry.
It reuses an unambiguous session binding or binds the approved Project managed choice,
restoring the same managed copy after a crash. With no binding or approved choice,
connect returns `needs-selection` candidates without copying or launching. Explicit
`{action: "discover"}` remains inventory-only. Before initial `{action: "managed"}`,
obtain approval for copying the selected profile and browser-wide Project access,
even if there is only one candidate. `managed` returns an exact
`needs-copy-approval` decision question; a server-verified human answer receipt
creates a persistent, revocable source/profile/execution-scoped grant. Repeated
setup/connect within that scope does not ask again. Cross-node `migration-discover`
and `migrate` independently resolve source and execution installations through
registered Workspace identities, relay browser-owned private artifacts over the
existing transport, and import separately approved source-CDP cookies before
managed endpoint readiness. No Child path becomes a Main executable/profile path.
See [browser profile migration](browser-profile-migration.md) for the action fields,
approval/revocation lifecycle, partial reports and live-verification limits.
The Project owns the managed process and copy; sessions retain independent adapter
bindings and tool permissions.
Compatibility only with explicit approval: Chrome 144+ offers user-enabled remote debugging at
`chrome://inspect/#remote-debugging`: after the user enables it and approves access,
bind `{action: "autoConnect", channel: "stable"}` (or beta/dev/canary).
An optional user-identified absolute `userDataDir` selects a data root, not a
security boundary or a single profile. Alternatively `{action: "attach", endpoint}`
binds an already-enabled loopback HTTP(S)/browser WS(S) CDP endpoint, including
compatible Edge, Brave or Electron. Shadow never silently falls back to a human
browser, scans its ports, enables its debugging, or stops/restarts it. Managed launch
uses only the explicitly authorized separate profile copy, never the original root. Chrome 136+
restrictions on command-line debugging of the default data directory must be respected.

CDP access is browser-wide and may expose multiple profiles/tabs. Confirm that
boundary, then use `list_pages` and explicit `pageId` for every page operation.
`select_page` is hidden and rejected; missing/invalid IDs never fall back to a
selected page. The built-in adapter is a shipped exact dependency,
chrome-devtools-mcp@1.10.1, resolved relative to application code and launched
directly with the application's Node executable (Electron uses Node mode).
Backend build/staging copies its complete published package, including licenses,
into dist/node_modules; no runtime npx, package download, registry selection or
business-folder .npmrc is involved. Its process cwd is the adapter package, not
the session folder, and Chrome does not load folder .env files. Session workdir
MCP roots remain separately bound for file security. Incompatible schemas fail
closed. Slim/disabled page routing and unreviewed CLI flags are rejected. Generic MCP servers retain their existing behavior.

Lower-level managed/attach/autoConnect setup loads live MCP contracts only:
`adapterReady` means MCP initialization. Connect additionally invokes actual
`list_pages` using the caller's existing permission. Success returns the pages,
`status: "connected"` and `ready: true`; failed probes clear readiness. `ready`
records the successful probe, not continuous liveness or verified profile/login identity.
Use the returned pages without a redundant immediate list_pages call. Setup returns an opaque
`instance` ID; search `v:tools/chrome-devtools/<instance>` and pass `instance` to
`invoke_tool` alongside `args: {pageId: ...}`. One binding permits omitted instance;
multiple bindings require it. Invalid/foreign IDs never fall back. Binding choices
are session-only and can be inspected with `{action: "list"}`; close/sleep/reset
only disconnect MCP and forget the binding. Reconnection can reuse a still-applicable
user-approved choice without repeating OS setup; changed access scope needs confirmation.
No sensitive global authorization is saved. Independent sessions may connect to the
same browser and share human changes; registry isolation is not browser isolation.
Leaf calls borrow existing bindings but cannot connect or close them. Empty Chrome
preloads require an existing binding; invocation never auto-launches. Tests are
synthetic, not actual browser end-to-end coverage.

Web search service selection and Firecrawl, Brave, Exa and Tavily credentials
belong to App configuration. `/api/app/web-search` exposes credential presence,
not values, and saves through the shared configuration store. Projects inherit
these fields and cannot override them or persist inherited keys. Legacy
Project-local search fields are ignored with a warning, not automatically
promoted to App credentials. Existing legacy keys may remain in old files.
The runtime resolves the active App selection for each search, so saved changes
reach running Projects without replacing their tool registry. Automatic mode
prefers configured Firecrawl, Brave, Exa, then Tavily, followed by a configured
official DeepSeek provider, finally keyless Firecrawl;
explicit selection does not switch services when a request fails or a key is
missing. The unified `search` tool's `web:` scheme is the entry point;
there is no separate loadable `web_search` tool or local search service.
Provider selection does not perform network probes, and requests observe the
turn's abort signal. Service reachability, rate limits, and provider behavior
remain external dependencies.

DeepSeek Search reuses the API key of a configured provider of type `deepseek`
(including aliases), not the current session model. No separate search key is
stored or accepted. Eligible instances use HTTPS `api.deepseek.com` with the
root or `/v1` base path, no URL credentials, query or fragment. Custom endpoints
are deliberately unsupported for Search: their credentials are never forwarded
to the official API. Among eligible instances with a key, `deepseek` wins, then
instance IDs in code-point order. The standard provider resolver applies:
`DEEPSEEK_API_KEY` is a fallback only for the canonical `deepseek` instance;
aliases require their own configured key. Configuration and environment fallback
are resolved for each subsequent search. The status endpoint returns
`deepseek.ready` and the selected `deepseek.providerId` (not its secret); the UI
shows this source in provider settings guidance rather than a duplicate key field.
Explicit DeepSeek selection without an eligible provider reports an error.

Requests use [DeepSeek Search](https://api-docs.deepseek.com/api/search/):
`POST https://api.deepseek.com/v1/tools/search`, Bearer authentication,
`query` (1–128 Unicode code points, nonblank), `count` (1–50, default 5), and
`need_content: false`. Results display title, URL, and snippet (falling back to
summary/content if present). Requests use the session network proxy and abort
signal; errors do not trigger retries or service fallback. API availability,
account entitlement and billing remain DeepSeek's responsibility.

## Events, background work, and cron

External [InputRouter](input-routing.md) is separate from these internal mechanisms:
its source/target delivery neither replaces session cron nor publishes channel
messages to runtime subscribers.

Three internal mechanisms must not be conflated:

1. **Bus:** in-memory typed notifications with immediate subscribers and bounded
   polling buffers/aggregators. A work queue exists only after `declareQueue`;
   composition explicitly declares `message.outbound` before publishing, preserving
   FIFO messages sent before the channel consumer starts. The dispatcher drains
   unaddressed `cron` events for fresh runs without attempting BOT delivery:
   observers see them, but the run ID is not a recipient. Automation result
   notifications follow their own routing. Ordinary notification
   topics never accumulate hidden consume buffers. Async/sync observer failures
   reach the error reporter; notification emission is not an input-acceptance API.
   Shutdown stops session producers, then drains the outbound dispatcher before
   stopping the Bus. Pending event deliveries are still not crash-durable.
   It is not Redis, a message broker, or a durable event log.
2. **EventService:** normalized events with source descriptors, subscriptions,
   targets, urgency, and trailing debounce. Definitions persist under `.events`;
   writes are serialized, failures are reported, and `flush`/`stop` await pending
   writes. Delivery/debounce state remains in memory. It calls typed session delivery
   directly. `emit` awaits directed admission (or schedules the debounce window);
   independent fanout targets can partially succeed, with failures returned to the
   producer. Timer-triggered failures report correlation IDs. There is no automatic
   retry or crash replay of this pending work. `event_subscribe` is registered in the on-demand `events` catalog;
   external `signal_provider` is in the separate `signals` catalog, not the base prompt.
   Internal subscriptions and sources are visible at `v:signals/internal/`;
   external acquisition uses SignalSourceProviders, with independent persisted
   source instances/protocol checkpoints; business dedupe, transformation and delivery belong to Workflows (see [provider reference](signal-source-providers.md)).
3. **Memory log:** model-curated daily knowledge in `memory/events`, not
   the transport log of every Bus event.

`BackgroundTaskManager` keeps task records and callbacks in memory. `exec` and
other operations can outlive the originating turn and report completion through
events. Continuation text tells the resumed agent what to do; it is not a
serialized execution stack. Restarting the backend does not restore OS
processes from these records. Session-bound tasks use turn facts rather than UI
`done`. Callback delivery errors are reported separately from the real task result.
`continuation` annotates running tasks only. Terminal tasks report no change,
without replaying an already queued/delivered callback or retrying failed delivery.

The Project host binds `CronService` as the Schedule Signal Source for
[`WorkflowRuntime`](../src/workflows/runtime.ts). It admits durable Workflow runs
before invoking host actions (including managed learning/program preflights); it
does not equate runs with model sessions. External subscriptions enter the same
engine. Source checkpoints and Workflow business state are separate. See
[Workflows](workflows.md) for bounded dedupe, recovery, at-least-once delivery and
operator-acknowledged retry of uncertain schedule side effects. Existing automation
profiles are schedule/model-session projections; `/api/workflows` and `v:workflows`
expose actual runs. The Project Workflows page renders a read-only connected map,
revision snapshots, node/run/source status and real Work/session links. Chat-only
`workflow` authoring validates bounded definitions with optimistic revisions;
typed work-map nodes retain Project-local entity mappings and existing Work
permissions. Work Organizer reacts to internal session-metadata delta Signals and enters a trusted internal Agent node; it is not the GitHub observer. GitHub resource observations use typed github-resource Sources and github-notify inbox actions, showing exact resource, Work and target session in the graph. New notifications have only the Workflow outbox; old unresolved notification receipts require explicit resolution. Both CronService and GitHubService require Workflow dependencies, with no direct action fallback. Specialized evidence/repository/manual-write protocols remain domain adapters, not arbitrary authorable host actions. No general DAG
editor or arbitrary tool execution is added.

`CronService` persists source definitions in `.cron/jobs.json` and schedules them
only while the backend is running. `cron_add`, `cron_list` and `cron_remove`
are separate dynamically loaded tools, discoverable individually or via the
`cron` catalog source. The unified `workflow` tool exposes schedule-create/update/remove
and non-mutating schedule-preview through the same validation; mutations require direct user input and a Project
owner. Manual schedule-run and schedule-trial share durable Workflow admission and overlap protection. A trial is a real action with an explicit observation marker, not a validation or simulation. Result notifications use authorized ordinary session mailboxes, not channel impersonation. Workflow outcome metadata distinguishes accepted event delivery from successful fresh execution and records typed failures separately from replay state. No scheduling tools are added to the base prompt. `cron_add` exposes `existing` (append to
an explicit `targetSessionId`, defaulting to the creating session) and `fresh`
(an independent context per run). Existing jobs require durable source/target
sessions in the current Project and messaging permission for a peer target.
`SessionManager.assertCanScheduleSession` checks access at creation and each
dispatch; missing targets are never implicitly recreated. Events carry creator
session provenance, not user/admin authority. The target retains its own agent,
tools, workdir and history. For event and session-message continuations,
`inputContext` resolves execution admin from the host-owned durable owner Web
session state, never from reply routing, sending sessions or event payloads.
Prompt preparation and execution/trace context use that same resolution. The
input keeps its original source (`event` or `session`), not direct human approval.
Bot overview/status reads retain this execution authority; Bot setup changes,
package publication, convention writes and development restart still require
an authenticated direct human turn;
service/bounded/automated sessions and other channels do not gain this fallback. Dedicated recurring conversations are ordinary topics
created before scheduling, not a separate cron mode. The former `origin` and
`isolated` modes/boolean are rejected without migration.
Learning registers managed fresh
jobs on this same scheduler; learning configuration remains its durable source.
[`CronDispatcher`](../src/cron/dispatch.ts) delivers normalized events for append
mode and calls `SessionManager.startSession` for fresh runs. It does not create
a second provider/tool loop. Fresh runs retain validated project/workdir
references without parent transcript inheritance, and persist explicit
automation/run identity plus configuration snapshots in both session stores.
The Node implementation uses
Croner with a configured timezone for cron expressions and UTC for `every`
shorthand schedules. Weekdays use standard cron numbering (`0`/`7` = Sunday,
`1` = Monday), not Deno's old `1` = Sunday convention. The persisted format is
`{ "version": 1, "jobs": [...] }`; startup rejects legacy unversioned arrays
without executing or overwriting them. Existing schedules must be backed up
and recreated after review, not automatically converted.
Fresh dispatch waits for the actual execution lifecycle, so overlap protection
covers that run. Existing mode retains event-admission behavior: acceptance is
not completion of the resulting agent turn. There is no claim of
exactly-once execution, cross-machine leader election, or missed-tick replay.

Project-scoped `/api/automations` and `/api/automations/:id/runs` provide a
read-only fresh-job catalog and bounded run pages. Definitions without runs and
retained history for removed definitions are represented; legacy outcomes stay
unknown. The renderer groups by explicit graph metadata, keeps append sessions
in ordinary conversation lists, and reuses the shared sessions live topic to
refresh catalog/run snapshots without switching the selected history.
The sidebar and detail view share an application-injected automation catalog
keyed by normalized full API base, keeping Main hosts and projects separate.
Visible active consumers hold reference-counted leases: concurrent catalog reads,
live observers, and refresh timers are shared. The last release aborts reads,
removes the entry, and stops its observer/timer; late responses cannot update a
replacement project. Detail pagination only fetches run pages, not the
catalog again. Run-page refresh is coalesced within each detail view, not cached
globally across unrelated views. Dedicated conversation/automation navigation
composables preserve selected off-page runs without creating draft sessions.

`HEARTBEAT.pulse` is a periodically written local timestamp, distinct from cron
jobs, learning polls, and the WIP device-transport heartbeat.

## Channels, gateway, and UI

### A2A text boundary

[`src/a2a/`](../src/a2a/) adds an opt-in Project-owned A2A 1.0 JSON-RPC
endpoint and outbound tools. It uses the existing Hono host and
`SessionManager.deliver()`; no parallel model/tool loop is introduced.
Protocol task records are separate from session history, with authenticated
caller ownership, durable admission deduplication and conservative restart
failure. Both JSONL and SQLite remain valid session backends.

Machine credentials only authorize exact scoped A2A paths, not host APIs.
The surface supports text, task-state SSE, query, requested-input continuation
and cancellation. Outbound calls use configured URL pairs and session-owned
handles; bounded polling queues completion/input updates to the owning session
as external events. Uncertain submissions and notification deliveries are not
blindly replayed.

Shadow manages user-installed Claude Code and Codex through local,
Project-owned targets tied to the running backend. It does not install or bundle
coding CLIs. Targets own explicit local workdirs and owner/policy-bound native
session mappings; they do not adopt arbitrary user chats. A stdio MCP entry
lets external coding clients call configured A2A endpoints. Text input does not
grant permissions. This is not a general remote-workdir capability or complete
A2A binding parity. See [A2A setup and limitations](a2a.md).

### Channels and media

`ChannelManager` instantiates enabled project bot instances for Discord,
Feishu, and QQ.
The **web adapter is created unconditionally**, even though a web `enabled`
field exists in the schema. Legacy WeChat/iLink code remains, but project
runtimes explicitly warn and do not start it; a `wechatDesktop` schema entry is
not a separately wired desktop channel. Migrated configuration is not evidence
of a running adapter.
Likewise, a comment mentioning Telegram is not a shipped Telegram adapter.

The top-bar **Usage** and **Settings** entries open closable app-wide tabs in the
same workbench as project documents and conversations. Usage opens on **All
projects** by default and can be filtered to one project. Direct links such as
`/usage` and `/settings/language` open the corresponding tab and section; on
mobile, the document title opens the workbench tab switcher.
App settings retain shared Providers; each project's Bots section owns
QQ, Feishu, and Discord setup.
Within `/projects/<id>/`, `GET /api/channels` returns public bot-instance
configuration, credential-presence flags, and actual runtime state.
[`bot-setup.ts`](../src/channels/bot-setup.ts) provides POST creation and
PATCH/DELETE at `/api/channels/:instanceId`; names, credentials, and lifecycle
are independent even for multiple bots on the same platform.
[`BotInstanceStore`](../src/channels/bot-store.ts) persists the private
project-owned records. Deleting a bot retains existing conversation history.
These are Main-administration endpoints, not unauthenticated platform callbacks.
Enabling connects or reconnects; disabling stops the adapter without erasing its
credentials. Omitted secrets remain unchanged and are never returned to the UI.
Reconfiguration is serialized, and replaced adapters cannot publish stale
connection updates or deliver old inbound events.

Configuration is not connectivity: QQ and Discord become connected on gateway
readiness, not merely after saving credentials. Feishu reports `running` because
its SDK does not expose verifiable connection readiness. That SDK runs in a
terminable worker so disconnect can stop its pending requests and retries; the
session/agent loop remains in Main. Failed connections report sanitized status
messages; external configuration changes can require a restart or reapplication
through Channels. UI status polling pauses when the Channels section is hidden.

`AbstractChannel` provides sender allowlisting and response update behavior.
No/empty `allowFrom` means allow all; direct chats are admin by default, selected
groups may be admin, and the web channel is always-admin at this layer.
Those are local-agent trust assumptions, not a multi-tenant account system.
Managed Discord is explicitly exempt: admission occurs before downloads,
reactions, silent history or legacy slash routing, and both the shared channel
assembly and manager force non-owner input. Unassigned channels and DMs fail
closed; `adminChats`, Discord roles and DM defaults cannot create Shadow authority.

`IntegrationStore` separates approved Agent snapshots from per-Bot assignments,
validates current platform references and ceilings, and saves expiring
revision/hash-bound reviews. `DiscordDirectory` discovers named servers,
channels, roles and members with explicit completeness, bounded retry and fresh
permission checks. Explicit thread bindings/disables win over inheritance;
inheriting configuration never imports parent history. Private/archived-thread
enumeration and forum/media parent bindings are not implemented.

The authenticated `/api/integrations/discord` routes and owner/authorized-manager
`channel_config` tools use that one configuration service. Models can propose,
not approve. Ordinary administrator Web sessions discover this opt-in tool
through `project-administration` and the dynamic catalog; manager chat retains a same-Bot ceiling. Agent file recovery preserves
later manual edits. Vue's **Discord access** manages Agents, assignments,
knowledge publication, learning status and reviews; Project-scoped
The `integrations` topic carries invalidation only, never private content. Main blocks
mutable Agent/binding publication when directory mode is installed. QQ, Feishu
and Discord BOT lifecycle/configuration now use `bot_package` and immutable
registered-source deployments; generic resource authoring is not a BOT fallback. See [Messaging channels](channels.md) for operation and the
outstanding live Discord acceptance boundary.

`trustedChats` separately names exact group/channel IDs whose complete audience
the operator trusts. It is configured per bot in the same validated settings
path as other public channel fields. `ChannelManager.isTrustedConversation`
resolves the exact project, bot instance and conversation; neither `allowFrom`
nor `adminChats`, an incoming message claim, another bot, or a parent Discord
channel grants audience trust. Threads must be listed separately. Missing
configuration leaves group audiences shared, and trust does not change sender
admission, tool permissions or platform capabilities.

Adapters declare destination-specific capabilities in
`src/channels/capabilities.ts`: conversation kind, formatting, outbound media,
updates, native threads, and decision presentation. `ChannelManager` filters out
missing, disconnected, stale, or failed-cleanup connections. Runtime prompt
assembly uses this capability snapshot together with role/execution-mode scope;
thread creation checks capabilities again at execution. A platform name or an
`update`/`createThread` method alone does not enable that feature. Progressive
output also respects the adapter's declared update support.

Subagent task/call executions remain internal and never create native threads.
Durable Project topics are web-visible root peers, not platform threads created
by subagent. Existing platform conversation routing remains separate from
delegation ownership and never widens tool permissions.

Discord checks the destination and permissions before creating a public thread.
Feishu keeps root message IDs as compatible routing handles, but only treats
messages carrying actual topic metadata as topic traffic; ordinary reply ancestry
is not a child session. Topic creation must be confirmed before returning a
successful handle. Card replacement is not CardKit streaming. QQ exposes its
implemented group/C2C/guild differences without advertising unimplemented stream
or button APIs; iLink declares text/image output and no editing or threads.

`ask` creates a request and `reply` answers it. Discord/Feishu native controls call the same
coordinator as text choices, using validated request IDs and choice indexes rather
than model-generated commands. The requesting human's channel identity is frozen
in the in-memory waiter; other group members cannot answer or cancel it.
External root requests without a human source fail explicitly. Native presentation
has an isolated text fallback, and production delivery errors reject the waiter
instead of leaving an apparently delivered question waiting forever. These channel
decisions bypass the ordinary progressive response buffer. Parent-directed requests
and authenticated application-side decisions retain their existing authorization.
Raw platform messaging/history/moderation APIs are not added to base tools.
Project composition registers `channel_operations`, `discord_history`,
`discord_message_get`, `feishu_history` and `feishu_message_get` as lazy dynamic
tools. `ChannelManager` binds them to the
current admitted channel user and exact Project/bot/platform conversation, with
live sender admission and connection-generation checks; loading a tool is not
authorization. Discord reads re-resolve both bot and requesting member View
Channel/Read Message History permissions, including parent-thread overwrites,
or validate the current DM recipient. Private threads remain unsupported.
An explicitly platform-bound thread child may read its own thread regardless
of parent lineage. Internal virtual tasks/calls never inherit a channel binding
through generic dynamic-tool discovery. Managed Discord's closed registry may
explicitly lend the same scope to a blocking leaf call; reads remain limited
to the current conversation and authorization epoch.
Feishu reads verify native sender/chat proof and current group membership;
an explicitly bound root message is resolved to its real thread ID and reads
cannot widen to the parent chat. Authorization uses app scopes and bot visibility,
not the human's OAuth/history visibility. QQ advertises no platform read
operations rather than substituting local session history.
Read results are bounded external data, not new session inputs;
Message Content intent can still limit visible fields. Web/peer/event/internal-virtual
and remote-workdir contexts do not inherit a channel read capability. See
[channel platform reads](tools-and-automations.md#channel-platform-reads).

Project composition also explicitly injects `ChannelMessageStream` into the
manager (`src/channels/message-stream.ts`, `src/runtime/main/project-runtime.ts`).
Its bounded Project journal assigns local append positions to admitted creations,
changes, thread discovery and collection gaps. Discord Gateway capture precedes
trigger policy; ordinary unmentioned messages do not need a session/model turn.
Other adapters contribute only at their existing admitted manager receive
boundary. Personal owner/DM and service-assignment boundaries remain enforced;
Discord changes/history re-use live sender admission rather than harvesting
unbound or observation-only chats. No stream is created by a manager without
explicit host injection.

Lazy trusted-Web `channel_directory`, `channel_read`, `channel_ack`, `channel_retry`, and `channel_send`
(`src/tools/channel-stream.ts`) use stable logical consumers, fixed batch payload
positions and existing `Watermarks` claim/ack/retry/fencing. No read implies ack.
Discord's bounded catch-up adapter (`src/channels/discord-stream.ts`) persists
collection progress independently and dedupes retained message IDs. It cannot
recover offline edits/deletes, and initial history is an explicit latest-100
baseline, not complete history. Disconnects and expired cursors expose gaps.
Sending uses a separate write-ahead idempotency result journal: ambiguity blocks
automatic resend; a watermark is never send authority. Independent trusted-Web Discord connection/directory/thread/context tools live in
`src/tools/discord-web.ts`; the old dispatcher and duplicate journals are retired.
Old API cursors are not silently migrated and existing disk records are untouched. The event log is capped at 10,000 events/approximately
16 MiB; full limitations and metadata lifecycle are in the
[channel stream guide](channel-stream.md). This is not a universal platform
archive, new webhook subscription or live-API deployment certification.

These changes do not select an execution node. A new external-channel root without
an explicit workdir uses Main's `<workspace>/<safeSessionId>` managed directory;
session storage stays under Main's `<workspace>/.sessions`. Remote execution
requires a workdir; automatic per-channel/group node selection remains
unimplemented.

Uploads are normally placed under the session's `uploads` directory. Message
construction and media helpers translate supported attachments for providers
and channels. Optional speech-to-text uses the configured external STT service;
it is not an embedded universal speech backend.

### Hono gateway

Main's desktop and Dev Tunnel gateway share `127.0.0.1:3124`. Business
requests require a credential. Main desktop injects a launch credential for its
trusted renderer; native mobile and A2A retain their own authorized ingress.
Ordinary browser pages, login/PIN exchange, cookies, and LAN browser listeners
are not served. Electron loads bundled assets or a local Vite server; Vite is a
dev asset source, not a browser access mode. CORS is not authentication.

When device networking is enabled, the shared gateway additionally accepts the
existing pairing and authenticated execution protocol routes. A configured
LAN binding is limited to device ingress, including authorized device workspace
APIs; it cannot serve owner controls. The approved Child obtains a short-lived,
revocable, audience-bound workspace grant using a dedicated one-use challenge
with the already paired protected OS signing key. The key stays in the backend;
a privileged Electron handler injects the grant only on scoped Main requests.
The renderer sends business HTTP, including project catalog, history and chat,
and its separately ticketed `/api/live/ws` directly to the paired Main endpoint.
The execution socket remains independent at `/cluster/v1/node`. Device-network
disable invalidates grants and shuts down active device connections without
stopping Main desktop access. Registry revocation also terminates that device's
live and execution streams.

Child has no backend HTTP listener. Readiness, status, inventory and shutdown
use inherited process IPC, with only read-only scoped status/inventory exposed
to the trusted renderer. Micro App windows use a per-run isolated Electron
protocol (no Child TCP listener); only the existing app-scoped relay reaches
Main. HTML previews use short-lived Main capabilities in a sandboxed iframe.

### Vue application

`app/src` uses Vue 3, Vue Router, and Vite. Chat views include conversation and
tool activity, session navigation, files/previews, and related controls;
agent, span, and log views use backend APIs. Electron `file:` loading uses hash
history; browser deployment uses web history.

Shared button styles live in `app/src/styles.css`, not `App.vue`'s scoped styles.
Use `btn` for a standard action, `btn primary` for its main action, `btn ghost`
for a quiet action, and `btn btn-sm` for compact controls. Low-specificity
defaults cover theme, focus and disabled states while preserving component-owned
icon buttons, navigation rows and other specialized controls.

The [visual design system](../DESIGN.md) records the implemented Quiet Workbench
palette. Shared light/dark tokens separate neutral surfaces, readable text,
blue interaction/selection, and success/attention/error states. Conversation
surface aliases distinguish incoming input, assistant content, and supporting
tool actions without assigning a status color to a sender identity. Ordinary
thinking, tool activity and ready states stay neutral; completed, failed and
needs-reply states retain explicit text and semantic colors.

Sidebar spacing is defined by the `--sidebar-*` tokens in `app/src/styles.css`:
32px navigation rows, 36px project headers, 16px nesting, 4px heading-to-list
spacing, 12px between projects, and 16px before separate sections. Narrow or
coarse-pointer layouts use 44px rows and action controls. Project, folder, bot,
and automation labels share explicit alignment columns; long names truncate
instead of changing row height. `FoldersSidebar` supplies these dimensions to
`TreeRow` through scoped variables, leaving the file workbench's tree density
independent.

The file explorer and ordinary file tabs use Material Icon Theme via Iconify's
`@iconify-json/material-icon-theme` collection. `app/src/file-icons.ts` maps
file names, compound extensions, and common directory names to complete UnoCSS
classes, with generic document/folder fallbacks and open/closed folder variants.
UnoCSS embeds the selected colored SVGs in local CSS; no runtime icon service is
needed. Loading spinners, remote-workspace indicators, Git decorations, and diff
tab icons retain their existing meaning.

In the Project editor, `EditorGroupHost` owns one `ProjectFileExplorer` beside
both editor groups. Its normal-flow header control stays on the left; file
exploration is not positioned over the conversation or teleported with it.
Roots are deduplicated from actually open conversation descriptors and the
Project-scoped registered folder catalog, not the sidebar's historical session
list. Each root expands independently. Session file sources carry the owning
`sessionId` explicitly through tab identity, previews, diffs and Git reads;
folder sources retain the registered ID and remote preview restrictions.
Closing a conversation removes its root, without changing file data. The
sidebar still expands folder conversation lists and parent/child conversations;
these navigation lists are not filesystem trees.

`Ctrl+Shift+E` toggles the Project explorer; standalone workbenches retain their
own explorer and narrow-screen drawer. The Project header control remains
available on narrow screens too. Escape from the Project tree closes it and
returns focus to that control. Existing standalone shortcut eligibility still
ignores key repeats, IME composition, and open dialogs/menus.
Electron forwards the same action through the existing document-shortcut bridge
so editor iframe focus does not prevent toggling; the renderer owns eligibility.
The file tree's path search uses `rg --files` in the owning local or remote
workdir, honors ripgrep ignore rules, and returns at most 200 matching paths.
It does not search file contents or fall back to Main's filesystem when a remote
executor is unavailable. The Changes view still filters its loaded Git entries.
Missing ripgrep and remote failures are displayed as errors, not empty results.
Git inspection errors and their retry action belong to Changes, not Files.
Changes remains accessible during Git loading or failure, including when the
first inspection fails; ordinary file browsing does not depend on Git success.
Local Git inspection streams index records with a 64 MiB byte budget rather
than rejecting repositories with more than 5,000 tracked files. It validates
distinct tracked parent paths before running status and retains the 2 MiB
ordinary command-output, timeout and concurrency guards. Returned changes and
untracked traversal candidates are bounded to 5,000; reaching either budget
returns an explicit incomplete status, never a false clean state. A smaller
workdir can reveal omitted changes. Git LFS does not reduce index path counts.

Knowledge shares the explorer position on desktop: category filters, search,
and entry navigation replace the file tree while Knowledge is selected. The
catalog stays open as its own document tab, and each entry opens a separate
deduplicated tab. `panel=knowledge&entry=...` identifies the active entry in
the conversation URL; browser back/forward and Alt+Left/Right move through
visited views, while the Knowledge breadcrumb returns to the catalog. On narrow
layouts the navigation stays inside Knowledge instead of taking a second pane.
Project Settings (General, Models, Bots) and Agents also open as
deduplicated, closable tabs in the selected project's conversation workbench.
Their project-scoped URLs remain deep links; switching tabs keeps the current
conversation mounted. Agents is reached from the project sidebar rather than
the Diagnostics navigation, which still owns Spans and Logs. Session Diagnosis
remains a separate permanent conversation tab.

Sidebar chat recency uses the later of persisted message activity and the last
actual edit to a nonblank local composer draft, within the existing project,
folder, bot and automation groups. Drafts are not permanently pinned: clearing or
sending removes their activity contribution. Opening, switching, restoring and
migrating drafts do not refresh edit time. Browser storage preserves draft text
and optional activity sidecars scoped by API endpoint, Project and session;
legacy drafts without edit metadata keep message-based ordering until edited.

Folder registry loading does not insert a sidebar text row. Existing folder
icons become same-size loading indicators, with a header indicator for initial
loads, an accessible status announcement, and reduced-motion support. Refreshes
retain the current rows; load failures still expose the error and retry action.

Project navigation has pinned and hidden states, not a persistent initials rail.
When hidden, the content toolbar shows the current project and opens the full
navigation as a temporary overlay without resizing the work area. Selecting a
conversation, folder draft, knowledge view, or automation closes the overlay;
Escape and outside clicks dismiss it, and keyboard focus returns to the trigger.
Desktop users can pin it again at their saved width. The tree stays mounted to
retain disclosure and scroll state. Mobile always uses the overlay without
changing the desktop preference. Existing sidebar `collapsed` preferences now
mean fully hidden; the storage key and preferred width remain compatible.

On phone-width browser views (700px and below), `MobileChrome` replaces the four
stacked navigation rows with one 56px header. Existing global navigation and the
project sidebar are teleported into a shared drawer; the active `FileWorkbench`
owns the header's view picker and contextual actions. Hidden cached conversations
cannot retain header ownership. Desktop Electron chrome and desktop pane layout
are unchanged. Session details, rename, diagnosis, Knowledge, files and child
return remain reachable through sheets rather than extra persistent bars.

The conversation heading's **Diagnosis** action, or the phone conversation actions
menu, opens a modal dialog over the existing Conversation view. Blank drafts omit
it until a session exists. It does not register an editor tab or replace the
composer or history DOM. Its section is retained in the conversation's in-memory
state. Dismissal restores focus, and hidden conversations stop diagnosis reads.

The centralized Project file explorer uses compact single-line root names with
workspace icons and a short device source label. Optional public picker
device names are preferred; unavailable metadata falls back to Main, LayerFS, or
a remote node short ID. Full names, paths, and remote node IDs are available in
shared HoverInfo on pointer hover and keyboard focus, not as wrapped row text.
The current conversation contributes a Session files root once it has a session
ID, even without a Folder/Workspace binding. This root browses session data,
not the effective workdir, and does not list other conversations' data. Folder
roots are the union of explicit `folderId` bindings from conversations open in this Project's editor groups,
filtered against the catalog before deduplication by canonical local IDs or remote
node/root identity. Closing or rebinding the last owning conversation removes its
folder root; unbound conversations and project-only tabs do not expose unrelated
catalog entries. Display metadata is never resolved as a local execution path.

Cross-Project file activation restores the retained workbench resource and carries
its exact editor ID through route synchronization. Publishing that resource does
not also focus its conversation. Deferred conversation focus is scoped to the
route and resource that requested it; catalog loading/error/recovery publication
is not navigation and must not steal file focus. `ProjectFileExplorer` remains
mounted when its Project is hidden, retaining open file owners and view leases.
Sidebar idle replacement closes only a conversation descriptor, not its resource
controller or the Project's file owners. Media elements may be released while
inactive without closing the file descriptor or destroying its preview owner.

Middle-click closes the targeted closable tab in either editor group without
selecting it or activating another group. Standalone document tabs
use the same convention; permanent standalone Conversation remains
unclosable. Middle mousedown prevents browser autoscroll, while left-click
selection and right-click context menus retain their existing behavior.

Composer text is saved to `localStorage` as it changes, scoped by API base,
Project, and logical session (with a separate unsent draft per Project).
Refresh and conversation switches restore that text. First-send preparation
moves it to the assigned session key; only confirmed admission clears matching
submitted text, so failures and newer edits remain recoverable. Deleting a
session removes its saved text. Storage failures are visible in the composer.
This is device-local text persistence, not a server draft or attachment backup:
selected files, image edits, and file/folder context chips are not persisted.

Diagnosis uses `panel=diagnosis&diagnosis=trace|prompt|tools|stats` in the conversation
URL. Refresh and URL navigation open the dialog at the selected
Diagnosis section; `prompt` selects System prompt. Child panes independently use
`childPanel` and `childDiagnosis`, without replacing the primary pane's state.
Only the conversation owning the current route may update these keys. Existing
Knowledge navigation, child selection, and unrelated query parameters remain
intact. Trace filters, expanded events, and historical segment selection remain
in-memory; they are not encoded by these view-selection parameters.

The drawer supports rightward swipes from anywhere in the viewport's left half
and leftward swipes inside the open drawer. Once horizontal intent is established,
its position and backdrop track the held finger; a 64px threshold commits the
change on release, otherwise it settles back. Vertical scrolling, multi-touch,
editing controls and code surfaces do not initiate it; browser-owned
history gestures may take precedence. The hamburger remains the reliable entry.
The mobile composer places plus/options, microphone and send/stop in a toolbar
below the full-width 16px textarea, so simultaneous actions do not overlap typed
text. Options retain attachments, model settings, execution location
and guidance for a running agent. Plain Enter inserts a newline on phones.
The frame follows the visual viewport to accommodate keyboard resizing and uses
safe-area insets. Hardware/browser-specific keyboard and gesture behavior still
requires real-phone validation.
Phone messages use 8px safe-area-aware gutters rather than the desktop 112px
column allowance. Assistant/action rows can fill the column; user bubbles retain
a 92% cap. The history rail becomes a touch-sized list in contextual actions,
reusing the same markers and scroll navigation instead of covering message text.
The compact history minimap fades its top and bottom edges independently only
when more markers can be scrolled into view in that direction. Its alpha mask
updates after scrolling, marker changes, and viewport/composer resizing; it does
not fade the mobile history list or teleported message previews.

Custom tooltips, hover information cards, composer popovers, context and selection
menus, slash suggestions, history previews, connection notices, folder forms and
session-work popups share `OverlayTransition.vue`. They fade in over 160ms and out
over 100ms. `HoverInfo` sources share one floating surface: moving
between sidebar/chat controls updates its content and accessibility owner in place,
with a 180ms translation to the next anchor. Its first appearance adds a small
4px rise; anchor placement uses unscaled dimensions and clamps to the viewport.
Interactive hover cards reuse that surface with their dialog role and focus
behavior intact. The chat history rail also reuses and translates its preview
between markers. Other anchored
popups use opacity-only motion to preserve their measurements. Leaving
content is immediately inert and hidden from accessibility APIs, while its DOM
remains for the exit transition. Interrupted exits restore interaction on reopening.
Mobile bottom sheets use the same timing with a short 12px rise; side drawers
keep their existing swipe-driven motion. Composer sheets remain mounted through
exit and are then released, rather than disappearing before their transition.
All these transitions respect `prefers-reduced-motion`. Browser-owned `title`
tooltips are not controlled by this motion layer.

Message presentation distinguishes human input from session-to-session handoffs
and background events using recorded source envelopes, independently of the
model protocol's `user` role. Human input uses a blue-tinted surface and border;
incoming session messages and outgoing message tool calls use the same neutral,
fixed-height preview card with a labelled session link. Collapsed cards show one
heading row and a five-line window onto the rendered message body. Both directions
use the same Markdown typography, paragraph spacing and code styling as ordinary
chat messages; the card only clips the existing body, without overriding it.
Clicking the card expands that same body without duplicating it, with animated
expansion and collapse respecting reduced-motion preferences. The header's toggle
also works by keyboard; the session link navigates without toggling the card.
Collapsed body content is inert, keeping clipped links and controls out of the
tab order; conversation search expands the card before highlighting a match.
Call results and task completion/failure/cancellation responses use the same
preview card, including historical completions without a navigable source.
A bottom gradient fades the collapsed body into its card surface and disappears
when expanded. Assistant replies and all these cards share the tool-entry rail's
outer width. The centered conversation rail, rather than each Markdown body,
owns the reading measure: it is capped at 860 CSS pixels, matching the composer's
maximum width, with desktop gutters reserved for history navigation and safe-area
gutters on mobile. Chat Markdown fills its containing card without a separate
character-based width cap; code blocks keep their local horizontal scrolling.
Human bubbles remain content-sized and right-aligned. Preview expansion changes
height, not body width, and Markdown's existing source-newline behavior is unchanged.
Delivery status remains visible on outgoing headers, with
receipts and tool details inside the expansion. Incoming session messages remain
on the same list spacing as ordinary tool rows, without additional outer margins, and are
excluded from human resend actions. Trace provides a separate `SESSION` filter and keeps the original
envelope available as raw evidence. Missing legacy provenance is not inferred
from a sender name or session-like ID; these labels do not grant permissions.
The web channel preserves the same sender envelope on live peer-message
projections, so progress and request cards do not wait for a history reload to
show their origin. Their session links open the source conversation (or its read-only
execution trace). Human-history markers scroll to the corresponding rendered
message in the current pane. Manual scrolling away from the bottom also suspends
automatic jumps during incoming messages, streaming output, and history refreshes.
Initial conversation history mounts the latest four presentation rows first, then
prepends up to four more per animation frame after the preceding DOM commit. A
presentation row can contain a complete tool group; all message indices, keys and
execution/question/decision/I/O projections still derive from the full loaded
history. Rail and search navigation wait for the requested row to mount. Each
prepend preserves either bottom-following or a retained row's viewport offset;
hidden/deactivated panes pause the scheduler, and context changes/unmount cancel
pending navigation and scroll restoration. This bounds row counts, not individual
Markdown or tool-group execution time, and is not history truncation or virtualization.
Retained presentation rows are independent flex boxes with `content-visibility: auto`
and remembered intrinsic block sizes, allowing the browser to skip offscreen
layout/paint when a cached conversation returns. Row components, disclosures and
searchable text remain mounted; this is rendering containment, not a bound on DOM
memory or a conversation-cache eviction policy. Passive history-rail tracking
measures the outer row boxes rather than forcing skipped descendants to lay out;
explicit navigation still resolves the exact message. Printing disables skipping.
KeepAlive reactivation restores the last active scroll offset when browsing, or
resumes bottom following; hidden-layout scroll events do not change that intent.
Workspace split widths come from `ResizeObserver` deliveries rather than a
synchronous geometry read during mount/KeepAlive activation.
Following resumes when the user returns within 32px of the bottom or starts sending
another message; a delayed send acknowledgement does not override subsequent
scrolling. Explicit peer progress and
acknowledgement updates are grouped
in the rail across intervening assistant/tool activity; the group expands into
individually navigable messages. Human input, explicit peer requests/questions/
handoffs, unclassified peer messages, decisions, completion events and context boundaries are not folded into
these groups. Blue human marks, neutral collaboration marks and thicker horizontal rectangular decision
marks distinguish sources and decisions without relying on color alone; the
mobile history list exposes the same grouping. All incoming session messages,
including requests/questions and unclassified messages, use the same full-content
expansion regardless of length; history-rail grouping remains intent-specific.

Decision `ask` calls render as decision records rather than generic tool activity, with
the question, choices, paired answer and raw receipt available. User answers,
parent answers and timeout defaults remain distinct. Failed or unconfirmed
receipts never imply approval or an active wait. Only the validated live yield
endpoint marks a record as **Needs your reply** or **Waiting for parent**, including
when the matching tool call has not loaded yet. Decision previews and history
anchors use the same presentation as the conversation. Existing composer controls
remain the only answering surface; historical cards cannot answer old questions.
Authorized users may mark historical premises obsolete without rewriting answers. Durable
records retain identities and distinguish cancelled requests from failed
or unconfirmed requests, even before ordinary tool results have been saved.
Unanchored records remain navigable instead of disappearing with an incomplete
tool pair. Web decision cards can expand agent-selected source references to
read the original question, choices and recorded outcome from its pinned
segment, or open that source session. Lookup failures are explicit and cannot
leave stale source content visible. This preview never provides answer controls
or claims that an unresolved historical source is currently waiting.

Current user-addressed questions provide separate explanation/revision and
investigation/deferral controls,
without consuming the ordinary composer draft. Historical discussions remain
read-only except for the explicit premise-invalidation action. A lazy decision
relationship graph follows citations, recorded revisions and historical
reconsideration links, retaining shared references and cycles without duplicating
nodes. Reads stay within the current Project API base and validate full
session/segment/request identities. Graph expansion is bounded to 16 nodes and
five reference steps; missing sources and truncation remain explicit. Selecting
a node exposes the original question/options, recorded outcome, recipient and
identity, never answer controls. Dashed citations are agent-selected references,
not verified causes or reporting relationships; solid edges record revisions.
The graph is a refreshed historical snapshot, not proof of a live wait.
Its inspector renders the structured goal/evidence/assumption/recommendation/
impact flow, with exact source excerpts and distinct unverified proposal nodes.
Old records without briefs say so; the UI does not fabricate a rationale.

Decision guidance asks agents to verify premises and investigate alternatives
before escalating, distinguish user constraints from worker recommendations, and
write self-contained questions covering the original goal, evidence/uncertainty,
the reason for human input, recommendation/tradeoffs and blocked/unaffected work.
The brief shape and source authorship are validated, but abstraction quality,
comprehension and causal interpretation remain agent responsibilities, not
enforced proof or permission. Cross-topic reporting ownership is independent of
answer authority. Synthetic grader replay tests cover recommendation-versus-
user-constraint provenance and lifecycle behavior; they do not establish the
reliability of an unconstrained model's reasoning or independently verify causes.

Sidebar yields show a highlighted **Needs reply**
badge; folded folder, bot, automation and conversation-family indicators
prioritize those waits over running work, without treating blocking calls as
requests for a reply.
Initial conversation-history loading uses a pulsing message skeleton, paused
for inactive panes or hidden documents and static with reduced-motion preferences.
Background `exec` completions (`background-task-complete` from `background-task`
with `kind=process`) appear in timeline order in the adjacent **Execution process**
disclosure, or in a compact group of their own. Failures remain visible while
collapsed. Expand an entry for its recorded command title, output and event details.
These are still session events, not additional tool calls or execution intervals.
Outgoing `message` calls (including `invoke_tool` wrappers) render separately from
generic tool groups with their content, a recipient-session navigation control,
and paired receipt details. Queued, silently recorded, failed and unconfirmed
results remain distinct; queue admission is not recipient completion. Historical
calls without a result do not claim delivery.
Conversation rows share the same base indentation under folders, **Chats**, and
bot groups; nested session lineage adds indentation relative to that base.
The composer accepts dropped files (including mixed image/document batches) as
pending attachments, using the same deduplication and upload path as **Add file**.
Only images receive thumbnails; dropping does not upload until Send. Image-preview
drags retain their source metadata. Remote workspaces accept validated images
and [audio/video uploads](media-attachments.md) in Main-private session storage. Directory drops are
rejected explicitly rather than creating empty file attachments.

Attachment parsing shares `src/utils/media-parse.ts` between channel delivery and
the renderer. `MEDIA:` may follow a label at the end of a line; Windows paths,
spaces, and quoted paths are supported. Inline/fenced code examples remain literal.
The web media route accepts absolute generated-file paths only within the selected
chat's resolved local workdir, alongside inherited private uploads. Realpath checks
still reject traversal and symlink escapes; unrelated sessions, other Projects,
and remote/unavailable workdirs do not gain filesystem access. Explicit `sessionId`
media requests remain limited to that session's private uploads.

Protected attachment, image and File Preview downloads share an in-memory manager
per Vue application. Navigating between views or unmounting a virtualized message
keeps transfers alive; unmounting the app cancels them. The header and attachment
cards share progress, cancellation, retry and completion state. The manager runs
three transfers at a time, deduplicates active resource URLs (including renewed
mobile tickets), and retains up to 50 finished entries. External links retain
native behavior. There is no persistence across reload or application exit.

The renderer keeps request authorization. Electron writes binary chunks through
trusted main-frame IPC to temporary files under the OS Downloads directory,
publishing without replacing existing files; reveal uses an opaque completed ID.
Android retains its native byte bridge. Supporting desktop browsers can stream
to a user-selected file; the fallback buffers a Blob and reports browser handoff,
not a confirmed disk save. Neither web path guarantees survival of closing the tab.

Explicit local media and raw downloads (`download=1`) support byte ranges with
If-Range when a version is available. Small files use a content snapshot; large
files rely on open-file identity and high-resolution change metadata, not an
immutable snapshot. On network interruptions the client retries up to twice,
appending only on matching ETag, offset and full length. A full response replaces
the partial; missing validators (including remote Child streams) mean restart.
Local `[download]` debug timings include first byte, elapsed and sink write time,
byte count and retries, never URLs, credentials or filenames.

Relative Markdown file links in conversation messages open a document tab in the
existing File Preview, resolved against that conversation's workdir rather than
the browser route. The explorer highlights the active file, expands its ancestors,
and scrolls the matching row into view when available. Opening a link refreshes
the tree and selects its Files view; a missing tree entry does not block preview.
Wide layouts reveal the sidebar; narrow layouts keep the preview unobstructed.
External URLs, application routes, downloads, fragment-only links, and modified
clicks retain their existing behavior. Preview requests still use the owning
session's scoped file API, including remote workdir routing; this does not grant
access to arbitrary absolute paths or paths escaping the workdir.

Rendered HTML document previews remove the outer top and side gutters and
reserve only the measured composer height at the bottom, without an extra gap.
Short viewports can shrink the iframe rather than enforcing a minimum height.
Source views keep their normal text gutters; the embedded page's own styling,
sandbox, and non-HTML previews remain unchanged.

Chat image attachments, Markdown images, and pending image thumbnails open the
shared `ImageViewer` native modal dialog instead of navigating away. Images fit
the viewport by default; actual-size mode provides a scrollable view of large
screenshots. The dialog preserves authenticated attachment URLs and downloads,
reports loading failures with Retry, and restores focus without scrolling on
close. Markdown image affordances are added after sanitization and support
Enter/Space. Switching conversation, history segment, or active pane dismisses
the preview; background message updates do not.

Ordinary conversation badges count indexed final replies newer than `readThrough`.
Main stores the shared Web owner's furthest observed reply per logical session in
Project state (`session-read-through.sqlite`), independently of JSONL or SQLite
session snapshots. The Project-scoped `POST /api/sessions/:key/read-through`
accepts only a timestamp in that session's bounded `finalReplyTimes` index for
ordinary conversations. A fresh scheduled run instead accepts only its settled,
published `attentionAt`, including a failure or timeout without an assistant
reply. Each run has a separate logical session ID. A forward change invalidates
metadata for the existing summary subscribers; it is not a completed turn.
Renderers scope local receipts by Main, Project and session. Iroh clients use a
stable peer partition, not the bridge port. They import only matching legacy
timestamps, coalesce writes and retry temporary failures. They
flush pending receipts on page hide, foreground restoration and live reconnection.

Notification sounds are owned once by the renderer application, not by individual
chat panes or Electron business logic. After a user gesture unlocks Web Audio,
the monitor observes the shared project catalog and session snapshots across
Projects, including when another application page is open. It does not maintain
its own graph/stages/catalog polling or duplicate the panes' snapshot reads.
A successful turn invalidation carries `completedTurnId`. Only when the turn
adds an accepted reply to `finalReplyTimes` (the unread-reply index) does it also
carry `finalReply: true`. The renderer uses this live fact for main web
conversations, not stage transitions or the local unread count. It deduplicates
turns and ignores replay. Old publishers without the marker remain silent for
replies. The separate system toast still checks for successful completion and idle.
User-addressed questions have their own ascending cue, deduplicated by request
ID. Parent-directed questions, subagent completions, temporary tasks/calls,
initial snapshots and reconnect baselines do not trigger sounds.
**App settings > Sounds** stores local enable/event/tone/volume preferences;
the former idle switch initializes the final reply switch. The toolbar provides
quick mute. Web Audio synthesizes the tones locally. Cues are grouped and
rate-limited, with questions taking priority.
Autoplay restrictions and device mute still apply; a closed or suspended renderer
cannot notify. Each application window owns its own sound monitor.

### Device access

Main and approved Child desktops belong to one owner. Installation context
separates desktop, Child-local recovery and mobile access. Gateway authentication,
route restrictions and Project checks apply independently of renderer controls.
See [desktop pairing](desktop-pairing.md) before reverting an existing installation.

The former Workspaces page is consolidated into each node's workdirs and supported
operations; `/workspaces` and `/nodes` redirect to `/settings/nodes`. Nodes consumes a versioned,
allowlisted read-only inventory alongside separate Main desktop administration
commands, not product fixtures. The renderer validates responses, polls every
five seconds while visible, aborts requests on navigation, and displays errors
without stale online statuses or synthetic fallback devices. Unsupported fields
are omitted. Workdir IDs identify device-local directory bindings; operation
support has no independent Capability IDs or registration hierarchy.

Main's `GET /nodes/v1` combines its configured identity, registered local shell
and project workdirs, and approved/revoked Child records. Remote availability
requires a compatible authenticated connection and fresh workdir/operation
support from that connection, not persisted `online` flags. Inventory reports
workdirs, lightweight node/workdir support and `executionProtocol`; advertisements
do not bypass existing Project/Folder access checks. Remote versions and last-seen times
are not currently reported. Main controls approvals, revocation and networking;
both Main and approved Child desktops can create device invitations.

For [agent device inventory](tools-and-automations.md#device-inventory-and-occupancy),
Main derives anonymous occupancy from recent native desktop samples. It resolves
the reporting device from the authenticated connection, not a body-supplied ID.
Browser or phone activity alone cannot establish use of that computer.
`UserPresence` keeps per-window samples in memory only; by default samples
expire after 45 seconds, with a two-minute activity window. Occupancy neither
identifies a person nor controls scheduling.

Child queries only its local executor inventory and status through scoped native
IPC. Its status follows the authenticated Main execution transport; local
readiness does not mean that the workspace or required workdir is available.
Inventory exposes no device credentials or signing keys.

The application no longer installs approval fixtures or displays an Approvals
tab. The legacy `/approvals` route redirects to Nodes. Paired nodes are trusted
to run supported operations without extra per-operation prompts; existing
Project/Folder/session rules still authorize directory access and operations. Main's Nodes
pairing flow confirms device identity and execution trust, not per-operation
approval. Main's **Remove device** revokes trust but cannot guarantee that
already-started commands have stopped. Multi-device release acceptance remains
incomplete.

## Programmable browser I/O

For desktop applications, see [official desktop MCP](computer-use.md).
`src/desktop-mcp/` manages the reserved `agent-desktop` source through generic MCP.
The host serializes calls across Projects, validates owning-conversation/device/role
authority, and uses the existing consequential-confirmation flow. Access is broad,
not window-bound; desktop output uses normal MCP/provider history handling. On a
cancelled/lost dispatched outcome, the host blocks further desktop calls and reports
manual reconciliation/restart requirements; it never replays an unknown action.
Bounded shutdown applies to directly owned MCP processes, not user-launched apps
or all platform helpers. Local-executor disablement disables this capability.

`src/io/` connects first-party browser input and interaction to an agent-started
local backend. The agent uses existing execution tools to start that backend in
any language, then registers its WebSocket endpoint, input sources and initial
controls through dynamically discovered `io_capabilities`, `io_run` and
`io_surface` tools. These tools do not grant device permission or execute a
second scripting engine.

The shared Web/Electron renderer owns permission prompts, device previews,
start/stop controls and backend-driven UI. Browser events pass through Shadow's
authenticated same-origin HTTP gateway to the temporary service, so that service
does not need to handle browser CORS, Electron origins or launch credentials.
Business logic, model calls and output locations belong to the temporary
backend, not to a first-party processor/sink graph.

The shared `io` live topic only invalidates state. Bounded event requests and
an update cursor carry source/control events and asynchronous UI, preview,
status and artifact results. Finishing input stops devices but preserves the
connection while the service finishes processing; cancellation closes the
input channel. Backend processes remain managed by existing execution tools.
Active capture is not restored after a restart.

Client discovery and active capture leases have separate recovery behavior.
An idle renderer renews an expired client registration automatically, including
when returning to the foreground, without opening devices or resuming a run.
Leaving a Project drops unused cached registrations and aborts pending ones;
an active capture keeps its owning Project registered. Only the explicit
`403 client_expired` response triggers quiet idle recovery. Other failures and
failed re-registration remain visible. Losing a client during active input or
processing still terminates that execution and requires a new explicit start;
the backend's 15-second lease and consent checks are unchanged.

This is a local user-interaction capability, not full Web API coverage or a
whole-host sandbox. It does not add another script execution mechanism;
ordinary agent scripts retain their host execution privileges. Arbitrary embedded webpages,
remote capture and unattended recording are outside the first implementation.
See [Programmable I/O](io.md) for supported flows and validation boundaries.

### Reusable applications and LLM access

There is already an OpenAI-style, non-streaming model HTTP surface:
`GET /v1/models` and `POST /v1/chat/completions` in `src/providers/routes.ts`,
mounted at the host and under `/projects/<id>`. It calls the configured provider;
it is not a SessionManager tool loop or a complete OpenAI API implementation.
The normal gateway authentication and origin rules apply. A standalone
application backend can integrate with that surface using authorized access;
do not embed provider secrets or the broad host launch credential in generated
frontend code.

`src/microapps/` supplies a separate Project-owned app registry, immutable source
revisions, direct open after publication, start/stop/reopen lifecycle and an app-scoped model
bridge. `micro_app` is a discoverable agent tool, not an approval API. The
Project workbench's Apps workspace reviews source. Web opens an isolated loopback
iframe; Electron opens a separate sandboxed BrowserWindow with no host preload
or credentials. Published apps have Windows task-menu launch entries that retain
only stable Project/app identities and request fresh authorization on open.
Optional PNG branding is part of the reviewed revision. Electron authorizes host
requests from its workbench main frame only, not app windows or subframes.
The model bridge calls the provider with no tools and enforces the
pinned Project model, manifest output limit, persistent per-publication attempt
allowance and concurrency cap. Legacy approval records migrate without starting
apps or resetting used calls; owner authentication and device permissions remain.

Static Web assets may use an optional Node/Python backend. The backend is a
normal host process, not a sandbox, and dependencies are not auto-installed.
Durable `.microapps` records/data do not depend on the author conversation or
its JSONL/SQLite store; processes never automatically resume after restart.
See [Micro Apps](microapps.md) for limits and opt-in isolated A2A acceptance.
This initial local framework is not standalone distribution, remote/mobile app
hosting, or evidence of audio/device integration readiness. I/O capture cards
and A2A delegation remain distinct capabilities.

## Electron lifecycle

`desktop/src/main.ts` owns the BrowserWindow, navigation policy, external-link
handling, directory selection, bootstrap IPC, and backend host. Web preferences
enable context isolation and sandboxing and disable renderer Node integration.
`preload.ts` exposes a narrow setup/runtime API, not arbitrary filesystem or
process execution.

`ipc-contract.ts` stays sandbox-safe: shared channels and value parsers must not
import Node filesystem/process services. Main-only pairing and directory handlers
live in `ipc-main-handlers.ts`. The desktop build test loads the bundled preload
in a real sandboxed Electron window and verifies the `shadowDesktop` bridge and
an IPC round trip.

`desktop/src/navigation.ts` keeps navigation within the configured renderer.
External HTTP/HTTPS links, including Markdown's `target="_blank"` links, open
through the system browser without creating another Electron window. Other
protocols remain blocked, internal routes remain in-app, and browser-launch
failures produce a desktop error dialog. This does not change browser-hosted
Markdown behavior or grant local-file access.

The shared renderer shows minimize/maximize/close only when the native window
capability exists. A normal browser bootstraps its own backend session and has no
native window controls; setup/runtime recovery remains an Electron concern.

The bootstrap coordinator persists setup state and a Main/Child launch profile,
initializes the selected role, and starts/resumes its backend before mounting
the product UI. First-run presentation defaults to Main and the saved/default
data directory; role, local execution, and custom-directory choices remain under
optional advanced settings. The renderer automatically drives the existing
directory and initialization commands, preserving their resumable states rather
than adding a second configuration writer. During `configure-provider`, a guarded
`prepareProvider` IPC prepares the launch profile and starts the authenticated
Main runtime without completing setup. The wizard reuses the normal HTTP
`ProviderSetup` component and advances after a live provider readiness check.
Legacy `launch-main` states also check their connection, and Child retains its
separate pairing/consent flow. Child onboarding invokes the existing production pairing code
in the backend, keeps the PIN out of process arguments and saved configuration,
and uses OS-protected identity storage. Local runtime readiness and connectivity
to Main are separate states. The renderer can show first-run setup, pending
approval or recovery rather than pretending the device is connected.

After saved setup is complete, Electron main starts the Main or Child backend
with `utilityProcess.fork` without waiting for a renderer request. First-run
setup starts it after role configuration. Renderer bootstrap observes the
current attempt; failed startup requires an explicit retry rather than retrying
on page reload. Closing the main window normally hides it. To release the
workbench renderer while keeping Electron, the tray, and the backend running,
choose **轻量模式（关闭主窗口）** from the tray. Choose **显示 Shadow** or
double-click the tray icon on Windows to recreate the workbench. This does not
close separately opened Micro App windows or install a system service. The
Electron single-instance lock prevents duplicate same-profile hosts. Explicit
Quit requests authenticated backend shutdown before exiting.
The supervisor still checks authenticated loopback readiness with the existing
15-second deadline. The short-lived Child pairing command remains a Node-mode
helper with private stdin; it is not the persistent Child runtime.
Startup diagnostics break Agent initialization into MCP catalog, skills, agent
types, watchers and sessions. Session timings further separate state loading,
migration, lineage cleanup, legacy task history, completion reports and recovery.
These fixed-name timing records reach the desktop startup log without transcript
content or project identities. Startup infers one-shot execution status from
history only for legacy records without a status; known closed executions remain
closed without rereading their logs. Completion-report scans require a recipient,
and unchanged session metadata is not rewritten. Interrupted managed sessions
and deliverable completion reports still follow the existing recovery path.
The launch credential remains in Electron
main; request authorization is attached only to the current renderer's requests
to the expected literal-loopback backend origin.

`taskbar-activity.ts` polls `GET /api/taskbar-activity` in Electron main,
independently of renderer visibility or the selected Project. Main requires
loopback and the owner launch credential and returns only `{working:boolean}`.
It checks live sessions, calls and published input waits in ready Projects
without enumerating history or starting unavailable runtimes. Active
`llm`, `tool`, `waiting` or `rate-limit` stages drive native indeterminate
progress. Each nonoverlapping cycle makes one request, with a five-second
timeout and a 1.5-second gap before the next cycle. Failed/malformed reads
clear stale progress and repeated diagnostics are deduplicated. Revoked authorization,
window closure, or a lost Main connection clears stale activity and cancels
pending observation. Child hosts are not polled for Main session state.

`pnpm dev` is the local Electron development path; `pnpm desktop` selects
the native Windows x64 NSIS, macOS x64/arm64 ZIP, or Linux x64 tar.gz pipeline.
The release workflow runs native jobs and uploads only verified artifacts. macOS test builds use ad-hoc signing without
notarization. Build configuration and artifacts are
not evidence of clean-machine certification, signing/notarization, automated
updates, or real-device pairing acceptance. Those require their own validation.

## Multi-device infrastructure — WIP

### Intended boundary

Main is the agent authority: providers, sessions, memory, orchestration, and
gateway data. Child supplies machine-local capabilities rather than a second
federated agent brain. Installation role, UI permission scope, and a particular
session's execution locality are distinct concepts.

### Implemented slices

- Versioned registry/protocol contracts, PIN pairing offers/presentation, admin
  approval, device challenge proofs, and node WebSocket sessions.
- Main composition in `cluster/main-cluster.ts`, including a persisted registry
  snapshot and a `RemoteExecutor` bound to connected node sessions.
- Production Child composition with Ed25519 credential references, protected
  key-store adapters, challenge-based connection/reconnection, advertised shell
  and configured workdirs and lightweight operation support.
- Electron Child first-run pairing and role-aware restart, plus Main Nodes
  invitation/fingerprint-approval controls. See the
  [two-device setup guide](desktop-pairing.md) for the trusted-network test path
  and OS credential-store prerequisites.
- `runtime/main/device-network.ts` provides an opt-in private-IPv4 HTTP listener,
  independent of the regular app gateway. It allowlists only PIN presentation,
  device challenges and node WebSocket upgrades; UI, provider, project and
  administration routes are not reachable through it. Requests carrying a
  browser Origin are rejected. Main's launch-authenticated
  `GET/PUT /nodes/v1/network` configures it and reports actual listener state.
  Settings persist beside the cluster registry. A stale interface/port error
  remains visible without preventing Main from starting. Disable closes
  attached transports without revoking identities. HTTP remains unencrypted
  and requires explicit trusted-LAN/VPN consent, not public exposure.
- Versioned jobs with acceptance/status/events, cancellation/deadline handling,
  and exact node/workdir/job ownership checks.
- Cluster owns device trust and routing, not session permission policy.
  Approved, non-revoked devices no longer carry `uiScopes` or
  `nodePrivileges`; session-specific restrictions belong at session/execution
  dispatch. This change does not introduce a new per-session policy mechanism.
  Installation-context UI visibility scopes are separate and unchanged.
  Device approval still requires owner authentication and fingerprint
  confirmation; the approval JSON contains `version`,
  `expectedDeviceIdentityFingerprint`, and optionally `credentialId`.
  Retired permission fields are rejected on this API rather than silently
  pretending to apply restrictions.
- The device registry snapshot is `<workspaceBase>/.cluster/registry.v1.json`,
  not session history. Restoration ignores retired `uiScopes` and
  `nodePrivileges` in approved/revoked records; subsequent saves omit them.
  Identity, public keys, revocation, pending pairings, and capabilities remain
  intact. Old empty permission lists no longer restrict a trusted device.
  Back up before upgrading: compatibility reads old snapshots, but does not
  promise that older builds can read newly saved snapshots.
- Supported Child operations require authenticated pairing, a compatible
  `workdir-execution-v2` connection, current Project/Folder/session access,
  and live workdir/operation support. Retired per-operation approval policies,
  queues, APIs and `awaiting-approval` job states are not restored. There is no
  replacement Grant/token system or generic Resource hierarchy. Cancellation,
  deadlines and directory bindings remain enforced; shell execution is not an
  OS sandbox. Registry readers preserve paired identities and normalize supported
  old directory metadata, but never
  enable old wire execution. Transport jobs are in-memory; durable shell
  reconciliation separately reads old journal records without re-executing.
- Workdir operations for bounded UTF-8 file reads/writes; higher
  layers provide listing, edit, and text-preview paths without giving Main the
  Child's physical root.

The credential-store adapters include Windows/WSL DPAPI, Linux Secret Service,
and macOS Keychain. macOS uses the user's default Keychain through
`/usr/bin/security`, supplies secret values through stdin, and verifies writes.
Pairing and startup require an unlocked, accessible Keychain; over SSH, run
`security unlock-keychain`, pairing, and Child startup in the same login session.
Unlocking a separate SSH connection does not guarantee access from another
security session. Keep that session alive while running the Child. Locked, denied, or
unavailable stores fail explicitly rather than falling back to plaintext.
This implementation scope is not a portability or secret-protection guarantee
on every deployment.

### Locality contract

`WorkdirRefV2` contains a node ID and opaque workdir ID. Display names/paths
are presentation snapshots, not authority. The resolver returns one of:

- managed local workdir with an actual local path;
- available remote workdir with no Main-local path;
- explicit missing/offline/revoked/incompatible status.

Legacy local sessions normalize to managed workdir references derived from the owning
session. The current local resolver does not turn an arbitrary display path into
an external local Folder.

Tools reject remote contexts unless they explicitly opt in.
`read`/`write` have remote filesystem implementations. Session/task `exec` supports
bounded foreground OS-shell commands through the separate
`workdir.process.execute-once` operation on a selected workdir. The Child
resolves cwd, validates the supported operation, and owns
deadline/cancellation cleanup. Main's platform and detected shells are not
advertised as the remote target's capabilities. A generic `process.execute`
advertisement alone does not authorize directory-bound execution.
Remote inline Node/TypeScript, background processes, call-mode exec, search,
dynamic/MCP imports and browser operations remain unsupported; a shell workdir is
not an OS sandbox.

The Main-admin-only `POST /projects/<id>/api/sessions/remote` route creates
a fresh web root from an online node/workdir reference after
[verified project folder registration](#remote-folder-ownership-and-upgrade-boundary).
Both peers must support the new execution protocol; incompatible peers suspend
remote operations while preserving existing sessions and directory identities. The route uses ordinary session construction
and JSONL/SQLite persistence, without accepting paths or rebinding an active
conversation. Subsequent messages still go through the web channel and
`SessionManager`. No raw job-submission endpoint or second agent loop is added.
The Main renderer offers this selection in the new-conversation composer and
defers the creation request until send. It reads the same live node inventory,
disables unavailable Child workdirs, and never supplies a physical execution path.
Remote attachment staging is not implemented, so the UI does not pass local file
references off as usable remote attachments. Remote file browsing is explicit,
with bounded loading and no extra operation approval.
Git status and diff endpoints dispatch `workdir.git.status` / `workdir.git.diff`
to the owning Child. `CapabilityGit` resolves its configured workdir root and
reuses the local read-only Git implementation, including HEAD/index/workdir
semantics, path scoping, disabled hooks/filters, cancellation and size limits.
Hooks are disabled with Node's platform null-device path (`os.devNull`), not an
empty `core.hooksPath`: Git 2.55 VFS rejects the empty path even during repository
discovery (`rev-parse`).
Main and the renderer share validated Git response contracts. JSON results are
bounded to 4 MiB; job output is chunked and the Child waits for transport capacity
rather than overflowing its outbound queue. Errors, missing Git and non-repository
folders remain distinct; none triggers Main-local Git fallback. These UI routes
do not clone, stage, commit or switch branches.
The explorer combines file/Git failures into a neutral **Node offline** state
only for HTTP 503 `workdir_unavailable` (sessions) or
`remote_workdir_unavailable` (projects), with the validated locality reason
`node-offline` and non-empty `nodeId`/`workdirId`. Project resource responses
include these fields from the ownership resolver's node/workdir
lookup. Other reasons, authorization failures, unsupported operations, generic
503s, and ambiguous `remote-node-unavailable` execution receipts remain errors,
not evidence that a node is offline. **Check again** retries the same scoped
source; successful Git reconnection also rechecks an offline tree. Nested
folders report offline to the explorer rather than stacking alerts, and
previews use the same classification. Remote media previews first check their
owning directory because browser media elements cannot interpret API errors.
Requests are cancelled when their source or project changes; no recovery
path falls back to Main's filesystem.
Read-only Git failures retain safe operation/stage, actual exit or OS codes, and
fixed cause labels in their diagnostic message. Missing/inaccessible workdirs
are distinct from a missing Git executable. Raw stderr, arguments, paths,
configuration and environment values are not exposed; unexpected failures are
not silently treated as ordinary non-repository folders.
Authenticated Child advertisements can include bounded display-only workspace
paths, negotiated with `workdir-display-v1`; older peers omit this optional
metadata. The header uses current registry metadata rather than trusting a
renderer-supplied or persisted display path. Direct admin web root conversations
also receive a bounded live device/workdir inventory in their runtime context.
This disclosure grants no execution authority and is not exposed as fleet
inventory to public channel conversations.

### Not complete

The Capacitor mobile client uses a separate, opt-in remote UI gateway, not the
Child device listener. `MainMobileNetwork` supports desktop-managed trusted
LAN HTTP or an operator-managed HTTPS proxy over loopback configured through
`SHADOW_MOBILE_ORIGIN`. Single-use owner pairing creates a revocable v2
authorization with no fixed expiry. Exact-resource read tickets remain
short-lived. Browser cookies and device identities
remain separate. Mobile app lifecycle does not own agent execution or persistence.
See [mobile access and release boundaries](mobile.md); native-device acceptance,
signed distribution and any future mobile execution Child remain separate work.

Binary artifact transfer/staging, full remote tool parity, general remote UI
proxy/admin flows, automatic endpoint migration,
recovery/retention semantics,
version-skew deployment policy, and release hardening remain incomplete.
Unimplemented roles are not represented by successful no-op lifecycle services.
Job/process state includes in-memory components; a persisted node
registry is not durable replay for the entire execution system.

## Persistence, configuration, and trust

### Home, session data, and effective workdir

The initial `agent.workspace` (default `./workspace`) identifies legacy Home;
the host derives each active project's **Home** as described
[above](#actual-storage). Inside that runtime, `agent.workspace`
is fixed to its own Home. Ordinary local sessions use a managed subdirectory
derived from a safe logical session ID.
`workspaceRoot`, when present, is the owner session ID inherited by subagents.
The locality resolver separates Home, session-data storage, and effective
workdir, even when the latter two coincide in the local managed case.

`resolveAgentPath` resolves ordinary relative paths against effective cwd,
including `AGENTS.md`, `memory`, `skills`, `agents`, `projects`, and `uploads`.
Only the explicit `v:memory` alias and the documented `.tmp` scratch prefix
resolve at Project Home; internal resources otherwise use virtual resources or
explicit absolute paths. With no selected folder, cwd remains the managed
session directory. Absolute paths are supported by the local helper. A managed folder therefore provides project, **not isolation
from the host or other sessions**.

### Switching the working context

The base [`workspace_use({workspace})`](../src/tools/use-project.ts) tool selects a
registered Workspace **inside the current Project**, not another Project. It accepts
a unique lowercase folder-name slug (for example `app` or `docs`), a human-readable
`name-xxxxxxxx` selector (name slug plus eight ID characters), or its full ID.
[`v:project/workspaces`](../src/folders/discovery.ts) exposes `identifier` and, when
unambiguous, `shortName`. Name-ID selectors do not depend on registry ordering
or growth. Duplicate plain names are rejected; a name-ID collision requires
the full ID, which always wins. Renaming a folder changes its name selectors,
not its full ID. Paths, arbitrary UUID prefixes and `$alias/path` expressions
are not switching endpoints.

Use this tool when a session needs a folder as its ongoing working context
(default cwd and folder-scoped instructions), not as a mandatory first step for
every task involving that folder. A task spanning folders may be better served
by explicit paths or separate subagents/sessions with their own folder contexts,
rather than serially switching the parent session. These are task-dependent
choices, not a requirement to delegate or a prohibition on switching. Explicit
paths do not change the session context; applicable directory instructions still
need to be read and followed.

The tool must be the sole direct top-level call. Parallel batches and nested
script invocations cannot switch; other calls in a rejected mixed batch still
run in the old context. Availability and root `AGENTS.md` preparation happen
before commit, under the existing folder access lease. Missing root instructions
are explicit; unreadable or oversized instructions fail preparation. Root
instructions apply only to that folder tree; nested `AGENTS.md` files must be
read when entering their subtrees. Only selected-folder Skill metadata accompanies
the transition; Project conventions and Project/global skill discovery already
provided by the system prompt are not repeated. Skill bodies are not injected
or executed by discovery. Project/global skills retain `v:skills/<name>`.
The narrow repository convention is `.agents/skills/<name>/SKILL.md`, with
frontmatter name matching the directory. Selected-folder skills are separately
namespaced at `v:skills/folder/<name>` (the reserved `folder` path lists their
metadata and source/scope provenance); resources use an additional relative path.
Only explicitly reading a skill body activates its frontmatter declarations
through the existing lazy ImportTool flow; search, index and resource reads do
not activate tools. Folder scope is resolved from committed session locality,
not caller-provided cwd. Switches remove the previous folder's registrations
from that session while retaining Project/global tools and already-captured
child/in-flight contexts. No global SkillsManager watcher/cache is repointed.
Symlink escapes from the selected folder/skill directory are rejected.

[`BaseSession`](../src/sessions/base-session.ts) saves `folderId`, the workdir
capability and a prepared `workingContext` snapshot together in the existing
session state store. Both JSONL and SQLite retain it; older records have no
snapshot and preserve their existing initialization behavior. The next inference
appends a deduplicated `runtime-context-working-context` history event. Recovery
can replay a committed snapshot even when interrupted before publishing its
result. No per-inference system-prompt replacement is used. The receipt states
old/new context, instruction provenance/scope and supersession of old defaults.
Locality is refreshed for subsequent calls; already running processes and
existing children retain their captured context.

`v:sessions/self.json` exposes `topic`, `focus` and `completed`, not filesystem
paths. An unchanged roundtrip is accepted; unknown fields are rejected. The committed
`session.changed` notification refreshes the existing session list, sidebar
folder selection and file workbench. Browsing alone does not mutate execution.

Switching supports an initially unselected session and local-to-remote,
remote-to-local and remote-to-remote transitions. Remote root `AGENTS.md` is read
as a relative path through the authorized `filesystem.read` executor, bounded to
128000 bytes. Only an explicit `file-not-found` is treated as absent; denied,
unavailable, aborted or oversized reads fail closed. Availability and target
identity are rechecked after preparation, before the state-store commit. Remote
display paths are never resolved on Main and there is no silent local fallback.
A validation, preparation or state-save failure leaves the previous working
context intact. Remote scoped instruction skills can be discovered/read through
`v:skills/folder`; tool-bearing scripts are not executed on Main for a remote
workspace. Remote skill metadata is not filtered using Main's platform or
architecture; this is documentation access, not an execution-capability claim.
Remote instruction/skill reads require a Child supporting `filesystem.read`
`kind: 'file'` (regular-file validation) and skill `within` containment. Older
peers reject these fields and fail explicitly, without fallback to Main.
Remote folder MCP discovery/execution is not enabled by switching;
its snapshot explicitly supersedes the old folder scope without starting services.

### State inventory

| Data | Persistence/lifetime |
| --- | --- |
| Session state and logs | `.sessions`: JSONL files/state or SQLite `sessions.db` |
| Memory and learning | Markdown/JSONL under `memory`, `.learning` progress/outcomes and Soul/identity files |
| Discord policies and scoped memory | Project `bots/runtime/discord-security`: protected reviews/audit, `memory` catalog and immutable blobs, per-scope `learning` journals; session boundary/worker receipts in both session stores |
| Agent types and skills | Workspace `agents` and `skills`; shipped definitions are application assets |
| Work context | Project-local SQLite work records and bounded prompt summaries; folder ownership lives in the host catalog |
| Project catalog/config | Sibling host `projects.v2.json`; per-project `config/project.json` and `config/bots.v1.json` |
| Event subscriptions/sources | `.events/subscriptions.json`, `.events/sources.json` |
| Cron definitions | `.cron/jobs.json` |
| Telemetry | Each project Home's `.otel.db`; separate host `.host.otel.db`; project composition does not use a shared `OTEL_DB_PATH` override |
| WIP device registry | Shared legacy Home `.cluster/registry.v1.json`, unless an explicit host snapshot path is supplied |
| Electron installation | Bootstrap/runtime configuration and launch profile under Electron user data, separate from agent Home |
| Active work | Bus buffers, debounce timers, session loops, task/process registries and executor job records have in-memory lifetimes |

Both `JsonlSessionStore` and `SqliteSessionStore` implement the same interface.
SQLite uses one active `sessions.db` per Project. In [schema 2](../src/sessions/sqlite-log.ts),
`session_states` retains versioned logical metadata (including Project, lineage,
workdir and preload tools), `session_segments` interns physical names and
`session_logs` stores ordered raw records under integer segment keys. The
[manual JSONL export](session-sqlite-export.md) writes V2 directly. Changing a
backend setting does not convert existing history. No previous SQLite log
schema is supported; startup also checks existing SQLite files when reserving
Project ownership, even if the selected backend is JSONL.

No general replication, backup, multi-writer transaction protocol, or
exactly-once durability follows from these stores. Some write failures are
logged while execution continues. Back up real user state deliberately rather
than using it as a test fixture.
Discord scoped state/catalog failures are fail-closed; this does not make every
existing storage path transactional or every corruption automatically recoverable.

### Configuration

`config/loader.ts` loads an explicit config or discovers `bot.config.json` /
`.bot/config.json`, overlays recognized environment variables, and validates
with Zod schemas. It can fall back to defaults when no implicit config exists.
Use the committed example for setup; local credentials/configuration are private.

Persisted App and Project configurations may still contain the retired `voice`
field. Both file-loading paths discard it in memory with a warning before
validation, so old settings do not prevent startup. Loading does not rewrite the
file; the next successful configuration save removes that field. New writes still
reject `voice`, and all remaining settings are validated normally. This does not
restore automatic STT. Composer and the host-only `project-audio` CLI retain
the Project Audio service and its configuration. No C++ inference or audio
setup agent tool is registered.

The `audio-cpp` and `diffusion-cpp` skills use ordinary `read`, `write`, and
OS `exec` for local inference. Their `v:cpp-installations` inventory lives in
Project Home and is scoped to the selected Main or Child device and runtime.
It records versioned absolute file paths, source, expected SHA-256 (when known),
and observed SHA-256; it neither installs nor opens those files. Child paths
are never resolved on Main; LayerFS is not an installation device. The Skills
cover reuse, model-specific flags, license checks and approved output paths.
No runtimes or weights ship with these Skills.

The desktop release pipeline is configured to bundle a separate, pinned
aria2 CLI for approved, resumable HTTPS transfers. Native Windows x64, macOS
arm64/x64 and Linux x64 builds use the same pinned upstream source revision;
the package checks for its GPL license, corresponding source and build
instructions, and verifies executable architecture/version and packaged
hashes before delivery. Native builds and installed-package downloads must
still be exercised on each target platform. The local-only `download` tool requires an explicit
SHA-256 and consent, stages and resumes a partial file and exposes it only
after verification; large downloads run through the existing background-task
system so they can be observed or cancelled without holding a tool call.
It never silently uses a `PATH` binary. Source and built development backends
in a repository checkout resolve `desktop/aria2/aria2c` (`aria2c.exe` on Windows)
relative to the code, not the session workdir. These ignored local assets must
be prepared explicitly; an absolute `SHADOW_ARIA2C_PATH` can select a trusted
pinned copy instead. Packaged backends retain the neighboring resource path.
Its Skill
describes cache reuse and leaves repository resolution and authentication
to HF/ModelScope tooling. Bundling this small downloader does not bundle
the audio.cpp or sd.cpp binaries or any model weights.

`bot.config.example.json` selects `gpt-6-astra@copilot` with medium reasoning
effort, SQLite session storage, web settings,
and `restrictToWorkspace: true`. These are example choices, not all schema
defaults: the schema still defaults session storage to JSONL, and the web channel
is instantiated regardless of that example's enabled flag.

Fresh projects receive their own Home and project settings, but leave model
overrides unset. App defaults live in the host configuration; shared provider
keys remain host-owned and bot credentials have their own project store.
`GET/PATCH /api/app/model-defaults` manages App overrides;
`/projects/<id>/api/config/model-defaults` manages project overrides. Responses
include effective values, explicit `overrides`, and `inherited` values. A null
patch field removes the override. Session overrides use the existing session
config endpoint and persist in both JSONL and SQLite. Chat shows the current
model and reasoning defaults without loading the complete model catalog. Opening
the model selector loads the catalog on demand; conversations on the same Main
and Project share that result until configuration invalidates it. A catalog
failure is retryable in the selector and does not prevent sending with the
current model.

`ConfigStore` caches its first disk read and returns copied snapshots. App and
project mutations share this mechanism: serialize updates, validate, atomically
replace the file, await runtime activation, and publish the new snapshot.
Activation failure restores the previous file and leaves the cached snapshot
unchanged. Startup-only environment credentials/settings remain in memory
without being copied to disk. The project wrapper excludes shared credentials,
preserves unset overrides on unrelated edits, and resolves inheritance at runtime.

There is no configuration file watcher. Programmatic saves directly update
provider/default settings and await MCP catalog refresh; external file edits
take effect after restart. Skills and agent instruction files retain their
separate watchers. This is not a full live reload of every service or a change
to bootstrap configuration: already-running turns and connections are not
automatically replaced. Later turns resolve the latest inherited defaults.

### Trust boundaries

- **Host authority:** shell execution, imported TypeScript, MCP stdio processes,
  and automation act with the backend user's OS permissions.
- **Tool policies:** allow/block lists and remote-workdir checks apply at tool
  dispatch. `restrictToWorkspace` is a write-tool option, not blanket filesystem,
  process, network, or MCP confinement.
- **Untrusted content:** user text, attachments, web pages, tool output, and
  learned files can influence the model. Prompt guidelines are not enforced
  access-control rules.
- **Project knowledge:** separate stores/context and scoped APIs enforce
  application ownership. Session/Work relevance scopes within a Project are not
  privacy controls, and project separation is not multi-tenant OS/RBAC
  isolation. Authorized local web access can expose agent-owned state.
- **Discord memory:** restricted bindings use enforced domain/epoch/source
  checks before context and reads, not Project relevance. Human fixed-copy
  publication and explicit grants select the audience; channel participant
  allowlists cannot hide replies from other Discord readers. Trusted host
  execution can bypass this application boundary.
- **External services:** providers receive assembled context; MCP, STT, search,
  and messaging services have their own credentials and data boundaries.
- **Gateway:** keep loopback defaults. Explicit non-loopback hosting needs
  deployment authentication, transport protection, and exposure review.
- **Electron:** renderer restrictions and credential ownership reduce the IPC
  surface, but do not sandbox the trusted backend's tools.
- **WIP Child:** pairing trusts the node for supported operations without
  per-operation approval. Connection authentication, revocation and workdir
  routing validation remain; these do not sandbox the Child user's shell.

Shadow no longer supports Docker deployment. Use the native Electron package or
run the Node backend directly; keep development services on trusted networks.

## Module map and extension points

| Module | Responsibility |
| --- | --- |
| `src/index.ts` | Stable process entrypoint and public runtime exports |
| `src/projects` | Catalog, project scopes/runtime contracts, scoped gateway/configuration, ownership validation, job namespacing |
| `src/runtime` | CLI/process roles, bootstrap schemas, readiness/control, Main/Child composition |
| `src/runtime/main` | Main host service graph, project runtime factories, registration and lifecycle |
| `src/agent` | Message router, identity, memory, prompts, background-task management |
| `src/agent/learning` | Selective decision memory, batch journal, verified outcomes and pipeline dispatch |
| `src/sessions` | Session/task/call execution, state/history stores, locality, session APIs |
| `src/sessions/handoff` | Context-threshold decisions and continuation synthesis |
| `src/providers` | Provider contracts, adapters, aggregation, model registry/auth APIs |
| `src/tools`, `src/script-runtime` | Execution context/tool contracts, tool implementations, dynamic invocation, local script bridge |
| `src/tools/hooks` | Post-tool memory-link and working-set processing |
| `src/skills`, `src/agent/types` | Built-ins, parsing, registries, workspace watchers |
| `src/mcp` | MCP client/transports/adapters and serialized catalog updates |
| `src/bus`, `src/events`, `src/cron` | In-process messaging, subscriptions, scheduling |
| `src/slash-commands`, `src/tools/shell-commands` | User slash-command adapters and separate tool-side shell-command handlers |
| `src/channels`, `src/audio-cpp` | Platform adapters, web chat/media and Project Audio (local or OpenAI-compatible ASR/TTS) |
| `src/vfs/cpp-installations.ts` | Device-scoped audio.cpp and stable-diffusion.cpp installation inventory; no binaries or weights bundled |
| `src/gateway` | Hono policy/serving, plugin contract, UI proxy/static serving |
| `src/otel` | Tracing, project telemetry-context integration, storage/query/streaming and distributed-job audit helpers |
| `src/browser` | Explicit browser bindings, page routing contract and MCP disconnect lifecycle |
| `src/vfs` | Logical resource mounts |
| `src/cluster`, `src/execution` | WIP device plane, capability/job contracts and executors; local filesystem/Git/process capabilities |
| `src/utils`, `src/testing` | Shared paths/platform/media/watch helpers and test utilities |
| `app/src` | Browser renderer, shared realtime client, desktop bootstrap UI |
| `desktop/src` | Electron main/preload, setup state, authorization, process supervisor |
| `scripts/` | Local development, compilation/packaging, pairing, migration |

Directory siblings are modules, not a claim that they occupy the same dependency
layer. Main composition depends on domain services and execution adapters.
Execution capabilities do not depend on gateway HTTP handlers; gateway wrappers
call their filesystem/Git implementations. Platform SDKs live with their channel
adapters. Project lifecycle scopes are domain-owned, while their OTel
context bridge remains instrumentation. `bus`, `events`, and `realtime` retain
different roles: in-process notifications, session event subscriptions, and the
client-facing feed.

Source relocation does not change user `agents/` overrides, `.eval` working
directories, eval bridge URLs, CLI flags, or persisted session/automation schemas.
Historical workstream ownership tables retain their original source paths.

To extend the system:

1. **Tool:** implement `Tool`, register in composition or a lazy source, and add
   execution/policy tests. Treat read-only and remote support as behavior claims.
2. **Skill/type:** add a built-in or workspace definition, validate frontmatter,
   and use existing parser/watcher conventions. Tool policy and prompt text are
   independent.
3. **Provider:** implement `LLMProvider`, wire factory/config/model discovery,
   and test tool calls, reasoning, errors, and cancellation.
4. **Context section:** implement `SystemPromptProvider` and register its order;
   keep bounded content and clear scope.
5. **Channel:** implement the channel contract, wire configuration/manager,
   normalize messages/media, and preserve admin/sender and lifecycle behavior.
6. **Gateway feature:** add a plugin and runtime validation; keep renderer-only
   state out of authority decisions and mount before the SPA fallback.
7. **Persistence/locality:** update both stores and migration fixtures; keep
   node/workdir references opaque and unavailable states explicit.
8. **Device capability:** extend validated contracts, Child handling,
   Main routing, tool locality, and UI only as each slice is
   genuinely integrated. Do not relabel an incomplete protocol as released.

## Limitations and documentation corrections

Important differences from older plans:

- Deno commands and compiled-backend designs in historical documents describe
  the earlier baseline. Current development is direct Node/pnpm.
- “Wave integrated” and recorded test counts in `docs/implementation` are
  checkpoint reports, not current validation or distributed release readiness.
- The older SQLite “only counters/config persist” diagnosis no longer describes
  the versioned metadata store.
- Projects now separate application state/context, but memory relevance
  scopes and prompt permissions still are not tenant isolation. Keyword paths
  and working-set coverage are narrower than some proposed memory invariants.
- Registry watchers do not mean every active prompt is refreshed immediately.
- A selectable WIP remote reference does not provide remote `exec`/search/MCP/
  browser parity or binary artifacts.
- Config fields are not sufficient evidence of integration: web is always
  instantiated, and `wechatDesktop`/native Windows settings are not a second
  wired channel/tool merely by existing in the schema.
- `maxToolIterations` exists in config, but the common `BaseSession` loop
  currently uses a hard-coded 1000-request inference budget shared with nested
  `infer` calls; do not document that setting
  as an enforced per-turn limit.
- In-memory event/task/process state, best-effort persistence paths, limited
  recovery, and external-service failures prevent claims of lossless or
  exactly-once execution.

Keep these distinctions when updating documentation: local behavior,
implemented-but-WIP infrastructure, and planned design each need their own
evidence.

### Browser migration

The former managed slot pool, profile-copy and browser-process lifecycle have been
removed. Old browser data is left untouched; no process is killed or lease deleted.
Remove obsolete `tools.chrome` launch/slot settings (the compatibility object only
accepts `{}`), and remove port/launch/profile/routing flags from `.chrome-devtools.json`
and preloads. Do not delete user profiles as part of this migration. Establish an
explicit user-owned connection through browser_setup. See the built-in Chrome
skill's `references/mcp-args.md` for connection evidence and permitted flags.

### Folder-local MCP declarations

Local selected folders recognize explicit `.mcp.json` (`mcpServers`) and
`.vscode/mcp.json` (`servers`, including VS Code `type: "http"`) declarations.
Session startup and `workspace_use` discover these without connecting. Invalid,
unreadable or oversized declarations do not block conversation startup or a workspace
switch: the committed working-context snapshot contains a sanitized warning that
folder MCP sources are unavailable. Workspace instructions and ordinary messages
are still loaded and persisted. Explicit MCP discovery/invocation remains strict;
no invalid source is activated and file values/parser diagnostics are never printed.
No declaration is copied into Project configuration.
Both files may contribute; source IDs include a folder/file hash so their
servers cannot overwrite Project sources or one another. Folder-relative
stdio execution uses that folder as cwd. These files are JSON, not JSONC;
editor variable/input substitution is not implemented. Managed Chrome must
still use the built-in browser source.

The session importer resolves folder sources lazily for `v:tools` reads/search
and `invoke_tool`. Search reads cached metadata only and never connects; an
unindexed source advertises its status and the exact initialization call:
`invoke_tool({ name: "folder-<scope>-<server>", args: {} })`. This starts the
declared service and returns contracts without executing any MCP tool; invoke
a returned exact tool name to execute it. Empty server maps are valid and
contribute no sources. Successful imports reuse
the existing MCP metadata index. Switching removes old folder tool names from
the current session overlay, not captured child overlays. Connections remain
owned until session reset/sleep so borrowed children retain their handles.
Folder declaration snapshots last for that selected scope; switch away/back
(or start a new session) to reload edits. Remote folders have no Main fallback.

Scheduled learning intervals accept whole minutes (1–35791), without changing enablement. The separate context preference has no schedule. See [controls, history and rollback](context-reflection.md#controls-history-and-rollback).
