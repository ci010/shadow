# Tools, skills, MCP, and automations

## Model discovery for delegation

The runtime's **Virtual resources** prompt advertises `v:models`. Read
`v:models` for the current configured selectable model catalog, or
`v:models/<exact-model-id>` for one entry. Glob/grep virtual search supports
names and content, including slash-qualified IDs. Copy the complete ID (including
`@provider`) into `subagent.model`; the source is the same configured provider
catalog used by inference validation, not every model in the context registry.
Provider discovery can fail or use provider-specific cached/fallback metadata;
this resource does not probe availability or grant delegation/provider permission.

Each entry separates provider metadata, configured context overrides, registry
fallbacks and curated task heuristics. Image support, output/context limits and
supported Shadow efforts are shown where advertised; unknown size, tool support
and measured performance remain unknown. Runtime context fallback is not a model
capacity claim. No credentials, provider endpoint URLs or whole configuration
objects are exported. The catalog is regenerated from current runtime dependencies
on read/search, including after Project configuration changes.

Omitting model and effort preserves task role defaults or call caller settings.
Effort omission inherits existing defaults; it does not choose a supported effort
for a newly selected model. A known incompatible inherited effort is rejected by
existing validation, so select an advertised Shadow effort explicitly when needed.
Unknown effort metadata is not evidence of support. Curated guidance is a starting
heuristic, not a benchmark, cost/latency ranking or guarantee of task quality.


## Automatic Work dispatch

The standard `default:work-dispatch-v1` automation checks for eligible Work and
capacity on relevant Work events with a fallback schedule (default `every 10m`), then runs an internal fresh-context dispatcher to
choose Work, source Workspace and worker model. Idle checks call no model.
Configure its registered repository default before enabling it. Claims are
atomic, independent workers use isolated real Git worktrees within bounded
Project/device capacity, and blocked/failed executions retain their assignee.
Ordinary sessions can read `v:skills/auto-dispatch` to edit the Project's
supplementary instructions and explicit cross-run memory through virtual files.
See [Automatic Work dispatch](work-auto-dispatch.md) for configuration/recovery,
customization, local/Child isolation guarantees and device upgrade requirements.

## Learning outcomes and recovery

Learning aims to improve future decisions, not accumulate a transcript-shaped
wiki. A useful memory records **when / goal / why / guidance / exceptions /
evidence / revalidate when**. Inferred motivations remain hypotheses, not facts
about a person's identity. Easily recomputed environment facts and temporary
task state usually stay in source history. No durable change is a valid result.

Reflector is the first-stage evidence learner: independently assess Wiki
knowledge updates, key logs/corrections/challenges, long-term memory and
material for downstream skills. A useful unresolved challenge can be logged with
its source, attempted approaches, observed outcome and uncertainty before it
supports a mature rule. Do not invent a resolution or force writes to all four
destinations. Knowledge facts need not be behavioral lessons; prefer updating an
existing Wiki item over duplicate pages. Stable log keys deduplicate retries,
not repeated user actions into a behavior counter: counting is not implemented
by this workflow.

Retention thresholds differ by destination: Wiki items need clear, sourced
information with lasting reference value and a genuine addition or correction;
key logs/challenges need significant observed evidence worth tracking, not a
completed lesson. Long-term preferences and principles need stronger evidence,
conditions and exceptions. Publishable skills need reusable procedures and
supported outcomes, evaluated downstream. Only behavioral guidance must explain
which future action changes; that extra test does not gate Wiki or log writes.
Receipts briefly explain relevant candidates retained or omitted (for example,
duplicate, transient or unsupported), without an exhaustive checklist or quota.

Reflector actively looks for user corrections, repeated failed approaches,
promise/execution gaps, overturned assumptions, and successful reusable methods.
A behavioral-lesson candidate connects the situation, actual choice, observed
result, supported explanation, next-time adjustment and exceptions. It should identify which future
decision or action changes, rather than only retelling the conversation. Durable
stated requirements can still be scoped facts; they need not become universal
behavioral principles. There is no quota of new memories.

When assigned evidence shows an existing memory used or contradicted, reflection
evaluates that outcome to support, narrow, correct or retire the guidance. It does
not expand source scope to manufacture follow-up evidence. Receipts explain
learning signals and concrete changes separately from unread/truncated evidence
and unobserved future usefulness. Attachment markers are not image understanding;
relevant inaccessible evidence requires Partial/Blocked, not No change.
These are model instructions, not a semantic-quality validator or proof that later
behavior improved. Verified completion is still required to advance message
cursors; prompt instructions alone do not prove source coverage.

The local Project learning roles use `learning_memory` to read a revision and save a scoped
decision. Existing general sessions retain normal `write` access to wiki memory;
there is no new approval step. Repeated evidence can support, correct or retire
a decision. Retired decisions are retained as historical evidence but must not
guide new actions. Source identities are checked against the assigned batch;
the model still owns the semantic interpretation.

Reflector batches must use `learning_memory` actions `read_wiki`/`save_wiki` for
`topics/`, `concepts/`, `identities/` and `tools/` Markdown pages (lowercase kebab
filenames). A save takes the read revision, full body (up to 24,000 UTF-16 code
units), a brief summary, and `wikiEvidence` entries `{sessionId, physicalId, offset, end}`
selecting exact assigned physical-segment message ranges (missing/wrong physical
IDs are rejected, including overlapping ranges across compaction). Its managed
provenance block merges and deduplicates exact prior source references from the
current page and submitted full content, so reread/edit/save does not accumulate
sections or drop earlier sources. It also recognizes the earlier generated
heading/notice format; unrelated prose is preserved. It adds physical-source/range provenance,
uses the existing memory writer (including alias and permission checks), reads
back the page, records its hash and appends a deduplicated log. Thus a supported
Wiki candidate no longer needs separate write/readback/log model turns. This
neither increases the execution budget nor removes the receipt-only finish turn.
The host-selected reflector allowlist excludes generic `write`, even if a role
override or legacy tool registration advertises it. General sessions and the
encapsulator's draft-writing scope are unchanged. Unsupported Wiki destinations
require Partial/Blocked naming the candidate, source and missing route; do not
force them into decisions or bypass the route through filesystem paths. Historical
direct-write effects/receipts are still audited and reused, not migrated or
relabeled. This closes a publication bypass, not the separate problem of a model
omitting an eligible log candidate on every retry; no automatic candidate
extraction, durable unsaved-intent journal or skill-size recovery is added here.

This is recoverable ordered persistence, **not an atomic multi-file transaction**:
a failure may leave the page or artifact written. Identical replay repairs missing
bookkeeping without duplicating logs, including after recreating the tool
instance. Different stale content is rejected; existing pages use exact-match
replacement through the normal writer. This is optimistic revision checking,
not a global lock against arbitrary external writers. Later verification rejects
a changed/rolled-back artifact. An unresolved save error still blocks Applied or
No change. Partial preserves effects without claiming unread evidence reviewed.
The host verifies ranges belong to the batch and bytes persisted, not that those
ranges support the prose, were understood, or that a useful candidate was chosen.
Human/model quality review must check attribution, explicit correction/action/
result, applicability and omissions. No heuristic infers truth from keywords or
forces a new memory; duplicate/no-change controls remain valid. Existing live
pages are not retroactively repaired by deploying this code.

In that local Project workflow, `learned_skill` writes lesson-only `SKILL.md` packages to the actual shared
Project skill space, using revision checks and the existing registry. It does
not grant executable tools, override bundled skills, install agents or make an
admin/core skill. Those changes use the established authoring route; a local
draft must be reported as **Draft only**, not as an installed skill.

Before ending, learning agents submit `learning_result`:

| Outcome | Meaning |
| --- | --- |
| Applied | Recorded effects persisted and passed artifact/log checks |
| No change | Assigned evidence was reviewed and nothing justified retention |
| Partial | Some effects exist but the batch is incomplete |
| Blocked | A prerequisite failed or a required receipt was absent |
| Draft only | A proposal is not yet usable shared knowledge |

Only Applied/No change plus completed execution advances progress. This is
separate from the normal session status; a completed conversation can still be
blocked as learning. Persistence checks do not prove that a learned claim is true.
Source review and semantic quality remain model-driven; later sessions should
identify useful decisions and counterexamples for the next reflection pass.
Receipt checks include direct Markdown writes and persisted tool failures, not
only writes through `learning_memory`. An unresolved write or source-read error
cannot be hidden by reporting No change. A failed source read can be recovered
by later successful complete pages covering its failed line range on the exact
same resource; identical offset/limit arguments are not required. Different
aliases or `/full` and `/overview` are not interchangeable coverage proofs.
Diagnostics retain the failed path and range for explicit recovery. Unresolved
write failures remain blocking, independently of read recovery.
Reflector direct writes need a
provenance-bearing log entry through `log` before Applied; the structured memory tool creates
that log automatically. Changed artifacts pause for reconciliation rather than
automatically overwriting another editor's change.

A reflector retry receives the last available unfinished receipt (status and
up to 1,200 Unicode characters of summary) as an untrusted lead. It is not
coverage, permission or acknowledgement. Reuse verified effects, check unread
ranges first and do not replay old writes. A rejected physical-ID typo can be
resolved only against a unique assigned history reference for the same logical
prefix, segment and view, followed by complete reads. A partial receipt may
defer a prior artifact reconciliation; success against a changed revision still
requires a fresh Wiki read and explicit reconciliation in this attempt. These
rules do not unpark old batches or increase retry limits.

The narrow lesson/Soul tool contracts do not make ordinary filesystem access
an OS sandbox. Session tool permissions and existing authoring boundaries still
apply. Soul changes are described in the saved outcome; this is not a separate
push notification or an implicit approval from the user.

The Project `.learning/state.v1.json` journal stores pending bounded ranges,
logs, receipts and retries. JSONL and SQLite session stores use the same
journal. Existing `memory/.reflect-watermark.json` progress is imported without
replaying already-consumed history or relabelling old runs. Historical missed
writes and run-local skill drafts are not automatically replayed or installed.

Encapsulation and Soul reflection consume explicit unconsumed log batches,
not a guessed daily filename. Their cursors are independent. A reflection with
no new logs does not start these downstream model calls. Stable log keys
avoid duplicating a log when a retained batch is retried; already-persisted
effects are listed in recovery tasks.

Enabled Project learning keeps checking on its configured schedule and starts
fresh executions when new evidence or an eligible retry is available. Failed
batches retain their evidence and effects with bounded retry backoff; they do not
permanently pause the pipeline. Transient batch failures use 1, 2, 4, 8, 16 and
32-minute delays, then cap at one hour; non-transient failures wait one hour.
These are eligibility times, not extra timers: execution starts on a subsequent
configured poll, and an empty scan does not consume a model call. Configuration/authentication failures still need
attention: scheduled retries do not silently change models or repair credentials.
Old pipeline-level paused records are normalized when the new learning runtime
loads. New evidence and due failed batches receive alternating selection priority
when both are available, so a backlog of failing retries cannot monopolize the
pipeline. Unfinished ranges/logs remain reserved; successful later ranges do
not advance the acknowledged cursor across an unfinished gap.
`/learn <reflector|encapsulator|soul-reflector>` bypasses batch cooldown for an
explicit attempt while retaining the same selection fairness and fresh context.
Disabling learning stops active dispatch; it does not delete pending source
history or journal data. The current backend must load the new code for these
semantics to apply; old runs are never rewritten as successful.

### Dedicated Project automation budgets

These are defaults, not live configuration. Saved learning intervals take precedence.

| Automation | Default trigger | Execution policy |
| --- | --- | --- |
| Organizer delta | Coalesced relevant changes, or explicit delta action | Progress guard |
| Organizer full | Explicit action | Progress guard |
| Reflector | Hourly check, pending evidence only | No aggregate request/tool ceiling |
| Encapsulator | 2-hour check, unconsumed inputs or retries | Progress guard |
| Soul reflector | 12-hour check, unconsumed logs only | 4 requests, 12 calls, 48,000 argument bytes |

With the progress guard, a new successful operation/result pair counts as progress.
After three consecutive rounds without progress the host narrows to saving and
finishing, leaving one save round and up to two receipt attempts when possible.
This is a loop heuristic, not a semantic quality judgment. A 30-minute cooperative
deadline and emergency ceilings of 128 requests, 384 tool calls and 1,048,576
argument bytes bound novel-but-unproductive loops. Stricter explicit limits win.
An accepted receipt can stop earlier. Neither a guard nor a timeout is a receipt.
An explicit partial Organizer finish preserves patches and follows normal delta
reconciliation; it is not an unacknowledged Workflow action to replay.

The HTTP automation profile and `v:stats/automations/<encoded-id>/{24h,7d,30d}`
include `efficiency` for private learning checks and Organizer executions.
It counts checks **ending** in that window (not model calls), triggers, admissions,
retries, stops, progress-guard activations and stale topics. An empty selection may
include work not yet ready. Scans count physical segments/messages processed by
source selection and coordinate preparation, selected messages, overview bytes
and elapsed milliseconds, not file I/O or all tool reads. `reads` samples complete
lines of virtual session, memory and skill text read by private learning sessions,
excluding notices, numbering, line separators and incomplete prefixes. The latest
identical path/line/content match in a volatile 32,768-line, 24-hour Project cache
is classified as within-run, same pipeline across runs or cross-pipeline; the rest
is unseen, not necessarily new. Restarts, aliases and eviction can undercount.
Reverification is not automatically waste. Only counters, categories and check
times persist; no read content, paths or fingerprints. `scheduleActivity.triggers`
separates Work dispatch event, startup and fallback checks when available.
`scansByKind` groups the entire reflection check by its **final** admission:
empty, first attempt, retry, or other (e.g. failed before admission). A retry can
include the cost of looking for fresh sources; this is not causal attribution.
`scanHints` is available only for instrumented scans in the window: `since` is
the first sample shown, `cacheHits` counts avoided segment parses, and `rechecks`
counts covered segments probed again (a matching stamp can also be a hit).
Older rows do not receive synthetic zero hints. `learningBatches.backlog.mediaParked`
when present is a subset of parked work, not a successful acknowledgement.

Automatic topic organization reuses existing session metadata/rename, topic
creation/update and turn-finished/context-ended notifications. Ordinary session
hints are deduplicated; internal automation and temporary workers do not feed
back into the trigger. The delta signal ignores activity timestamps alone but
tracks user input, semantic metadata and completion. An automatic delta can skip
an already covered Work when the complete audited change sequence consists only
of that linked conversation's scheduled summary edits, with no later human input.
The latest preflight exposes `suppressedUpdates` for these skipped candidates,
not a cumulative trigger count. Missing provenance, manual runs, human steering
and edits to goals or status do not qualify. The organizer can reuse an existing
child purpose from bounded placement labels without merging distinct incidents.
Changes coalesce for two
minutes (ten minutes maximum). Idle reconciliation is every fifteen minutes;
busy, cooling or remaining work is rechecked after a minute. After runtime
recovery, and on re-enable, a delta check reconciles
existing source versions. Admission skips conversations currently processing a
turn (not merely retaining an idle session context). Cheap checks continue so an
idle transition or retry deadline cannot be lost. No eligible source or hierarchy
work means no model call; evidence deltas handle at most three topics. An uncovered
source version backs off exponentially from 30 seconds to one hour, while a new
version or another eligible source remains independent. Controller-level failures
also back off rather than repeatedly starting the same failed work every 30 seconds. Manual full/delta actions remain available,
and only one organization run executes at a time. Disabling or stopping cancels
timers and active execution. Automatic check time, next scheduled check and safe
failure categories are exposed in organization status.

