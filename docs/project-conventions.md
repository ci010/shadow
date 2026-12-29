# Project conventions, decisions and memory

Each fact has one current owner:

| Fact | Owner |
| --- | --- |
| Continuing agreement for one conversation | In an ordinary private Web session, `sessionNotes` in `v:sessions/self.json`. Persist it for this logical session, not other conversations. |
| Stable personal preferences | The identified user's profile under Project memory, only with evidence of cross-conversation applicability. Preserve sources, distinguish observations from explicit statements, and correct superseded preferences. |
| Project-wide practices | `project_conventions`, exposed through the `sql` tool |
| Temporary conversation presentation instructions | Session context and its continuation summary, not a separate convention store |
| Task goals, acceptance criteria, boundaries, assignment and progress | Work items, read via `v:works`, changed through typed dynamic `work_*` tools |
| Why a consequential choice was made and who answered | The persistent `ask` decision record; its result updates the appropriate owner above |

A decision is an interaction and an audit record, not another scope of
convention. Personal preferences do not override Project practices, task
requirements or permission boundaries. Project conventions are prompt context,
not an OS sandbox or permission grants. Resolve consequential conflicts
explicitly rather than silently selecting whichever instruction is newest.

## SQL tool

`sql({})` returns the current schema and mutation-source instructions. The
runtime supplies the Project and actor; neither can be selected through SQL
arguments. Data stays in Project Home even with a remote workdir.

| Table | Access |
| --- | --- |
| `project_conventions` | Query; guarded insert, update and delete |
| `convention_history` | Read-only append-only audit, including deleted records and source evidence |
| `work_items` | Read-only current Work projection, including parent, assignment, Markdown definition, kind, Markdown summary and structured artifacts |
| `work_dependencies` | Read-only current Work dependency edges |

Work projections are temporary snapshots rebuilt from `InitiativeStore` for
each query, not another persistent task database. Convention records and audit
history live in `conventions.sqlite` inside the owning Project Home. Successful
tool mutations invalidate durable Session prompts for their next inference;
idle sessions do not need an artificial wakeup.

The initial dialect deliberately reuses the closed Work SQL parser:
single-table projections, literal comparisons joined by `AND`, sorting and
limits. It does **not** accept joins, aggregates, expressions, subqueries,
arbitrary SQLite statements, DDL, PRAGMA or filesystem database paths.
Input SQL is parsed and regenerated with validated identifiers and bound values,
never passed directly to SQLite.

```sql
SELECT id, text, revision FROM project_conventions ORDER BY id;
SELECT key, status, assignee FROM work_items WHERE status='blocked' LIMIT 20;
SELECT * FROM work_dependencies WHERE work_key='work:...';
SELECT * FROM convention_history WHERE convention_id='package-manager' ORDER BY id;
```

Queries default to 20 rows; use explicit limits up to 200 and ordered key/id
predicates to page. Each atomic batch is limited to 20 statements, 65536 SQL
bytes, 200 output rows and 262144 output bytes. Current conventions are limited
to 50 records and 16000 total text characters; each text is at most 1000
characters. Exceeding limits fails and rolls back, rather than silently omitting
rules from the prompt. Audit history has a 5000-record limit.

## Attributable changes

Read access follows the session's tool policy. Mutations additionally require a
direct Project-admin human turn in a durable session; delegated tasks, events
and inbound A2A agents cannot turn their observations into Project rules.
This is a tool boundary, not a universal filesystem sandbox.

For an explicit current instruction, copy its genuine source reference from
`ask({action:"context"})`, with an exact excerpt. For example, given the human
instruction `Use pnpm for this Project`:

```json
{
  "query": "INSERT INTO project_conventions (id,text) VALUES ('package-manager','Use pnpm for this Project')",
  "source": {
    "kind": "user",
    "sessionId": "<current session>",
    "physicalId": "<source input's physical segment>",
    "id": "<current human input ID>",
    "quote": "Use pnpm for this Project"
  }
}
```

The source must match the current recorded human input; compaction does not move
that input's original segment. Insert/update text must
equal the quote, not an agent paraphrase. This verifies authorship and prevents
invented rules, but does not mechanically prove that an arbitrary quote is
intended as a Project-wide policy. The agent must distinguish personal
preferences, temporary requests and project instructions. Clear instructions
need no second confirmation.

When a consequential choice is unresolved, use `ask(kind=decision)` with an
exact mutation option:

