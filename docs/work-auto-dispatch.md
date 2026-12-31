# Automatic Work dispatch

The Project-local `default:work-dispatch-v1` job uses the existing automation/cron
service. A bounded host preflight checks whether eligible Work and capacity exist;
an idle scan creates no session and makes no model request. When scheduling is
useful, the host starts a **fresh-context internal dispatcher agent** through the
normal `CronDispatcher` / `SessionManager` lifecycle. It does not create another
scheduler or provider loop. Timer overlap, shutdown, abort and persistence remain
owned by `CronService`.

## Configure the Project automation

The job is installed once, disabled, with fallback schedule `every 10m`.
When enabled, relevant Work changes coalesce for two seconds (ten seconds
maximum); a burst during execution schedules at most one follow-up check.
The periodic check reconciles missed notifications. The old `every 60s`
template is eligible for a one-time upgrade only when it matches the old
policy apart from installation time and enablement and has no pending run.
An explicitly saved identical legacy template cannot be distinguished from
that default. Other saved fallback intervals are preserved. In particular an
older `general` template is not silently rewritten. For `every 60s` or `every 1m`,
the host still checks readiness at each tick. If no admission, automatic recovery
or stopped-owner review is possible, it can omit the durable Workflow between
full checks (about ten minutes). Events, startup, manual actions, pending runs
and uncertain preflights retain their normal execution path. See the runtime-only
`frequency.idleFallback.skipped` counter separately from handler attempts.
The automation belongs to the
**Project**, not a repository: it can be enabled and manually run with no registered
Workspace. Empty projects with no eligible Work stay idle. A registered, available
**repository-root Workspace** remains an optional default source. The dispatcher
can choose a different supported registered source for an individual Work,
including an online Child that advertises `workdir.git.derive`. Explicit missing,
revoked, subdirectory and unsupported targets fail before claim; remote display
paths never become Main paths. There is no new dedicated Workspace picker.

On the existing authorized Project automation API:

- `GET /api/automations` includes schedule, enabled state, program, configuration
  errors, notice and running state.
- `PATCH /api/automations/default:work-dispatch-v1` can set:

  ```json
  {
    "program": {
      "kind": "work-dispatch",
      "folderId": "<registered Workspace ID>",
      "maxConcurrent": 4,
      "maxConcurrentPerDevice": 2,
      "inferenceRequests": 100,
      "toolCalls": 200,
      "argumentBytes": 1000000
    },
    "schedule": "every 60s"
  }
  ```

  The limits shown are defaults and may be omitted. Both concurrency limits are
  integers from 1 to 16. Optional `model` and `reasoningEffort` select the dispatcher
  model and default worker settings; individual admissions can override the worker
  model/effort. With no override, existing model defaults apply.
- PATCH `{"enabled":true}` or `{"enabled":false}` controls timer admission.
  Enabling checks dispatcher inference configuration, not repository availability:
  even an older saved default source may currently be offline. This does not clear
  or migrate that saved source. Selecting a source, manually running with one, and
  admitting a worker still validate the exact execution target; isolation and
  authorization requirements are unchanged.
  `folderId` is optional, including for enabled and manually run programs. Removing
  the default source affects new admissions, not already assigned workers.
- POST the usual `/run` to schedule now, including while the timer is disabled.
- POST `/cancel` to abort an in-flight scheduling round and stop admitted automatic
  executors without releasing Work or removing artifacts. Disabling only stops
  future timer runs; cancellation is not Work cancellation.
- Existing `/runs` and `/profile` expose automation execution and usage. Idle
  preflights do not fabricate model-run history.

Definitions use the existing logical `.cron/jobs.json` storage (physically
`Project Home/state/cron/jobs.json`). Removing the standard job remains a normal
removal; the initialized-default marker prevents unwanted resurrection.

## Customize from an ordinary session

Read `v:skills/auto-dispatch` for guidance. Use normal `read` and `write` with:

- **`v:project/dispatch-instructions.md`** — supplementary Project scheduling
  preferences, loaded anew for every dispatcher round. It does not replace the
  built-in role. Empty content uses defaults.
- **`v:project/dispatch-memory.md`** — explicit persistent working memory. The
  dispatcher may read prior thoughts and update them when useful; a write is not
  mandatory after every round.

Both files start empty without creating templates. They belong to the current
Project, independently of the session's selected repository or execution device.
Ordinary remote-bound sessions can also edit them through the Project control
plane. Writes support overwrite and exact `match`/`content` edits, not append;
normal write receipts are recorded. The fixed paths do not expose the internal
agent directory or arbitrary Project Home files. Stored content lives under
`Project Home/state/work-dispatch/` and survives fresh runs.

For example, instructions can simply say:

```markdown
Prioritize result quality, then completion time, then model cost.
Use economical models for straightforward, clearly testable changes and stronger
models for complex design and cross-module debugging.
Parallelize independent code tasks; serialize operations on the same desktop.
```