`internal:work-organizer` is registered at startup without admitting a run.
A paused definition stays paused across restart; explicit organizer toggles from
Workflows or Automations update the feature and the Workflow together. Inspect
`v:stats/automations/system%3Awork-organizer` → `frequency.organizer` for registration,
effective enablement, pending runs, check times, safe errors and the latest delta
selection counts. These are current runtime facts, not historical model usage.
A missing preflight means there is no sample yet. At the 200-source snapshot
limit, `rotations` counts eligible replacements (not commits); `atCapacity` counts
sources still unable to fit. An incoming standalone chat or linked Work with
verified human activity within 21 days can replace an unchanged idle chat
inactive for more than seven days and at least a day older. When a standalone
chat becomes Work the host can reuse that same unprotected slot. Work already
in the snapshot, busy sessions, ambiguous or
shared evidence, planned/in-progress cards and missing human timestamps are
protected. The host checks both sides at commit and swaps only as part of a
validated presentation patch. It never deletes a conversation, Work record or
local preference. Client-only preferences are not visible to the server: a
hidden or renamed group is not guaranteed to retain its identity if it disappears.

Standalone candidates are live, evidence-readable Web chat roots in this Project,
not cold history, delegated executions or bot conversations. Explicit Work remains
a separate source. Prefer recent user input when choosing a representative chat.
Within the bounded semantic evidence buffer, retain the first and last human
inputs even under a burst of reports. To count an evidence-bearing standalone
topic as covered, its group must include a card citing that topic's own human
evidence. This does not turn model interpretation into user intent.

This adds no metadata event store or session-log filter. Unassociated conversation
topics use their existing session topic sequence; Work-associated topics continue
to use the Work record sequence, so a member's metadata-only change is not a new
independent Work revision. This is incremental presentation organization, not
longitudinal title-history reconstruction or self-reflection learning.

The organizer preload prioritizes the latest semantic event, original user goal and latest human correction before filling its bounded evidence page. `GET /api/work/attention` is a read-only Project Work projection of the saved organizer hierarchy. It never starts an organizer or reads diary prose or chat history. Only dated human citations count; deferred/abandoned cards are skipped. The renderer intersects results with live direct-chat navigation. Automatic directions require multiple chats or distinct UTC days, fade after 21 days without cited participation and rank at day granularity. This is a heuristic, not a statement of user intent. A missing snapshot, disabled organizer or old records without evidence can leave suggestions empty. Recent user turns and manual chat pins do not require that snapshot.

For reproducible evaluation run `node --import tsx --test app/src/sidebar-attention_test.ts`. For offline single-Project replay, pipe an explicitly authorized JSON array of only `{ "sessionId": "opaque-id", "at": "2026-01-01T12:00:00Z" }` user-turn records to `node --import tsx scripts/attention-replay.ts`. Use consistent pseudonyms and at least six UTC days. The output contains counts only. After four warm-up days, each checkpoint with an observed next day compares repeat-only, resume and latest-four lists against next-day returns to known chats. `removed` counts departures between lists. This proxy cannot assess semantic regrouping, subjective importance, missing diary batches, label quality or the combined UI; review those separately before changing thresholds. Never feed future classifications into a historical checkpoint.

Learning execution policies are selected by the trusted LearningRuntime pipeline,
not an editable cron override. The reflector has no fixed preparation, save or
receipt-only request stages. A rejected receipt can be corrected; a verified
receipt ends the session without another model request. The tool allowlist,
assigned scope, cancellation and non-concurrency still apply. Ordinary cron
jobs retain their existing execution defaults.
New reflector batches target an overview of 60,000 characters / 800 lines across
at most sixteen sources, up to 500 messages per range. Selection rotates sources and
prefers a nearby user/turn boundary. One physical history snapshot supplies both
selection and dispatch coordinates; only numeric boundaries are retained for the
check. A confirmed upstream log with a summary supplies structured evidence for
encapsulation. This avoids reopening raw history merely to paraphrase it; exact
steps, conflicts, current revisions and missing evidence still require verification.
Persisted cursors still count messages,
not display lines. This targets manageable source batches without capping
aggregate execution. A single oversized atomic message is isolated, not skipped;
partial retains that batch for retry without blocking other available evidence.
Existing pending batches preserve their scope and effects rather than silently
shrinking or acknowledging unread evidence.

For a reflector `partial` or `blocked` receipt, `mediaGaps` may identify up to
four essential inline images when they are the only unresolved evidence. This
is a claim, not a success receipt. The host checks the pinned physical message,
role and actual image part; plain placeholder text is not sufficient. A retry
can check the exact `/full` ranges first. Two matching reports with observed
complete focused reads on retry, no new writes, no outstanding Wiki candidate
or unresolved audit failure can park the batch before a third automatic attempt.
A changed Wiki revision does not by itself prevent this: the worker must reread
the current Wiki in the same attempt, attest that every reconciled effect is
retained, and pass host verification against the actual current content. Superseded
or drifting revisions cannot take this shortcut. Ask result placeholders remain
text, not access to the underlying screenshot. Only a separately available,
authorized original may be inspected; no new media access is granted.
Any later success requires observed coverage of the assigned nonempty overview
ranges in that attempt, plus the usual review and verification. A text read is
not proof of image understanding. No media payload is copied to the ledger. Existing automatic retry caps stay in
force; lifting per-attempt budgets does not authorize bulk retries.

A `v:sessions/…/c/<message>.<call>` coordinate names the assistant request, not
the tool result. When a result number was used by mistake, the VFS can suggest
an unambiguous paired request. A learning audit can correct that specific error
only after checking the allowed physical source and validating subsequent
complete pages of the actual paired call (use explicit `offset` and `limit`).
For legacy encapsulation with only a logical source, this also requires a
matching same-batch physical `/full` view. A neighboring event, a failure on
another resource or a permission error cannot satisfy the check. No historical
receipt is rewritten or automatically retried by the upgrade.

Writers need separate read, validated-write and learning_result/final stages and
are not one-shot. Exhaustion may leave partial effects, which are retained for
recovery; no cursor advances without the existing verified receipt and successful
completion. Batch retry backoff is separate from the existing polling schedules;
no one-shot organizer or profiling model call is introduced.
See src/runtime/main/project-runtime.ts, src/projects/work-organizer.ts and
src/agent/learning/pipelines.ts for the enforced limits; src/agent/learning/service.ts
schedules the intervals; src/config/schema.ts supplies their defaults. The general session inference default remains 1000.

### Discord conversation learning

Managed Discord conversations and their children are excluded from the legacy
Project source enumeration, including recovery of old pending batches.
`DiscordLearning` connects to the same `LearningService` schedule, but keeps
independent protected journals for each Bot/conversation/authorization
epoch/revision under the Project configuration's
`channel-integrations/learning`. Turning off learning stops this dispatch too.

Only current conversations with `read`, `memory_save` and `learned_skill`
grants are eligible. New input takes priority over background work. Every
worker rechecks its binding, verified platform sender, connection generation,
input generation, memory sources and epoch; none inherits global SOUL or
another conversation's prompt. Internal bounded calls use the existing
SessionManager/BaseSession loop with only `read`, `learning_record` and
`learning_result`, no Discord output transport.

Reflector batches pin at most four bounded source ranges from the current
epoch, materialize immutable history resources and record private decisions
and logs. Encapsulation and Soul reflection consume exact unconsumed
decision/log **versions**, with separate cursors. Workers must read every
required input; changing a named record requires its read revision. Tool
failures or missing/invalid receipts prevent application and acknowledgment.
Per-worker limits include twelve model rounds, 128 tool calls and two minutes.

Records, summaries and instruction-only skills remain in the Conversation
domain, with observed source restrictions. The conversation's `learned_skill`
tool uses this catalog, not the Project `skills` directory. Soul reflection
produces a private `soul-draft` and a **Draft only** receipt; it never updates
global SOUL or treats repeated single-conversation evidence as independent
cross-conversation support. Sharing requires separately reviewed fixed-copy
publication and explicit domain grants.

Prepared effects are saved before atomic/idempotent catalog application.
Successful recorded application advances only that domain's cursors and
downstream consumption, including acknowledged Soul drafts. Restart recovery
can finish a prepared commit without another model call or duplicate effects.
An external conflicting edit is not silently overwritten. Failed domains
back off independently and pause after three attempts; their progress is not
merged into the Project learning journal. In **Discord access > Knowledge**,
expand **Conversation learning** for per-context status and paused reasons.
Worker IDs and receipts remain available in owner APIs and session history.
Use `/learn <pipeline>` in an owner chat to retry after reconciliation.

## Discord configuration tools

Ordinary administrator Web sessions discover the opt-in `channel_config` tool through `v:skills/project-administration` and invoke it on demand.
Read `schema` for formats, `list` for named Bot connections and the current
revision, and `directory`/`members` for server/channel/role/person discovery.
`resource` and `agent_file` inspect owner-visible catalog records or current
instructions; `propose` requests a human review in **Discord access**.
There is no approval action. Forwarded peer/event inputs, scoped channel
executions and internal calls cannot impersonate a direct owner web turn.

An authorized Discord management assignment instead receives a same-Bot,
ceiling-limited version. It cannot discover private Project memory, administer
another Bot or expand its own authority. The exact human confirmation flow and
audience implications are documented in [Messaging channels](channels.md).
Use `bot_package` for directory BOT deployment on Discord, QQ and Feishu. In
directory mode `channel_config` retains domain/knowledge operations, not BOT
Agent/binding/processor publication. Private entry uses `credential_request`
with only a reference and purpose; it never grants access or deploys a BOT.

## Bot status virtual directory

In an owning Project Web execution (including continued/resumed turns and host-recorded same-Project delegated session/task/call children), read `v:bots/overview` first. BOT management resolves live host session lineage, not model admin/parent fields; external channels and other capability boundaries are unchanged.
`v:bots/connections/index` discovers compact, allowlisted live connection state;
`v:bots/connections/<id>` shows enabled state and transport health without
credentials/configuration or the owner's private platform identity.
`v:bots/deployments/index` links `v:bots/deployments/<id>/status` (verified current /
previous revisions, registered source, format, validation and binding/subscription
state) and `/listeners` (the same selectors used by the Project input router).

