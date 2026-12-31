# Connections and BOT configuration

Project settings separates two responsibilities:

- **Connections** (`/projects/<projectId>/settings/connections`) manages platform
  selection, existing connection reuse, private credentials, connection status,
  connect/disconnect and WeChat QR login. Connections are transport only. Multiple
  BOT packages may share one connection without merging or granting permissions.
  Discord's read-only saved access remains available on Discord connections; group
  discovery remains platform-specific, not a universal Discord/QQ permission API.
- **Bots** (`/projects/<projectId>/settings/bots`) shows registered source locations,
  deployment revisions, previous revision metadata and pending exact permission
  facts. It is not a binding editor. The existing Bots route and retired Discord
  review warning remain available. The old `/settings/channels` shortcut now
  redirects to the Default Project's Connections page.

The Connections page keeps configured connections visible as cards across all
platforms, with their name, platform and reported health. Configure selects
that exact connection and scrolls/focuses its detail form; credentials and
connect/disconnect actions remain in the detail form, not on the cards. Create a
new connection is a separate entry with an explicit platform choice. The
compact private card used during chat setup retains its platform/reuse selectors.

Workflow Connection node details link to this page with the current Project and
exact connection ID (`?connectionId=...`), for both BOT bindings and receipt sinks.
The settings list must still authorize and resolve that ID. A removed or foreign
connection shows an unavailable notice without selecting another connection;
following a link does not start a connection or change a deployment.

Both pages link to the current Project's chat. This is navigation, not an automatic
configuration request or deployment. Describe the BOT and registered source folder
in conversation. Behavior, tools and bindings remain authored in `BOT.md`,
`bot.json` and their companion files. Use the existing `bot_package` workflow to
review and explicitly approve the exact content and permissions before deployment.
Editing source files or connecting a platform does not publish a BOT revision.
See [directory BOTs](bots.md) for the source contract and deployment lifecycle.

## Private credentials during chat setup

The existing `bot_setup.open` tool can invite an authorized owner/administrator
**Web chat** to a scoped, expiring private connection card. Its fields submit to
the authenticated Project API, not the model or ordinary conversation history.
Main and paired Child desktops can use both the card and Project Settings → Connections.
In addition to HTTPS and loopback, the card accepts the exact desktop Project endpoint
on a trusted LAN/VPN approved during pairing. HTTP does not encrypt credentials;
prefer HTTPS. The card is not an ordinary `ask` reply.
Do not request secrets in chat, ordinary questions, tool arguments, BOT source
files, or invite URLs. QQ and Discord conversations cannot open the private card;
continue credential entry in the owner's Web client instead. No channel owner
role is promoted to Web management authority by this flow.

The card's Done action only closes the invitation; it does not prove readiness or
approve deployment. Cancel does not undo already saved connection changes.
Refresh authoritative status after uncertain mutations rather than replaying them.
Switching from Connections to Bots unmounts credential inputs and clears unsaved
private drafts; returning requires a new connection selection. No running
connection, credential or BOT deployment is changed merely by navigating these
settings pages.

## Fixed platform conversations and common receipts

Enabled Project connections record platform-delivered message-create inputs into
fixed `channel-inbox:` sessions before business sender admission,
BOT selection, trigger evaluation, processors, attachment downloads or replies.
This includes unbound inboxes, not only inboxes assigned to a BOT.
QQ, Feishu, supported Discord locations and WeChat use the existing receipt path;
there is no collector BOT or additional message database. BOT
participant/tool/output restrictions, privileged platform intents and what the
platform chooses to deliver remain execution/transport boundaries. QQ messages
not pushed by QQ cannot be recorded. Discord verifies the connected Bot's live
visibility and public-thread ancestry without inventing sender or participant
permission for a receipt; private threads and unsupported conversation types
remain closed. Recording a sender never makes that sender an Agent participant.

The host records versioned source metadata: Project, connection ID, platform,
conversation type and stable ID, plus verified parent/guild/DM information where
applicable. Names are display-only; sender identity is recorded on each message.
Projects, connections, groups, DMs and threads have separate identities. Feishu
platform topics use their verified root and outer group rather than merging their
messages into the group conversation. Source metadata survives both JSONL and
SQLite persistence. Reviewed legacy identity migration preserves old history without
fabricating missing ancestry; the next real adapter receipt fills source metadata.
Old bounded discovery observations are not silently backfilled as trusted inbox
history.