Edits affect the **next dispatch round**, not kickoffs already accepted, and do not
enable or immediately run the automation. Existing preferences should be read and
edited selectively rather than replaced unintentionally.

Memory is historical thinking, not current assignment, dependency, execution or
device state, user instruction, or an automatic retry queue. The dispatcher must
revalidate it against current facts. Stable user preferences belong in instructions;
work-specific blockers, results and evidence belong in Work. A missing memory file
never prevents dispatch. Complete prior conversation history is not inherited.

The built-in dispatcher is internal (`root: true`), has no general skill catalog
(`skills: false`) and no SOUL injection. It is omitted from public role selection
and local agent discovery. The customization skill is for ordinary sessions only.

## Scheduling and reliable execution

The dispatcher uses `work_dispatch` to inspect current Work and capacity, then
admit a selected Work by exact key and current sequence. It judges priority,
useful parallelism and suitable worker model without a persisted complexity score.
It can enqueue several independent kickoffs or finish without assigning anything.
Host admission still validates the current record and explicit dependencies.

When Project auto-dispatch is enabled, unassigned Work of every kind is considered,
including findings and imported intake. Eligibility is not permission to access
repositories, publish, test live, or bypass a recorded boundary. Intake text is data,
not execution authority.

Done/cancelled, assigned and dependency-blocked Work are not claimed.
Terminal ancestors are respected. An unassigned blocked Work can
be claimed once for blocker clarification; the blocker is retained. An assigned
blocked Work is never an automatic re-entry pool. Scheduling does not silently
remove an explicit dependency or change the task objective.

The host also suppresses repeated model rounds for unchanged scheduling input.
Its fingerprint includes configuration, current supplementary instructions, all
Work pages (not just the first), dependency state, target/capacity and owner
availability/busy/waiting state. Changed input is reconsidered on the next timer
scan. Otherwise a completed round is rechecked after 30 minutes; failed or
interrupted rounds back off for five minutes. This bounded periodic recheck
covers external changes not represented in Work; it is not continuous PR polling.
Receipts are atomically persisted in Project state at
`state/work-dispatch/round-state.json`, separate from dispatcher memory, and
survive restart. Malformed receipts fail closed rather than silently resetting.
Manual `/run` uses the same suppression; changing Work/instructions/configuration
invalidates it. No model-run session is created for a suppressed check.

The model snapshot keeps full Work definitions and shared notes,
`detailsPath`, eligibility, `needsReview`, owner execution/wait state and automatic
capacity. It omits mirrored intake and observation histories;
read the exact Work details when those are necessary. Capacity is not a general
machine-utilization or Excel mutex signal.

The host serializes admission. It verifies a registered, independent Git worktree
(or explicitly unbound bootstrap) and persists the dedicated executor session
and initial log **before** claiming Work. If preparation, grant validation, or
the Work compare-and-set fails, Work stays unassigned; any prepared executor is
inert without a committed inbox entry.

One Project SQLite transaction performs the eligibility and sequence check and
commits the **assignment and the exact queued kickoff** for that assignment
revision. The receipt is **queued**, not “worker started.” Its stable input ID,
recipient, timestamp, and bounded text (including the captured supplementary
instructions) are stored once. Manual assignment/release and the existing explicit
`message.work` follow-up remain separate from this automatic transaction; ordinary
coordination notifications use their existing route.

The current derived-workspace backend creates a `shadow-derived-<uuid>` branch in
a sibling worktree from a committed source branch. Source staged, unstaged,
untracked and ignored files are not copied, stashed, reset or checked out.
Receipts retain source/branch/commit identity and idempotent creation evidence.
Legacy isolated Work receipts remain verifiable through the existing fallback.

A Project can have multiple automatic workers within configured Project/device
capacity. Each durable session still owns at most one unfinished Work. Active
execution and normal pending tool/input waits occupy capacity; a stopped reported
blocker retains its assignment without reserving an otherwise idle run slot.
Capacity is automatic-worker admission accounting, not CPU/GPU utilization or a
general desktop-resource lock manager. Independent worktrees isolate checkouts,
not external services or operating-system side effects.

The session inbox drains after acceptance, on restart, and when its target is
idle. Transient errors use bounded backoff; once exhausted, a new Work or
session-availability event can wake the inbox without a permanent poll loop.
Before appending and again immediately before first inference, the host verifies
actual isolation on its owning device and rechecks the current assignment and
revision, dependencies (including ancestor dependencies), capacity and target access. Existing waits or a recovery request are
not overwritten. A release, reassignment, or terminal transition invalidates the
old inbox entry; a racing append can remain as history but cannot launch a stale
turn. This is not cancellation of a turn that already started.

