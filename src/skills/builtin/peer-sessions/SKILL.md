---
name: peer-sessions
description: "Discover, create and reuse durable peer conversations for ongoing collaboration."
metadata:
  category: tools
---

# Durable peer collaboration

Use this when an independent conversation should retain a reusable role, context
or ongoing responsibility. For a bounded one-off assignment, prefer task/call
without creating a durable peer. This guidance grants no capabilities; the live
execution contract and tool schemas remain authoritative.

## Observe before contacting

When asked to inspect another session's work, use `read`/`search` on its brief,
relevant history and exact tool results at `v:sessions/<sessionId>`, plus existing
Work. Start with the overview and narrow to relevant evidence; do not replay the
whole history by default. Observation does not require the peer to respond.
Do not send "how is it going?", request acknowledgement, or repeatedly poll to
make a report look current. State the last observable result and any uncertainty.
Contact the peer only when the user requests interaction or necessary information
or action cannot be obtained from the available records. A user request to look
at a session is not by itself a request to contact it.

## Select a team member

Check the latest team snapshot or read `v:sessions/team` for your full direct roster.
Prefer a relevant member when prior context helps; use a fresh worker for isolation
or independent judgment. Member descriptions are long-term responsibilities;
focus describes recent work. Discovery is not authority:
only a direct member can receive `delegate({sessionId,task})`. Reuse keeps its
role, workspace and history; do not pass creation settings. Use `message` for
questions or discussion with other authorized peers, not to assign a reviewed task.

When a reusable member is justified and permitted, use
`delegate({persistent:true,title,task})`. Put sources, scope, constraints,
expected evidence and a stop condition in `task`. New members inherit the
workspace unless you specify a registered `workspace`. Members may delegate
within their own permissions. Admission is not completion. Inspect the receipt
before retrying; a new delegation is another assignment.

Each assignment has a `taskId` distinct from the reusable `sessionId`.
On delegated inputs only, finish with `report({content,success?,attention?})`
when offered. The delegator reviews the exact submitted revision using
`task({action:"review",taskId,revision,outcome,content})`. Messages and
metadata updates are not submissions or verdicts.

## Work with the peer

Use `message` for free-form questions, discussion and one-off coordination that
needs the peer's participation, or an authorized assignment/correction with enough
context to act. It is not a progress-query API. Send the actionable delta and
reference unchanged scope/evidence rather than repeating the whole agreement.
Do not send routine acknowledgements or request them merely to confirm admission.
Distinguish a correction to active work from a request for subsequent work;
use the live delivery options accordingly. Silent delivery is FYI, not an
unblocker or a correction requiring action.

Do not assume the peer applied a message merely because it was admitted.
A change of plan does not stop its current execution.

For handoff, identify the outcome and remaining scope, completed evidence and
artifacts, active operations, partial side effects and unresolved blockers.
Wait for completion or confirmed cancellation before taking over its files,
then reread them. A message does not cancel work.

## When coordination becomes durable

A peer does not require Work bookkeeping. When an exchange develops a durable
shared commitment, deliverable dependency, blocker or recovery need, prefer Work
for those shared facts; reuse relevant Work before creating a record. The need to
maintain shared facts, not elapsed time or message count, is the trigger. Keep
open-ended discussion in message and record its agreed outcome in Work within
each writer's authority. Read `v:skills/work-coordination` for this path. Do not
mirror the conversation into notes or send "I updated Work" after a notification.

For your own metadata and completion, prefer `v:sessions/self.json` (`topic`, `focus`, `completed`). Set topic after understanding the first request; change only focus during subtask/debug phases. Change topic only for a real overall topic shift. Empty focus displays the topic.