- `Add Project convention <id>: <text>`
- `Update Project convention <id> at revision <n>: <text>`
- `Remove Project convention <id> at revision <n>: <old text>`

Then supply `source: {kind:"decision", sessionId, physicalId, requestId}` from
the answer receipt. Only the exact human-selected option is accepted;
parent/timeout/custom answers, unclosed pending requests and invalidated
decisions cannot authorize it. Custom text is not approval of the offered
mutation. Do not reuse an answer for a different rule or revision.

Updates and deletes require `WHERE id='...' AND revision=n`. A conflict fails
the whole batch; reload before reconsidering the change. Delete preserves a
tombstone and audit record, and IDs cannot be recycled. Direct deletion also
requires the current human instruction; determining that it requests removal
remains an agent responsibility. Evidence is not a semantic authorization
oracle. Invalidating a historical decision does not automatically roll back an
already applied convention; resolve its current applicability explicitly.

## Legacy records and personal memory

`update_convention` is removed. The old
`memory/agent.conventions.md`, `memory/sessions/*.conventions.md` and
`memory/projects/*/conventions.md` files remain unchanged and readable through
memory discovery. They are no longer automatically injected as active rules,
nor automatically converted to Project conventions or user preferences:
their provenance and intended scope may be unknown.

Read relevant historical records when needed and revalidate before promoting a
rule. Newly confirmed Project conventions are shared by every session in that
Project. Switching Work or reassigning it does not create a second set of
session/initiative conventions.

Stable personal preferences use the existing identity/profile and learning
mechanisms, not a second preference table. Runtime profile guidance and
reflector instructions retain attribution, uncertainty and corrections.
Automatic extraction remains model-driven, and learning may be disabled; this
does not guarantee every preference has already been captured.

## Work creation retries and assignment delivery

Work remains optional. Neither a note nor its delivery receipt authorizes an
operation, starts an execution, cancels the previous owner, or completes Work.

dynamic `work_create` accepts optional `idempotencyKey` (1–200 trimmed characters).
The owning Project database and creator scope the key. Session creators use their
session identity; the existing authenticated-human actor is a single `user`
namespace. Parsed/defaulted request fields are fingerprinted: identical retries
return the existing (possibly subsequently updated) Work; changed parameters
reject the key. Omit the key for the old fresh-create behavior. The deterministic
Work identity and SQLite transaction arbitrate concurrent creates, including
separate service instances. Retries after a saved creation's notification fails
do not republish notifications or repeat focus changes. This is not a notification
outbox: a crash or failure can leave notification/focus follow-up incomplete.

Responsibility and delivery are still separate operations. `assign` receipts and
the exact encoded key view under `v:works/keys/` expose `assignmentRevision`. For an existing ordinary peer, send
its initial assignment message with:

```json
{
  "sessionId": "web:peer",
  "content": "The bounded assignment and necessary context",
  "work": { "key": "work:...", "assignmentRevision": 2 }
}
```

This explicit `message.work` reference requires the current Work manager as
sender, current assignee as recipient, and exact assignment revision. Normal
message access rules still apply. Silent/obsolete inputs and remote A2A messages
do not support this kickoff binding. Subsequent context messages omit `work`;
this reference denotes one kickoff per assignment, not every message about Work.
Creating a peer with `session create`'s `work:{key}` and `initialMessage` uses the
same mechanism after binding responsibility, without a second wakeup.

The existing Work audit store reserves an `assignment_delivery` event before
calling normal Session delivery, then records `accepted` with its input ID after
a matching, non-filtered receipt. the exact encoded key view under `v:works/keys/` returns the current assignment's
`assignmentDelivery` (`null`, `unconfirmed`, or `accepted`); old revisions remain
in audit history. These events do not increment the note or assignment revision.
A late receipt updates only the old revision. The sender envelope includes Work
key, assignment revision and input ID, retained by JSONL and SQLite histories.

Identical confirmed retries return the original input ID without sending again;
a conflicting kickoff rejects. An unconfirmed attempt is deliberately not
replayed: inspect the recipient/history before deciding the next action. Receipt
persistence and Session admission are not one transaction, so an interrupted send
can remain unconfirmed even if admitted. There is no automatic retry worker or
claim of exactly-once execution. `accepted` means admission only—not applied,
started, successful, or done—and existing Session queue/recovery semantics remain
unchanged. A delivery failure leaves the assignment intact.
