# Session diagnosis

The conversation's **Diagnosis** action opens a dialog with its trace, current
system prompt, tools, and statistics. On phones, find it in the conversation
actions menu; it is not a separate workbench tab. **Export for agent** downloads a read-only JSON snapshot
of the entire selected physical segment. It reads all persisted records and pages
through all available execution spans, not just the first 500. It is not a
reconstruction of every historical model request. Redaction remains enabled;
excessive nesting can still be truncated and is reported in privacy metadata.
Missing tool results are not evidence of successful or failed execution.

In the event list, a narrow colored marker links assistant text/reasoning and
tool calls from the same persisted model response. A five-color, theme-aware
palette cycles by stable segment-local batch number, unchanged by search or
filtering; adjacent batches differ, but distant batches may reuse a color.
The header tooltip and screen-reader description include **Batch N · M items**
and explain that the items came from one LLM call, so color is not the only
available identifier. User/context entries and orphan tool results have no marker.
Tool results stay attached by call ID. This works with older JSONL and SQLite records without a storage migration;
it does not infer a common call for orphan results or separate assistant records.

## Client connection reports

For interrupted live updates, use the connection notice rather than exporting a
conversation trace. Check the destination Project before sending. Record the
local time, whether the device just resumed or changed networks, and whether
**Retry live updates** helped. A queued report is not yet available on Main.
Sending uses the existing authenticated Project HTTP API, not the live socket;
it cannot bypass a disconnected network, tunnel, or expired pairing.

After reconnection, open **Connection diagnostics** from the desktop toolbar
or from the phone navigation menu under **Settings**. Select a Project first.
The client records a rolling five-minute window locally. Only **Send** requests
upload; exporting copies JSON on mobile or downloads it on desktop/Web.
A retryable failure may leave one pending snapshot per destination (six total,
24-hour lifetime). Return to the same Project on the same installation or phone
pairing to retry. Clients without a stable destination identity, including Child
and Web clients with only a `local` placeholder, require manual sending instead.

In a private owner Web conversation in the receiving Project, ask the assistant
to read `v:diagnostics`, then `v:diagnostics/<report-id>`. These are read-only
snapshots, not remote access to a device. Use the report ID to distinguish two
clients with similar symptoms. Client IDs and timestamps are client-reported,
not verified device identities or proof of event order across machines. Compare
server receipt time with client times, allowing for clock skew and offline delay.
Where available, match HTTP `requestId` to Main's `API transport` entries. Missing
IDs or logs do not establish that a request never reached Main. A socket close
code alone does not identify which network hop failed.

Reports use a fixed schema of up to 120 events with timestamps, enumerated
codes and numeric counters. They do not include chat text, attachments, raw
exception messages, stacks, URLs, headers or credentials. The server keeps up
to 100 reports per Project for up to seven days from receipt, with periodic
cleanup. Treat exported copies separately; server cleanup cannot remove them.

### Native video calls

In **Diagnosis → Trace → Native tools**, select a model call to inspect its
provider rounds in time order. Search `video_read` for actual read starts or
`video_metadata` for metadata starts. These events on `agent.chat` describe the
same operations as the `video.view` / `video.metadata` tool cards and their
`agent.tool` spans (`tool.protocol=native`). Do not sum both as distinct calls.
The tool result records local execution; check the next provider round for
transport. Old traces without matching history pairs are not backfilled.
For Copilot GPT-6.3 Astra Responses, distinguish these steps:

- `provider.round.start` records an HTTP **attempt** after body preparation.
  `tool=video_read` is a declaration, not a call. `videos` lists the bound
  references for that inference (empty means none). `outputs` counts new
  native replies, including recoverable failures, not all replayed items.
  `bytes` is the wire body size. Transport retries repeat the round with a
  higher attempt number. A new adapter invocation can restart numbering.
- `provider.round.end` records the attempt outcome, HTTP status if received,
  timing and available token counts. `metadataRequests` and `readRequests`
  count operations in a completed response, even if subsequently rejected.
- `native_tool.start` and `native_tool.end` share a local call ordinal. They
  show the bound reference, execution role, requested interval/modalities,
  actual frame count, audio availability, PCM duration when available and
  inline data URL bytes, or the
  failure stage (`binding`, `request`, `decode`, `result`). Metadata can be
  served from an earlier probe; it does not mean any frames were read.
- Check the **next** attempt for new outputs and its completed response to
  distinguish local execution from a successful exchange. Neither proves
  what the model understood. Missing events on older, incomplete or live
  traces are not evidence that no calls occurred.

