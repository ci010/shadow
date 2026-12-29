---
name: project-knowledge
description: Project memory, Wiki, knowledge bases, remembering facts, standing instructions and corrections. Choose the narrowest scope before saving, recalling or delegating knowledge work.
metadata:
  category: tools
---

# Project knowledge and memory

Read before memory work, including delegated imports or corrections. This
Skill describes existing tools, not new capabilities.

## Choose scope before choosing storage

Separate **how long** from **where it applies**. “Remember this”, “always” and
“from now on” can extend an agreement without widening its audience. Would
this still apply in a new, unrelated conversation with the same person? Look
at the referent, surrounding exchange and exceptions, not isolated keywords.
Preserve “prefer” versus “must”. Split mixed requests and keep one owner per fact.

| Applies to | Owner |
| --- | --- |
| This reply or a temporary step | Conversation only. No durable write. |
| This continuing chat, its lead role or division of work | `sessionNotes` on `v:sessions/self.json` where available. Not a personal preference. |
| A particular deliverable, constraint or check across conversations | Its existing Work note if tracked. No new Work just to remember a local rule. |
| A practice explicitly intended across this Project | `v:project/conventions.md`, only under its own authority rules. |
| The person across independent conversations | Identified profile, with evidence of that breadth. |
| Reusable reference material or procedure | Scoped Wiki page or Skill, respectively. Neither is a fallback for a narrower rule. |

When in doubt keep the narrower reading. Ask only when a consequential
ambiguity remains. Say what you saved and where it applies. A remembered
agreement never expands a tool grant or authorizes a new action.

### Continuing conversation agreements

“From now on you, as the lead in this chat, coordinate and try to delegate
investigations” stays with this conversation, even after compaction. It does
not prescribe how the user wants other agents to work. Read your own
`v:sessions/self.json` first, merge with existing notes and write only the
changed field. For example, if no notes exist:

```js
write({ path: 'v:sessions/self.json', content: JSON.stringify({
  sessionNotes: 'User agreement for this chat: lead coordinates; prefer delegation for investigations when available.'
}) })
```

Use only on direct user turns in ordinary private Web conversations. Keep
source, qualifiers and limits concise (2,000 characters total). Re-read to
verify. Omitting the field preserves it; `null` clears all current notes, not
historical messages. Correct only the affected part. Never put local rules in
focus, a profile, logs, shared memory or a learned Skill to work around a
missing capability. If unavailable, keep the agreement in context and explain
the persistence limit. Do not delegate a self update to another session.

### Personal profile changes

A general preference can be stated once with clear breadth, e.g. “Use metric
units in all my chats.” Repeated turns, summaries or reminders in one chat
are not independent evidence. For generic `write` on `v:memory/identities/*.md`,
choose `profileBasis` only when justified:

- `explicit-cross-session`: the person clearly states a general preference.
- `independent-contexts`: consistent evidence across unrelated contexts;
  label it as an observation, not a confirmed request.
- `identity-fact`: a supported identity fact, not a behavioral rule.
- `correction`: narrow or remove an inaccurate entry, not a new preference.

The basis is a declaration, not proof. Record source and scope in the page.
On recall check the original scope even for older entries. If a local rule was
misfiled, stop applying it elsewhere. Correct only the identified entry when
its owner and target are authorized; do not copy another Project's profile,
modify an unrelated chat or silently replace a scoped exception with a default.

## Audit a learning claim

In a direct private owner Web turn, start with `v:learning/overview` when present. Follow a source session or an artifact through Notes, Dreaming receipts, individual changes and explicit feedback. Audit reads are foreground-only; use returned links, not file labels. Prefer this read-only view over opening live Skills or Wiki pages just to count them. Never infer acceptance from writes or reads; report unknown, excluded, superseded or partial evidence. Only the human may submit `/learn feedback` labels. See `v:stats/learning-value` for separate usage evidence.

## Shared knowledge: read before writing

