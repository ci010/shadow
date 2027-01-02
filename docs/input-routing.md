# External input routing

External input has one in-process source/target router, separate from the Session
mailbox and the runtime/memory event bus. It is not a workflow engine, durable
queue, model classifier, or exactly-once delivery system.

## Contracts and authority

- `input/router.ts` defines generic `InputEnvelope<T, Reply>`: Project, host-assigned
  source `{type,id}`, input ID, kind, topic, payload, optional verified topic ancestry,
  correlation/deduplication key and reply context. A channel address is **not**
  mandatory for arbitrary inputs. Deduplication keys are metadata only; source
  adapters retain their existing replay/deduplication responsibilities.
- Source identity comes from an authenticated/authorized host entrypoint, never
  payload fields. Host `InputListener` records match exact source, kind and topic
  (with explicitly granted ancestry). **All** Web, Personal and Service inputs use
  this matching path; `route(input)` has no direct-target override. Multiple
  selectors for the same handler execute once; different matching handlers are
  rejected. No listener means no delivery, not a default Agent or a broadcast.
- The router queries candidates using only source, kind, topic and verified parents,
  then rechecks selectors and single ownership before delivery. The Web namespace
  uses the exact live `web:<topic>` Session identity, never a Session list, an alias,
  a cold archive or a BOT deployment scan. Reversible retirements remain eligible.
- Personal and Service candidates use a Project-local in-memory index of deployed
  selectors keyed by platform, connection ID, kind and topic. Explicit parent topics
  add only selectors with `descendants`; an exact hit never hides a conflict.
  Each query still verifies the deployment inventory (including ownership and
  content integrity). A change in IDs, revisions or activation generations rebuilds
  the index. Workflow enablement is checked live, not cached. This saves repeat
  listener construction, **not** the cost of validating deployment files. The
  index stores no grants, is not persisted and cannot be installed by a payload.
- The router does not interpret content, decide mentions/participants, grant tools,
  run inference, or treat a program signal as a human instruction. The selected
  handler enforces reception policy, then selects/creates/wakes its Session.
- `input/producer.ts` is a **host-only, currently uninstalled extension point**:
  `bindInputProducer` binds immutable source/Project/exact routes and a live host
  authorization check. Producer data cannot choose source, Project, explicit
  target, reply authority or additional routes. This adds no tool, public API,
  arbitrary program execution, scheduler, or automatic permission grants.
  Its synthetic program-signal tests do not demonstrate a live news connector.
- GitHub and other arbitrary source names fit the core envelope. No new GitHub
  connection or GitHub BOT subscription schema is installed by this change.

## Actual platform paths

Production composition in `runtime/main/project-runtime.ts` installs:

1. QQ/Feishu/Discord adapters validate transport data and preserve native reply IDs.
   `ChannelManager` checks Project/connection authority and owner/service purpose.
   QQ/Feishu group preflight consults deployed subscriptions before forwarding;
   Discord `prepareIngress` additionally verifies location/member/role/permission.
   This is security admission: trigger/processor declarations are returned as data,
   not executed at that boundary. QQ/Feishu source preflight can retain bounded
   unassigned-group discovery without evaluating a business trigger.
2. `channels/input.ts` only validates/encodes admitted adapter data; it neither
   selects a recipient nor registers a listener. Project composition creates one
   `InputRouter`: Web targets its prepared Session; Personal and Service channel
   inputs target a deployed BOT via `DirectoryBots.inputCandidates`. The full
   `inputListeners()` projection remains available for inspection and comparison.
   `WebChannel` checks the injected real host Request authorization before fork,
   configuration, upload or Session preparation. It assigns the host `web-user`
   identity/admin state; client `senderId`, `admin`, `source` or `listeners` fields
   cannot choose authority or a handler. Reaching a Web address is not permission.
   An authenticated new-chat request explicitly prepares durable Session identity
   without inference, then routes through that Session's exact listener. This
   preparation is separate from routing: a no-listener result never prepares one.
   Existing/retired human Web Sessions project listeners from host state; deletion
   removes them. A verified-owner DM pairing does not cover groups. Personal BOTs
   can instead receive exact assigned inboxes through deployed subscriptions,
   including groups. `handleSessionInput` rechecks current listener,
   source/target and folder access before the ordinary AgentApp/Session boundary.
3. Service adapters pass a **lazy strategy callback** to `runReceivePolicy`, not an
   already-computed trigger verdict. `ChannelManager.routeInputPolicy` enters the
   same InputRouter and selects a deployed BOT before `bots/input.ts`'s
   `handleBotReceivePolicy` checks its sender policy and invokes that strategy.
   Platform algorithms remain reusable in adapter methods, but their execution is
   owned by this BOT-handler stage: QQ/Feishu trigger evaluation and Discord
   includeBots/cooldown, optional processor and mention trigger cannot run first.
   For QQ/Feishu, the handler also supplies frozen platform-specific `trigger`
   configuration from the selected directory binding. It does not defer a read of
   connection settings; Service QQ no longer consumes connection `triggerMode`.
   Unsubscribed/disabled/conflicting targets never execute the callback.
   Admitted `silent` output records history without commands, inference or
   replies; it cannot fall back to an ordinary Agent.