These inboxes appear in the Web conversation inventory with a **passive inbox**
suffix. Owner Web history remains read-only (no send composer). A bound BOT
processes newly admitted platform inputs and records its replies in that same ID;
it does not create a parallel `bot:` conversation. Unbound receipts never start
an Agent loop. Common receipts are recorded once, before policy admission;
all original incoming messages in the same group inbox are background for an
admitted turn, including those received while unbound or under earlier bindings.
They are not replayed as requests or commands. A receipt grants no authority to
its sender. The current binding does not inherit private tools, tool results or
execution context from a previous binding. Media access and processing still
require authorization; a recorded attachment reference is not a download grant.
Context epochs may change without changing the logical conversation ID. See
[channel identity migration](channel-session-migration.md) for existing histories.
They are excluded from automatic learning. In an ordinary owner Web chat, type
`@` and choose the inbox by its name. The existing session-reference mechanism
inserts the correct Project/session reference without requiring hand-entered
platform IDs or another test message in the group. Referencing does not notify
the channel, read its entire history automatically, grant permissions, or deploy
anything.

Attachments retain bounded metadata references: native file/attachment keys,
MIME/size when provided, or a message-local attachment index and HTTPS origin.
Signed URLs, URL paths/query strings, local files and embedded image content are
not downloaded or included in the passive record. A reference does not promise
that the platform will still make an attachment available later. Rich text is
extracted without running processors or model-based transcription. Message edits,
deletions, missing platform events and earlier platform history are not backfilled
into this inbox implementation.

Unlike the old 20-message discovery preview, the real inbox is append-only durable
history and has no automatic seven-day expiry or model-driven compaction. Disk
usage grows with receipt; the owner must manage retained histories. Native message
IDs deduplicate per inbox across concurrent delivery and restart. Recording is not
an exactly-once inference guarantee: a crash after archival but before processing
leaves the message in the inbox and does not automatically retry it against a BOT.

## Assigning a referenced inbox in owner chat

The owner-only `bot_package` workflow now supports:

1. `create` can create a new Service BOT in a new registered local source
   directory and publish it with zero subscriptions. Existing directories are
   never overwritten. A failed publication leaves source for inspection/retry.
2. Optional `source` inspects BOT identity, config path, inherited grants and a
   host-recorded `channelSessionId`. It returns no source revision and is not a
   preflight requirement. It supplies binding/subscription addresses; never infer IDs from message text.
3. Use ordinary `write` to edit the existing BOT's BOT.md/companion JSON bindings,
   subscriptions and explicit permissions using the host-provided addresses.
   Preserve other listeners; copy nothing to Connection or Workflow. There is no
   public `link` or `assign` action.
4. `reload` reads current source, validates and applies that snapshot under current
   authenticated owner authority. No revision arguments or separate native approval
   are required. Edits after the read are excluded; reload again to apply them.
   Live scope validation and publication exclusion still run. Reload does not mean
   restarting the host process.

Assign admits the selected conversation by default, without a second sender
list. QQ/Feishu omit `allowFrom`; Discord defaults to `participants.everyone`
subject to normal platform and restricted-tool policies. Explicit legacy sender
restrictions still apply until their binding is changed. Reload validates Project/Connection identity, permissions and conflicts even for
direct source writes. Owner Chat can assign top-level groups/channels and
existing QQ/Feishu private inboxes, and to existing WeChat private inboxes for a
Personal BOT only. Only an explicit @mention of the receiving BOT can trigger
ordinary group inference on QQ, Feishu or Discord. Replies alone, managed topics
and legacy `trigger: "all"` do not qualify. Private messages and independent
observation subscriptions are unaffected.
Discord direct inboxes and exact
threads are not assigned through this flow. A verified thread may only supply ancestry for an
explicit parent-channel rule with `inheritThreads:true`.