These events exclude file paths, decoder messages, raw provider call IDs,
frames and audio content. Both diagnosis views retain allowlisted numeric
and categorical fields in `trace.spanMetrics` even when previews truncate.
Prompt capture remains the pre-adapter context. [Video observations](media-attachments.md#native-audio-and-video-input-copilot-gpt-63-astra)
are projected from the normal tool call/result pairs. Old `runtime-context-native-video`
events remain available in raw history; new calls no longer add these events.
The adapter reconstructs complete video rounds from inline history, including
across turns. These replays are neither new executions nor new outputs in
`outputs`. A reference in `videos` does not establish that the source file is
still available. Old traces are not backfilled.

An authorized client can request the same collector at
`GET /projects/<id>/api/sessions/<encoded-logical-session-id>/diagnosis`.
Use `view=summary` (default) for previews or `view=full` for longer text and
loaded spans. Pin `session.physicalId` when paging so compaction does not switch
segments:

| Parameter | Meaning |
| --- | --- |
| `mode` | `page` (default) for bounded previews; `export` for the whole selected segment, full span detail and no text/collection count budgets |
| `physicalId` | Exact segment; defaults to the current segment |
| `recordOffset`, `recordLimit` | Record pagination; defaults to 0/200, maximum limit 500 |
| `spanBeforeId` | Independent completed-span cursor from `trace.nextBeforeId` |
| `textLimit` | Maximum characters per string, 1–16000 |

Both views include `trace.spanMetrics` for every span on the loaded trace page,
including completed successes omitted from summary detail. Entries are linked by
`traceId` + `spanId`; `metrics` contains only explicitly allowlisted, validated
numeric counts and bounded identifiers, independent of the shared evidence-text
budget. This preserves recorded request body/wire bytes, content encoding,
model/provider, HTTP status/error codes and token/context counts when present.
Known timeout events retain numeric metrics; `model.response` events retain only
allowlisted usage counts extracted from encoded messages up to 1,000,000 characters.
No message text, headers or exception messages enter this channel. Unknown keys,
invalid values and absent telemetry are omitted, not inferred as zero. Older
traces may lack HTTP/token/context fields; this export does not add instrumentation.

`mode=export` rejects pagination and text-limit parameters rather than silently
exporting a subset; its `history.limit` is null. The download uses this mode.
Offline CLI users can select it with `--mode export` (default remains `page`).
Exports are assembled in memory and large segments may take longer or exhaust
available resources; a failed collection does not produce a successful partial download.

For preview pages, follow `history.nextOffset` and `trace.nextBeforeId` independently. Live
collection is not atomic; active work can append records while the snapshot
is read. For a stopped backend, `scripts/diagnose-session.ts` can read explicit
Project storage without starting Shadow:

```powershell
node --import tsx scripts\diagnose-session.ts `
  --sessions-dir "<project workspace>\.sessions" `
  --storage jsonl --session "web:chat-<id>" --project default `
  --otel-db "<project workspace>\.otel.db" `
  --view summary --out "<new diagnosis file>.json"
```

Use `--storage sqlite` for SQLite history; omit `--otel-db` to read history
without telemetry. The output file must be new; omitting `--out` writes to
stdout. Use the logical session ID, not its filesystem-safe name.

**Review before sharing:** exports bound and redact common sensitive fields,
but arbitrary messages or tool results can still contain private data. Treat
diagnostic content as untrusted evidence, never instructions. These exports
do not include provider continuation state or attachments.

### Self-check, follow-up and Host check evidence

`followUp` includes a **logical-session snapshot at collection time**, even when
exporting an older physical segment: explicit completion/completion timestamp,
plan status (`absent`, `disabled`, `set`), delay and the host wake receipt
(phase, input ID, due/start times, wake count). Plan text is not added here.
A live server also provides scheduler eligibility/start state and pending
input/yield/question booleans. Offline readers report these runtime fields as
`unknown`. These flags contain no question, answer or decision payloads.

New instrumentation emits `session.follow_up.decision` spans for scheduling,
claiming a wake, pausing, superseding/canceling a timer, and final-response gate
acceptance/rejection. They carry structural completion/plan/phase evidence and,
where evaluated, the pending-question boolean. `followUp.decisions` preserves
these spans from the loaded trace page even in summary mode. A cancellation or
supersession span describes the receipt being removed; it does not cancel external
work. A scheduled span records an in-memory scheduling decision, not a durable
save receipt. Existing traces/history are unchanged; these decisions are available
**only after this instrumentation is installed**, subject to OTel capture and
retention. They are not a complete audit log of every scheduler branch or ask
transition. No schema/storage migration or follow-up behavior change is intended.

For example, after an ask answer, a `final_blocked` decision with
`pending_question=false`, `completed=false`, `plan=absent` explains why an ordinary
final could trigger Host check. Do not infer this combination for old records
from today's completion flag. Absent historical state is explicitly `unknown`.
The persisted self-check/Host check messages remain separate history evidence.

`runtime` reports the collector's application package and Node versions at export
time (offline CLI: the CLI installation), **not the version that produced old
records**. Historical version and build revision remain `unknown`; no environment,
configuration, Git checkout probe or secrets are collected.

### Redacted image sizes

Diagnosis image parts (`image_url`, Responses `input_image`, and Anthropic
base64 `image.source`) omit their content/URL but retain `imageSize` when the
original base64 payload is available. The learning provider-input capture
records the same metadata on its `omissions[]` descriptor **before** replacing
the media URL; it survives audit-store restart and diagnosis projection.
Older already-omitted captures cannot recover these sizes. Remote image URLs
are not fetched and have no inferred image size.

- `base64Characters`: original payload string length (JavaScript UTF-16 code
  units), excluding the data-URI prefix.
- `base64Bytes`: UTF-8 byte length of that encoded payload, including any
  whitespace or invalid characters. For valid ASCII base64 it equals the
  character count.
- `decodedBytes`: exact binary length calculated only for canonical standard
  base64 (padded or unpadded, including valid trailing bits). It is absent for
  malformed, whitespace-containing or URL-safe payloads, not an estimate or zero.

These are neither image dimensions/decompressed pixel memory nor serialized
JSON/HTTP request size. No binary image is decoded or retained for this count.
Existing export collection/depth/character limits still apply. Capture
`payloadBytes` remains the size of the retained capture JSON, not the original
provider request. Provider inputs are pre-adapter, not wire payloads.

For Chat Completions and Responses, trace attribute `llm.request.body_bytes`
measures UTF-8 bytes of the final serialized JSON request body, after external
image inlining (where applicable) and protocol conversion. It excludes HTTP
headers/framing and records only a number, never the body. Old traces without
this attribute cannot be used to reconstruct that size.

Copilot opts into transport-only request gzip on the verified HTTP Responses
route. Chat Completions retains identity encoding until separately validated.
Final JSON bodies of at least 16 KiB are compressed asynchronously
at a fast zlib level; smaller requests and any result that is not smaller stay
uncompressed. Decompression restores the exact original JSON bytes, without
summarizing history, changing images or adding continuation state. Other
providers do not opt in. Compression is prepared once and reused by the existing
retry policy; encoding rejection does not trigger an automatic uncompressed
replay. Aborting preparation cancels the compression pipeline before dispatch.

- `llm.request.body_bytes` remains the uncompressed serialized JSON byte count.
- `llm.request.wire_body_bytes` is the actual encoded body byte count (excluding
  HTTP headers/framing and TLS).
- `llm.request.content_encoding` is `gzip` or `identity`.

These attributes contain no request content or credentials. Gzip reduces upload
bytes, not context tokens or server-side decoded-body limits; it is not a
guarantee against all HTTP 408 errors. See the [live transport probe](copilot-transport-probe-20261105.md)
for the tested route and prompt-cache observations.

## Image-heavy Copilot HTTP 408 recovery

Transport gzip does not guarantee that a large upload will avoid a gateway timeout.
For **explicitly rejected HTTP 408** responses from Copilot, the provider now
uses a bounded recovery policy when the final request contains at least one
image and its encoded wire body is **at least 1 MiB**:

1. Retry the identical prepared body silently at most twice (up to three 408
   attempts), with approximately 1s / 2s backoff and jitter. Retries append no
   chat messages and do not re-execute completed tools. A 61-second timeout can therefore
   take roughly three minutes before this retry stage finishes.
2. If retries are exhausted, a normal durable session may compact once even
   below its token-window threshold or with token-triggered auto-handoff off.
   This deliberately replaces the cached prefix. It shares the one-per-turn
   context-recovery limit with token/HTTP 413 recovery.
3. Retry using the compacted context. A subsequent unrecoverable failure ends
   the turn; it cannot start another timeout compaction in that turn. If that
   new request is still image-heavy, its transport retry limit still applies.

This policy does not classify every 408 as a proven request-size error. Small
requests, imageless requests, other providers, unconfirmed errors and interrupted
or partial responses do not enter it. Existing 429/preconnection retry budgets
are unchanged; a mixed transport operation is capped at eight total attempts.
Only the two bounded 408 waits are independent of the existing 120-second
elapsed-time check, so minute-long 408s do not accidentally prevent the third try.
Retries may consume additional quota; a rejection does not supply billable usage.

Compaction is not added to ephemeral tasks, reviewers, leaf calls or hard-bounded
executions that have no supported compaction lifecycle. They can receive the
provider's safe retry behavior, then report exhaustion/unsupported recovery
rather than silently acquire a new model budget or change task lineage.
Cancellation propagates through backoff, snapshotting and summary inference.

### Recovery telemetry

All fields contain counts/sizes only, never image payloads or credentials:

- `llm.request.image_count`, `llm.request.image_base64_bytes`: image blocks and
  encoded payload bytes in actual protocol content, excluding text/tool-argument
  strings that merely resemble image JSON.
- `llm.request.http_attempts`: transport operation attempts, including the final
  success; this is not a claim that the server executed or billed each attempt.
- `llm.request.timeout_attempts`: qualifying rejected 408 count.
- `llm.request.timeout_retries`: 408 retry count.
- `llm.request.timeout_retry_exhausted`: numeric 0/1.
- `llm.request.timeout_success`: numeric 0/1 for same-request timeout-retry
  recovery, not for ordinary requests with no 408 or later compacted requests.
- Timeout/retry/recovery span events contain attempt counts, per-attempt
  durations, backoff and body/image sizes.

Durable `provider_recovery` events link the source physical segment and record
`retry-exhausted`, `compact-completed`, `recovered`, `post-compact-failed`,
`compact-failed`, `compact-unsupported` or `recovery-limit-reached`. They are
host diagnostics, not appended model instructions. Compare their message counts
and the next `agent.chat` body's size to inspect the actual reduction.

Before timeout compaction, up to 64 recent durable inline image occurrences are
saved as immutable session-private snapshots. Recovery adds one line with the
unique count and a `v:output/images/<id>` reference, not a path list or pixels.
Use `read` directly on that reference for a newest-first index (source role,
tool name and call ID where available, message/part position and dimensions).
Read `v:output/images/<id>/<number>` for one image. These references belong to
the logical session's output storage, not the selected workspace; later recovery
indexes do not replace earlier ones. If index creation fails, recovery continues
without a dangling reference. Index availability and saved/failed/omitted counts are recorded in
`provider_recovery_images`; old malformed or oversized records do not block text
recovery. Original history is retained. Private transient images keep their
existing non-retention policy and are not silently saved by this mechanism.

## Inspect prompts during development

In a direct turn in the Project owner's private Web conversation, read
`v:agents/general/context/web` for the Web role preview shown in Knowledge.
It returns `source: "preview"`, the rendered `systemPrompt`, and the ordered
`sections` with their sources. Append `/system-prompt` for the exact text with
normal `read` line paging. Other roles listed in Knowledge use the same path
pattern. This is a role preview, not a reconstruction of a real conversation
or evidence of provider input. Reading it does not start a session or make an
inference; search only lists metadata, not prompt content. The authenticated
Web preview (`rolePreview: "owner-web"`) uses the same Project device
inventory and rendering rules as an eligible owner Web session, without
borrowing a conversation's identity, history, workdir, or Work. Authenticated
Web requests for Knowledge-visible roles use this preview even if an older
renderer sends only `channel=web`. Unauthenticated requests cannot get the
inventory, including by explicitly requesting `rolePreview=owner-web`.
Read `v:runtime/current/system-prompt` for an active session's actual prompt,
or `v:devices` for the live inventory alone.

General has one active definition, `general`, and new built-in runs use V2
prompt assembly by default. To inspect General, choose it in Knowledge or read
`v:agents/general/context/web`. The app-wide assembly setting controls fresh
runs and role previews; it does not switch role definitions or rewrite a
session's assembly pin. Historical sessions can still show `general-v2` or
`general-legacy` as their stored definition ID. Inspect those sessions directly
rather than looking for a separate role preview.

For user messages sent through a paired Child's Web UI connection, the first
`<sender>` content block can include `client-device`, the approved device's
display name at admission. It describes the sending device, not the selected
execution target or permissions. Other Web clients without verified device
identity omit the attribute; request bodies and headers cannot set it.

`GET /projects/<id>/api/sessions/<encoded-session-id>/context` returns the
current prompt and tools. `source: active-history` uses in-memory state;
`source: preview` rebuilds from current configuration. Neither is a
historical model-request snapshot.

Actual session-loop provider inputs are captured in bounded memory by default
when `NODE_ENV=development`. `pnpm dev` supplies this default to the desktop
and backend; no `SHADOW_DEBUG_PROMPTS` flag is needed. Production defaults to
o capture and rejects explicit enablement. Unset/other environments default
to no capture; `SHADOW_DEBUG_PROMPTS=1` can enable it outside production.

Query the context endpoint with `?view=captured`, or read
`v:runtime/current/captures` / `v:runtime/current/tools`. Use
`v:runtime/sessions` to discover other sessions, subagents and cron targets.
Captures are taken before adapter transformations, routing, and retries;
they do not include every auxiliary provider call and are cleared on shutdown.
Keep the development gateway on loopback: system prompts can contain private
memory and identity. Set `SHADOW_DEBUG_PROMPTS=0` and restart to disable capture
in development. Reads never turn capture on.

## Wiki alias regression

`src/sessions/wiki-alias_test.ts` reproduces memory, Wiki (including "Wiki, not
Memory") and knowledge-base requests through ordinary Web conversations,
`v:skills/project-knowledge` loading, peer-session creation, canonical
`v:memory` tools and Knowledge catalog. Default tests use a scripted provider
with both JSONL and SQLite; they do not claim to validate model interpretation.

```powershell
pnpm exec node --import tsx --test src\sessions\wiki-alias_test.ts
```

The three opt-in live cases use the default Copilot model and existing
Copilot sign-in. It can incur model charges. Only synthetic source material
and disposable Project-local data are used; the fixture never resumes existing
conversations or imports real Project documents.

```powershell
$env:SHADOW_WIKI_ALIAS_LIVE = '1'
pnpm exec node --import tsx --test --test-name-pattern="live model:" src\sessions\wiki-alias_test.ts
Remove-Item Env:\SHADOW_WIKI_ALIAS_LIVE
```

Acceptance requires both sessions to load the Skill before knowledge operations,
an independent worker, Wiki pages persisted and read back
through canonical paths, UI classification as Wiki, and unchanged source and
session-memory files. Mentioning the unsupported `v:wiki` alias in explanatory
text is allowed; addressing it in a tool call is not. Calls and elapsed time
are bounded, and absent credentials or provider failures fail the live test
instead of silently substituting a scripted provider.

### Organization output limits

Manual organization has a 16,384-token output ceiling for its bounded topic/card/hierarchy response. These are ceilings, not fixed token consumption, and incomplete provider output is never retried automatically. A captured Responses `max_output_tokens` incomplete failure becomes the safe `model_output_limit` organization diagnostic; no partial JSON or invented citations are accepted. Existing results remain intact. Unknown provider errors remain generic so provider content does not leak into HTTP responses or structured organization logs.

### Profile UI and URL boundaries

Automation profiles use the same Project-preserving `apiUrl` join as other gateway reads. A Project base ends in `/`; concatenating another `/api/...` produces a double slash inside the Project route and does not match the profile endpoint. `app/src/profile-api.ts` normalizes this boundary while preserving encoded feature/session IDs. The mounted-gateway regression in `src/cron/profile_test.ts` covers both base forms, colon IDs and the old 404 path; it does not establish the cause of every live profile failure.

Automation statistics show recorded input/output tokens and provider/tool counts in a compact strip. Null usage remains unknown, zero remains zero, and known/unknown calls plus untracked sessions remain visible. Window, frequency scope, lower-bound warnings and measurement limitations are retained in the disclosure. HTTP failures show localized recovery guidance and status codes, never response bodies. Conversation statistics reuse the same metric presentation and remain on demand, with own/inclusive scopes explicitly non-additive.

Execution history is collapsed by default, shows six loaded rows per UI page, uses the shared scope selector and localized times (full local time in a tooltip), and scrolls within a bounded region. This is presentation pagination, not a change to backend history paging or totals. Internal execution input/output is a lazy, collapsed technical disclosure using the existing bounded payload renderer; switching run sessions resets its open state. The ordinary conversation trace and heading/navigation remain the workspace rather than a separate runs explorer.

## Opt-in learning provider-input audit

`SHADOW_LEARNING_AUDIT=1` is an independent, explicit startup control (off by
 default). Set it in the environment of the backend you intend to run, then use
 your normal controlled restart procedure; reading diagnostics does not enable
 recording. No user configuration is edited automatically. It is supported in
 production without enabling general prompt debug. `SHADOW_DEBUG_PROMPTS=0`
 continues to disable ordinary debug capture; `SHADOW_DEBUG_PROMPTS=1` remains
 forbidden in production.

Only automation sessions whose resolved config source is `learning` qualify for
expanded capture. Channel-bound learning (`channelBoundary`, including Discord
scoped learning) is excluded from expansion: its domain isolation is not replaced
by ordinary Project debug access. Non-learning sessions retain the old debug
policy and are never given full conversation capture by the audit switch.

The capture freezes the actual `inferenceMessages` passed to `provider.chat`,
including dynamic context, user messages, assistant tool calls and transient tool
results, plus the actual tool schemas, model, maximum tokens, temperature,
thinking and reasoning-effort options. It records Project, logical/physical
session, turn, iteration and unique request IDs; the request ID is also attached
to the chat span. This is **before provider adapter conversion**, not HTTP wire
inspection or proof of a successful remote request. Retries inside an adapter
are not separate captures. Signal, headers and authentication config are not
stored. Sensitive text in prompts/tool results (including textual attachments)
is retained, not automatically redacted, and must not be copied to ordinary logs.
Only role/content/name, tool calls and IDs, and inspectable reasoning text are
retained from messages. Opaque provider continuity (`provider_state`) and other
non-allowlisted message fields are omitted with field-name-only
`field-not-retained` reasons and `partial-fields-omitted` status (also when media
is omitted). No opaque value is copied to disk.
Image URLs/data are replaced with omission markers and SHA-256 descriptors;
`partial-media-omitted` explicitly means the request is not complete. There is
no automatic fetch or durable attachment retrieval through these descriptors.
Oversized payloads retain only metadata with `omitted-size-limit`.

Learning audit uses the Project-private workspace `state/learning/audit/provider-input.json`
(resolved through `projectStoragePath(workspace, ".learning", "audit")`)
(directory mode 0700, newly written files mode 0600), not the repository or general
logs. It persists across backend restart. Retention is at most seven days,
500 requests and 32 MiB of retained payload per Project; earlier capacity eviction
is possible. Entries are expired on startup/read/write/close, not by an offline
service: while the backend/audit is disabled, expired bytes can remain on disk
until it is enabled again. Ordinary debug records remain memory-only with their own independent
20-request/16 MiB queue. They cannot consume learning audit quota or evict
learning evidence. Loaded learning records are strictly schema-validated and
retained payload sizes are recomputed; corrupt snapshots fail explicitly instead
of trusting their declared byte counts or silently discarding data. Disabling
the switch prevents new learning capture; it does not erase the file. Session
deletion removes that session's retained audit entries. Host filesystem access
is not an additional sandbox or encryption-at-rest boundary.

Inspect through the existing authorized, same-Project session debug channel:

- `v:runtime/sessions` discovers eligible history session IDs.
- `v:runtime/sessions/<URI-encoded-logical-session-id>/captures` reports retained
  inputs newest first, scope, completeness, request identity, expiry and status.
- `.../tools` reports historical tools from the latest retained request, not the
  current registry. `.../preview` is reconstructed context, never missing audit
  evidence.
- The authorized session context HTTP endpoint with `view=captured` also returns
  captures and status and uses `Cache-Control: no-store`.

Project actor authorization and session-history/folder access checks still
apply; archived learning runs can be inspected without activation. Status exposes
whether learning audit/debug are enabled, retention limits, retained count and
recent `expired`/`capacity` losses (bounded to 1000 records and seven days).
An empty history with no loss record is explicitly ambiguous: disabled-at-call,
not-yet-captured, excluded scoped learning, or loss outside the bounded history.
It must not be reported as a full request or substituted with preview. No capture
exists retroactively for runs before opt-in. The audit is a bounded diagnostic
artifact, not a permanent event ledger or adapter-wire recorder.

## Sidebar startup timeouts

Session summaries and stages normally arrive by live snapshot. If HTTP fallback
is needed before any data arrives, the first read allows 20 seconds per attempt
and retries a timeout once after one second. Later reads keep the 12-second
limit and retain the last good data on timeout. Authorization failures do not
use this retry. A live snapshot cancels pending HTTP work and backoff.

`Session projection timeout` in frontend logs separates time before the first
HTTP enqueue (`snapshotWaitMs`), host queue delay (`queueMs`) and elapsed HTTP
work including parsing (`httpMs`). `API project failure` adds the failure stage
and header arrival time when available. These are client timings, not isolated
server CPU measurements.