4. The strategy's normalized output routes through the same `InputRouter` again.
   `handleBotInput` re-reads the deployed BOT and connection authority, then retains
   its original `InboundMessage` fields through
   `AgentApp.receiveChannelMessage`, its command boundary, and `SessionManager`.
   Existing service policy/admission checks and restricted tools still apply;
   personal/Web sessions retain ordinary role tools and context. Bot-wide service
   model/inference settings are unchanged.
5. Discord observation first performs source/scope lookup only. Before `observe`
   applies receive rules or builds its live security proof, `runObservationPolicy`
   routes that scope to `handleBotObservationPolicy`. Only that selected handler
   can start the processor and its optional, explicitly budgeted classifier.
   The final wake is routed/rechecked again before isolated observation Session
   delivery; an observation remains evidence, not a human request.
6. The existing InputProcessor has an optional **in-memory host execution scope**,
   rebound on recovery, around every rule/classifier/publish attempt. Discord
   supplies live routing and revision/proof checks. Removing a subscription while
   work is buffered/stopped prevents stored code and classifiers from running on
   retry/recovery, not just the final wake. No queue, persistence format or scheduler
   was added. Managed connections missing their policy/observation routing callback
   fail closed. Personal QQ/Feishu/Discord strategies also enter their assigned
   inbox listener before running; they retain Personal configuration, not Service BOT
   permissions. Only independently constructed standalone adapters retain local
   strategy execution without host routing; this is not a production fallback.

Pairing proofs and native decision/owner-question responses remain existing host
control-plane operations, not Agent input. A valid pending pairing proof alone
neither installs a listener nor runs a strategy: the existing owner-confirmation
operation establishes the verified pairing. These operations do not create a
second Agent recipient or turn arbitrary message content into host authority.

The bounded channel stream is independent of durable inbox history. All original
messages received in the same group inbox are background for admitted turns,
including receipts from unbound periods and previous assignments. They are not
replayed as commands or requests. Private tools, tool results and execution
context do not transfer across assignments. Media processing requires current
authorization. The router cannot recover messages the platform never delivered.

The Session log, not a separate inbox store, owns receipt order. Recording a
plain group message does not require selecting an Agent, rotating an execution
epoch, or opening a turn. SQLite indexes native receipt IDs on channel logs;
the lookup verifies the complete physical identity under the per-Session
admission lock. Duplicate historical records remain readable. [SQLite V2](session-sqlite-export.md)
uses a sparse, non-unique receipt index written with each log row; JSONL still
rebuilds its ID set on first use.

`GroupInbox` projects context at the admitted trigger, never in the middle of a
tool batch. The 2,000-entry live receipt cache is **not** a retention limit:
overflow discards the cache, not the log. An admitted turn reloads pending
receipts on a miss; messages beyond its trigger remain pending. If the model's
estimated input budget would be exceeded, the provider view replaces the oldest
background with a notice, never the actual request or tool pairs. This is an
estimate, not a tokenizer guarantee or a cap on transient reconstruction memory.
The stored log and display-history pagination are separate. After a
compaction with no pending receipts, `group_previous_drained: true` on the new
start record allows replay to start at the previous physical segment (inclusive,
to retain arrivals racing the handoff). If this replay leaves a pending item,
fall back to the full projection: it may be a late attachment whose original
caption was in an earlier segment. Older records need no conversion.
A newer `context_reset` supersedes that optimization: previous bindings supply
only original transport receipts, not authorized media or execution results.

## Display and delivery diagnostics

A peer message already admitted into a QQ session may emit a non-final user
envelope for history observers. The envelope is not a BOT response or a grant
to send. The dispatcher checks the addressed Project and canonical recipient;
actual outbound replies still require their normal delivery lease. Discord
receipt inspection failures preserve the ingress phase and report only fixed
`discord_receipt:*` reason codes, never a returned HTTP body.

If only some results of a parallel tool batch exist, the sanitized history view
omits the incomplete declaration **and** results that no longer have a retained
declaration. This does not edit the log or discard raw continuation input.

## Migration and internal boundaries

See [BOT subscriptions](bots.md#external-input-subscriptions). Missing
`subscriptions` preserves the old binding-derived routes without broadening them;
explicit `[]` closes input even when permission bindings remain configured.
Deployment confirmation includes subscription and trigger changes. Original files
are not silently rewritten; existing single-conversation ownership restrictions
remain. QQ, Feishu and Discord Personal and Service group messages require
an explicit @mention of the receiving BOT. Neither replies nor a legacy
`trigger: all` binding or connection setting bypass this gate. Direct messages
and independent observation subscriptions retain their own admission rules.

`AgentApp` no longer republishes channel content as `channel.message` through
`EventService`. Old persisted channel subscriptions are not deleted, but receive
no channel feed. New subscriptions/emissions using `channel.message` or the reserved
`channel:` source prefix are rejected. There is no automatic migration from broad
Session event watchers into BOT authority. Configure and confirm a BOT subscription
instead; wildcard runtime subscriptions do not observe external channel input.

Session-internal cron, maintenance, memory/runtime notifications, background
completion and their existing EventService/mailbox paths are unchanged. Existing
session-owned polling jobs are not migrated by this work. A future separately
authorized producer may emit external signals through the generic producer
contract; this is not permission to repurpose internal cron as an external source.