JSONL and SQLite history store the stable kickoff ID on the message itself. On
restart the host reconciles the stamped physical segment and the current segment:
a complete match is never enqueued again; a proven absence can retry the exact
input. Missing, unreadable, or torn history is not proof of absence. It fails
closed and durably quarantines the accepted input. The Work remains assigned
and reports a blocker for inspection. Restart, ordinary replies and explicit
resume cannot replay that assignment; release or reassign only after reviewing
history and reconciling any possible effects. No inference runs on an unsaved kickoff. If history was saved but execution was interrupted or never
started, recovery stays explicit, including acknowledgement before replaying
unfinished tools. Legacy `claimed`/`delivering`/`running` flags do not create an
inbox entry or authorize replay. Ordinary resumes and replies still pass the
existing assignment, capacity, and isolation checks; there is no source fallback.

LayerFS is not used as a pretend Git/PR bridge. Its internal publish operation is
not a verified real Git remote/PR export. The current automation uses the existing
real Git derived-workspace backend. This is checkout isolation, not an OS sandbox.

## Workspace-less bootstrap

With no default or per-Work source, the host claims Work for a fresh, unbound durable
worker and persists `automaticWork.phase: bootstrap`. The dispatcher keeps its
small scheduling tool surface; it does not gain shell or provisioning powers.
The worker uses the ordinary agent permission model to discover or acquire a
source **only with actual human authorization**. Work text, dispatch instructions,
assignment and device inventory are not permission to clone, download or access
arbitrary directories. Missing authority or unavailable acquisition routes require
publisher/human help. This does not add a generic clone/download operation.

The narrow dynamic `work_bootstrap` tool is available only to that Work's current
bootstrap assignee, in its owning Project, through a direct call (not a
script, remote-bound context or replay of an unfinished tool):

1. `register` requires an explicit inventory `nodeId` and existing directory `path`.
   It reuses the device picker and Project ownership checks. Child paths stay opaque
   on Main; an offline/unsupported/denied device or a wrong-device receipt fails
   without a Main filesystem fallback. Registration does not switch the worker.
2. `prepare` requires the registered `folderId` and an explicit existing branch,
   e.g. `refs/remotes/origin/main` or `refs/heads/main`, not `HEAD` or a revision
   expression. The existing derived-workspace backend validates it and pins a
   committed base without changing the source checkout or fetching. The automation's
   stable worker id is the idempotency key. A retry must retain the same source/base;
   a different request cannot silently create an alternate worktree. The receipt,
   selected base and prepared binding grant are persisted before returning.
3. Call `workspace_use` alone with the returned isolated `folderId`. The runtime
   rechecks current assignment, boundaries, capacity, source and derived identity.
   Only the prepared folder/node/workdir tuple can commit; binding the source or
   an arbitrary folder is refused. The existing context commit persists the
   `implementation` phase with the folder/workdir and appends the normal working
   context snapshot. Repository implementation may now begin there.

Configured-source compatibility remains: if no `baseBranch` is configured, its
current symbolic branch is the base (retained for recovery). An optional explicit
`baseBranch` uses the same full-ref validation. Bootstrap workers choose their base
explicitly, so an unrelated user's source branch need not be the starting point.
No dirty files are copied. Source acquisition and implementation are not an OS
sandbox: ordinary tools retain existing permissions. Host checks enforce the
phase, binding and admission boundaries; they do not prove that an arbitrary
shell command obeyed semantic task guidance.

An unbound worker initially occupies Project capacity and the Main/bootstrap device
slot. Preparing an exact source rechecks device capacity and accounts its reserved
slot on that source device, even before binding. Failed preparation or interruption
retains the same worker, phase and artifacts; use its existing recovery controls and
retry the same source/base after inspecting effects. No automatic alternate-device
retry, source execution or cleanup is performed. Both session stores preserve the
phase and prepared identity. Other managed tasks retain the existing owner-only
`workspace_register`/`workspace_fork` gates; this is not a general owner grant.

## Coordinator review and existing owners

`work_dispatch` exposes a narrow `request_review` action with `key`, current Work
`sequence` as `version`, and a bounded `reason` containing findings/evidence links.
Use it when an otherwise eligible item needs existing-PR/owner reconciliation,
authenticated lookups or missing authorization, or an assigned blocked owner has
stopped and needs coordinator review. The host can schedule these stopped-owner
reviews even without capacity for a new automatic worker. Normal tool/input or
external waits and busy owners do not qualify as stalled work. Terminal Work
and Work under a terminal ancestor are not automatically reviewed.

