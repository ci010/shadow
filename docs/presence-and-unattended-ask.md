# Client presence and unattended Ask

Presence is advisory, never authentication, approval, or evidence that a person
read a question. `UserPresence` (`src/sessions/presence.ts`) aggregates independent
client reports. The host shares this registry across its Project runtimes.

## Collection and identity

- Each mounted application gets a random client UUID. A 15-second heartbeat sends
  visibility, focus and age since the last trusted pointer/key/wheel/touch event.
  Focus, visibility changes, synthetic events and heartbeats do not count as input.
  No keys, text, mouse coordinates, application names or screen contents are sent.
- Electron's owning-window/main-frame-only IPC samples `powerMonitor` system idle
  seconds and coarse lock state. macOS/Windows lock/unlock events supplement the
  idle-state query. Unsupported/unknown lock state remains unknown. No global
  keyboard hooks are installed. Browser clients do not claim OS idle capability.
- A fresh report travels over the current Project's live WebSocket or falls back
  to `POST /api/chat/presence` for that Project. Samples are never replayed on
  reconnect. Web channel authorization and `allowFrom` apply. The server resolves
  the device from the authenticated request or socket ticket, not from IDs in
  the body. Web clients report for the same owner (`web:web-user`). Other
  channels without reporters remain unknown.
- Native OS samples from Main and approved Child desktops also inform a
  separate, anonymous [device occupancy](tools-and-automations.md#device-inventory-and-occupancy)
  snapshot. It expires after 45 seconds. Neither a connected execution node
  nor a browser or phone viewing Main establishes activity on that computer.

Any fresh active client wins, including Windows activity while a Mac is locked.
Freshness is 45 seconds. Activity means system idle under two minutes (unless
locked), or a visible/focused client with trusted input within two minutes.
All known clients must positively support away (locked, or supported unlocked
system-idle state at least two minutes) for the aggregate to be away. Hidden Web,
missing capability, disconnected/stale clients and no clients are unknown.
One unknown client prevents the away shortcut, but never the fixed deadline.
Stale clients remain conservatively unknown until host restart; there are at most
128 client entries per principal. Capacity eviction marks the principal incomplete
(unknown unless a retained client is active), never all-away. Reloads get new IDs.
Reports are client assertions, not tamper-proof human attestation.

## Waiting policy

For **user-recipient** requests only, the default fixed wait is ten minutes and
continuous confirmed-away grace is thirty seconds:

```json
{
  "tools": {
    "unattended": { "timeoutMs": 600000, "awayGraceMs": 30000 }
  }
}
```

Both values are integer milliseconds, 1..2147483647; `timeoutMs: null` disables
both automatic expiry and away shortening. Explicit existing
`SessionConfig.yield.timeoutMs` takes precedence, then `tools.yield.timeoutMs`,
then `tools.unattended.timeoutMs`. In particular an existing explicit `null`
continues to mean infinite waiting; merely omitting `tools.yield` uses the new
finite default. An explicit empty `tools.yield` object retains its existing
schema default of `null`. Removing a session override returns to global policy.
Policy is captured at opening, so editing configuration affects future requests.

Unknown and active users get the same fixed deadline; activity does not extend
it indefinitely. Away must be continuous; active/unknown resets the away grace.
Away is sampled by a backend timer (up to one-second granularity), never a
frontend countdown. Closing the frontend cannot disable the fixed deadline.
Existing question-discussion timeout pause remains respected. Parent-recipient
and authenticated A2A caller waits retain their existing policy and never consult
presence. Host-specific owner confirmations retain their explicit timeout, but
also fail closed rather than authorizing on timeout.

## Inline clarification rounds

In a direct Web conversation, the root `general` agent gathers questions before
interrupting the user. It asks together about independent issues the user can
answer now, then asks a later round only when an answer or newly discovered
blocker calls for it. Use `ask({questions: [{content, options}, ...]})` for one to three questions.
A text question has two suggested choices. A visual question pairs two to six
unique labels with the same number of images in order, for example:

```json
{"questions":[{"content":"Which layout?","options":["Canvas","Reader","Studio"],"images":["uploads/mock/a.png","uploads/mock/b.png","uploads/mock/c.png"]}]}
```

Save each candidate under the current session's `SHADOW_SESSION_DATA_DIR/uploads/`
with a fresh name (PNG, JPEG, GIF or WebP, up to 5 MiB and 25 MP each). Refer to
it with a forward-slash `uploads/` path, not a workspace path, URL or base64.
Existing private media access applies on Main and Child clients. LayerFS media
is not supported. A thumbnail opens a preview; a separate choice button answers
with the exact label, not a copy of the image. History references those files;
removing or replacing them affects previews, not the recorded label.
The chat composer still accepts a custom answer. Multiple questions appear in one numbered list with a shared answer
count. The composer targets the first unanswered question unless the user picks
**Custom** on another row. Answers are staged until the user submits the complete
round.
The sidebar question mark indicates a pending answer, not the entire period in
which the agent is clarifying. After settlement, the agent can investigate,
continue its work, or open another round without an explicit mode switch.

These are input requests: a choice or free-text reply doesn't grant permission.
Protected decisions and host confirmations retain their existing flows. Child
agents such as `sub` still use their ordinary Ask flow to ask their stored parent
as needed; the rule to gather questions into user-facing rounds doesn't apply to
them. Waiting for an external system still uses follow-up, and finishing a round
doesn't mark the underlying work complete.

## Settlement, history and limits

`YieldManager` is the sole decision settlement authority. An unanswered human
request records the existing `closed.reason: deferred` and returns a
`YieldContinuation` with `approved: false`, the original reference, and its
blocked/unaffected scope. No `option`, human answer, or default approval is
invented. The agent may investigate or do already-authorized unaffected work;
the action needing the decision stays blocked. Without a durable journal, expiry
fails with `unavailable` rather than manufacturing a receipt.

Ordinary input expiry records a failed `input_request` close (not an answer).
The Ask tool returns `{kind:"input",status:"unavailable",reason}` for an inline
round (legacy `kind=input` also returns `approved:false`), not fabricated user
text. Cancellation still follows its existing abort path.
Micro App owner testing confirmations no longer auto-continue after sixty seconds.

Existing pending phase/request-ID guards serialize human replies and expiry
before awaiting persistence. Whichever settlement starts first owns the request;
late/replayed IDs cannot settle a replacement. A journal write failure does not
resume with approval. Existing JSONL and SQLite decision/input fact formats are
reused, including readers for historical timeout answers; no data migration or
rewriting historical human/timeout provenance occurs. Live waiters/presence are
not restored on process restart; old openings are history, never authorization.

Automated coverage: `src/sessions/presence_test.ts`,
`src/sessions/unattended_test.ts`, `src/channels/web-presence_test.ts`,
`app/src/presence_test.ts`, and `desktop/src/presence.node-test.ts`.
Native tests use synthetic powerMonitor events; real macOS/Windows lock/sleep and
cross-device network recovery still require device testing. Mobile/native wrappers
without the desktop API use browser-only evidence.