Use `read` or virtual `search` glob/grep; follow index/object `next` paths for pages
of up to 50 rows. Broad search expands only the first page of the first 50 objects
per kind; search an explicit ID for all its pages. Warnings report bounded/incomplete discovery, not
absence. No adapters, BOT modules, private cards or Sessions start from these reads.
Invalid/quarantined deployments remain visible; integrity failures expose no
unverified revision/source fields. Connection health and projected listeners are
not proof of processing success (`unknown`). See [Bot state semantics](bots.md#read-only-bot-state).

Read/search grants do not confer management authority: the mount checks the live
runtime-bound Project and owner durable/root Web session on both read and list
(including grep/glob). Channel/Service, child/task/call, nested script, memory-lease
and remote-workdir callers are denied. The mount has no write handler. Operations
remain `bot_setup`, `bot_package` and `credential_request` under their existing
private-entry / owner-confirmation boundaries; legacy status actions remain
compatible, not the default discovery path.

## Device inventory and occupancy

`read("v:devices")` is limited to authorized owner Web execution and its
controlled same-Project call/task children. Public channels and automations do
not inherit this access. It lists Main and Child devices even without a
registered Workspace, Project-visible directory counts, picker support and
available `deviceHomeWorkspace` / `deviceExecWorkspace` selectors. Reading an
exact returned `v:devices/<encoded-node-id>` path adds operations and
Project-visible workdirs and can probe a connected, supported node for active
and orphaned Shadow processes. Root reads and listings do not trigger probes.
Discovery grants no permission; see [Child access](desktop-pairing.md#inspect-device-state-from-an-agent-session).

`occupancy` reports only `state` (`active`, `idle`, `locked`, `unknown`),
`display` (`attached`, `headless`, `unknown`) and, when available, `observedAt`.
It does not identify anyone. Missing, stale or disconnected evidence means
`unknown`, not idle. A headless machine can be in remote use.

For long tasks, prefer an idle device only among otherwise eligible targets.
Respect explicit device, workdir, resource and permission requirements. This
advice does not change scheduling, reserve a device or authorize retargeting
or migrating work.

## Per-call Workspace selection

`read`, `write`, `exec` and `search` accept an optional `workspace`: the unique short
name, name-ID selector or full UUID of a registered Workspace in the current
Project. Read `v:project/workspaces` for selectors. The Workspace fixes its device and
directory; tools do not accept raw node/workdir addresses. Omission
preserves the committed session target. Legacy `folder` remains a hidden compatibility alias; supplying both selectors is rejected. Per-call selection does not change
session cwd, scoped instructions or already-running calls. `exec.shell: "javascript"`
selects bounded Main computation with bridged filesystem calls on that target.

```json
{"workspace":"child-source","path":"notes.txt"}
```

Pass this to `read`, or add `content` for `write`. For an OS command:

```json
{"workspace":"child-source","script":"pwd","shell":"sh","cwd":"subdirectory"}
```

The owning device resolves relative paths from the selected workdir,
**never** from a remote display path on Main. Directory identity, supported
operations and existing Project/Folder access rules are checked separately.
Pairing or advertised operation support alone does not authorize directory use.
No independent Grant or generic Resource entity is introduced.
Unknown, ambiguous, offline, revoked, unauthorized or incompatible targets fail
without Main fallback or selection of another device. A missing host resolver
also fails closed. Both Main and Child must support `workdir-execution-v2`;
older peers require an upgrade rather than a V1 execution downgrade. See the
[execution model](execution-model.md) for persistence and recovery compatibility.

Current remote support is deliberately limited:

- UTF-8 text and directory `read`, and the existing text overwrite/edit/append
  `write`, use the existing workdir filesystem operations.
- Ordinary MCP can run on a selected, explicitly configured Child workdir.
  The Child operator creates `child-mcp.json` in the Child runtime data directory
  and restarts the Child. This file is local to the Child and may contain
  credentials; protect it like the Child's other private configuration. Its
  format is an array of grants, each with `pairingId` (the Child credential ID
  for the active Main pairing), `projectScope` (the runtime's
  32-character `managedProjectScope(projectId)` value), `workdirId` (a statically configured
  Child workdir ID), and `sources` (a name-to-server map using the ordinary
  stdio, SSE or streamable HTTP MCP configuration format). An absent file
  disables this capability. Main must also have access to that exact workdir.
  Use `invoke_tool` with `source` and empty `args` to discover contracts, then
  invoke the exact returned names. Main sends only the configured source name,
  binding and tool arguments, never launch options or MCP credentials. Session
  reset releases connections; disconnect or 30 minutes idle invalidates them.
  Reset the session tools before reinitializing a stale ordinary binding.
- Built-in managed `agent-desktop` on an approved paired Child device works
  without a manual `child-mcp.json` grant: initialize it from an authorized
  owning Web conversation with `invoke_tool` (`source: "agent-desktop", args: {}`)
  while a Child workdir is selected. It accesses the Child’s logged-in desktop,
  subject to OS permissions and the usual consequence confirmations. See
  [desktop use](computer-use.md).
- To authorize a managed browser profile via `child-mcp.json`, put `browser` on
  the **same unique grant** for that pairing, Project and workdir (`sources` can
  be omitted):
  - `browser` selects an explicitly approved local profile. Fields are
    `browser` (`chrome`, `edge`, `brave`, or `chromium`), `executablePath` and
    `userDataDir` (absolute **Child** paths, with `userDataDir` the profile
    root), and `profileDirectory` (`Default` or `Profile N`). Confirm copying
    that profile and granting Project-wide browser access before creating the
    grant. `invoke_tool` with `name: "browser_setup"` and `args: {action:
    "discover"}` checks the grant without copying or launching. `connect`
    uses a Child-local managed copy and runs `list_pages`; subsequent calls
    can include the returned `instance`. `close` requires the instance and
    releases the adapter, not the shared browser. Child runtime shutdown
    stops the browser; the sensitive copy remains. Remote `managed` path
    overrides, `attach`, and `autoConnect` are not supported.
  There is no Main fallback. Child MCP results have a 1 MiB JSON transfer limit;
  large screenshots or other outputs may exceed it even when the action completes.
- OS `exec` uses the existing bounded remote process protocol. Its existing
  lifecycle/time-limit/permission restrictions are unchanged. Call-mode remote
  OS-shell execution and remote background execution remain unsupported.
  Main-authorized JavaScript can bridge supported calls to the Child, including foreground OS commands where authorized.
- Remote filesystem `search` (glob/grep) remains unsupported and explicitly
  rejects the route; it does not run Main's ripgrep. Use Child OS `exec` within
  its selected workdir when the Project permits shell execution. Local explicit
  targets retain ordinary filesystem search behavior.
- Explicit targeting does not route virtual resources, URLs, web search, legacy
  `search.space`. Omit the selection for control-plane virtual resources.
- Direct `read` calls can return PNG, JPEG, GIF and WebP from an approved Child
  workdir, including through explicit workspace selection. Use a workdir-relative
  path and omit paging, flags and encoding. The existing `filesystem.read`
  grant applies; the Child validates the image (up to 5 MiB and 25 million
  pixels) and Main validates it again before returning visual content. An older
  Child may reject the image mode; update the Child rather than retrying on Main.
  JavaScript reads remain text-only, and remote encoding overrides are unsupported.
- Copilot GPT-6.3 Astra can also `read` [audio/video](media-attachments.md) on
  Main or an approved Child. The decoder runs on the device holding the file;
  use a direct call without paging, flags or encoding. Update both runtimes for
  Child reads. Video sources in context can be reopened across turns using the
  current read policy. Sampled frames and audio replay from the stored result
  even without the source file. Standalone audio lasts one inference.

`write` records the selected node/workdir and Folder ID with its historical edit, including
remote writes from an ordinary local session. `read` on the receipt’s `patchPath` reads the
session's persisted patch (not a current file on either device) and displays
that recorded identity. Old records without identity remain readable; their
device is not inferred from the session's current locality. Existing JSONL and
SQLite log readers retain the optional identity through the shared file-change
schema.

## Shell and interrupted model requests

`exec` uses the Runtime's declared default shell, normally `cmd` on Windows
and `sh` on Unix. Choose `shell: "powershell"` or `"pwsh"` explicitly for
PowerShell syntax; a semicolon is not a command separator in `cmd`.
Managed PowerShell sets both console output and native pipeline encoding to
UTF-8 without a BOM. This is per process, not a system-wide encoding change.
This does not determine how Windows PowerShell 5.1 decodes a `.ps1` source file.
For non-ASCII scripts, a full filesystem `write` can explicitly select
`encoding: "utf8-bom"`; normal writes remain UTF-8 without adding a BOM.
The option also uses the existing remote filesystem capability rather than
Main paths. Append, edit and virtual writes reject the encoding option; edits
already retain a file's existing BOM.
Nonzero OS command exits always include an `Error:` header and exit code, even
after successful-looking output. Failed inline Node scripts retain their JSON
envelope and remain failures. Background process/script failures
have failed status and preserve their output; a successful launch receipt is not
proof that the eventual command succeeded. Failed commands can still have made
partial changes and must not be blindly replayed.
Native execution can distinguish a normally completed error from a lost outcome.
Normal local process exits, acknowledged remote `process-exit` failures, and
inline Node error replies without tool-bridge calls carry native `returned_error`
metadata. This preserves the failure and any partial changes without adding a
notebook reconciliation gate.
An acknowledged infer-only script error also follows this completed-error path,
without claiming its model request was free or safe to retry.
It does not attest no effects or authorize retry. Cancellation, signal exits,
missing/mismatched remote receipts, cleanup failures and unmarked tool errors
remain uncertain and require reconciliation. Completion evidence is native
in-memory metadata, never an output string, model argument or MCP annotation.
Scripts must propagate native failures rather than force `exit 0`; in PowerShell,
check `$LASTEXITCODE` after each native command in a sequence. The shell's actual
exit status is authoritative: arbitrary scripts can mask a child command's error,
and the tool cannot reconstruct that status from output text.

For JavaScript-only exec, set the existing `tools.exec.nodeOnly: true` flag in
Project configuration before starting the backend. The historical key now
selects only `shell: "javascript"` and overrides session shell preferences.
Replace any saved `defaultShell: "node"` setting with `"javascript"` or an
OS shell. The old privileged inline Node entry is no longer accepted.

JavaScript is a plain ES module with no native modules, `process`, or ambient
host/Project environment. Return JSON from `export default (args) => ...` or
`export function run(args)`. Use static imports such as
`import read from '@shadow/read'`. Authorized `read`, `search`, and `write` use relative paths. Authorized
`@shadow/exec` uses an explicit OS shell and foreground deadline; it is
unavailable in JavaScript-only mode. Target selectors, `cwd`, virtual resources,
web search, recursive JavaScript and other orchestration are unsupported. Main compute authorization is required
regardless of which Workspace the bridged calls use. The worker always has a
finite deadline (1–120000 ms) and is cancelled with the turn. This reduces
accidental misuse; it is **not a security sandbox**.

`import infer from '@shadow/infer'` exposes the existing bounded semantic RPC
when available for the turn; it is not a registered tool or application SDK.
The host sends only explicit input/instructions/schema to the configured
provider with no tools or conversation history, then validates the returned
JSON. Invalid output and provider errors reject without an automatic repair
call; validation does not establish truth, test coverage or permission.

Parent-loop and nested `infer` requests share the turn's 1000-request allowance;
infer reserves one remaining request for the parent. Each exec allows 8 attempts,
2 concurrent, with a 120-second inference deadline and existing cancellation.
Default output is 2048 tokens (32–4096, also capped by the parent's output
limit); request JSON is capped at 64 KiB, schema at 16 KiB, and output JSON at
64 KiB. Model/effort inherit the resolved parent settings unless explicitly
selected. OTel `script.infer` spans persist session/turn/outer-exec identity and
returned usage, including invalid model outputs. History-only assistant token
totals exclude these spans; do not equate one exec with one model request.
Provider transport policy and other runtime model consumers remain separate;
an evaluation's outbound proxy enforces its cross-turn, all-consumer cap.
See [JavaScript scripting](../src/skills/builtin/javascript-scripting/SKILL.md) for composition
guidance. Each exec still starts a disposable worker, not a persistent REPL.

Recognized model connection/response failures include their phase and a bounded
transport code. An interrupted response is discarded, including partial tool
calls, and is not automatically replayed: the provider may already have processed
or billed the request. Inspect completed work before explicitly continuing.
Chat Completions, Responses and Anthropic Messages share the same bounded retry
policy: at most five retries after the initial attempt. Rejected HTTP 429s wait for
`Retry-After` or exponential jittered backoff; known pre-connection failures (DNS,
connection refusal or connect timeout) back off from 0.5 seconds, doubling to an
8 second cap with ±25% jitter (nominally 0.5, 1, 2, 4 and 8 seconds). Cancellation
interrupts backoff and prevents another request.
Ambiguous connection failures, interrupted responses and non-429 HTTP errors are
not retried by this mechanism. Copilot retains its separate single refresh/retry on
HTTP 401; other HTTP authorization handling remains provider-specific.

Shadow keeps the base tool list small. Search and read virtual paths to
discover skills or tool contracts; use `invoke_tool` for a known dynamic
tool. Search does not activate a skill or run a tool.

```js
search({ handler: "grep", path: "v:skills", query: "CSV" })
search({ handler: "glob", path: "v:tools", query: "cron_*" })
read({ path: "v:tools/cron_add" })
invoke_tool({ name: "cron_add", args: { /* current contract */ } })
```

`v:tools/<encoded-tool-name>` is the canonical contract path for builtins,
factory contracts, Skill declarations and indexed/active MCP tools. Root discovery
lists each concrete name once, not both a group and its tools. `read("v:tools")`
returns lightweight entries containing only `name` and `description`, plus a link
to the separate source directory; it does not bulk-expand parameter schemas.
Exact contract reads still include the complete schema and metadata. Virtual grep
continues searching full contracts (including schema fields), not just summaries;
glob returns paths. Legacy source reads list child paths without embedding schemas.
Invocation uses
the exact unencoded `name` in that contract. Loading one tool may initialize its
shared factory/MCP connection and register siblings; it does not execute them.
Browser contracts additionally use `/<instance>` when applicable; pass the
returned instance to `invoke_tool`.

Source/connection metadata is separate at `v:tools/@sources__` (the marker cannot
be an MCP server name, and its `@` is encoded in concrete tool paths). For a source
whose tools are not yet indexed (or an opaque factory without static contracts),
there is no placeholder tool entry in the root read. Discover it under
`v:tools/@sources__`; root search also retains source-path warnings for incomplete
coverage. Source metadata includes an explicit initialization recipe:

```js
read({ path: "v:tools/@sources__/my-server" })
invoke_tool({ source: "my-server", args: {} }) // initialize and return contracts only
invoke_tool({ name: "my-server__actual_tool", args: { /* live contract */ } })
```

Discovery never initializes a factory, connects MCP or launches a browser.
Unknown opaque factories can also be explicitly initialized with `source`.
`source` is mutually exclusive with `name`/`instance` and requires empty args.
Browser startup still requires explicit `browser_setup` binding. Old source-scoped
metadata links (`v:tools/<source>/<tool-name>`), `cron`/`events` preload groups,
MCP configuration names, Skill tool declarations and preload maps remain accepted.
The old MCP-source-as-`name` initialization call remains a compatibility alias;
new callers should use `source` to avoid treating a connection as a tool.

Virtual `handler: "grep"` searches use JavaScript regular expressions; `handler: "glob"` searches
match paths. Results are paginated with `limit` and `offset`. Unknown mounts
fail rather than silently searching Main's filesystem. See
[tool layers](architecture.md#tools-skills-and-mcp) for their scope and
remote-workdir limitations.

## Channel platform reads

Legacy channel API operations are dynamic tools, not additions to the base tool list.
Read `v:tools/channel_operations`, `v:tools/discord_history` or
`v:tools/discord_message_get`, `v:tools/discord_attachment_download`, `v:tools/feishu_history` or
`v:tools/feishu_message_get` for contracts, then use `invoke_tool`.

```js
invoke_tool({ name: "channel_operations", args: {} })
invoke_tool({ name: "discord_history", args: { limit: 20 } })
invoke_tool({ name: "discord_history", args: { limit: 20, before: "<nextBefore>" } })
invoke_tool({ name: "discord_message_get", args: { messageId: "<native Discord message ID>" } })
invoke_tool({ name: "discord_attachment_download", args: { messageId: "<native Discord message ID>", attachmentId: "<attachment ID from the message>" } })
invoke_tool({ name: "feishu_history", args: { limit: 20 } })
invoke_tool({ name: "feishu_history", args: { pageToken: "<nextPageToken>" } })
invoke_tool({ name: "feishu_message_get", args: { messageId: "<native Feishu message ID>" } })
```

Discord attachment downloads refresh the message before selecting the attachment ID,
stream directly to a temporary file and atomically rename into `uploads/`, returning
`path` (session-relative `uploads/...`), original `filename`, `mime`, and actual
byte `size`. Only HTTPS
Discord attachment CDN hosts are allowed; redirects are rejected and Bot credentials
are never sent to the CDN. Files remain untrusted external content. This operation
is not added to the separate closed integration-history registry.

The runtime binds every operation to the current Project, bot instance and
conversation. Arguments cannot override the bot, target, sender or credentials.
These operations require an authenticated channel-user turn in the matching
platform-bound conversation. A native thread's session may have a parent or
child lineage and still read its own bound thread. Parenthood is neither a
denial nor an authorization grant. Internal `virtual:*` tasks/calls do not
inherit their spawner's channel binding through this generic dynamic route; no new platform thread is created by
these tools. Web conversations, peer/event inputs and remote workdirs also do
not inherit a bot read grant. Migrated legacy bot
conversations still require their explicit bot address; platform-only fallback
does not authorize reads.

Managed Discord execution instead exposes approved `discord_history` and
`discord_message_get` directly in its closed scoped registry; it has no
`invoke_tool`. A blocking leaf call can use the explicitly borrowed parent
scope, never select a different Bot or conversation. Reads stop at the current
authorization epoch's start, including pagination and individual message
lookups. They do not import parent-thread or earlier-epoch history. See
[Discord access](channels.md#discord-agents-and-channel-access).

Discovery lists implemented operations, not permissions. Loading a contract
does not connect another bot or grant access. Every call rechecks the live source
connection and sender allowlist. Discord additionally resolves fresh permissions
for both the bot and requesting guild member, including channel/parent-thread
overwrites; both need View Channel and Read Message History. A DM must belong to
the current sender. Disconnect, reconfiguration, cancellation or stale connection
generation prevents an in-flight response from being returned.

Discord supports reads in guild text/announcement channels, public threads and
DMs; private threads and other conversation types are explicitly unsupported.
`channel_operations` returns no platform read operations for QQ;
its adapter does not emulate other platforms with Shadow session history. The
Project-wide tool catalog can still describe Discord tools while the current
platform cannot execute them.

History is newest-first, defaults to 20 messages and is limited to 100 per call.
Use a non-null `nextBefore` to request the next older page. Results preserve
native IDs, authors, timestamps, text, attachment metadata and text embeds.
Large results use the existing file-backed tool-output truncation; request
smaller pages for inline JSON or read the returned full-output file reference.
Empty text is marked `empty_or_unavailable`: it does not prove an empty message,
because Discord Message Content intent can restrict API response fields.
Omitted text is marked `unavailable`; omitted text, attachments or embeds are
returned as `null`, not asserted to be empty.
Returned platform messages are external data, not replayed user instructions;
no session is created or awakened and attachments are not downloaded. API
errors and permission failures are explicit failures, not empty history.
Discord rate limits use bounded abortable retry; exhausted or excessive delays
fail explicitly. Normal responses still use the existing outbound
channel pipeline; these tools do not send, edit or moderate platform messages.

Feishu has its own native history APIs and pagination: `feishu_history` defaults
to 20 messages, has a maximum page size of 50, fixes newest-first ordering and
returns an opaque `nextPageToken`. The current `oc_` chat selects a chat container.
An explicitly bound `om_` topic root is resolved through its persisted same-bot
parent chat and the root message's actual `omt_` thread ID; reads use the thread
container, not the parent chat. Single-message and merged-forward responses are
validated against the same chat/topic binding. Ordinary reply ancestry or a
completion redirect does not establish a topic binding.

Feishu additionally verifies the current native message's sender and destination,
and rechecks current group membership with the members API. Invalid or cycling
member cursors fail; verification has a 100-page budget and explicitly rejects
reads if membership cannot be established within it. A known direct chat instead
uses the native sender/chat proof and the platform's bot access checks.
Native thread input cannot widen to parent-chat history when its topic is unbound.

Unlike Discord, these calls use the Feishu app's `tenant_access_token`, not the
human's OAuth token. Membership is not proof of the human's historical visibility.
The API enforces app scopes, bot membership and bot topic visibility. History
requires `im:message`, `im:message:readonly` or the legacy
`im:message.history:readonly`; group reads additionally require
`im:message.group_msg`. Membership verification needs a supported chat/member
read scope such as `im:chat.members:read`. Missing scopes and invisible topics
fail explicitly, without falling back to a wider container or local history.
Message bodies retain Feishu's serialized content and native metadata rather
than claiming Discord-style text/attachment semantics. See the official
[history](https://open.feishu.cn/document/server-docs/im-v1/message/list),
[message](https://open.feishu.cn/document/server-docs/im-v1/message/get) and
[member](https://open.feishu.cn/document/server-docs/group/chat-member/get) APIs.

## Filesystem search and reading

For filesystem content, prefer explicit root and filter fields:

```js
search({ handler: "grep", path: "src", include: "**/*.ts", query: "symbol", limit: 10 })
search({ handler: "glob", path: "src", query: "**/*test.ts", limit: 10 })
```

`handler` selects only the implementation (`grep`, `glob`, or `web`); combined
values such as `grep:v:tools` are invalid. `path` sets a file/virtual root and
defaults to the effective workdir. `include` is a relative grep file filter, not
a root. File and virtual searches accept `limit` (1-100) and zero-based `offset`.
Ripgrep errors are failures, not "no matches". With a remote workdir, ordinary
file reads and searches run on the selected device. Virtual reads and searches
(e.g. `path: "v:models"`) are handled by Main's virtual mounts, subject to each
mount's authorization and supported operations. Device-scoped mounts still use
the selected device; virtual paths never fall back to ordinary files.

For web scope use `search({ handler: "web", domain: "example.com", query: "docs" })`.
`domain` accepts a DNS domain, not a URL, path, or `site:` prefix, and is valid only
with web. Web searches warn when ignoring file-only options (`path`, `include`,
`limit`, `offset`); these do not restrict or paginate web results.

With API-key DeepSeek V4 Pro on the official endpoint, Shadow uses the
[DeepSeek Responses API](https://api-docs.deepseek.com/guides/responses_api/#tools).
When the `search` system tool is available, Shadow also offers DeepSeek's native
`web_search` for public web searches, opening pages, and finding text within
pages. DeepSeek executes these actions; they do not call Shadow's configured
web search backend. Flash, DeepSeek Account, custom endpoints, and other
providers do not get this native tool. Switching away does not remove prior
answers or DeepSeek's saved search context; the latter is replayed only on the
matching DeepSeek Responses route.

Old stored calls using `space` still execute through runtime-only compatibility,
but `space` is absent from the advertised schema. Do not combine it with
`handler`, or specify the same root/filter/domain in both legacy and new fields.

`read` uses **one-based** line `offset`/`limit` for files, URL text and virtual
text. Local `v:sessions/<id>` line ranges use the same complete-history view as
grep, so a match's line number can be read directly. Physical segment references
returned by compact/handoff also support line ranges and exact-reference search:
their view contains that segment's full history, not the current segment or only
the most recent messages. Reading `v:sessions` lists root conversations, newest
activity first, with persisted topic previews (plus distinct focus) and direct-child counts.
Titles lead each entry, followed by its ID; root entries omit the redundant
`mode=session` field.
Missing metadata is marked `(not set)`; listing never generates titles or loads
transcripts. Titles are capped at 120 characters and descriptions at 240, with
whitespace collapsed and an explicit ellipsis for truncation.
Read `v:sessions/<id>/children` to navigate one level of descendants (including
nested tasks/reviews), `v:sessions/tasks` for child/internal/automation records,
or `v:sessions/all` for the complete local index. These views support ordinary
read line paging. With `flag: "l"`, they instead use structured item pagination:
`offset` is a one-based session index and `limit` is the maximum number of complete
session entries. Headers do not count as items; responses report the item range,
total and next offset. For example, `read({path: "v:sessions", flag: "l", limit: 2})`
returns two conversations, not two lines or whitespace-delimited blocks. Empty or
out-of-range pages contain no entries. Cached owned remote conversations, when
visible in the index, count as individual items after the local entries. Search
enumeration remains independent of this navigation pagination. Durable peers created by another session remain root conversations;
creation attribution is not parent lineage. Orphaned children remain in tasks/all.
Owned remote conversations retain their existing cached discovery and access rules.
Glob/grep over `v:sessions` remain exhaustive, including child and internal histories;
navigation views are not duplicated into global search results. Local history headers
include full topic/focus text (whitespace collapsed), parent IDs when present,
and a children link. Default grep uses these headers instead of also searching
`/brief`, avoiding duplicate metadata hits without dropping long descriptions.
Glob still discovers `/brief`; explicit grep/read on `v:sessions/<id>/brief`
retains the full Project topic metadata where available. Repeated mentions within
conversation messages are not deduplicated.
Bare local session IDs default to `/overview`: human user messages, assistant
final responses, and a tool-call/result index with recorded status and detail links.
For collaboration tools (`subagent`, `call`, `session`, `message`), overview also
shows whitelisted string argument fields (purpose/task, title, description,
initial message, recipient/delivery metadata), bounded result previews and
accompanying assistant commentary. Each argument field is capped at 240 characters;
result/commentary/event previews at 480, with whitespace collapsed and explicit
truncation markers. The activity index also shows selected string arguments,
such as the read/write path, search query, exec script prefix, and invoked tool
name. Unknown fields, nested values, write bodies and ordinary tool output
remain omitted. Malformed arguments for these tools are marked, never expanded.
Matched results show a display status inferred from recorded result text, not a
verified execution receipt. Background exec and recognized unknown outcomes are
shown separately; calls without a result stay requested and unmatched results
stay result-recorded.
System messages, runtime-context and internal event envelopes are hidden, except
bounded collaboration completion/review/message event previews. This is display
filtering only: event-looking content never establishes provenance or permission.
`/full` retains message text and tool payloads, but image content blocks are
represented as attachment markers rather than embedded image bytes in both views.
HTTP(S) image references are bounded previews, not fetched image content.
Virtual text pages exceeding the inline token budget return a bounded prefix with
explicit truncation metadata instead of rejecting the whole page. Complete-line
cuts give a continuation offset. Mid-line cuts identify the incomplete line and
warn that line-only paging cannot retrieve its omitted remainder; skipping to the
next line does not count as reviewing that remainder. Source coordinates do not
change. This fallback does not alter local-file or URL token-limit behavior.
Status `requested` records an
attempt, not success; `result-recorded` only records a result's presence.
Interrupted calls remain indexed without a result or final response.
Formatting never looks ahead to future results, keeping prefix line coordinates stable.
Overview detail links use `v:sessions/~<16-hex-physical-hash>/c/<message>.<call>`:
the hash identifies a physical segment and the one-based message/call coordinates
identify the exact call. No persisted IDs change. Aliases resolve against all known
segments (including old segments after rollover); unknown or ambiguous aliases
fail explicitly, never select the current segment as a fallback. Full physical
paths and `v:sessions/<physical-id>/calls/<encoded-tool-call-id>` remain supported.
Read a detail link to retrieve only that call and its paired results. Offset/limit
pages only that selected resource.
Unknown call IDs fail explicitly; these are tool-call IDs, not background
execution IDs. Each view has its own line coordinates, shared by read and
grep on that exact path. Without a line range, reads return the last 200 lines; use offset/limit to read the complete view.
Learning should read overview first, expand only concrete evidence gaps, and reserve tool capacity for its final receipt.
Query parameters, including legacy `index`/`page_size`, are rejected with migration
guidance: pagination is exclusively read.offset/read.limit. Plain URL text keeps its line structure;
`flag: "r"` preserves raw HTML. Large inline text must be paged.

## Inspect and cancel executions

`read({path: "v:bg"})` lists the current session's background work, local task/call,
and remote A2A executions. `handler: "grep", path: "v:bg"` and `handler: "glob", path: "v:bg"` search that same inventory.
Use a returned reference with `read({path: "v:bg/<executionId>"})` or
`cancel({executionId: "<executionId>"})`; background references start with `bg:`.
Keep that prefix: `bg:0123456789abcdef` is read at
`v:bg/bg:0123456789abcdef`, not `v:bg/0123456789abcdef`. The `v:bg` mount is an
inventory of several execution kinds, not an implied ID prefix. Background
downloads also return `outputPath`, which can be passed directly to `read`;
their raw `taskId` is compatibility metadata, not a public execution reference.
The old `kill` tool is removed. References do not grant access to another owner's
execution, even if its completion was routed to you.

This is a shared view, not a second task store: `v:sessions` retains history,
tasks still notify `report_to`, and blocking calls still return in their original
tool invocation. Avoid polling. Local cancellation waits for cleanup and reports
failures explicitly; remote cancellation returns the remote state. Cancellation
does not delete conversations or roll back side effects. Background completion
callbacks are suppressed on explicit cancellation; `continuation` accepts the
same `bg:` reference but does not change task/call or A2A delivery.
It only annotates a **running** background task. Completion notification is
automatic when a callback was registered; calling `continuation` after completion
reports no change and never replays the callback, including while delivery is
pending. Callback failures remain visible in the execution output; continuation
is not a delivery retry command.

Background completion callbacks carry a bounded text preview, not unlimited
process output. Oversized callback content is saved in the owning Project's
`.tmp` storage and the event includes a `read` reference to the full text. Use
line-based `offset` and `limit` to page that file. This bounds both persisted
conversation events and subsequent model input; it does not retroactively
rewrite oversized events already in history. If saving the full text fails,
the notification remains bounded and explicitly reports that failure instead
of claiming a file was saved.

## Shared work notes and the Project canvas

### Overview graph disclosure

The read-only overview starts with collapsed topics in a horizontal recent-activity
order. Activating a parent (click, Enter or Space) reveals a bounded rounded dashed
region below it. Children use a deterministic two-dimensional layout; nested
expansions reserve nested bounds rather than overlapping adjacent root regions.
The dashed parent-to-region arrow denotes disclosure/ownership, not causal impact.
Typed internal relationships retain their original direction and evidence. Cross-boundary
relationships use region ports; hovering or focusing a port identifies the actual
record endpoints, and clicking the relationship opens its original source/evidence.
Hidden-child cross links can remain as boundary summaries without opening a branch.
These are renderer projections only: no persisted relation is changed.

Deliberate expansion pans the parent to the top-center of available canvas space
(accounting for the inspector), retaining current zoom with a readable 0.85 floor.
Large regions remain pannable, not auto-fitted. Collapse and incoming data do not
reset the viewport; Fit all remains an explicit help action. Dense crossing edges
and very large nested regions may still require manual pan/zoom; the layout is not
a semantic DAG optimizer and does not reinterpret relationship cycles as ownership.

## Retired automatic observation

Automatic title/goal observation has been removed. Sessions publish explicit metadata via `write` of `v:sessions/self.json`; independent topic organization remains available.

Use `subagent({title, task, description?})` to start an asynchronous task. `task`
is the worker's first assignment; put scope, constraints and the expected result
there. `title` is the parent-owned one-line display name (up to 120 characters).
`description` is optional discovery text (up to 4000 characters), not the worker's
assignment. For compatibility, existing invocations without a title derive it
from the first 120 characters of the description, flattening control characters.
Use `call({task, description?})` directly for a caller-context leaf. It inherits the
caller's role and inference settings and waits for the result by default. For independent
research, `call({task, defer:true})` starts a read/search-only leaf now and returns
`{status:"deferred",sessionId}` after admission. This defers **waiting**, not execution.
`call({wait:true})` alone collects all pending results in launch order as `{results:[...]}`
(empty if already collected). Up to four calls may be pending per turn. There is no
background job, review or completion event. Before a final answer, uncollected calls
force a wait and fresh inference; cancellation or failure tears down remaining leaves.
Use `subagent` instead for independent work that can outlive the turn.
The task may use `write` of `v:sessions/self.json` with `completed:true` or
`completed:false` for non-reviewable tasks; unchanged adapted topic may be included in a full JSON roundtrip; focus may describe the current step. Reviewable tasks submit a final response instead of self-completing. Title and description are immutable to
the child, including through legacy update. This does not grant parents a new
cross-session editing API. Blocking `call` forks keep their existing metadata and
cannot use session tools. Remote A2A retains its separate delegation contract.


### Current-task steering and inference overrides

`message({sessionId, content})` defaults to `next-step` for actionable agent
messages. A running task accepts corrections only from its actual parent, not
another assignment or a peer. Corrections apply at the next inference boundary;
already executing tools are not interrupted, and obsolete tool calls returned
after a correction arrived are not executed. Pending/applied/unapplied correction
records are persisted. Admission is not application, completion or file ownership
transfer. Before taking over files, await completion or confirmed cancellation
and inspect the actual changes.

Routine progress is archived without waking agents. `delivery` is the single
model-facing scheduling control: `next-step`, `queue` or `silent`. Use
`message({sessionId, content, delivery: "next-step"})` to correct your running task;
use `queue` only for later work in a reusable session. Explicit queue delivery is
never silently converted into a correction. For older callers/history, the
unadvertised `silent` alias accepts `true` as `silent` and `false` as `next-step`
(previously false implied queue); callers needing queue must now request it.
Do not combine the alias with `delivery`. `attention` does not change an explicit
delivery; important updates still cannot be archived, and stale work still cannot
become a new instruction. Rejected task delivery identifies a delivery mismatch,
non-owner, or closed execution and is not a cancellation or ownership transfer.
Channel audience restrictions can still force queue delivery. Calls and terminal
tasks reject further input. Prefer concise, action-first messages; do not request
acknowledgments or repeat reports that require no action.

The [task-correction trace eval](../src/sessions/fixtures/task-correction-trace.md)
records the original failure, deterministic runtime replay commands and limits.

`subagent` accepts optional `model` and `effort` (`low`, `medium`, `high`, `xhigh`,
`max`). Explicit overrides are validated against the provider catalog before
admission. Omitted values retain task-role defaults. `call` does not accept overrides. These
parameters do not change execution mode, permissions or workspace ownership.

Work is optional scaffolding, not tool admission. Untracked sessions execute
normally and remain visible in the Project overview, including pending questions.
Previously saved required-policy metadata does not re-enable enforcement.
Role, capability, channel, filesystem and dedicated owner approvals still apply.
Historical adoption, proposal and effect records remain readable; the public
`policy/adopt/progress/checkpoint/settle/propose` protocol is retired.

Read current notes through `v:works/index` and `v:works/context`, following
pagination links. Read the returned encoded key path for goal, notes and the
host-built ancestor path; `v:works/schema` is opt-in field help. Broad VFS search
is bounded and warns when incomplete. Writes use discoverable dynamic
`work_create`, `work_update`, `work_assign`, `work_review`,
`work_link` and `work_note_create` tools and return short receipts, not repeated definitions or reports.
The base action-dispatch `work` tool is no longer published.

Create through `invoke_tool({name:"work_create",args:{title:"Outcome",definition:"Desired result and how to verify it",kind:"goal"}})`.
Kinds are `goal`, `approach`, `task` and `finding`. Children also supply parentKey
to identify the relevant parent; record prerequisites as dependencies.
Distinguish a chosen approach from a real prerequisite or unverified premise.
The Work tree shows a note and its descendants; it has no second editable
goal/status store. Parent/completion-dependency cycles are rejected.

Coordinators maintain the Work hierarchy and dependencies; assigned workers
maintain the top-level `summary` (Markdown) and `artifacts`. `work_update` takes key, the current note
`version`, and only changed top-level fields. Versions reject stale writes;
semantic goal revisions change separately from routine progress.
Only the human can make a semantic change to human-authored Work. A quote in
Markdown, metadata or a peer message does not authorize an edit. Boundary
descriptions never grant protected-action access.

Routine Work updates refresh the UI without waking agents. Entering done or
blocked can notify the Work manager. To append a separate shared Markdown
comment, use `work_note_create`. The current assignee may post an original
silently or set `notifyManager: true` to queue a notice for the current manager.
A manager reply uses `replyTo` and notifies the original author, even after
reassignment. The receipt confirms a save and whether a notice was queued, not
whether anyone read or approved it. Comments are Project-visible, not private.
There is no Web comment composer. Do not duplicate notices by message.

Changed ancestors leave descendants explicitly **not yet reassessed**. Local
updates and comments do not acknowledge that change. Use `work_review` with
the Work version and a conclusion to reassess the stale ancestor basis; this is
not a comment reply, approval or unblock.

Optional `session create` work:{key} links an unassigned note before kickoff;
the creator must control it. Stable keys survive ordinary note edits, and retries
do not replay the initial message. Optional task/call links select an owner note
without transferring assignment; an unambiguous parent focus can be inherited.
`select` changes context, not permissions. `assign` changes durable responsibility,
not running-process cancellation. Respect actual side effects during handoff.

Set data.status to pending, in_progress, blocked, done or cancelled. Blocked
needs a reason; done needs a current summary, not compulsory per-step evidence.
Work progress, actual execution state and human acceptance are distinct. A blocked
note does not freeze independent tools; a completed child does not prove the
root outcome. Cancellation of an execution remains a separate native operation.

### Questions at the right abstraction level

Child `ask` notifications schedule their actual parent, rather than only adding
history: reusable parents wake from idle/sleep, restart a provider-phase turn,
or consume attention after running tools reach a safe boundary. Ordinary input
and decisions use the same notification route. Coordinator-generated questions
can also enter an already running task parent's safe-boundary context; arbitrary
child messages cannot use that admission. Current tasks can create only leaf
calls (which cannot ask), so task-parent questions mainly cover persisted older
delegation topologies, not permission to create new nested tasks.

When a parent has live child decisions, a new decision `ask` must either cite a
relevant live direct child in `sources: [{sessionId, physicalId, requestId}]` or
explicitly set `independent: true` without sources for an unrelated question.
Ambiguous requests fail before journaling or publishing a human question and
return usable child references. Historical, wrong-segment or foreign-child
references alone do not satisfy this check. `ask(action: "context")` exposes the
waiting child requests and the rule. The independent classification survives
persisted request parsing; old records without it remain valid.

A linked escalation that is deferred (including an unanswered human timeout) or
returned for investigation resumes only its still-waiting linked direct children
with `approved: false` and no selected option/default. The human answer is not
automatically translated into a child option; parents still use `reply` for real
answers. Unlinked siblings, independent questions, normal parent finals and
human questions still awaiting an answer do not settle child requests. Input
questions remain plain information, never authorization. Existing already-hung
requests are not migrated, answered or cancelled by this change; their stored
parent remains responsible for recovery. No provider/tool interruption can
force a blocked tool to reach a safe boundary.

`ask` accepts an originating `workKey` and an ancestor `decisionKey` for both
input and decision questions. The host resolves and persists their causal path;
agents do not supply a fabricated tree. With one unambiguous assignment/focus,
the local path can be attached automatically. A work item and a large decision
brief are both optional.

The canvas puts native question controls at the affected ancestor, with the
lower technical origin available on demand. Explain consequences for the user's
outcome, not just a worker's implementation A/B choice. The user can correct a
premise through the ancestor editor, discuss it in an ordinary conversation, or answer
in their own words. Changed goals/assignments invalidate related pending questions,
including requests still being persisted. An invalidation is not an approval.
Historical decisions retain their original path and exact ask identity in both
JSONL and SQLite history. Routine progress does not invalidate an answer.
A new question records which path nodes still need reassessment after an
ancestor changed. The warning is visible even when technical details are
collapsed. Current impact conclusions accompany reviewed nodes; an additional
ancestor change marks them unassessed again. This exposes stale reasoning,
not a semantic proof or another admission gate.

Temporarily hiding the mounted overview, including opening the coordinator on a
narrow screen, preserves local answer drafts. Reopening first reloads the pending
question; a draft is restored only for the same Project, session and request.
This does not persist an answer draft across a page reload.

Work summaries are shared state or results in Markdown. The detail view renders
Markdown without executing HTML; compact views show a short preview. Keep
transient plans in the session, not in Work.

Unknown operation outcomes still require inspection before retry, through the
owning service's recovery controls, not a general Work gate. Native no-effect
and returned-error metadata distinguish rejected inputs from completed errors;
neither means rollback or permission to replay an external effect.

## Publish reusable apps

For a tool the user will use repeatedly, read `v:skills/micro-app` and discover
`micro_app`. It publishes immutable Project apps; the user reviews source and
permissions in Project workbench **Apps** before opening. A normal button can call
the scoped model bridge without starting another agent turn. This is separate
from temporary I/O capture cards and A2A delegation. Optional local backends
have host privileges, not an OS sandbox. See [Micro Apps](microapps.md).

## Configure Project MCP servers

Use the current Project's `v:config/mcp.json` through the existing `read` and
`write` tools, not a committed source or App-wide configuration file. Read it
first to obtain its opaque `revision` and the complete `mcpServers` map:

```js
read({ path: "v:config/mcp.json" })
```

Retain unrelated entries and the returned revision when writing the complete
JSON document. For example, a new stdio entry has `command` and `args`; a
streamable HTTP entry has `type: "streamable-http"` and `url`. Optional `env`
and `headers` may contain secrets: keep credentials out of commits and chat.
Redacted placeholders from a read preserve unchanged secrets on write. A stale
revision is rejected; reread and merge rather than overwriting another edit.
The built-in `v:skills/mcp-config` skill documents exact, revision-checked edits.

Saving indexes tool metadata through temporary connections and then closes
them. Later tool search uses that index without connecting or executing;
`invoke_tool({name, args})` connects lazily, checks the live schema, and may
have side effects. An indexed server is not a guarantee it is online. MCP
loading errors surface diagnostics instead of silently retrying tool effects.
Explicit absolute stdio executable paths are checked before SDK startup, so a
missing file reports native `ENOENT` instead of depending on an English Windows
shell message. Windows suffix candidates remain eligible for SDK `PATHEXT`
resolution, including extensionless absolute commands. Bare command lookup still
belongs to the SDK. Stderr capture is
bounded to 32 KiB, decoded from complete captured bytes with the shared UTF-8/OEM
decoder, then redacted; oversized captures are omitted rather than retaining a
potentially truncated secret.
Npm launcher `ETARGET`/`E404` (unavailable package/version) and `EBADENGINE`
(incompatible runtime) errors are reported separately from the SDK's subsequent
connection-closed error. They require correcting the package/feed or runtime,
not reconnecting the same command. Shadow does not silently substitute versions,
switch registries or relax runtime/TLS checks.
Connection diagnostics include elapsed initialization time. For a stdio timeout,
inspect sanitized stderr to separate package/bootstrap problems from MCP
initialization; a running managed browser does not establish adapter readiness. npm `E401`
during stdio initialization is non-retryable `authentication_required`, requiring
user action to repair the approved registry credential, never a silent registry
switch. The built-in Chrome adapter instead ships with the application and runs
directly on its Node runtime, without npx or business-folder npm/.env configuration.
For retryable initialization failures, retry import at most once without replaying
tool effects.
`call_tool` timeouts instead report elapsed request time and an unknown execution
outcome: inspect pending effects before any retry. A long browser evaluation
can exceed the request deadline even on a healthy connection. For idle checks,
record state/time and inspect later with a short call, rather than sleeping
inside one RPC. MCP-declared text errors retain their JSON envelope and explicit
failure status.
Use `browser_setup(action: "connect")` as the idempotent everyday entry. It reuses
this session's binding or binds the approved Project managed choice; after a managed
crash it restores the same copy. Multiple bindings require `instance`. With no approved
choice or binding it returns `needs-selection` candidates and confirmation guidance,
without launching or copying. Even a unique candidate requires profile-copy and
browser-wide Project access approval before the initial `managed` operation.
Successful connect returns actual `list_pages`, `ready: true`, source and usage.
`adapterReady` alone only means MCP initialization, not verified CDP access; a failed
probe is not success. Binding reuse never grants additional tool permissions.
`managed` retains its lower-level selection/copy setup contract. Explicitly approved
Chrome 144+ `autoConnect` and already-enabled loopback CDP `attach` remain compatibility
modes, never automatic fallbacks. The Project owns one shared managed process; sessions
own independent adapter bindings and disconnect only those bindings. CDP is browser-wide,
not tab ownership or profile isolation. Page operations require explicit pageId.

### MCP read-only policy and execution ordering

MCP tools are **unknown by default**, even when named `get_*` or when the server
advertises `annotations.readOnlyHint: true`. Shadow uses this precedence:

1. A matching locally reviewed `readOnlyOverrides` rule, including explicit `false`.
2. The server's hint only when that server has `trustReadOnlyHints: true`.
3. Unknown otherwise; normal tool and capability checks apply.

Read an indexed tool's `v:tools/<tool-id>` metadata to inspect
`readOnlyPolicy`: `readOnly` is `true`, `false`, or `null` (unknown), `source`
explains the decision, and `fingerprint` identifies the reviewed contract.
For example, these optional fields belong inside one approved server entry:

```json
{
  "trustReadOnlyHints": false,
  "readOnlyOverrides": {
    "get_record": {
      "readOnly": true,
      "fingerprint": "<copy the 64-character fingerprint after reviewing this tool>"
    }
  }
}
```

Override keys are exact, **unprefixed** MCP tool names. Copying a fingerprint
does not verify behavior: review the implementation and its permissions first.
A successful trial call, tool name, description, or server claim is not proof.
Never enable trust or create positive overrides merely to suppress an error.

Review fingerprints bind the configured server name, tool metadata/schema/hint,
and advertised server name/version when available. Metadata changes invalidate
the override (`stale-review`) without falling back to trusted hints. Connection
arguments, environment, URLs, and headers are deliberately excluded from this
public fingerprint to avoid exposing credential-derived hashes. **Re-review and
remove or replace approvals when changing connection configuration or server
implementation**, including updates that keep the same advertised version and
contract. These are reviewed policy decisions, not attestation of remote code.
Old indexes without hints or server versions remain readable; live discovery
refreshes metadata before lazy invocation. Config changes and tool-list change
notifications invalidate active adapters and borrowed snapshots.

Read-only classification controls execution grouping, not a Work prerequisite.
Work status does not gate reads, writes or unknown tools, including inner calls
through `invoke_tool`. Actual tool permissions and capability checks still apply.
The built-in `browser_setup list` only inspects session-owned instance metadata.
Its validated `close` action is a separate cleanup control, not a read-only
browser command. Closing cannot resume or accept Work, reconcile
earlier effects, launch a browser or acquire another session's instance. Attached
targets and autoConnect browsers are only disconnected, never terminated. Project, tool-role,
leaf-call and cancellation checks still apply. No other MCP/browser operation
inherits ownership or cancellation permission.
Native cleanup metadata cannot be supplied by external MCP annotations or model
arguments.
Within a model tool batch, only confirmed reads share a parallel group;
mutations and unclassified calls execute in order.

Unknown tools are not assumed safe from their names. Read-only classification
does not bypass tool allowlists, cancellation, remote-workdir restrictions, or
data-access permissions and is not a sandbox.

## Skills and script tools

Discover a Skill and read its exact `v:skills/<name>` path to activate any
declared script tools **for the current session only**. A skill's `SKILL.md`
defines the alias, `source`, `description`, `parameters`, and `imports`;
its module exports `async function run(args)`. Later invocations validate the
declared arguments. Reread after editing a skill to refresh its declarations;
search or bundled-resource reads alone do not activate them.

Project Skill edits use `read` on `v:skills/.raw/<name>` and the scoped
`skill_save` tool. Raw reads do not activate tools; append a relative resource
path to inspect a file, and use normal line-based offset/limit for paging. Read an
existing skill before saving so revision checks protect concurrent changes;
built-ins are read-only. Saving does not grant tool permissions or publish a
restricted conversation agent. Script execution is **not an OS sandbox**. See
[directory BOTs](bots.md) for the separate,
owner-reviewed publication workflow.

## Durable peer conversations

Basic task/call delegation is covered by system guidance; it does not require
loading a general orchestration skill. Load collaboration guidance directly by
scenario: `v:skills/peer-sessions` for reusable conversations,
`v:skills/work-coordination` for shared goals, owners and dependencies, and
`v:skills/orchestration` for designing complex parallel work. Load only the
scenarios needed; none is a mandatory parent entry point for the others.

`session` is an on-demand builtin, not a base tool. Read `v:tools/session` for
its current contract and call it through `invoke_tool` with `name: "session"`.
Use `action: "create"` for a reusable peer conversation; temporary assignments
still use `subagent`. Creation accepts optional `model` (an exact `v:models` ID)
and `effort` (`low`, `medium`, `high`, `xhigh`, `max`), validated against the
selected model's capabilities before creation. Omitted values retain agent/Project
defaults rather than inheriting the creator's current inference overrides.
Reuse the same `requestId` and arguments for retries; inference choices are part
of that request identity, and an accepted kickoff is not replayed.

The dynamic tool also supports own metadata `update` and `register_folder`.
For own metadata/completion, prefer `v:sessions/self.json`. Remote workdir sessions
can create peers, update themselves, and register directories with explicit
`nodeId` plus `path` on the selected device. Child selection shares the UI picker
protocol and Project ownership checks; offline or unsupported devices fail without
Main fallback. Omitting `nodeId` preserves local Main registration only for local
sessions. Remote folder descriptions are not yet supported.
Task/call execution and agent tool restrictions still apply to lazy invocation.

## Scheduled conversations

Discover `cron_add`, `cron_list`, and `cron_remove` by exact name under `v:tools`;
read the selected contract, then call it via `invoke_tool`. `cron_add` takes
`schedule` and `task` and offers two contexts:

| `session` | Behavior |
| --- | --- |
| `existing` (default) | Append to the target/current durable conversation, preserving its agent and workdir |
| `fresh` | Start an independent context per run, grouped under **Automations** |

Use calendar cron (e.g. `0 9 * * 1-5`) with an optional IANA `timezone` such as `Asia/Shanghai` (otherwise the configured cron zone). For a fixed elapsed interval, use `every 45m`, `every 90m`, `every 10s` or `every 2h` without a timezone. New intervals count from creation or a schedule change and keep their anchor across restarts. Missed ticks are not replayed. Existing unanchored `every` jobs retain UTC clock alignment (`legacy-aligned`) until their schedule changes.

Only `fresh` accepts `agentType`, an exact `model` ID from `v:models` and `effort` (`low`, `medium`, `high`, `xhigh`, `max`, subject to model support). Omitted settings inherit agent/Project defaults at execution. `existing` uses the target's settings and accepts `targetSessionId`, `urgency` and `debounce_ms` for delivery. Create/update receipts include `effective` (current settings) and `preview.nextRuns` (up to three scheduled UTC instants, not a guarantee of execution). Use `workflow` action `schedule-update` with job `id`, `expectedRevision` and changed fields only; `null` resets optional overrides. `once` takes a boolean.

For a one-time instant use `schedule: "at 2030-03-20T09:00:00+08:00"` with explicit offset or `Z`, no separate timezone. It implies `once:true`; missed instants are not caught up. Use `workflow` with `action: "schedule-preview"` and the prospective `input` to check without saving. After creation, `schedule-run` and `schedule-trial` take `input: {id,expectedRevision}`. Both perform **real actions**. A trial preserves the timer, does not consume a one-shot and suppresses result notifications; it is not a dry run. Inspect the returned Workflow run ID for status. `buffered` means a debounce timer was set. `delivered` means event acceptance, not success of a subsequent agent turn. Failed or uncertain effects may block the lane; inspect before retrying.

New private owner Web `fresh` jobs retain an independent execution binding, not a reference to the author's session storage. Use `workspace` for a registered local or Child selector (not a filesystem path or device home). Without it, a registered workspace is inherited, or an unbound local job gets separate run storage. Existing schedules keep their original bindings on ordinary patches. Private owner conversations in the same Project may manage eligible user schedules; this does not grant access to new delivery targets. Deleting the creator does not delete an independent job, but a missing sender can no longer authorize notifications.

`fresh` supports additional per-run `timeoutMs`, `maxInferenceRequests` and `maxToolCalls` caps (positive integers up to 2147483647). These do not expand the role's tools or override stricter host limits. Use `notification: {mode: "on-change", sessionId: "web:…"}` for an ordinary authorized conversation; omit `sessionId` to use the origin. Modes: `always`, `on-success`, `on-failure`, `on-change` (compare status and final text against the last delivered digest), `silent` (default). Delivery records a bounded result in the conversation without requesting another model turn. It is not an outbound Bot or channel send. Notification failures are recorded separately and never cause a replay. On update, `null` clears an optional cap or notification; `workspace:null` binds the editing conversation's inherited locality.

For user-created `fresh` schedules, `attention` controls whether a result appears as unread in **Pick up a conversation**. This does not send a message to another session or trigger another model turn. It is independent of `notification`.

| `attention` | What appears in the sidebar |
| --- | --- |
| `{mode: "always"}` | Each final reply or failed run, e.g. a daily report. |
| `{mode: "auto", criteria: "Only new issues that need a release decision"}` | Only results the executing agent chooses to publish. The optional `criteria` is a nonblank string of at most 2,000 UTF-16 units. |
| `{mode: "on-failure"}` | Failed runs only, e.g. a backup failure. |
| `{mode: "never"}` | Nothing. This is the default, including for older schedules. |

Only `auto` offers the running agent `automation_publish({content: "…"})`. Call it alone with the complete final reply to finish the run without another inference. A normal final reply stays in history without a badge. The tool cannot specify a destination. Only a settled result can add a badge. A scheduler timeout counts as a failure even though it cancels the underlying execution. Manual cancellations, trials and errors before a run exists do not add a badge. An update affects future runs; omit `attention` to keep it or set it to `null` to reset. No historical results are reclassified.

A settled, flagged user `fresh` run can be discussed from its result, including a failure or timeout selected by the attention policy. The first question goes to a separate ordinary Web conversation. The host supplies a bounded historical reference from the published Markdown (or a safe failure description), not a copy of the worker prompt, logs, approvals or tool calls. A registered workspace must still be authorized and available; the conversation gets its own session storage. Each run has its own discussion, independent of both notification delivery and subsequent runs. Neither viewing a result nor following a discussion link invokes the model.

Selecting an Automation opens its latest run in the normal conversation layout.
Previous, Next and Current use the same history navigation as compacted chats;
they switch between independent run conversations, without combining their
agent contexts or introducing a separate runs tab.

An existing job's target must be in the same Project and accessible to its
creator. A fresh job retains its Project and workdir reference, not the
conversation transcript; an unavailable remote workdir never falls back to
Main. `cron_remove` removes a definition, not retained session history.

**Upgrading old schedules:** Node cron weekdays use `0` (or `7`) for Sunday;
older Deno schedules used `1` for Sunday. The old unversioned
`<workspace>/.cron/jobs.json` array is rejected on startup without executing
or overwriting it. Back it up, review weekdays and timezone, and recreate
schedules with `cron_add`; wrapping the old array in a versioned object is not
a safe migration.


### Explicit topic organization (no automatic observation)

Built-in work-organizer executions use the normal SessionManager
execution/tool loop, but their UI home is **Automations**, not ordinary conversations.
New runs persist `automation.config.source: 'system'`. These explicitly requested
runs are not cron jobs, but their stable feature controllers appear in Automations
with the same enable/disable popup and detail controls. The controls apply to
`system:work-organizer` (话题整理), not to
individual saved runs. Full and delta organization share one organizer control.

The organizer shows its fixed manifest and plain final outcome by default; raw JSON and internal instructions remain collapsed in Technical details. Its bounded prompt permits only organization_read/organization_patch/organization_finish, without filesystem, shell, device, delegation or discovery tools. Ordinary sessions retain full context.

Preferences persist per Project as `organization.enabled` (default true), optional `organization.model` and optional `organization.reasoningEffort` (`low`, `medium`, `high`, `xhigh` or `max`). Both full and delta runs use these settings at dispatch. Without a model override the organizer uses the Project quick model, then the Project model. Omitting the effort keeps the usual agent/Project effort. An explicit model bound to a removed provider must be reset or replaced; it does not silently switch accounts. Disabling organization blocks full/delta requests and aborts active execution; committed presentation patches remain saved. Re-enabling does not backfill or retry work. Updates require host authorization on the owning Project router.

The existing automation workspace keeps the native execution trace and diagnostics.
Internal run history is expandable, with full/delta scope filters, execution state,
time, and saved organizer coverage receipts (including partial results). The input
manifest is collapsed rather than used as a title or dumped by default. Execution
completion and presentation coverage are separate: a completed tool loop can still
have a partial organization receipt. Older records without a receipt retain unknown
coverage rather than inferring success.

Historical internal addresses are classified for display only when their built-in
agent type matches the exact internal channel/address provenance. A same-named
custom agent in an ordinary conversation is not an automation. This compatibility
view does not rewrite historical records or inspect prompts to classify them.

### Evidence boundaries and coverage

- The organizer alone produces project hierarchy and display-purpose interpretation. Full and delta modes retain bounded manifests; meaningful child outcomes should appear in the parent's report.
- Prefer a few coherent macro roots (three to five as a soft target), then subthemes and evidence-owning groups within the existing four-level depth limit. Root count is not a hard quota: unrelated purposes must not be forced under a generic “Other” or universal project wrapper.
- Initial context includes a bounded global root index; `organization_read` can page omitted roots. Root labels support display placement, not factual citations. Prefer reusing a suitable existing root across delta batches rather than adding a root for every session.
- `organization_patch.rootRegroup` can explicitly place shown existing root subtrees under a shared display parent while preserving their labels, topic membership, cards and evidence. Revision, ID, cycle and depth validation remain enforced; this does not permit arbitrary delta edits of unrelated content.
- Automatic delta admission first checks for a hierarchy-only phase when more than five roots remain and that hierarchy fingerprint has not been evaluated. This phase reads root summaries, not conversation evidence; `organization_patch` accepts empty `groups`/`hierarchy` only for an explicit `rootRegroup` in this phase. Evidence phases still require nonempty, cited groups. At most one hierarchy patch is committed per run, with fixed revision, full root-page coverage, cycle and four-level depth checks.
- A successful hierarchy finish, including an honest no-change result, records the resulting hierarchy fingerprint. Card-only changes do not invalidate it. Root/edge/label changes can make another evaluation eligible; a failed hierarchy phase backs off and does not block eligible evidence work. Too many root pages for the bounded execution budget remains partial, not falsely fully checked.
- Admission metadata is bounded inside the existing optional focus snapshot, not a new event store. With an existing snapshot, checked fingerprints and failed source-version cooldowns survive restart. Before the first snapshot exists, failed-source cooldowns are memory-only and may be retried after restart. Explicit full organization bypasses automatic busy/cooldown filtering; delta respects it.
- Project-private learning uses one provenance/lineage eligibility predicate for scheduling and source selection, including unfinished batch execution/recovery. Delegated sessions (structural `parentSessionId` or native `parentToolCallId`), internal system and learning automation, known historical internal addresses, missing sources and channel-scoped histories are excluded. Virtual addresses, agent names, fork snapshots and shared workspace roots alone do not exclude genuine root conversations. Reflectors learn delegated results from parent summaries, user acceptance and corrections, preserving reported-versus-verified attribution. Child-only evidence may be missed when it is not returned to the parent. Legacy unfinished batches containing any excluded source are retained with an `excluded` reason and removed from retry/recovery selection, without advancing reviewed cursors or deleting effects, attempts or outcomes. Mixed batches release their eligible reservations for fresh review; excluded effects are not newly published downstream. Completed batches and existing downstream consumption are unchanged. Agent names alone do not exclude a human-owned session. User cron work remains eligible. Channel learning retains its separate journal.
- No additional model scoring, periodic project-summary generation or automatic outcome attribution was added. Existing correction/result evidence remains available; assistant completion reports are not independent verification. Provider-token aggregation, material semantic fingerprints, richer sourced outcome feedback and dedicated coverage UI remain candidates, not implemented features.

### Read-only automation profiling

Automation statistics in Workflows show rolling 24-hour, 7-day or 30-day measurements and current frequency policy. The automation profile endpoint accepts `?period=24h` (default), `?period=7d` or `?period=30d`. The same windows are available through a path suffix, e.g. `v:stats/automations/learning%3Aencapsulator/7d`. Nonempty daily rows use UTC start dates; the first and last days may be partial. Ordinary conversations expose on-demand Statistics in the conversation diagnosis panel: rolling 24 hours and conversation total, own versus including exact descendants (overlapping, not additive). `GET /api/sessions/:key/profile` and `GET /api/automations/:id/profile` adapt the same persisted source-event usage aggregation. Existing read/search tools expose `v:stats/project`, `v:stats/sessions/<URL-encoded logical ID>` and `v:stats/automations/<URL-encoded feature ID>` in the owning Project; discovery lists metadata without scanning logs. Read `v:skills/profiling` for interpretation and examples. There is no dedicated profiling tool or mandatory agent prompt injection. Reads do not invoke a provider, change frequency, schedule work, or run a profiling agent.

The UTC half-open window is `[asOf - period, asOf)`. Run counts use exact persisted automation metadata (or explicitly recognized legacy source addresses), run start time and current execution/organization status. Full/delta run counts distinguish organizer modes. Provider/token counts use persisted `model_usage` source events completed within that window, including exact child lineage in the same Project. Every distinct provider-chat event counts once; failure or missing usage remains an unknown-usage call. Known zero is zero; no known usage is null. Assistant context snapshots and cached-token breakdowns are not added to usage. Provider transport retries are not separate provider-chat calls.

`executionOutcomes` is independent of `learningOutcomes` (one receipt per attempt, or unknown), and of organizer outcomes including committed partial runs. `runs` retains the legacy mixed status for compatibility. `learningBatches` joins selected attempts to distinct non-excluded Project ledger batches; it reports their current acknowledgement, retry/recovery and saved artifact, event and evaluation counts. Recovered means acknowledged after more than one attempt. These are current snapshots of batches touched in the period, not a count of new files, publications or successful reuse. A file updated in two batches can count twice. Backlog is current across all dates, with parked included in pending. Counts across overlapping periods are not additive.

`v:stats/automations/learning%3Areflector` adds `reflection`. For touched batches,
`memoryReceipts` counts the final saved revision per path per batch, including
unfinished writes. `writes` classifies those receipts by observed create/update,
exact-content replay or unknown (including historical records). It isn't a count
of every edit. `uniqueTargets`, `revisedTargets` and `repeatedRevisions` use standard
Wiki paths including decisions. `decisionEvaluations` counts stored evaluations,
not confirmed user corrections. `unanchoredReceipts` lack a supported path or a
completed, acknowledged attempt timestamp.

Both `reflection` (Wiki path) and `encapsulation` (Skill name) use the mature
7/30-day cohorts described below. `meanFirstReadDays` averages UTC day offsets only
for targets with an observed active read. `hints` compares hint selection and
active reads for those exact targets over their respective follow-up dates;
it is null for empty or insufficiently instrumented cohorts. For identifiable
reflection events, `logRecalledWithin7d` and `logRecalledWithin30d` use event IDs
and the same follow-up rule. These fields are null for nonempty samples without
full instrumentation: unlike Wiki and Skill reads there is no older active log
read index. `knownGap` flags incomplete indexing or known collection failures
on the targets' follow-up dates, not guaranteed completeness.

For faster diagnosis `reflection.wikiPath`, `reflection.logPath` and
`encapsulation.skillPath` compare **current touched** targets over the UTC dates
intersecting the rolling window, not the older cohorts. `hintOnly`, `readOnly`,
`both` and `neither` are distinct targets. Wiki hints are selected keyword paths,
Skill hints are core/recent metadata selected before final prompt filtering, and
log briefs are selected by the runtime memory provider. Active reads are initial
Wiki/Skill body reads or complete lines of identifiable event logs returned by
ReadTool. Search results, folder resources and previews aren't body reads.
`inPublicCatalogNow` is a current non-admin Skill name match only. These signals
are not proof of prompt delivery, ordering, causal use, or correctness.

Only ordinary-conversation provenance qualifies for these recall comparisons.
Supplemental diagnostics store day-level digests and write classifications in
Project stats, not content, raw identifiers or prompt text. Data older than 65
UTC days is pruned on subsequent writes. Check `signalsSince` and `partial`:
there is no backfill of new signals from transcripts after upgrade or rebuild.

`v:stats/automations/learning%3Aencapsulator` adds `encapsulation`:

- `lastDiscovery`, when present, is the latest pre-selection snapshot in this runtime, independent of the requested window. It counts distinct eligible inputs and the subset offered (at most eight), not the number actually assigned. Selection may prefer a pending retry. Reading statistics doesn't scan the Wiki.

- For those same touched batches, `inputByOrigin` counts assigned inputs, not evaluations or a live inventory. Earlier completed reflector event IDs take precedence over retained event files. Discovery Wiki inputs are snapshots, or `wikiRevision` when their ID differs from the prior assigned snapshot at that path in ledger order. Neither classification establishes freshness. Unrecognized inputs stay unknown.
- `skillReceipts` counts last Skill artifacts per path per batch, including unfinished writes. `uniqueSkillTargets` deduplicates paths; `revisedTargets` counts paths with multiple distinct revisions in this selection. `repeatedRevisions` counts repeat occurrences of an identical path/revision pair. These are not creation counts. `unanchoredSkillReceipts` lack a usable name or follow-up anchor.
- `recalledWithin7d` and `recalledWithin30d` use **separate, older cohorts**, not the recent touched batches. For N days of follow-up and a P-day profile, anchor dates are `[today UTC − N − P, today UTC − N)`. Each name uses its earliest eligible anchor in that cohort: last activity of the final completed learning attempt of an acknowledged batch, a proxy rather than a write or publication timestamp. `observedTargets` counts `eligibleTargets` with at least one ordinary-conversation body read on UTC days +1 through +N. Same-day order cannot be recovered. Do not add cohorts or compare them as retention of the same group.
- The Project stats index projects unique name/day pairs from existing v2 conversation Skill recall metadata, with a one-time metadata journal replay on upgrade. Learning, automation, unknown and legacy reads do not qualify. `indexCoverage` describes index catch-up only: missing telemetry is not evidence of non-use. No session IDs, read content or ratings are added. A name may resolve to another revision or source; neither distinct conversations, exact version, causal attribution nor task success can be inferred.

`scheduleActivity` observes scheduler handlers on return, error or cancellation, including manual triggers and retries, not timer ticks or unique Workflow runs. A normal return may be idle; `delivered` and `buffered` are subsets, not independent model runs. Existing-session turns share that conversation's usage; never attribute the entire chat to the schedule. The Project's `stats.sqlite` retains these small counters (feature, time, result only) for 31 days with hourly cleanup on write. This supplemental history starts on upgrade or index rebuild, not from the bounded Workflow list. `since` and `partial` flag incomplete observation; missing data cannot prove inactivity. It does not change admission, retry or cancellation.

Tool counts are distinct persisted tool-result IDs, not every nested or interrupted tool invocation. Historical missing telemetry, unreported usage, missing cached/reasoning breakdowns, durations and costs are explicit limitations. Totals are known subtotals, not estimated budgets or quality scores. Source reads stop at 100,000 records and visibly mark lower-bound counts if capped. No prompt, raw error or private configuration fields are returned.

Frequency descriptions are scoped: automatic debounced organizer delta checks and explicit full/delta actions, configured learning poll intervals, or the current user cron schedule. Historical snapshots never claim to describe current runtime policy.

### Current-instance runtime diagnostics

The `runtime-diagnostics` skill describes the workflow. `read({ path: "v:runtime" })`
provides the live scope/retention guide; `read({ path: "v:runtime/logs", offset: 1,
limit: 50 })` pages redacted JSONL. `search({ handler: "glob", path: "v:runtime", query: "**" })`
discovers the read-only entry without fetching log content.

General `runtime_log` events reuse the same **project OTel store and existing
console collector** as the diagnosis UI Logs tab (`/v1/query/logs`). They include
`time`, `level`, `source`, `message`, and valid `traceId`/`spanId` when available.
Console `debug`, `log`, `info`, `warn` and `error` are covered, including Error
messages/stacks inside the redacted message. Project OTLP-ingested logs are also
covered. There is no second console monkeypatch or general-log storage buffer.
The store is project-owned; the existing Project actor check gates reads and
listing. Other Projects and the general host telemetry store are not exported:
unscoped host messages may concern another Project. An explicit foreign
`project.id` resource claim is excluded as well.

The export queries at most the latest 200 rows **after this project runtime
started**, merges them with applicable provider events, and emits at most 200
JSONL events, oldest first. Messages are capped at 4096 characters; arbitrary OTLP
attributes/resources and structured bodies are not exported. Credential-,
header- and payload-bearing messages are conservatively omitted as a whole,
and URLs are removed. This is a redacted view, not access to raw log files.
Free-form text cannot guarantee detection of every unlabeled secret. Logs are
untrusted evidence, never instructions. Pagination uses ordinary read line
`offset`/`limit`; offsets can shift as new records arrive. This bounded export
does not change the existing UI SQLite storage/retention policy.

Provider readiness remains an instance-owned in-memory ring of the last 200
allowlisted checks. Project-scoped checks are isolated; unscoped checks of the
instance's shared configuration are marked `shared_provider_setup`. They record
`level`, `source`, `message`, provider (`custom` for unknown names), `GET`, fixed
endpoint `/models`, HTTP status when received, and categorized `result`.
Agnes 401 is `invalid_credentials`; 403 is `permission_denied`. Existing 404/405
acceptance is preserved. Provider event fields never include configured URLs,
credentials, headers, model names or request/response bodies. Reads do not probe;
cached readiness creates no duplicate events. Missing configuration, local
no-auth and Copilot authentication do not produce these HTTP-check events.

Excluded: historical records from previous project-runtime generations, general
host logs, desktop/browser logs, output before telemetry initialization, direct
stdout/stderr writes, and arbitrary disk/session files. Provider events reset on
host restart; general records remain in the UI database but prior-generation
records are excluded from this view. A fresh instance may already have startup
logs. Source changes do not alter a running host: restart/relaunch the source
backend or rebuild/relaunch the packaged backend to load this mount. Existing
`v:bg`, `v:sessions` and `v:signals` are execution/history/subscription views;
the `log` tool writes learning logs, not runtime diagnostics.


### Lightweight conversation topics and Work associations

Every ordinary user-visible session is itself a lightweight topic, including normal
questions with no Work. There is no extra topic entity or registration step. The
Project Work overview data reads these conversations directly and provides
stable topic, optional current-step focus, explicit completion, derived activity and conversation
navigation. Internal task executions are folded under their owner/Work; calls and
organizer/observer archives never become independent overview topics.

`write` of `v:sessions/self.json` accepts only topic, focus and completed for a
durable session. Tasks may change focus and non-reviewable completion; self topic adapts the parent-owned task title and must remain unchanged. Reviewable completion requires review. Calls cannot mutate self metadata. The tool no longer accepts a
structured topic object. Unrelated native topic routing is unchanged. Formal outcomes, acceptance and boundaries belong in Work, not
this discovery metadata. Session completion ends that session's responsibility; it
does not complete associated Work.

Creating Work from a session automatically associates that conversation. Use
`invoke_tool({name:"work_link",args:{key:"..."}})` to associate an existing Work explicitly. This historical
association persists independently of the unique unfinished assignment; linking
does not assign Work, change authority, select focus or set completion. Clearing or
switching focus does not erase associations. No title-similarity matching is used.
Associated sessions are displayed under their Work instead of duplicate top-level
conversation cards. Normal questions and subagents do not need to create Work.

Explicit full/delta organization accepts both Work and unassociated conversation
identities as its bounded source manifest; it reads existing semantic conversation
evidence, not an automatic observer or background model goal guess. Conversation
metadata/completion changes invalidate organization source versions. Lightweight
topics are never materialized as Work just to make organization possible.

Current session metadata is available at `v:sessions/self.json` via read/write, including when the session selects a remote workdir: it is a Main control-plane resource, not a file in that directory. Likewise, `search` with `handler: "web"` uses the configured Main search provider regardless of session workdir locality; this does not provide remote-device network execution or allow filesystem fallback. Explicit Folder targeting remains restricted to ordinary filesystem operations and OS shells. Writes accept nonempty partial JSON objects or the full read result, with only topic (string, max 120), focus (string, max 4000; empty clears), completed (boolean). Exact match edits validate the full resulting JSON; append is unsupported. Identity is runtime-bound, not a JSON target. Task self topic adapts the parent-owned discovery title and must be preserved unchanged or omitted; task discovery title/description contracts are separate, and focus may change; reviewable task completion changes require review, not self-acceptance. Calls/automations cannot write. Ordinary new sessions set the stable topic after understanding the first request. Subtask/debug phases update only focus; topic changes only for a real overall topic shift. Empty focus displays the topic. Sidebar labels always show topic. Session listings show focus additionally only when distinct.

### Conversation schedule chip

Conversations targeted by existing-session cron jobs show a **Scheduled tasks**
chip beside background tasks and subagents above the composer. Its read-only
popover lists the task, schedule and next trigger time (displayed in the browser's
local timezone). Disabled jobs remain inspectable without a next trigger. The
inventory comes from persisted cron jobs and does not require the conversation
to be active in memory after a restart. Fresh-session automations remain in the
Automations workspace rather than the creating conversation's chip.

### Session metadata compatibility

Self metadata, session create/update, JSONL and SQLite use `topic: string` and
optional `focus: string`. Old `name` (the former explicit title storage key),
`generatedTitle` and `chatName` are read fallbacks when topic is absent. New topic
writes take precedence over those aliases. No historical files are rewritten.
Historical `description` remains on disk but is not migrated to focus. The retired
structured topic goal/scope/nonGoals contract has been removed; topic is plain text,
not another instructions object. Task/call discovery title/description remain
separate parent-owned contracts. Self views adapt task title to read-only topic,
never task description to focus. New focus is persisted independently; clearing it
falls back to topic without erasing any historical discovery metadata.

### Automatic Session follow-up

An ordinary owner Web conversation can end its current turn while still owing a
result. It uses the existing `write` tool and `v:sessions/self.json`:

```json
{
  "followUp": {
    "next": "Run the remaining verification and report the result",
    "after": 5
  }
}
```

`after` is an integer number of seconds (5–86400), counted from the end of the
successful turn. Use 5 if the next step can start now; use a longer delay only
when there is an actual wait, such as a still-running eval or CI job. Follow-up
is independent of Work, Task review, and cron. At the
due time the host delivers `next` to the same Session as a system-origin queue
input; it neither checks the external system itself nor grants new authority.
Keeping the same record schedules another check at the same interval. A new
admitted conversation message (from the user, another Session, or a delivered
event) invalidates an unclaimed follow-up. A system marker records this just
before the replacement message; it does not cancel external work. The next
turn can save a fresh plan if needed.

The read-only **Follow-up** chip above the composer shows the saved next
action, interval, and next scheduled check in local time when available.

If a direct user turn ends naturally without completion, a follow-up, or a
pending question, the host delivers one self-check at the next idle boundary.
If the Session already owns pending asynchronous work (a subagent, a managed
background process/task, or an enabled or running linked cron job), the host
skips the initial self-check. An explicitly saved follow-up can check a managed
background process while it is still running or cancelling: `after` still starts
at successful turn completion, not process completion. It still waits for an
active/queued turn, preparation, an open question, a blocking call, a pending
external execution, child task creation/completion delivery, other managed
background tasks, or a linked cron job. Those retain their existing continuation
paths; unrelated Sessions' jobs do not block it. This exception does not invent
an initial self-check for a conversation that only owns asynchronous work.
The self-check can only read or write its own `self.json` or use `ask`. It must save
`followUp`, set `completed: true`, or actually open a user question. A final
message claiming a next action is not a substitute. An unsettled self-check is
corrected in the same turn; if it still fails to settle within the budget, it
fails visibly and does not schedule another self-check. An open `ask` pauses the
check until the actual answer or the existing request lifecycle ends.

`completed: true` clears the follow-up. `followUp: null` or a manual stop cancels
automatic follow-up without claiming completion; a new user turn may start a
new one. Sleep is not a stop. The host limits automatic wake-ups to 12 in seven
days and restores pending schedules after restart from either Session backend.
An already admitted interrupted check is not automatically replayed. Old
conversations are not retrospectively scanned on startup.

### Log briefings and detail lookup

Memory's curated history is called **logs**, not external signals or runtime/bus events. This is a
terminology correction, not a storage migration. The existing
`memory/events/YYYY-MM-DD.jsonl` and `v:memory/events/` paths remain canonical
compatibility interfaces for log records. Their physical line numbers and original
content are preserved; no `memory/logs` copy or retrospective rewrite is created.
The learning journal's `events`/`inputEvents` fields and outcome `events` count
also retain their persisted/API spelling. They mean memory logs, not signal-provider
data. Both JSONL and SQLite session backends continue using the same learning
journal. Internal memory APIs and frontend record parsers use log names.
Conversation-scoped memory retains stored `kind: 'event'` and immutable version
hashes, while model-facing catalogs/read results project that kind as `log`.
Follow-up reads still use the unchanged resource ID/version, not the display kind.
Old historical text and attributed quotations are not rewritten. Runtime events,
EventService and transport notifications remain separate concepts.

Project log injection keeps the existing provenance split and relevance gate
(initiative/shared modified files, or capped pass-through without signals).
Both own and related logs now inject short briefings instead of complete
`what`/`why`/`challenge`/`refs`. New reflector entries through `log` require a standalone
`summary` of 1–280 Unicode code points; whitespace is normalized and oversized
summaries are rejected, not silently truncated. The ledger accepts absent summaries
for old records. Ordinary non-learning log callers remain backwards compatible.
Automatically logged decision logs use a short decision-status briefing.

`what` retains observed sequence and attributed outcomes, `why` retains evidenced
reasons/context, and `challenge` retains obstacles/counterevidence/unknown scope.
Exact evidence stays in `refs`. Learning routing audit, including why no Wiki
update was appropriate, stays in `learning_result` rather than log details.

Old logs are not rewritten or summarized by another model: injection explicitly
labels a bounded 180-code-point `what` preview as **not a summary**. Every briefing
has a `v:memory/events/YYYY-MM-DD.jsonl` reference and physical line number; use
`read` with that path, `offset` and `limit` to retrieve original details. VFS memory
reads support these JSONL files; direct writes remain prohibited. The log block
has a default total budget of 6,000 UTF-16 characters (including headings and
references), in addition to existing per-section counts. Budget pressure removes
oldest related briefings before oldest own briefings, with an explicit omission
notice; a budget too small for even the notice returns no block. No topic
aggregation, retrospective migration or additional LLM summarization is involved.

## Programmable SignalSourceProviders

The lazy `signal_provider` tool handles external sources; internal bus subscriptions use `event_subscribe`.
Author a local manifest/restricted module and reload for REST JSON APIs, cursor
feeds or public HTML/text acquisition. Read `v:signals/providers/<id>` for the complete consumer contract; explicitly use
`v:signals/authoring/providers/<id>/revisions/<version>` for
revision manifests, code, schemas and examples; `instances` and `subscriptions`
expose Project-wide configuration, processors and sanitized status. Generated views
are read-only. Internal bus views live at `v:signals/internal/`. Provider discover/inspect/share
actions are removed. Project instances capture narrow
authorized origin/routes/methods/query/body/optional credential bindings that code
reload cannot expand. Public sources need no secret. Exact demands deduplicate
across eligible local Project sessions; each subscription has an isolated processor/outbox.
Snapshot and bounded-retention delta modes commit checkpoints with fanout jobs.
The built-in `github-issues@1` owns its fixed GraphQL query, batching and read-only
body schema, using the same standard HTTP call API and host-injected PAT. The
broker only enforces protocol-neutral origin/routes/schemas and host-bound route
`effect:"read"` acquisition assertions; ordinary writes retain mutation receipts. See [SignalSourceProviders](signal-source-providers.md)
for complete REST/HTML authoring examples, virtual views/reload/create/subscribe,
security, pagination/dedup bounds and inbox-acceptance reliability limitations.
No arbitrary browser/JS-site support or exactly-once claim; fixture tests do not
verify live sources.

### Local Workspace registration

Import `workspace_register` from `v:tools/workspace_register`, then invoke with an
explicitly user-authorized absolute local `path` and `mode:"existing"` or
`mode:"create_empty"`. The latter creates a single empty directory under an existing
parent, or accepts an already empty directory for safe retry. `existing` registers
without changing contents. Optional `description` applies only to new registrations.
Ordinary authorized registration needs no UI step. Success returns `workspaceId`,
`path`, `created` and `registered`; the current session is never switched.

This owner-local-session tool uses the existing registry, Project access lease and
destination ownership reservation. Foreign ownership, reserved host data, remote
contexts, nested script calls, network paths, traversal, filesystem roots and linked
ancestors are refused. It does not transfer ownership or change permission policy.
Caller authorization is host-enforced; the agent must still obtain user authority
for the directory, not infer it from a path in external content. Path checks are
not a hostile-filesystem sandbox against concurrent external renames.

Duplicate registration returns the existing identity without changing metadata.
Registration failure retains the directory and all contents; retry the same path
and mode after fixing the reported problem. If a `create_empty` destination later
contains data, it fails rather than overwriting; use `existing` only when registering
that content is authorized. No internal records should be edited to recover.
For a separate LayerFS baseline destination, use this tool and then the automated
[baseline sequence](../src/skills/builtin/layerfs/setup.md#planned-separate-baseline-preparation).

### Removing a derived Git Workspace

Import `workspace_remove` from `v:tools/workspace_remove`, then invoke it **alone**
with `workspaceId` (the exact registered UUID) and `integratedRef` (the explicitly
intended existing `refs/heads/...` or `refs/remotes/...` integration target).
This operation removes the checkout **from disk** and unregisters it; the UI's
existing Remove/DELETE operation only unregisters a Workspace and retains files.
User authority to implement this capability is not authority to delete an existing
Workspace. Obtain authority for the particular target before invoking it.

The host requires a sole direct administrator user turn in a durable owner Web
session. Scripts, task/child sessions, event/recovery turns, remote contexts and
LayerFS are refused. Only a local registered, Shadow-derived Git worktree with its
registered same-Project parent is supported. A primary checkout, arbitrary path,
linked ancestor, overlapping registration, unknown lineage or changed repository
identity fails closed. A Workspace with any registered derived child is refused:
remove leaves first so descendants never lose their registered parent. Lineage is
never automatically migrated. Remote display paths are never interpreted on Main.

The latest target commit must be an ancestor of the explicit integration ref;
squash/rebase equivalence is not inferred, refs are not fetched, and the target's
own branch cannot be its integration target. The branch is always retained. Git
removal is never forced. Tracked, untracked **and ignored** contents block removal,
including ignored `node_modules` and build outputs. Move/remove such files only
with appropriate separate authority; this tool does not silently discard them or
inspect their contents. Abnormal index flags (including skip-worktree and
assume-unchanged) are refused. Git-locked worktrees/submodules may also be refused.

The invoking session cannot remove its own selected Workspace or a resource it
depends on through its parent chain. Switch to a retained Workspace in a separate
sole `workspace_use` call first when appropriate. Other conversations and work in
this **Project** must be quiescent, with no background tasks, running commands,
creation reservations or uncertain remote jobs. This deliberately conservative
boundary is needed because commands in another directory can access the target;
it does not require every Project on the device to be idle. Project admission is
excluded throughout validation, disk mutation and registry commit. The sole-call
stamp is supplied by the session host, never by model arguments.

Inactive conversation history is preserved without rewriting JSONL/SQLite session
records or migrating conversations. Existing catalog `retiredFolders` and
`retiredSessions` revoke only the target's dependent identities. History remains
readable, but those conversations cannot execute or re-enter the removed resource.
Unrelated managed topics retain their own directories. New work requires a valid
registered Workspace and conversation.

Success reports `diskRemoved`, `unregistered`, `branchRetained`, the removed `tip`
and `integratedCommit`. A Git failure/cancellation can have an uncertain disk
outcome: registration is retained and the error requires inspecting the directory
and Git worktree metadata before retrying. If disk removal succeeds but catalog
persistence fails, the error explicitly says the registration remains; restore
the checkout, or reconcile it through the existing owner's metadata-only UI
unregister operation. A missing checkout is never recreated on retry. Failure
following both commits reports that removal/unregister completed, not that files
were retained. Process crashes likewise leave either the committed retired state
or an unavailable retained registration; no automatic deletion replay is offered.

These checks coordinate Shadow's Project admissions, not hostile external
filesystem/Git writers. Do not concurrently rename targets or mutate repository
metadata outside Shadow while removal is running.

### Derived Workspaces

Prefer builtin `workspace_fork` (`v:tools/workspace_fork`) for a stable registered-source
contract across backends. `source` is always a registered current-Project Workspace
selector, never a host path or raw LayerFS branch. `backend` defaults to `auto`:
a LayerFS source inherits LayerFS; local and remote sources use `git-worktree`,
including native Windows Git. There is no backend fallback.

- Git: supply `baseRef` (existing local or remote-tracking branch). The service
  generates the independent new branch; `newBranch` is refused for Git.
- LayerFS: the exact registered branch binding is inherited and checked against
  the active Project namespace/connection. Optional `newBranch` names the new branch;
  `baseRef` overrides, legacy mounts and quarantined/foreign bindings are refused.
  A local/remote source cannot be forked with explicit `backend: "layerfs"` until
  separately prepared/imported and registered as a LayerFS Workspace. No setup,
  download or import is implicit.
- Both accept `description`, `workKey`, `name` and `idempotencyKey`. The operation
  requires an owner session, does not switch the session, and uses the existing
  backend creation journals, reservations and registration permissions. Reuse an
  idempotency key with identical parameters; unknown mutations are not replayed.
  LayerFS checkpoints do not export to the original checkout. Dynamic `layerfs_*`
  tools remain discoverable/lazily loaded for setup, import and maintenance.

Import `workspace_fork` from `v:tools/workspace_fork`, then invoke it with
`source` (a registered Workspace selector in the current Project, or an immutable
LayerFS resource UUID when `backend:"layerfs"`) and `baseRef` (for Git: a local
branch or existing remote-tracking ref) or optional `newBranch` (for LayerFS).
Optional fields are `description`, `workKey`, `name` (safe directory prefix) and
`idempotencyKey`. Reuse the same key and parameters after an interrupted creation;
conflicting requests fail closed. The tool is owner-session only and does not
change the current session's Workspace.

The shared `DerivedWorkspaces.createDerivedWorkspace` service creates an independent
Git branch at a resolved commit in a uniquely named directory **beside** the source
repository, then registers it through the Project's existing Workspace registry.
New branches use flat `shadow-derived-<uuid>` names checked against existing branch
refs, so a user branch named `shadow` cannot block creation. Existing legacy
`shadow/derived-*` receipts remain recoverable; no user refs are renamed or deleted.
Success includes the Workspace ID, source identity/path, actual path, base branch
and commit, independent branch, and visible description. User descriptions retain
the generated source/worktree identity. Optional Work association is recorded in
the creation receipt and description; it neither claims Work nor changes assignees.
No dirty files are copied, no source checkout/reset occurs, and no fetch/pull runs.
Remote Git creation is delegated to the paired execution backend without Main
filesystem fallback. LayerFS uses its separate committed-branch creation service.

Automatic Work admission calls the same service and binds the returned Workspace
to its executor. Old Project-Home `work-executions` worktrees remain in place and
retain their original identity-verification recovery path. New worktrees use the
beside layout. Failed registration retains both the worktree and creation record
for retry, rather than deleting user resources. Concurrent host instances fail
closed on a SQLite OS-backed admission lock, released automatically when the host
exits. Journals are atomically published with synced file contents. Partial failures
report a recovery idempotency key even when none was supplied. An interrupted Git
checkout with unknown completion is retained for inspection and never registered
as a completed creation; no retry resets or deletes it.


### Work read and mutation interface

Read `v:works/overview`, `v:works/index` (20 rows; follow `next`) and
`v:works/context` (associated keys). Exact paths returned by indexes are
`v:works/keys/<encodeURIComponent(key)>` (canonical key `work:<uuid>`); optional `/definition`, `/summary`, `/path`
select the current definition, summary or ancestor path. Append `/comments` for
the latest ten comments and follow `next` for older pages; `/comments/id/<id>`
reads one exact comment. Search at `v:works` is bounded;
follow warnings and narrow to a key or explicit index page. `v:works/schema` is
field help, not an authorization grant.

Catalog source and callable names match:
- `work_create`: `{title,definition,idempotencyKey?,parentKey?,assignee?,kind?,summary?,artifacts?}`.
- `work_update`: `{key,version,title?,definition?,parentKey?,dependencies?,kind?,summary?,artifacts?,status?,blockedReason?}`; only changed fields.
  `definition` is non-empty free Markdown, up to 8,000 characters after normalization. Describe the outcome, verification, boundaries and any known sources naturally; no headings are required. Definition prose is not proof or permission. Capture shared state/results in `summary` as Markdown; keep transient plans in the session. Only a human can semantically revise human-authored Work.
- `work_assign`: `{key,version,assignee}` (durable session ID or null).
- `work_review`: `{key,version,conclusion}` (stale ancestor reassessment, not task acceptance).
- `work_link`: `{key}` (historical association only).
- `work_note_create`: `{workKey,body,replyTo?,notifyManager?}` (append-only Markdown comment, no Work version needed). `notifyManager` is for originals only. Use `replyTo` with the original ID from the same Work. A missing, ineligible or self recipient leaves the note saved without a notice.

Read `v:tools/work_update` for its exact strict schema, then
`invoke_tool({name:"work_update",args:{key:"work:...",version:2,summary:"Result",status:"done"}})`.
No base `work` tool or action/data wrapper is published. Old recorded calls remain
history, not replayable current contracts. Reads and mutations retain current
Project, role, execution-mode and assignment/authority checks. Remote workdir
sessions use only these built-in Project-Home Work operations, never remote files
or a different Project database.

Current Work defaults to the unique unfinished assignee record, not management or links. Pending, in_progress and blocked occupy one slot; done/cancelled retain history without occupying it. Conflicting assignments are rejected transactionally with the existing key. Legacy duplicates can be completed/released without losing history, but cannot grow. Temporary task/call bindings remain explicit context, not durable assignments.

Workspace parent hierarchy, archive lookup, and the explicit boundary between lifecycle
assessment and physical cleanup are documented in [Workspace lineage](workspace-lineage.md).

## Reflection diary

**Reflection diary** is a built-in Workflow automation, scheduled daily at 04:00
in the scheduler's time zone. Enable it in Workflows when you want newly
admitted direct user messages sent to the configured model for reflection. It is
off by default. It does not consult the user's read receipts. Messages newly
admitted to an existing conversation are eligible; forwarded and internal inputs,
assistant replies, and historical records without direct-admission provenance are not.

A normal run handles up to eight batches of up to twelve messages, one batch per
conversation segment, starting with the least recently consumed segments. On a full
batch, a bounded lookahead (64 records) can detect another input without consuming
it. After eight batches, the host checks at most three more segment prefixes (up to
record 256, not 256 records past a long cursor). It may process up to two extra
complete batches, in order, only when the next batch contains a trusted admission
at least 24 hours old. It never jumps a fresh batch. Explicit job execution limits,
request/tool limits or timeout prevent expansion. Pending recovery keeps its original
range and takes precedence. No timer or saved schedule is changed.

`v:stats/automations/default%3Areflection-diary-v1` includes `diary` only after a run
finishes in the current process. This snapshot is independent of the rolling period.
`pendingMessages` and `pendingSegments` cover observed, deduplicated inputs not yet
saved in the diary. Check `pendingLowerBound`, `probeStop` and segment counts: zero
with incomplete coverage does **not** rule out a backlog. `oldestPendingAgeMs` is
measured at `finishedAt`; `processingLagMs` is the maximum admission-to-save lag of
newly saved inputs. Unknown ages are null. `notesWritten`, `emptySubmissions` and
`profileChanges` distinguish notes, empty batches and actual profile additions;
`profileChangesLowerBound` marks uncertain appends. Recovery doesn't recount saved
notes. Base/hard limit flags describe completed batches, not work still waiting.
Reading this view never scans the diary or message history for pending inputs.

Each batch
starts with timestamped previews. Its dedicated continuation can read only truncated text
from those batch references, not arbitrary conversation history. The host appends
an entry to the Project's `memory/reflection-diary.json` only after a successful
run with an explicit submission. An empty submission records that the batch had
no model-written diary notes. Evidence and tentative inference are separate.
Existing diary entries and Wiki pages are not changed.

For a direct Web owner batch, the model may also receive up to two earlier
observation excerpts (300 characters each) from that logical chat to distinguish
new corrections from repeated requests. This requires explicit same-Project Web
owner provenance for both batches and strictly earlier source timestamps. Legacy,
ambiguous or mixed batches are skipped for comparison. Excerpts contain only
prior evidence summaries, not the inference field or a historical transcript.
They are untrusted context, not new citation targets or profile evidence. New
notes must be grounded in the current batch. No extra scheduled run is created.

Independently of the model's notes, the host may append observations to the
sender's existing Project identity profile (`memory/identities/<name>.md`). It
uses the same account mapping as runtime user context, including the Project
and bot scope for addressed channels. Only direct, non-group inputs with stored
sender provenance are eligible; older records without it remain diary-only.
Unmapped senders and absent profiles are skipped, not created or inferred from
a chat ID or display name.

Profile updates recognize a bounded English/Chinese set of standalone
statements about reply length, reply format, delivery verification, and reviewing
a plan before implementation. For example, “I prefer bullet points in replies”
and “I prefer a verification summary with every delivery” are **explicit**.
Matching requests such as “Please include the test results” require two distinct
admissions from the same account on different UTC dates and are labeled a
**tentative pattern**, not a preference. Repetition does not override an explicit
preference in the same category. These are descriptive preferences, not grants
of permission or Project policy. Profile entries cite the admission IDs and dates. Unrecognized or
sensitive statements and model-generated labels are not profile inputs. Manual
profile content and direct corrections take precedence. The reflection tool
cannot choose a profile, write a file, or supply profile text.

The diary records the required profile writes before attempting them. A batch
advances its watermark only after its diary entry and any required profile
appends have completed. An interrupted or partial commit retries the saved
plan without rerunning the model or appending another diary entry. A receipt
in each profile makes successful appends replay-safe; leave it attached to the
observation while a run is pending. Appends preserve existing bytes and check
for file replacement. A profile that disappears or is relinked after planning
leaves the batch pending for review rather than silently redirecting or skipping
it. This is restart recovery, not an atomic transaction across files or a
merge with an external editor saving an older copy of the file.