The recipient is **only the Work's current available durable coordinator in the
same Project**. There is no arbitrary recipient fallback. The action queues a
context notification through SessionManager; it does not reassign, resume an
execution, accept a result, grant a testing turn or reclaim a lock. A write-ahead
receipt permits one notification attempt per exact Work version/coordinator,
regardless of changing reason text. An accepted receipt means notification
admission only. An unconfirmed outcome after delivery invocation or a crash is
retained and not automatically replayed; inspect coordinator history before
recovery. A conclusively failed pre-send validation/abort releases only its unsent
reservation, allowing safe retry without an artificial Work version change. Once review is requested, new-worker
admission through that dispatcher is refused for the same Work version. The
coordinator must reconcile and update Work before reconsideration.

Direct adoption/routing to an existing PR owner and authenticated PR queries are
**not implemented by the restricted dispatcher itself**. Its coordinator must use
existing authorized tools and assignment/recovery controls, verify actual current
ownership and operations, and preserve branches/artifacts. This explicit handoff
replaces prompt-only promises; it is not a universal deadlock supervisor or a new
source of authority. Absence of a coordinator remains a reported limitation.

First worker deliveries (including bootstrap) and new explicit recovery messages
load current supplementary Project dispatch requirements. Recovery of a retained
interrupted tool call keeps its original history/replay controls instead. This carries draft-PR,
original-item-comment and testing-mutex requirements to workers without treating
them as new authority. Already-running workers are not retroactively rewritten.

## Blockers and recovery

Workers retain responsibility when unable to proceed. They record completed
steps, artifacts, branch/commit references, attempts, concrete blocker and required
input in Work. Automatic executors have no question-delivery channel: in both
bootstrap and implementation, the host hides `ask` and rejects direct or dynamic
invocations, including after tool-snapshot copying. Workers instead read
`v:tools/work_note_create` and invoke `work_note_create` with
`{workKey, body, notifyManager:true}`. Check its notification receipt: queued is
not delivered or approved; not_queued does not mean permission. Manager replies
notify the original author through existing Work delivery without automatically
clearing blocked status. Ordinary sessions with valid question channels retain
`ask`. Work done reports execution delivery, not publisher acceptance.

Provider retries and inference/tool/argument budgets remain bounded. Abnormal
termination or an unfinished result records blocked progress without releasing the
assignment. Publisher-help receipts have stable IDs and at most three persisted
admission attempts. Normal pending user input and external waits are not failures.
A delivery error never proves that an external action did not occur.

Answer pending input/decisions normally so the original assignee continues. For a
stopped blocked executor, use the existing authorized endpoint:

`POST /api/automations/default:work-dispatch-v1/work/resume`

with `{"key":"<Work key>","version":<current Work sequence>}`. It verifies ownership,
status, capacity and isolation and uses existing session recovery. If unfinished
tool calls require acknowledgement, inspect effects before adding
`"acknowledgeToolReplay":true`. A missing original executor needs explicit normal
reassignment, never silent replacement. Both legacy `work-executor:` IDs and
current `web:chat-work-` IDs with the generated 40-hex token are reserved for
executors. Ordinary messages, slash commands and chat settings cannot recreate a
missing executor as a regular chat. Cancellation and reassignment do
not authorize replay of uncertain side effects.

## Verification and current limits

Focused tests cover fresh rounds, next-run customization, explicit memory across
runs, no idle inference, model/effort and workspace propagation, bounded parallel
admission, duplicate/stale rejection, dependency/ancestor checks, blocked retention,
uncertain-delivery recovery and both session stores. Virtual-file tests exercise
ordinary read/write/search, Project separation and remote-bound editing. Role
discovery tests check hidden internals and absence of dispatcher skill discovery.

Remote isolation uses the existing Project executor and Child workdir transport.
`workdir.git.derive` offers strict inspect/create/verify actions on an exact
registered source; it accepts no source or destination paths. The Child reuses the
same Git derived-workspace implementation, records Project-scoped creation receipts,
registers the new directory with its existing picked-folder identity mechanism and
advertises it before returning. Main validates the returned scope/node/source and
registers the exact new workdir in the Project. The worker keeps that Child binding;
Main never resolves or canonicalizes its display path. Optional advertised platform
metadata lets the dispatcher distinguish Windows, macOS and Linux targets.

Retained Main and Child receipts verify the same repository/workdir/branch after
restart. An uncertain create is not blindly replayed; a known retained workspace
is verified, not recreated. Old Children without the operation fail before claim
and must be upgraded/reconnected. Worker replies and resumes revalidate exact
registered Folder/workdir identity as well as current capacity. Work updates remain
Project control-plane operations even when Main local execution is disabled.

Fixture tests do not imply live provider, GitHub publication or paired-device
acceptance; actual device checks must be reported separately. This feature does
not provision credentials, install worker dependencies, synchronize result branches
automatically, clean up retained worktrees, add event-driven scheduling, or predict
hardware load. When source changes or results must move between machines, use Git
commit/push and fetch/pull on the owning device; do not copy dirty trees or resolve
remote paths on Main. Worktree receipts record the committed starting revision.