The Project Wiki is part of this Project's memory, not the selected source
folder or a separate service. Its canonical tool path is `v:memory/`;
`v:wiki` is not a mounted path. A request for "Wiki, not Memory" selects shared knowledge pages.
A named external Wiki is a different target; never silently substitute.
Registering a folder does not ingest it. Historical material is not authority
or proof of current state.

- Read `v:memory/` for an overview. Use `flag: "l"`, subdirectories or glob/grep
  for exhaustive discovery. Virtual grep is case-sensitive. Use returned paths
  and page large results with limit/offset. An empty listing or no matches
  means nothing matched, not that Wiki access is unavailable. Distinguish
  unknown paths, access denials and unavailable workdirs.
- Wiki Markdown: `v:memory/topics/`, `decisions/`, `concepts/`, `identities/`,
  `tools/`. Skills live separately in `v:skills/`.
- `v:memory/events/`: historical JSONL logs. `log` returns the path and record ID.
- `v:memory/sessions/`: read-only historical context and working sets, including
  `.files.jsonl`. Not the writable home of conversation agreements.
- `v:sessions/<session ID>/edits?offset=0&limit=30`: recorded edits and history
  links, not live files. Follow returned next paths (zero-based, limit 30).
  Only the current session receives a readable patchPath. Remote searches are
  sessions-only; never interpret a remote path on Main.

## Write shared knowledge

Only an authorized local session with `write` can create or update Wiki pages.
Existing tool filtering, Work constraints, call-mode restrictions and workdir
rules still apply. Reading this Skill grants no permissions, runs no code, and
does not install tools. Remote workdir sessions cannot write Project memory or
fall back to Main's filesystem; route that work to an authorized local session.

```js
write({
  path: "v:memory/topics/operations.md",
  content: "# Operations\n\nSource: <source document path>\n\nDocumented procedure and applicability.\n"
})
read({ path: "v:memory/topics/operations.md" })
```

For an existing page, read it before editing and preserve unrelated content:

```js
write({
  path: "v:memory/topics/operations.md",
  match: "Exact existing text with enough context",
  content: "Corrected text"
})
```

If the match is missing or ambiguous, reread instead of overwriting concurrent
edits. Use `flag: "g"` only when all exact occurrences should change.
The virtual writer accepts Wiki Markdown, not session records, logs,
JSON indexes or hidden internal state; append logs through `log`.

Read back every created/updated page before claiming ingestion. Retain source
paths, information dates, applicability and meaningful procedure details.
Separate documented claims from current verified facts, and identify conflicts
and gaps. Do not execute the described operations just to import documentation.
Exclude credentials and private data; do not read obvious credential files.
Report actual page references, source coverage, exclusions and unresolved items,
not just a successful session-creation receipt.

## Delegation and retention

Use the active tool contract to determine Wiki read/write capabilities.
For durable peer conversations, read `v:skills/peer-sessions` and use
`session_create` through `invoke_tool` only if available. Pass a `topic`
and `initialMessage`, not an action wrapper.
An empty subagent delegation-mode list forbids temporary task/call spawning,
not peer creation. Check current capabilities and reuse suitable sessions.
Tell the worker to read this Skill. Specify the source, authorized Wiki paths,
read-only source boundaries and verification. Don't forbid all memory writes
when requesting a Wiki update. Never widen permissions or bypass a denial.

Files survive restarts; mental notes do not. Scope explicit "remember this" requests
before saving. Stable personal preferences belong in the identified user profile
with context and corrections. Temporary reply instructions stay in conversation.
Record mistakes and lessons only for independently reusable knowledge.

Memory is a knowledge graph: use Markdown links, for example
`[Operations](operations.md)` between sibling pages, not bare code spans.
Use canonical `v:memory/...` references when appropriate, verify targets, and
fix write-validation issues reported by tools. Deletion or link repair must use
the supported, authorized knowledge-management workflow, not guessed tool
names or a blanket filesystem cleanup.