Disabling a binding stops inference/output, not common receipt. Transfer from
BOT A to B requires publishing A's removal before B's reload; single-owner
validation remains enforced. All selectors stay in BOT.md/its companion, not
session metadata, Connection config or a UI database. See
[Connection storage](connection-migration.md) before starting with existing Project files.
Older Connection documents are rejected, not migrated.

Only new, nonduplicate arrivals eligible for the current assignment may reach a
BOT. Arrival-time assignment generations are checked through policy selection,
normalization and Session admission; observations cannot reopen ordinary handling
for an unassigned or duplicate arrival. Changing an observation policy while
capture awaits also cannot classify that older arrival under the new revision.
Each changed deployment has a durable activation generation. QQ/Feishu execution
starts a fresh physical context on generation changes (including reactivation or
transfer), while old execution segments remain explicitly readable. Discord keeps
its live epoch/thread/audience boundary, using the activation generation as part
of that epoch. Group receipts remain background across these changes; no past
message is resubmitted as a new request. Reprocessing older inputs requires an
explicit owner request and the existing read/publication permissions.

Service publication fences affected active contexts without waiting for a provider
to finish. Inference/tool snapshots and unforgeable in-process output leases
revalidate live authority; queued output is checked again by the real delivery
path and immediately before transport requests. Revocation cannot retract bytes
already accepted by a platform, nor guarantee cancellation of a remote provider,
but it prevents subsequent sends under the revoked assignment. Personal mode
retains its quiescent publication, ordinary Project Agent role tools and exact inbox assignment. Its responses and user questions also carry the original BOT activation
plus Workflow execution generation. Pause/re-enable or redeploy (even back to the
same source bytes) cannot revive queued output; adapters recheck immediately
before network sends, including SDK/token/upload/per-chat-queue waits. New input
retires a stale active Personal context rather than renewing that context's lease.

## Discord parent-channel subscriptions

Reuse the existing source schema instead of writing one binding per public post:
`target.kind: "channel"` selects the exact forum or ordinary text parent,
`inheritThreads: true` covers its permitted public descendants, and one
`subscriptions` entry selects that binding ID. No `"*"` ID, recursive wildcard,
new permission system or generated per-thread bindings are needed. For example,
with **synthetic IDs only**:

```json
{
  "tools": [],
  "bindings": [{
    "platform": "discord",
    "id": "00000000-0000-4000-a000-000000000001",
    "botInstanceId": "registered-service-connection",
    "botUserId": "900",
    "target": { "kind": "channel", "guildId": "100", "channelId": "405" },
    "enabled": true,
    "trigger": "mention",
    "participants": { "everyone": false, "userIds": ["500"], "roleIds": [] },
    "tools": [],
    "readDomains": [],
    "inheritThreads": true,
    "manage": false
  }],
  "subscriptions": [{ "platform": "discord", "bindingId": "00000000-0000-4000-a000-000000000001" }]
}
```

Use trusted directory/source metadata for actual IDs, not user message text. In
owner chat, a reference to a received public thread can prepare the same rule with
optional `bot_package` source inspection followed by ordinary `write` and `reload`.
The parent address comes from host-verified metadata; source must explicitly say
`inheritThreads: true`. Do not promote exact thread references silently.
Existing child bindings are not silently promoted to
parent rules, and repeating parent preparation from a sibling thread reuses the
same parent binding rather than creating another per-thread entry.

This selects **newly delivered events after activation**, including new events in
already-existing public threads. It does not enumerate, scan, replay or merge old
posts. Forum parents are assignment containers, not direct message destinations.
For ordinary text parents, their own new messages follow that binding's policy
as well; their public threads still have independent contexts. A thread under
another parent, connection or Project does not match. Private threads remain
unsupported and platform visibility, participants, live send/history checks and
exact revision and live publication checks remain enforced; no extra approval is added.

Subscription/configuration UI displays the **parent-channel rule once**, with its
inheritance semantics, not one row for every runtime thread. Each received post
still has a distinct passive inbox and execution/memory epoch underneath. This
presentation does not delete history or alter the ordinary conversation list.
Raw exact-review facts retain the real parent and permissions; they are not
hidden to make the UI smaller. Disabling/revoking the parent rule covers all its
children, and a new activation generation prevents old thread context or in-flight
output from crossing the authorization boundary.
