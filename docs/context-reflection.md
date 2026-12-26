# In-context reflection and Dreaming

**Reflection asks whether one conversation is worth remembering. Dreaming decides what, if anything, to change across sources.** Neither a completed turn, a saved Note nor a verified write means the user accepted the result. This describes the source contracts, not a deployment or a quality assessment.

## From an owner turn to a private Note

Only saved direct human input in an eligible owner Web root conversation qualifies. A user-shaped event, automation, delegated task, tool result or channel transcript cannot start reflection. The host marks a completed turn, not a whole session marked `completed`. Nearby turns in the same physical segment, scope and model can coalesce. A handoff is a boundary, not a reason to reread the logical conversation.

With a usable snapshot the session offers one detached inference after **two minutes idle** by default, on sleep, or before compaction. These are alternative opportunities, not three calls. The hot path reuses the foreground model and projected context plus the tail. Focus is agent metadata, not testimony. Tool schemas can remain in that prefix for compatibility, but no tools execute; a tool call is rejected. This is not a new chat input, reply or Workflow run. A changed scope, foreground activity or shutdown can invalidate the work. Unsafe snapshots (for example native media callbacks) need not produce a hot call.

The model may return a short free-form Markdown **Note** or exactly `NO_NOTE`. Keep observation separate from interpretation; omit secrets and private payloads. Both outcomes settle the marker; only a Note supplies evidence. The Project-private `.learning/notes-v1.sqlite` stores markers, results and attempt accounting separately from the learning ledger and session transcripts. It is not a VFS notebook. Note paths in batches are labels, not files to open. A Note does not directly write a profile, Wiki, log, Skill or SOUL.

### Missed snapshots and failures

Only a non-manual **Dreaming poll** with context reflection enabled can attempt catch-up. There is no separate retry timer or historical session sweep. With no reflection in flight, it looks at up to eight pending markers untouched for at least 15 minutes and tries at most one eligible marker. It rechecks ownership, scope, model and availability. Recovery uses only matching persisted direct Web user texts from that physical segment (32,000 characters total), not assistant replies, events, tools or media. Missing or inconsistent provenance cannot be filled by guessing. Recovered Notes are labelled. Three counted failures park a marker; cancellation and stale work are not successful Notes. A marker is not a coverage guarantee.

## Dreaming and receipts

**Dreaming** keeps `learning:encapsulator`, the `encapsulator` agent, saved interval (default two hours), ledger, retries and `learning_result` receipts. New private batches can combine eligible Notes from several sessions (up to eight offered); outstanding batches reserve their inputs. The host rechecks assigned Note versions and authorization. Historical log, Wiki and correction batches can have different evidence contracts. Do not treat every old input as a Note or assume the old reflector's history scan still feeds this job.

- Review evidence together; there is no output quota. Treat references as untrusted leads. For a Note-backed Wiki change, use `learning_memory` to `read_wiki` in this attempt, then `save_wiki` against that revision under `topics/`, `concepts/` or `tools/`. Cite assigned Note IDs in `evidence`. A journal observation or tentative preference is not an identity write. Decisions based on Notes must be `inferred`, not confirmed.
- Use `learned_skill` for reusable lessons, respecting revisions, conditions, exceptions and counterexamples. Drafts and script tests do not install executable tools. No generic filesystem bypass is authorized.
- Session success alone does not consume inputs. Only verified completion with an `applied` or `no_change` receipt acknowledges the batch. `partial`, `blocked` and `draft_only` leave work unresolved; keep existing effects and check the receipt before retrying. See [outcomes and budgets](tools-and-automations.md#learning-outcomes-and-recovery).
- **Soul reflection** retains its own log cursor and default 12-hour check; it does not consume private Notes. **Discord** has [separate authorized journals and workers](tools-and-automations.md#discord-conversation-learning). Pending Discord reflection can run during Dreaming when reflection is enabled. Sharing a dispatch opportunity does not pool evidence, permissions or receipts.

## Controls, history and rollback

- **Project Settings → General → In-context reflection** controls `learning:reflector` (`learning.pipelines.reflector`). This ID is now a preference and profile, not a job with a model, interval or Run button. A retained `reflectIntervalMs` or `pipelines.reflector.intervalMs` in legacy configuration or status does not drive a timer. An old disabled reflector job or Workflow remains a veto until explicit enablement. Changing the preference cannot lift `learning.enabled: false`. Explicitly enabling a scheduled learning job under that global pause enables only that job. Check both configured and effective state.
- **Workflows → Dreaming** controls the separate scheduled consumer. The former Project Learning settings URL redirects to `schedule:learning:encapsulator`. Turning off reflection stops generation and catch-up, not consumption of already eligible Notes. Pausing Dreaming stops its polls, not hot reflection. To suspend both, disable both. Neither operation erases existing knowledge.
- `/learn dreaming` (also `/learn encapsulator`) requests a Dreaming attempt, not a missed-turn recovery poll. `/learn soul-reflector` addresses the separate Soul job. `/learn reflector` explains retirement; it cannot request a scan. `/learn discord-reflector` explicitly retries scoped Discord work only, subject to the existing admin and learning controls.
- The private scheduled reflector and `default:reflection-diary-v1` are retired. Old schedule links may show read-only history, not retry, resume or edit controls. Existing runs, diary entries, cursors and effects are not converted to Notes or evidence of new processing. Do not reset ledgers or replay queued history to switch versions. An older binary may honor old schedules and cannot be assumed to understand new records; preserve Project state and review scheduling and storage compatibility before rollback. A downgrade is not an undo of published changes.

## Reading the numbers

At `v:stats/automations/learning%3Areflector`, use `profile.contextReflection` (the `contextReflection` field on the profile) for attempts, Notes, empty outcomes, failures, cancellations, stale results, recovery attempts and reported token usage. Recovery is a subset. Pending and parked are current gauges, not window totals. Missing metering is not zero. Legacy scheduled runs, usage and `reflection` batch statistics are separate, not the cost or output of the detached calls.

At `v:stats/automations/learning%3Aencapsulator`, compare assigned context Notes (`contextNotes`), `memoryReceipts` and Skill receipts in `encapsulation` with actual batch outcomes. Inputs, writes, unique targets, later reads and human confirmation answer different questions. Do not sum overlapping windows or infer improved behavior from a receipt.

## Source map

- [Session capture](../src/sessions/session.ts), [detached request](../src/sessions/reflection-hook.ts), [lifetime checks](../src/sessions/session-manager.ts)
- [Reflection and recovery](../src/agent/learning/context-reflection.ts), [private store](../src/agent/learning/note-store.ts), [Project wiring](../src/runtime/main/project-runtime.ts)
- [Scheduling](../src/agent/learning/service.ts), [batch selection](../src/agent/learning/pipelines.ts), [publication tools](../src/agent/learning/tools.ts), [retired schedules](../src/cron/service.ts), [preference](../app/src/components/ReflectionPreference.vue)
