# Using Shadow

Shadow is a personal, local-first agent. Its web UI and Electron window connect
to the same Node backend; Electron provides setup and native-window controls, not
a separate agent implementation. The [architecture reference](architecture.md)
explains the implementation and its limitations.

## Desktop setup

The recommended first-run path is **Get started → Connect a model service →
Start chatting**. You do not need to choose a deployment role or data directory:
Shadow defaults to running the workspace on this computer (Main), with local
execution enabled, and uses its saved data directory or the default `~/.shadow`.
Initialization runs automatically rather than asking for a separate confirmation.

The model-service step contains the real provider connection form, including
GitHub.com / GHE.com Copilot login, API-key providers, and local endpoints. The
backend starts for setup, but the wizard remains unfinished until the connection
is ready and you choose **Start chatting**. Already configured installations can
reuse their connection after a readiness check.

**Advanced settings (optional)** on the welcome page keeps the less common choices:

- **Choose a different data folder** opens the directory page. Keep the suggested
  path, enter another full path, or browse. No existing data is moved or deleted.
- **Also run tasks on this computer** controls Main's local execution capability.
  The choice is saved with setup progress and reused when Main launches or
  restarts. It is not a local-model/provider setting.
- **Connect to an existing workspace** selects Child for an additional device.
  Child executes supported remote tasks for an existing Main; it is not another
  independent workspace. It does not show a redundant local-executor toggle,
  and pairing still requires explicit execution consent.

With local execution turned off, Main still runs the model/session loop and
manages its data. Agent local commands, inline Node scripts, executable tool
imports (including MCP and browser tools), and local Quick Action runs are
blocked. Existing Quick Action definitions are retained. Supported remote
execution requires an explicitly selected Child workdir/capability; merely
connecting a Child does not automatically relocate a local session or make
every tool remote-capable. Unsupported tools report an error instead of
silently executing on Main. Remote inline Node scripts and remote leaf-call
execution remain unsupported.

This is a task-execution capability setting, **not an OS sandbox** or a way to
run the model on Child. Main retains file/network operations, installed
fixed-purpose search helpers, and provider/auth/channel infrastructure. Owner
configuration changes may still perform MCP discovery; agent-initiated virtual
MCP configuration writes are blocked before executable discovery.

There is no separate local-capabilities or initialization confirmation page.
Unfinished older setups retain their saved role, directory, and execution
preference. Setup retries continue from the saved stage; even a legacy launch
stage checks the provider connection instead of treating the former information
page as completed authentication. An older Desktop without the provider-setup
runtime command must be updated; setup does not silently skip the connection.

## Import a GitHub Copilot session

In **New conversation**, open **Import sessions** next to Attach files.
Choose the source and click **Scan sessions**. Check the **Destination project**
(defaults to the current selection), then click **Import**. You can choose a
different Project right in the dialog. No Workspace mapping, draft or message
selection is required.

Each supported session becomes an ordinary chat in the destination Project.
Open it from the sidebar or search its title with **Open session**
(Ctrl/Command+Shift+R). The sidebar has the same recent-chat limit as usual.
Older messages are in the previous history segment. When you send a message,
Shadow continues the same chat with one handoff containing the Copilot origin,
a reference to earlier history and a bounded excerpt of recent messages.
Import does not call a model, replay tools, or restore approvals.

The **Source directory** field starts at `~/.copilot/session-state` on the
selected device. A desktop with a matching installation identity preselects
itself. You can scan without browsing. The tilde resolves against
the account running Shadow on that device, including on Windows. Edit the path
under that home directory to use another session-state location. Switching
devices restores the default path. A web client
without a reliable device identity needs an explicit device choice. Automatic
Child access requires an online compatible Child advertising import support
and opted into device-home reads; an unavailable Child never falls back to Main.
For another location or an older device, browse on this client and choose
`.copilot` or `session-state`, or choose one UTF-8 `events.jsonl`.
Use a finished, stable copy. GitHub
[documents local App and CLI storage](https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/session-data)
under `~/.copilot/session-state/` and [describes the per-session file for CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference).
The device reader prefers each nonempty `events.jsonl`. For missing or empty
logs it checks the adjacent `session-store.db` **on the selected device** when
the source directory is named `session-state`. Session IDs are matched to the
session subdirectory names. **Partial history** means only nonempty user and
assistant text could be recovered from `turns`, ordered by turn index and row
ID. Reconstructed JSONL preserves the available timestamps and turn indices;
its line numbers and checksum describe the reconstruction, not an original
log. There are no invented tool calls or missing replies. An ID with neither a
log nor usable turns is reported missing. Index and log snapshots are distinct;
an original that becomes available later can be imported alongside the earlier
partial archive.

The index is read-only. When needed, an active WAL is read using a temporary
local snapshot. The whole database is never uploaded. A missing/incompatible
schema, an unstable snapshot, a legacy Child or an index over 512 MiB including
WAL can leave recovery unavailable. The index reader supports up to 50,000
session IDs and up to 50,000 rows / 32 MiB per reconstructed session. Check
warnings and retry from a stable source. **Choose folder** is log-only:
it sees nonempty session folders exposed by the browser, never SQLite rows.
There is no GitHub connection or guarantee for other App versions, regular
Chat, IDE data, cloud-only sessions, or other Copilot products.

**Check for sensitive data first.** Scanning lists sources without creating
chats or registering directories. Import sends logs, optional `workspace.yaml`
and eligible reconstructed turns to Main for verification and storage. These
can contain secrets and tool output. Only import sources you trust.

For device imports Shadow reuses or registers an existing directory on the
source device as a Workspace in the destination Project. It checks the session
start `context.cwd` and top-level YAML `cwd` or `git_root`, not a tool's cwd.
The normal picker and Project ownership checks apply. Client uploads have no
verified source device: they can reuse a unique exact match but cannot grant
access to new directories. Missing, conflicting or unavailable directories
leave the chat without a Workspace and are reported. No repository is copied.

Each chat is saved independently. Cancelling keeps saved chats and registered
Workspaces. Retry failed items, or import the same sources again. An identical
snapshot reuses its live chat without resetting later messages. A device scan can
fill in a missing Workspace before the chat has been continued. To convert an older
archive-only import, import the same source into the same Project again. A
changed log, folder key, workspace metadata or standalone upload can produce
a separate chat.

Chat history includes recognized user and assistant text in source order
(up to 65,536 characters per message, skipping lines over 16 MiB), not generated
prompts, tool executions or attachments. Files without recognizable dialogue
cannot become chats. Source snapshots, including unrecognized records, are
retained separately in the Project's `state/session-imports.sqlite` for audit
and deduplication. Deleting a chat does not remove that snapshot, the original
files or Workspace registrations.

### Import through an Agent

In a direct private owner Web conversation, ask the Agent to preview or import
local Copilot history. The dynamic tool `v:tools/session_import` uses the same
Project archive as the dialog. Its destination **always** comes from the calling
session, including Default. No `projectId` argument is accepted. Start in another
Project to change the destination. Commands below are example `invoke_tool`
payloads, not shell commands:

```json
{"name":"session_import","args":{"action":"discover"}}
{"name":"session_import","args":{"action":"preview","device":"<nodeId>"}}
{"name":"session_import","args":{"action":"status","previewId":"<previewId>"}}
{"name":"session_import","args":{"action":"import","previewId":"<previewId>","confirmed":true}}
{"name":"session_import","args":{"action":"list","offset":0}}
```

`discover` returns device availability and the default path without scanning.
`preview` requires an exact node ID or unique name. Optional `path` overrides
the default. Preview reads private logs and recovered turns into temporary storage on Main and
returns counts, source identifiers and folder hints, not message bodies. Review
these before asking the Agent to confirm import. `confirmed` is the Agent's
explicit commit flag, not a separate host approval dialog. The receipt is
session-bound and temporary (15 minutes, up to 32 batches per Project runtime).
`import` checks the same input again; changed sources need a new preview.
Import creates ordinary chats and automatically reuses or registers source
Workspaces as described above. The optional compatibility parameter `mappings`
can only reference existing Workspaces in this Project. `status` and `list`
accept a zero-based `offset` for pagination. Reusing a receipt skips completed
items. The result includes the native `sessionId` for each imported chat.

## Desktop applications

In an authorized owning Web conversation, the assistant can initialize the built-in
`agent-desktop` source on Main (if local execution is enabled), or on a selected
Child workdir with an explicit Child-local desktop grant. This grants broad
logged-in-user desktop capability within OS permissions: applications, screenshots,
input, clipboard and application launch, not access isolated to a bound window.
Shadow and browser windows are not excluded. Consequential actions still need
existing user confirmation. Screen/clipboard content can reach the configured model
and normal tool history; do not assume automatic redaction.

Calls are serialized on this host. A cancelled/lost dispatched result is not replayed;
when its completion is unknown, desktop actions are blocked until the user checks
and reconciles the desktop, ensures activity has stopped, and restarts Shadow.
Normal completed calls do not require recovery. See [desktop use](computer-use.md)
for access, privacy and lifecycle details. Browser-specific tools remain unchanged.

## Live connection

In **App settings > Live connection**, configure the no-message timeout
(45 seconds by default, 30–600 seconds) and the WebSocket subscription
confirmation timeout (10 seconds by default, 1–120 seconds). Heartbeats count
as messages. Preferences are stored on this client only and take effect the
next time the corresponding timer starts. **Restore timeout defaults** saves
the original values without forcing a reconnect.

## Language

Choose **English**, **Simplified Chinese**, or **System language** using the
language selector in the window header, mobile navigation, or
**App settings > Language**. The selector is also available on browser/mobile
login screens and in desktop setup and recovery, before a backend connection
is established.

The default follows the browser/device language preferences, using the first
supported English or Chinese language and falling back to English. Chinese
variants currently use Simplified Chinese. Changing the selection updates UI
copy, accessible labels, and date/number formatting without reloading or
discarding unsent input.

The preference is saved locally for this browser profile and app origin, not
in a Project or on Main. Other tabs at the same origin synchronize the choice.
If local storage is unavailable, the app reports that the choice cannot be
saved but still applies it to the current window. UI language does not alter
agent responses, prompts, conversation history, filenames, or original
provider/tool output.

Messages between conversations identify their direction explicitly: **Received
message** (or its request, progress, handoff or acknowledgement intent) names the
source conversation; **Send to** names the target. An outgoing message retains
its delivery status: **Queued** is not completed work, and **Recorded silently**
does not wake the recipient.

## Unread replies

The conversation list counts final assistant replies after your last read position, tracking the latest 100 per conversation. Opening a chat with unread replies takes you to the first unread reply. As you read down, seeing a reply marks it and all earlier replies read. Use the unread count button to jump to the latest reply and clear the backlog. Scrolling back never restores unread counts. Hidden tabs, streaming previews and tool activity don't count.

Reading a reply on your computer also marks it read on your phone, and vice versa. Desktop, approved Child devices and paired phones share the same owner's progress through Main. If two devices read different amounts, the furthest position wins. Offline changes sync after reconnection. On upgrade, only locally read replies that still match the conversation's tracked history are imported. Scheduled results also sync, but reading one run never clears another.

For a scheduled automation that starts a fresh conversation each time, ask Shadow to show every report, show only failures, or flag results that meet a condition (for example, “Only show me new issues that need a release decision”). [Attention](tools-and-automations.md#scheduled-conversations) is off by default. Each Project groups the latest 100 flagged results per automation into one shortcut in **Pick up a conversation**. Its count is the number of unseen results. Selecting it opens the newest unread run, not necessarily the last run. Seeing that result card marks only that run read. The shortcut disappears when the count reaches zero; the runs remain in automation history.

## Replying to a published result

Open a flagged automation result from **Pick up a conversation** or from the run history. Type in **Reply to this result…** and send. Reading the result alone starts nothing. The first send opens an ordinary conversation in this Project, with a reference to the report and your question. This doesn't resume the worker or change the schedule. Later runs keep their own history.

Use **View original run** to check the report, and **Continue conversation** on that report to return to the same chat. A result that has already been read is still eligible. If the discussion was archived or deleted, confirm that you want a new chat before sending. If a workspace is offline, reconnect it and retry. If delivery is uncertain, check the linked chat before asking again; Shadow does not automatically repeat the request.

## Completion notifications

In **App settings > Sounds**, choose a final reply tone and control question
alerts separately. Felt piano is the default. Previewing a tone does not change
your selection of Felt piano, Classic, Wood tap or Glass chime. A main conversation
can sound when a new final reply arrives, even if you immediately read it, or
when a new question needs your answer. Starting a turn, returning to idle,
subagent completions, loading history and reconnecting are silent. Simultaneous
alerts are grouped. Sound preferences are local to this device.

In Electron, a successfully completed conversation turn produces a native system
notification when the Shadow window is not focused (including when minimized).
It names the conversation and Project; clicking it restores the window and opens
that conversation. Focused windows, failed/cancelled turns, internal task/call
agents and replayed history do not produce completion notifications. Bot-channel
conversations (including QQ, Discord and legacy channel sessions) do not trigger
app completion notifications or notification sounds. System
notifications work even when app sounds are muted or have not been unlocked.
Notification sounds remain governed by the app's sound settings; the system toast
itself is silent. Windows notification settings and Do Not Disturb may suppress
the toast. Restart Electron after upgrading to load its native notification bridge.

The web app uses the browser's system notification API. Use the **bell** button
in the app header (also available in mobile navigation), or **App settings >
Sounds > System notifications**, to enable it and grant permission. This choice
is saved for this browser/site, independently of sounds, and no permission prompt
appears automatically. Notifications use the same named completion and click
navigation as Electron, but require a supported browser and HTTPS or localhost.
If permission was denied, allow notifications in the browser's site settings
before enabling them again. The page must remain open and running; this is not
background Web Push for closed or suspended pages.

## Quick Actions and conversation Search

Open an existing chat and use **Actions** beside Search to create reusable
command buttons or import selected npm scripts. Each action saves an explicit
local Folder target; it does not inherit whichever chat is open. Pin the same
action to the Project Board for quick access. Runs expose status, logs, and
Stop, and execute directly rather than starting a model conversation.

Search opens as an overlay without pushing the message view down. Escape or
clicking outside closes it; navigating search matches still scrolls deliberately.
See [Project Quick Actions](quick-actions.md) for execution risks and limitations.

## Projects, folders, and conversations

The sidebar displays multiple Projects at once; there is no global project
switcher. Each Project owns its Home, conversations, memory, bots, automations,
skills, and settings. Provider credentials and paired devices are shared at the
App level. Project isolation is **not an OS sandbox**: permitted host tools still
run with the backend user's permissions.

Each Project shows one recent chat list across workspaces. The **+** next to a Project offers **Open folder** and **Clone repository**. To move or remove a registered folder, expand **Folders** in **Open folder**. To start a chat, use **New conversation** and optionally choose a workspace.

Above the Project groups, **Needs your reply** lists direct chats paused for your input, not agent calls. **In focus** keeps your pins. **Pick up a conversation** puts unread direct chats and flagged automations first, newest unread result or reply first, even if you last wrote more than a week ago. If fewer than four shortcuts are unread, the remaining slots show chats from the past week ordered by your last message. The current chat stays available even if it falls outside those rules. Direct pins and chats awaiting your reply already have shortcuts and aren't duplicated. Each Project heading counts unread automation results and unread replies across these direct chats, including pins, pending replies and chats outside the ten visible rows, even when collapsed. Chats use the same status icon, folder label and last activity time as the Project list. Cross-Project rows also show the Project name on the second line. The displayed time is not the sorting key: a background update can change it without moving a chat up.

Open **Attention** under **New conversation** to read your personal Home. Scroll vertically through one section per Project. Write in the top field to open an editable new conversation draft, optionally selecting a Project first. The draft isn't sent and doesn't include the page's contents. If there's a conflicting draft, resolve it in **New conversation** first.

Home reads each Project separately. Opening or refreshing it never runs an agent. The existing Project organizer can write a short Markdown passage alongside a new or materially changed topic, including notes, steps, conversation references and live status. A passage can discuss a literal prefix such as `web:chat-`, but conversation references must point to the topic’s own sources by number (`@chat[1]`); a raw Web chat ID or link causes fallback to the summary. No extra schedule or model is required. Older topics use the available summary; a changed source hides its old Home passage until reorganized. Follow-up notes, recent chats, pending questions and flagged automation results are drawn from existing records. Project sections are combined on your device for display only. A failed Project can be retried independently.

- **Needs your reply** is reserved for actual pending questions. A blocked note isn't automatically a request. **Jump to update** locates changed items. Expand **Show more** for additional material. Filter by Project or section, search, or use **Only following**. Earlier and reviewed items and snoozed items are outside the default overview. Select a heading to check the underlying record in the side panel, or **Read full update** for a larger reading view. Escape steps back.
- **Follow up** lets you write a draft. Choose a source chat when there are several, then use **Open as draft** to append to the existing composer. Nothing is sent until you send it. If the item changes, review it first. Text not yet transferred is held only in the open Attention tab; copy it before closing the tab. For a note with no available chat, use **Open note** to inspect or discuss it.
- **Follow**, **Mark as read**, and **Remind me tomorrow** are local to this host, Project and client. They don’t mark chat replies read or change a Work record. A changed version of a reviewed item returns to updates. Snoozing moves an item out of the way until local midnight, without scheduling a notification. Following an item is distinct from pinning a chat.

**Project tools** replaces the old Work board. Existing links still open here. Search or create a follow-up note to track one outcome across sessions, edit its current summary, or open completed work. An inferred topic is not a commitment, and a reported completion is not confirmation.

The sidebar no longer recommends four topic groups. Previously pinned groups remain local shortcuts in **In focus**. Only chats still in that Project’s navigation are shown. Older pins without saved chat IDs can still be unpinned. **Hidden** restores hidden entries. Each expanded Project shows up to ten recent conversations directly in its ungrouped list, keeping the current chat within that limit. The sidebar batches activity-driven reordering until updates pause for 800 ms, or for at most four seconds during continuous activity. Chat status and unread indicators update without that delay. Use **Go to session** (Ctrl/Command+Shift+R) to search across Projects. Bot channels and passive inboxes appear in their own sidebar sections, not in this dialog’s recent sessions or search results.

To pin a conversation without opening it, use the pin beside its title in the expanded Project list or in **Pick up a conversation**. You can also hover over a chat and choose **Pin** or **Unpin** next to **Open conversation**. All these controls share the same shortcut in **In focus** on this device. The chat stays in its Project list; use the pin there again to unpin it. Pinning a single chat does not change saved groups.

An independent Web chat started by another conversation can join **Pick up a conversation** once you send a message there. Agent handoffs alone don't qualify. This doesn't promote tasks, automation, inherited histories or channel-bound sessions. For these chats, Attention uses your message time, not the mixed reply index, for recency; their replies don't contribute to Attention unread badges. For an eligible standalone topic the organizer uses host-marked direct Web input for intent. A final answer linked to an uninterrupted direct turn in the same segment can be cited separately as an unverified assistant report. The creator's instructions, callbacks and unlinked answers are not evidence of your intent. A request and an assistant claim alone cannot certify completion: a takeover card needs later human confirmation for that status. The label remains an interpretation, not proof of delivery. Chats linked to Work aren't duplicated as separate topics.

**Attention feedback** is optional. Open the feedback icon beside **Pick up a conversation** (or the remaining focus heading) to rate a shortcut, not a reply. Select the same thumb again to undo or the other one to switch while the sidebar remains mounted. Ratings don’t change pins, ranking, Work or model instructions.

The feedback panel shows local totals for today and the previous six UTC dates. Older days are discarded on the next read or update. **Clear** removes feedback for that host and Project and turns counting off. No votes or counts are sent to Main, daily reports or a model. **Copy totals** lets you share an aggregate yourself; it contains no names, chat IDs, message text or request IDs. Votes count actions, not unique people or chats; individual choices are held only in the current view.

Optional counting is off by default. Enabling it counts visible recommendations (at least half the row on screen for one second in a visible document, with a 30-minute cooldown per row in this view), actual chat switches from them, and focus edits. A follow-up requires a new local send matched by request ID to a saved user message in the same chat within ten minutes, at most once per visit. Switching away ends the visit. Commands, retries, other devices, automation shortcuts and current-chat rows added only for navigation don't count as follow-ups. Counts are observations, not a conversion rate or proof of correct grouping.

On desktop, the editor strip groups open conversations, Workflows, and Project
settings by Project. Use this row to switch between open tabs across Projects.
Use the title-bar navigation tabs to switch app-wide pages, including Settings.

Use a Project's **+** menu to open a folder, clone a repository, or start
from scratch without selecting a folder. **Open folder** is the single entry point
for the in-app directory picker on web, Main, and Child; no native directory
dialog is opened. Choose Main or a paired Child by device name and node ID, browse
subdirectories or go to the parent, or enter an absolute path on that device.
Offline devices remain visible; reconnect and refresh to retry. A Child must be
updated to advertise the owner-folder-picker capability before browsing is enabled.
Opening a folder registers it in the selected Project without creating a chat.
Remote selections are canonicalized and persisted by the owning Child, then
verified for exclusive Project ownership by Main; remote paths are never treated
as Main paths. Cancelling browsing does not register a folder. Child-managed
session storage and its ancestors cannot be selected as Project folders.
**Clone repository** still clones on Main; its parent directory is chosen through
the same in-app browser (Main only), and existing destinations are never replaced.
A folder's **+** starts a conversation in that folder. A new draft does not create a session until its first message is
sent. Drag files or images onto the new chat composer to attach them to the draft without sending it.
On mobile, use the **Project** dropdown above the new chat composer to select or clear the destination without sending. Optional workspaces scroll below the composer. When the keyboard leaves little room, the greeting makes way for the draft and workspace list.
Selecting the Project name expands or collapses its sidebar group without leaving the current view.
Knowledge and project settings remain available
from the sidebar. Opening another conversation from the sidebar (or session quick-open)
closes only the previously selected Conversation tab when its live state is positively
idle and its composer is empty. Working conversations, input/call waits, unknown
activity, unsent drafts/attachments/references, and background work keep their tabs.
Other idle tabs and document tabs are not swept. Closing a tab never deletes the
session or stops its tasks; reopen it from the sidebar.

Desktop top navigation groups open conversation, file/video, Workflow, and Project settings tabs by the Project that owns them. A small project-name chip marks the start of each group. Switching Projects leaves each open tab in its original group; select a tab in another group to return directly to it. Application Settings is in the separate **Global** group. Open tabs are retained while navigating, not across a page reload.

Conversation (including subagent inspection), Knowledge, Project settings,
Workflows, and file/diff documents use the same Project-local editor groups.
Right-click a tab (or press Shift+F10 on it) to **Move to right**, **Move to main area**,
or **Close**. Moving a tab relocates its existing view; it does not fork a session,
change ancestry or execution mode, or create another composer. Subagent inspection
opens on the right by default, using the same group controls. Ctrl/Cmd+W and
Ctrl+Tab operate on the focused group, not every open document. Closing a tab does
not itself reopen it; explicitly open the resource again from navigation.

Workflow/node selection automatically supplies context to the most recently
focused, still-open editable ordinary conversation in that Project. The composer
shows **Current selection**; switching replaces it and clearing removes it without
changing your draft or manual attachments. Clicking the inspector does not lose
the target; Settings, files, children and read-only executions are not
message destinations. No eligible conversation means no injection and no implicit
conversation creation. Selection persists after sending while the Workflow stays
selected and visible. Selection and moving tabs never send messages or execute a
Workflow.

The issue-style **Board** is the Project's Work view. It also hosts pinned Quick
Actions, Apps, and GitHub integration. Old Dashboard links redirect to the Board,
including links to a specific Work item. **Discuss** opens an ordinary conversation
with an editable draft. The dedicated topic organization page is no longer available;
removing the page does not change the topic organization automation. **Automations** lists scheduled tasks
that start fresh conversations, with their run histories. Selecting an automation
opens its latest run directly in the ordinary conversation workbench, with the
same Conversation and document tabs and file-explorer behavior as other chats.
Use the conversation's **Previous**, **Next**, and **Current** history controls
to browse earlier runs, just like compacted conversation segments. Older pages
load when needed; a deep link to an older run keeps that conversation selected.
The current view follows new runs, while browsing history keeps the selected run
in place. Each run retains its own session ID and independent context; this
navigation does not merge transcripts or change scheduled execution.
Schedule, agent, dispatch state and prompt are available under the collapsed
**Automation details** disclosure in the conversation, not a separate runs
explorer or Configuration tab. An automation without runs shows an empty state.
Refreshing history retains the selected conversation when a refresh fails.
When the app becomes visible again, this list keeps its last loaded state while
refreshing. An already-empty section stays hidden unless loading fails; the
loading placeholder appears only before the first successful load in a Project.

Under **Workflows**, open the statistics for an automation to compare the last
24 hours, 7 days or 30 days. A schedule can return without starting a model,
and delivery to an existing conversation does not mean a reply completed.
For learning, compare execution counts with individual receipts and distinct
batches: a retry can complete a batch without creating another artifact. The
backlog includes older unfinished batches, even outside the selected period.
For topic organization, compare completed runs with actual saved patches and
check the latest capacity preflight separately from the historical counts.

In **Project Settings → General**, **In-context reflection** lets an eligible
owner Web conversation leave a private Note after a completed turn, normally
at two minutes idle or on sleep or compaction. No Note is a valid result.
**Workflows → Dreaming** reviews available Notes together (default two-hour
check). Its schedule is independent of the reflection switch. See
[controls, recovery and statistics](context-reflection.md).

For an [audit of a specific change](context-reflection.md#auditing-a-learning-result), ask Shadow in a private owner Web chat to trace a conversation or knowledge page through `v:learning`. Ask for the change ID. To give feedback, send `/learn feedback <changeId> helpful` directly (not queued). Other labels: `wrong`, `not_useful`, `applied`, `clear`. This is a single replaceable report, not an instruction to rewrite or undo the change. `v:stats/learning-value` keeps explicit feedback separate from later opens of the same text.

Learning runs show **Applied**, **No change**, **Partial**, **Blocked**, or
**Draft only** independently of their execution status. Opening a run shows the
reason and recorded artifact/event/evaluation counts (artifacts are verified for
Applied results). **Unverified** means an
older completed run has no learning receipt, not that its effects were checked.
Failure/retry notices explain when configuration needs attention. Enabled
learning continues scheduled fresh executions; an old failed batch does not
silently disable the automation. Failed evidence remains pending rather than
being marked reviewed. Use `/learn dreaming` (`/learn encapsulator`) or
`/learn soul-reflector` for an explicit retry; existing effects are retained
rather than blindly replayed.
See [learning outcomes and recovery](tools-and-automations.md#learning-outcomes-and-recovery).

There is no standalone **File changes** tab. Expand a successful **Write**,
**Edit**, or **Append** tool call in the conversation to see its recorded
single-column file diff, with source syntax highlighting, line numbers and
added/removed lines. **Details** retains the original arguments and result.
The preview loads only when expanded and is matched by tool-call ID, not
reconstructed from the current file or Git working tree.
Filesystem write history remains recorded on the backend, including
learning sessions that update memory. Records persist across restarts and session segments; a
fork's inherited parent conversation does not attribute the parent's writes to
the child. Direct writes and writes invoked through script tools are recorded.
Shell commands and virtual configuration/authoring transactions are not
filesystem write records.
If a file is written but saving its history fails, the turn stops with an
explicit error instead of automatically retrying and applying the write twice.

Each independent `file_change` history record stores a compact, headerless unified `patch` string in
the existing JSONL session log or SQLite `session_logs` table. Structured hunks
are parsed only for display, not stored alongside the patch. There is no separate
diff store and no reconstruction or compatibility reader for older hunk records.
These are file-editor history, not semantic `when/who/what/why` knowledge events.
The readable v1 fields retain `id` (the write receipt's `edit=` ID), `sessionId`,
`toolCallId`, `timestamp`, `path`, `mode`, and `patch`; optional `folderId` records
selected/explicit registered workspace context, not ownership of the file.
Remote `target`, unavailable-diff reasons and bounded fallback content remain intact.
Older records without workspace or time fields remain readable without inventing
provenance. Read `v:sessions/self/edits/<editId>` to retrieve the recorded patch.
The separate `memory/sessions/*.files.jsonl` working-set index remains compact
(`when`, `path`, `action`), not a duplicate diff store. It is omitted from the
default Knowledge tree and graph, including graph edges to that index; exact-ID
legacy reads and maintenance snapshots remain available. No history is migrated
or deleted by this presentation change.
The patch compares observed pre-write text with submitted write text, not a
post-write read-back; CRLF-only differences are ignored.

Agents can discover the same retained records through
`v:sessions/<session ID>/edits?offset=0&limit=30`. This read-only index returns
edit IDs, paths, recorded times and exact tool-call history links when available;
it never opens the current file. Only the current session’s index includes a `patchPath`.

For knowledge and Wiki files, agents use `v:memory/` directly (with a short layered overview on `read("v:memory/")`, or explicit list mode `flag: 'l'`, subdirectory reads, and `glob`/`grep` for exhaustive discovery); Skills remain separate at `v:skills/`. Historical logs live at `v:memory/events/` (JSONL), and `log` returns the original file path and record ID. Missing sources remain unknown, and history never grants permission.

The model receives a short receipt such as `OK edit +2 -1 edit=<id>`, plus match
counts and any no-op or unavailable-diff notices. Filesystem edits require a
nonempty, unique exact match (LF/CRLF are equivalent for matching), or explicit
`flag: "g"` to replace all non-overlapping occurrences. No fuzzy matching is
performed. Local and remote edits preserve untouched text, BOM, mixed line
endings and the final newline state outside the replacement. New replacement
lines follow the target region's line ending, then the following or preceding
line ending if the target has none. Full overwrites and appends use the supplied
content as-is; these edit-preservation rules do not apply to them. Source excerpts are not echoed. Pass the receipt’s `patchPath` to `read`
(with `offset` and `limit` for line paging) to retrieve the saved patch from the current session’s own
segments. It cannot select another session. Empty patches report no content
changes; unavailable or missing details report an explicit error.

Unreadable, oversized, or computationally expensive diffs report their limit
instead of inventing a diff; a bounded written-content fallback may be shown in
the UI. Stored patches are bounded to 65,536 characters, with a
2,097,152-character input and 100 ms computation limit; the history API returns
pages of 30 writes. Diff persistence failures after a write stop automatic retries.

Project settings hide the conversation input and its status controls so they do
not cover the settings form. Returning to the conversation restores the input
with its unsent draft intact.

Use **Project settings → General → Delete project** to delete a non-Default
project. Confirm by typing its name. Deletion removes
its Home (including conversation history, memory, skills, bots, automations and
settings) and releases folder registrations; actual working folders and their
files are kept. Stop active work and reconcile uncertain remote jobs first.
The Default project is required and cannot be deleted. If cleanup is interrupted,
the project stays unavailable; retry deletion or restart Main to resume cleanup,
rather than restarting it over partially deleted Home data.

The folder row's **...** menu can remove it or move its membership to another
Project. Neither action moves or deletes files. Existing conversations and
knowledge remain in the original Project and cannot keep using the former
folder. Stop active work before changing folder membership. Remote folder
registration requires a compatible, online Child; it never interprets a
remote display path as a local Main path. See
[Project ownership and storage](architecture.md#projects-ownership-storage-and-routing)
and [two-device pairing](desktop-pairing.md) for those boundaries.

Model, effort, and temperature preferences resolve independently from the
conversation, then Project, then App, then built-in defaults. Unset a preference
to inherit rather than copying the currently resolved value. Provider
connections belong to **App settings**, while Project defaults belong to
**Project settings → Models**.

With the message input focused, hold **Ctrl** and scroll up or down over the
input to raise or lower reasoning effort. A temporary meter shows the level for
that model. This works even before choosing a Project in **New chat** and only
changes the draft or current conversation, not the defaults. The meter and
menu use the effort levels advertised for the selected model and account.
**None** disables thinking and is offered only when supported. **Default**
removes the conversation override; it is not an extra step below the lowest
level. With no advertised levels, the wheel does not guess.

You can change the model and effort while a reply is running. Each new turn
uses the settings in effect when its input was accepted. Changing them does
not interrupt the running response or retarget messages already in the queue.
Use **Ctrl+Enter** to queue a separate turn. Guidance merged into the current
turn continues with that turn’s settings.

For new delegations, a qualified selector such as `explore@v1` pins the built-in
role version. The built-in specialist roles are `explore`, `sub`, and `verify`.
Version pinning selects a definition, not an immutable snapshot of the full
prompt: current project context, tools, and memory can still change.

[Multiple provider accounts](provider-instances.md) can share the same provider type.
Use stable instance IDs for model references and editable display names for labels.

For Copilot accounts on **GitHub Enterprise Cloud (`*.ghe.com`)**, open the
Copilot provider's sign-in form in **App settings**, choose **GitHub Enterprise
Cloud**, and enter the host where your account has its Copilot license (for
example, `msft.ghe.com` or `microsoft.ghe.com`). Complete the device authorization
at the enterprise address shown in the form. These hosts are separate sign-in
targets, not interchangeable aliases for `github.com`. The default GitHub.com
option continues to support existing personal and organization accounts.

A successful sign-in switches the installation's active Copilot host for all
projects. Pending, cancelled, or denied authorization does not switch it.
Credentials and model caches are separated by host, and the selected host is
remembered across restarts. Signing out removes the **active host's** local
credentials and model cache; it does not revoke browser/enterprise authorization,
activate another saved host, or remove credentials saved for other hosts.
Switching hosts requires using the sign-in form again. Enterprise SSO, a Copilot
license, and the enterprise's access policies still apply. Only GitHub.com and
single-tenant `*.ghe.com` hosts are supported, not arbitrary GitHub Enterprise
Server URLs. Shadow's provider login is separate from the official Copilot CLI
or the standalone A2A bridge's login.

Copilot `model_not_supported` means the requested model was rejected for that
request, not necessarily that the configuration file has a typo. The diagnostic
names the actual `model@copilot` and endpoint. Refresh the model list, check the
exact ID and account access, and inspect any conversation or agent override as
well as the Project default. Endpoint and reasoning-capability errors are also
reported explicitly. These failures do not silently switch models or replay the
generation request. Learning retains the failed batch and retries with backoff
rather than permanently pausing an enabled automation; correct configuration
failures instead of expecting a retry to repair them. A historical failure does
not prove the current selection is invalid.

The **Agents** tab groups searchable role definitions by Built-in and Workspace.
**Overview** shows the selected definition's default mode, explicit model
overrides and tool filters. **Tools** and **System prompt** inspect the assembled
preview separately; tools expand to show parameters, and prompts can be read as
formatted text or exact raw text. Copy JSON exports all resolved tools, even
when the list is filtered.
In the Agent's **System prompt** preview, **Search this preview** highlights
matches and shows the current position and total. **Read** searches section names
and rendered text, including collapsed sections; **Raw** searches the exact prompt
text. Use the previous/next buttons or Shift+Enter/Enter to cycle through results.
Jumping to a match in a collapsed section opens it. This searches only the current
preview, not other Knowledge entries.
**Preview channel** is available in those two inspection views. It changes the
preview's channel, not an existing conversation.
Previews do not create sessions or inherit a conversation's history, configuration,
published bot policy, or Work bindings. Real session context retains those checks.

**Open AGENT.md in workspace** opens the selected definition's prompt body as a
read-only document tab (not the original frontmatter or an execution snapshot).

In the **Knowledge** explorer, published Bot runtime roles are not Agent
source documents. Open the **Bots** folder for the deployed `BOT.md` and any
companion Markdown, including nested files. `BOT.md` has an overview, Tools,
System prompt, and Original Markdown. Tools and prompt belong to the selected
published exact inbox binding, not to
all bindings combined. The view identifies in-memory session context separately
from a rebuilt binding preview. Previews never admit input, reproduce
per-message permissions, or capture model requests. If no eligible scope or
live Personal session exists, the view reports the limitation rather than
substituting source Markdown. Other Markdown remains a plain document.

In Workflows, select a BOT node and use **Open deployed BOT.md in workspace** in
its sidepane. The same action is available in BOT deployment settings. This opens
the exact published BOT.md revision, not subsequently edited source files; a
changed deployment requires refreshing the inventory. No internal storage path
is exposed. These documents reuse the workbench's split/move/close controls.
Select text and choose **Quote** (or press Q) to append an ordinary, source-labelled
quote to the last editable conversation in that Project. It does not send input.

Diagnosis can also open its system prompt as a document. The shared prompt viewer
uses labelled tonal blocks only when recorded sections exactly cover the displayed
text. Source annotations preserve the established prompt bytes, including internal
whitespace and provider separators; they are not a second prompt assembly path. Active sessions use matching in-memory assembly provenance, including separate
role and personal BOT instructions. Preview is explicitly labelled as rebuilt,
not historical execution. Missing/mismatched provenance falls back to unsplit text;
source is never guessed from headings. Provenance is not persisted to JSONL or
SQLite, and these views are not provider HTTP wire captures or debug-capture opt-in.

## Discord configuration

Open **Project settings > Bots > your Discord Bot > Discord access** to
discover named servers, channels, roles and people; publish Agents; and review
channel/DM assignments and knowledge publication. One Bot may use different
Agents per channel. Unassigned channels/DMs are closed, including previously
configured legacy admin chats. Participant restrictions select callers, not
who can read the channel's replies.

Alternatively, ask the administrator Web conversation to configure a named Discord
channel. Its `channel_config` tool discovers Bot connections and platform
resources, reads exact revisions and drafts changes. You still approve the
exact change in Discord access; the model cannot approve. Authorized Discord
management channels may submit only bounded proposals for their own Bot.
**Preview applied access for a person** shows the effective prompt/tools without
calling a model; generic Agent previews do not establish platform authorization.
See [Discord access](channels.md#discord-agents-and-channel-access) for thread/DM
rules, clean contexts, recovery, trusted-execution warnings and live-test limits.

## Project knowledge

Use the book icon to open the current Project's **Knowledge** tab without
leaving the conversation. It browses memory files, Wiki pages, and effective
skills, and shows explicit references between entries; a graph edge is not a
semantic inference. Built-in skills are read-only. Deleting an entry removes
only that file, not its incoming references or already-loaded instructions.
Agent learning can later recreate deleted knowledge.

Knowledge uses the shared explorer pane, grouped into Wiki, Memory, Skills,
Agents and Bots. Agents lists the effective built-in and workspace definitions;
open a definition to read `AGENT.md` or inspect the overview, resolved tools and
assembled system prompt for a selected channel. Bots lists Markdown from the
current Project's verified active deployments, including Markdown in package
subfolders. These are read-only views: source and deployment files stay where
they are, and editing, deployment and connection management retain their
existing workflows. Agent and Bot documents do not become Wiki entries or graph
nodes. Memory retains the catalog's session
history, semantic logs and conventions, but not file-edit working-set indexes;
it is not a curated Wiki. Selecting a leaf opens or reuses its
own document tab. The focused editor group determines whether the pane shows
Knowledge or ordinary files; switching back keeps already-open file views alive.
Ctrl/Command+Shift+E toggles that pane, including Knowledge navigation. References
outside the catalog remain graph/reference targets, not extra explorer roots.
File-edit ledgers (`memory/sessions/*.files.jsonl`) are excluded from the tree,
search and graph, including retained catalogs. Restored or already-open ledger
selections show “Not a knowledge document” rather than a file/source viewer.
The underlying history and legacy exact-ID API access are preserved.

Knowledge home fills its tab with a relationship canvas, not category columns.
Only explicit references create edges. Search, category and direct-neighbor
filters open from the floating search control; the more-information control
contains Refresh, navigation, Link health and reference semantics. Select a node
(click, Enter or Space) to highlight its direct neighbors; its compact floating
selection offers **Open document** without replacing the graph on selection.
Nodes retain screen-space sizes and hit areas at fit and zoom. Labels prioritize
selection, hover/focus and neighbors, with a collision-limited overview budget;
dense overviews do not promise every label or node is individually distinguishable.
Zoom or filter for crowded regions. Dashed nodes mean outside the catalog, not
proof of a missing file. Category is available in each node's accessible label
and selected detail, as well as color.
Drag empty canvas to pan, use the wheel or minus/plus controls to zoom, and
**Fit diagram** to restore the overview. On the focused canvas, arrow keys pan,
Home fits, plus/minus zoom and Escape clears selection. Search/more disclosures
close on Escape and return focus to their trigger. Link health opens on demand
over the canvas. Knowledge documents and events share a compact reading shell,
not the graph's transforms: their text scrolls normally and remains selectable.

Document shortcuts share the active Project editor host: Ctrl+Tab / Ctrl+Shift+Tab
cycle the focused group's tabs; Ctrl/Command+W closes its current closable tab,
and Ctrl/Command+Shift+W closes its closable documents. Closing a conversation tab
never deletes the session. Hidden hosts and visible dialogs/menus do not compete
for these keys. Browsers may reserve window/tab shortcuts before a page receives
them; Electron routes native document shortcuts to the same renderer commands.

Semantic logs in `memory/events/*.jsonl` have a dedicated read view: recorded
When, Who, What happened and Why, plus summary, challenge, source session and
references when present. Missing fields are labelled Not recorded; unfamiliar
records fall back to their original source. Fields render as text, never authored
HTML or executable URLs. Catalog-resolved references open their knowledge entry;
other references remain readable text. Each record retains a source disclosure,
and Show source retains the whole JSONL document. These are Project historical
logs, not external Signals Events; the log and learning writers are unchanged.

This file-backed Project browser is an owner surface, not the scoped Discord
memory catalog. Restricted Discord Agents do not inherit its files, global
SOUL, indexes, events or other conversations. Their notes, summaries and learned
skills remain in a Conversation domain for the current authorization epoch.
Use **Discord access > Knowledge** to inspect domains, review fixed-copy sharing,
revoke access and inspect conversation-learning status. Reusing an Agent in
two channels does not share their memory. Deleting a legacy Project file is
not the same operation as revoking an approved Discord publication.

Markdown links in the preview open linked knowledge entries in the same
Project, including relative paths and `v:memory/` / `v:skills/` aliases.
Section links scroll to the matching heading; web links open separately.
Missing catalog targets show **Unresolved reference** rather than navigating
away from Shadow. Other unsupported local links show a message with guidance
to refresh or check **Link health**.

For requests about memory, Wiki or knowledge, agents first read the built-in
`v:skills/project-knowledge` Skill. The shared system prompt carries only this
scope rule and loading cue; the Skill owns storage aliases, operation rules,
safe imports, references and coordinator delegation.

**“From now on” specifies duration, not where a rule applies.** For example,
“Have the lead in this chat coordinate and delegate investigations” stays in
this conversation, not the user's profile or a Project rule. In an ordinary
private Web session the agent can read and update `sessionNotes` in
`v:sessions/self.json` on a direct user turn (2,000 characters total). Notes
survive restart and compaction under the same logical ID. Omitting the field
preserves them; writing `null` or clearing the conversation context clears
the active notes. This is not erasure of older history or diagnostic records.
Notes appear in model history as superseding runtime snapshots, not as
new user requests, permissions, or instructions for a different chat.

For `write` on `v:memory/identities/*.md`, declare `profileBasis`:
`explicit-cross-session` for a general default, `independent-contexts` for
supported observations, `identity-fact` for non-preference facts, or
`correction` for a scoped correction. Include evidence in the page. This
check requires an explicit choice, not proof that a model understood the
speaker correctly. Existing profiles aren't automatically rewritten.

**Wiki is a category within the Project memory store, not a separate service.**
Agents read/list it through `read` on `v:memory/`, or use `search` with
`handler: "glob"` / `handler: "grep"` and `path: "v:memory"`. There is no `v:wiki`
mount or dedicated Wiki tool. Authorized local workers create/update shared
Wiki Markdown at paths such as `v:memory/topics/xmcl-ops.md`; the Knowledge UI
classifies those files as **Wiki**. Session memory, logs, conventions and
internal state are different categories, not destinations for a Wiki import.
Saying "Wiki, not Memory" selects the shared knowledge category without changing
its canonical storage path. The authoring session can read/search it and delegate
edits; the alias does not grant new tool or workdir permissions.

**Link health** scans Project knowledge for broken references; missing,
unavailable, and out-of-catalog targets have different meanings. **Preview
Wiki repair** and **Confirm repair** act on one eligible Wiki file after
revision checks, replacing confirmed missing links with label text rather
than guessing a new target. Scans do not rewrite content. Knowledge lives in
the Project Home, not a session's remote workdir.

## Conversation and files

Choose **New conversation** below **Go to session** in the sidebar or press **Ctrl+N**
(**Cmd+N** on macOS) to open or return to a **New conversation** tab. Write in
the usual editor. **Shift+Enter** inserts a line break. With multiple Projects,
**Enter** opens a menu next to the editor: type to filter by name or ID, use
**↑/↓**, then **Enter** to send. **Escape** dismisses the menu without closing
the tab. With a single Project, Enter sends there directly. You can also
pick any Project in the single row above the editor. If the cards do not fit,
scroll horizontally or focus a card and use the arrow keys. Its optional
Workspace list fills the space below the editor without moving the input box.
Scroll the list to see more Workspaces. Changing Projects clears the Workspace,
not the message or attachments. No model routes the message; the active tab's
Project and folder are not inherited.

The model control beside **+** shows the App default while the draft has no
Project. Once you choose a Project (or there is only one), its effective default
applies instead. A model you select manually takes priority in this conversation
only. If the destination does not offer it, the draft stays open for you to
change it or return to the default.

Before submission, this composer holds text and files in the current window's
memory, not in a Project draft. Closing and reopening it retains the unsent
content and any explicit destination while the workspace is mounted, not across reloads. Files upload only
after choosing a destination and submitting. To start in a specific Project or
folder, use the **+** menu on its Project header or the folder’s **+** action. Chat rows with
no selected folder omit the folder label.

In an ordinary Web conversation, click the source session in a **Session
progress** message or the recipient in a **Message to** card to open that
conversation. Owned task/call executions open in the child pane; independent
sessions open as the selected conversation. Expanding message or tool details
does not navigate.

In Web chat the answer fills in directly in its message bubble. Headings, lists,
tables and code appear while text is arriving. Reduced motion shows each batch
immediately. Scroll up or select text to read without following the reply;
use **Return to latest** to catch up. A supported model may also provide a
collapsible public reasoning summary. Tools show preparation in the execution
group before they run. Expand a proposed write to inspect its read-only first
lines. Neither preparation nor a ready indicator means a tool has run. Links, options and attachments become interactive
only in the confirmed message. Stop or a retry removes the interrupted preview;
reopening the chat can restore an active one. When a provider returns only a
complete reply, it appears normally without an incremental preview.

In usage diagnostics, request latency can also show time to response headers,
first tool delta, longest visible text gap and generation duration. The gap is
between received text chunks, not individual model tokens. Absent observations
are not zero. Speed uses the final successful attempt's output token count and
elapsed time after first visible text, not a sum across earlier video rounds.

Text selection is opt-in across the web and desktop UI. Message bodies
(including streaming responses and expanded reasoning), tool arguments/results,
source and diff previews, knowledge/document content, and diagnostic details
remain selectable for copying. Navigation, buttons, tabs and disclosure headers
are not selectable. Text inputs and editable content retain normal selection
and editing. New reading surfaces should use the shared `selectable-text` class
on their content only; Markdown (`prose`), source blocks (`pre`) and definition
values (`dd`) already opt in. Nested controls stay non-selectable; use
`select-none` for non-content previews such as clickable file thumbnails.

Press **Ctrl+F** (**Cmd+F** on macOS), or use the conversation's search button,
to search message text across the entire conversation, including earlier
history segments. **Enter** / **Shift+Enter** moves between matches; **Esc**
closes search and restores keyboard focus. Matches are literal and
case-insensitive. Selecting an older match opens its segment and expands the
matching message; use segment navigation to return to the current conversation.
In a split view, the shortcut searches only the active conversation pane.
The search includes user/assistant message bodies, conversation summaries and
command output, not reasoning, tool arguments/results, attached file contents,
other conversations or file tabs. History loading failures are shown
with a retry action rather than presenting partial results as a complete search.

The Files explorer uses the conversation's effective workdir; Project
coordination and local learning runs browse the Project Home instead. A remote
workdir does not fall back to Main's filesystem. File tabs support source
previews and, for supported Git folders, a read-only **Changes** view. Git
inspection does not stage or commit changes. Files can be quoted into the
current conversation without sending a new message.

### Reviewing an OpenTimelineIO edit

Open a `.otio` (or `.otio.json`) timeline from **Files**. The structure pane selects
Timeline, Stack, Track, Clip, Gap and Transition objects, including nested or
same-named items. The tracks share a ruler and playhead. Click or drag the ruler
to seek; focus it and use the arrow keys to step one timeline frame. Selecting a
visual clip opens its **Clip source**; choose **Timeline** to see the top visible
picture at the same position. This is a read-only viewer, not a timeline editor.

Authored `Marker.1` / `Marker.2` annotations appear in owner-labelled rows below
tracks: points have a diamond, ranges have a colored top edge and their name.
Overlapping annotations use separate rows. Hover or keyboard-focus a marker for
its name, color, owner, visible timeline seconds, original rational-time range and
comment. They share track zoom/pan, are clipped to owner/ancestor trims, and never
change the file. Marker times use owner source/local coordinates, not
`global_start_time` timecode or metadata frame hints. Unknown colors use a neutral
edge. Clip effects lack a supported source-time mapping, so their markers are not
projected (the existing effects warning still applies). This is inspection only;
there are no marker creation, drag, rename or delete controls.

Tracks use distinct colors; the track header identifies its type and provides local
hide or mute controls. Audio clips show measured peaks from linked, uncompressed
PCM or 32-bit float WAV files up to 8 MiB. The waveform follows the source trim
and leaves gaps and silent portions quiet. Other formats, oversized or unavailable
files retain their labeled clip blocks without a waveform. This display does not
start playback or grant access to additional files.

Use **Storyboard** in the existing viewer toolbar to scan representative pictures.
**Final timeline** follows the monitor's top visible picture and hard cuts; select a
video track or a clip on it to make that track available as a solo source. **Per
visible shot** omits gaps and samples the start of each uninterrupted visible run
(a clip can reappear after an overlay). **Every 2 seconds** samples `0, 2, 4, …`
strictly before the timeline end and labels samples with no picture. Without valid
local media, cards show an unavailable-picture state rather than a substitute.
Click a card to select its position, or double-click it (or press Enter on the
focused card) to open the Monitor there. The tracks and selection inspector are
still available. Scroll or swipe to pan the board; use **−** and **+** to change
the picture scale, and **Fit width** to restore the responsive layout. Shots are
numbered in timeline order; panning and zooming do not move any clips. Frame
drawing happens in the Monitor.

The track timeline initially fits the entire edit. Roll the wheel over a track's
clip area to zoom around the time under the pointer (up zooms in, down zooms out).
Roll over the time ruler, track headers or the blank area below the tracks to pan
horizontally without changing the zoom. All tracks share the same visible time
window; the ruler and playhead follow it. **Fit** beside the zoom percentage
restores the full edit. These are review-only controls and never move clips or
change the OTIO file.

The sidebar's **Structure / Outline** also lists parsed OTIO markers immediately
under their owning timeline, stack, track or clip. Owners with markers can be
collapsed; the outline shares a 100-row page limit, including markers, so hundreds
of markers on one clip do not mount hundreds of controls at once. Marker rows
show their authored name, color and timeline-relative point or end-exclusive range
in seconds. Selecting one pauses playback, seeks to its start (clamped to the
playable timeline), and shows its name/range/path in Selection. It does not select
a marker as a clip: clip-source mode and review-reference/frame-drawing actions
are unavailable for marker selections. Select an ordinary element to restore those
actions. Existing track-timeline marker display remains available. Only markers
with timing supported by the preview parser are shown; this does not edit the file.

Use **Add description** or **Edit description** on a card to add a caption; all
samples of that clip share it, with one caption per clip on each page. Save a blank
description to remove it. **Missing descriptions only** excludes gaps and clips
that already have a caption. Focus or click **Description storage**, the info
button next to that filter, for a reminder about where captions are saved.
Descriptions are plain text stored in this browser profile, scoped to the
connected project, file owner and path, and exact file
contents. They are not written to the OTIO, shared across devices, or sent to chat.
Moving or editing the file can start a new description set. Local descriptions are
unavailable on attachment/archive and remote preview routes or when the browser
cannot verify the file revision or read its storage. Failed writes are reported and
do not replace the displayed saved description.

For a diffusion.cpp review, keep the edit and its generated PNG/WebM files under
one browsable root. For example, put `cut.otio` in **Session files** beside the
`media/` directory, and use `media/shot-02.webm` as a clip's `ExternalReference`
`target_url`. To review a project on disk, keep the media in that workspace and
open the edit from its file tree instead. Relative paths resolve from the edit;
absolute paths and local `file:///` URLs must resolve inside its verified local
root. Network URLs are not loaded. Browser-decodable stills and video play in
the monitor; the clip's embedded sound can be unmuted. There is no separate
audio-track mix, effect renderer or alpha compositor. Transitions preview as
cuts, and unsupported or missing pictures remain explicit. A standalone message
attachment or archived edit can show its structure, but cannot grant access to
sibling files. Remote workdirs with text-only file access can inspect complete
timelines within that route's 64 KiB limit; they never stream from a local substitute.
The local document limit is 8 MiB.

Use **Reference selection** in the selection inspector to add the selected
element directly to a chat draft. The reference keeps the
element's identity and the timeline frame and rate. If the playhead is outside
the selection, it records the playhead separately and uses the first timeline
frame in the element's range when there is one.

To discuss what you **see**, pause on the frame and choose **Draw on frame**.
Mark the monitor image with the freehand or straight-line tool, then add it to
chat. The reference includes the marked PNG and identifies the displayed clip,
which can differ from the selected element. For video, the reference separates
the calculated source position from the presented timestamp reported by the
browser, when available. Both actions add a chip without sending a message.
If an eligible local conversation already owns the source or uses its registered
workspace, the viewer opens that composer. Otherwise, a local workspace file
opens a fresh draft in the same project and workspace when you click **Reference
selection** or confirm **Add reference**. Starting or cancelling a drawing does
not open a draft. Session-file references keep the original session identity;
a new draft does not copy or inherit its private files. Write your comment in
the chat input, or remove the chip if you don't need it.
Neither action writes to the edit or its media. To annotate an archive member, open an extracted copy in
its own workspace instead. In narrow panes switch between monitor, structure
and selection while keeping the tracks available.

### HTML Canvas

In the desktop or browser app, click an **HTML Canvas** card in an assistant
reply to run its `.html` or `.htm` file inside Shadow. A wide workbench opens
the page beside the conversation. In a narrow workbench it opens as a tab.
Clicking the same card again returns to the open page. Download is separate.

Switching tabs or looking at **Source** keeps the loaded page, including its
scroll position and interactive controls. To ask for a change, choose **Pick
element**, click part of the page, review the selector and text, then choose
**Add to conversation**. This adds a quote to the draft, not a sent message or
a file edit. Describe the change and send it. After the agent edits the file,
use **Reload preview** to see the new version. Saving in Shadow's source editor
also replaces the preview when you return to it. Reloading or closing the tab
resets the page's runtime state; saved file changes persist.

Self-contained HTML works best. Local workdir pages can use relative assets in
the same directory or below while their preview access is active. If a page
needs additional assets after five minutes, reload it.
Attachments outside the workdir are read-only and cannot load sibling files.
External network resources are blocked. The native mobile app shows source.

### Other file previews

File tabs use [Open File Viewer](https://github.com/xushanpei/open-file-viewer)
for four groups: PDF/Office (including EPUB/OFD/XPS), Engineering (CAD, 3D,
drawings and GIS), Email, and Assets/Data. Image/media and text/code SDK
plugins and the XMind plugin are not registered; standalone files keep Shadow's
existing image, media, text, Markdown and HTML views.

For eligible text files in the browser or desktop app, choose **Open source
editor** from the text preview. In a rendered view such as Markdown or HTML,
switch to **Source** first. **Find in file** (Ctrl/Cmd+F while editing) searches
only the open buffer. **Save** (Ctrl/Cmd+S while editing) writes explicitly;
opening, finding, and typing do not save. If the file changed on disk, the
editor keeps your edits and refuses to overwrite the newer copy. Copy any
changes you want to keep before going back and reopening the file.

Editing requires a complete UTF-8 regular file of at most 256 KiB in an
authorized Main-local folder or session workspace on macOS or Linux. On
Windows, source editing is unavailable; the read-only preview still works.
The editor preserves a UTF-8 BOM and consistent LF or CRLF line endings; mixed line endings, linked
files, attachments, archive entries, remote workdirs, LayerFS, and the Home
browsing view are not editable here. Saving replaces the file atomically and
preserves ordinary permission bits, but not filesystem-specific metadata such
as extended attributes. Other previews continue to use their existing read paths.

Right-click a file, folder, or search result (or press Shift+F10 on a focused
row) to copy its full path or its path relative to the displayed workspace.
Electron also offers **Show in file explorer** for local files and folders;
this option is hidden in the web app, for remote workdirs, and for entries
inside archives. Clicking a file still opens its preview.

The file context menu also offers **Delete file**, with an explicit permanent-deletion
confirmation and inline failure feedback. Successful deletion refreshes files and
Git changes. Only regular files in Main-local folder/session roots are currently
supported: directories, symlinks, and entries inside archives cannot be deleted;
remote and LayerFS roots report unsupported without falling back to Main.

ZIP, 7z, RAR, TAR, GZIP, BZIP2 and XZ files expand in the file tree, including
compressed TAR containers (`.tar.gz`/`.tgz`, `.tar.bz2`, `.tar.xz`) and nested
archives. No archive is read until expanded. The first expansion fetches the
archive through its owning session/folder API and lists its metadata; inner
directories expand from that index, without extracting their files. Selecting
an entry fetches the archive again and extracts only that entry for the existing
file preview. Compressed TAR containers and solid archives may require decoding
earlier data to reach the requested entry; this is not HTTP range streaming.
Refresh invalidates expanded archive indexes. Path search searches workspace
files, not archive contents.

The locally bundled `7z-wasm` decoder runs in a disposable Web Worker; no native
7-Zip install, host extraction directory or external conversion service is used.
Production assets include its license, unRAR restriction and corresponding
upstream source/build links under `assets/7zip/`.
Collapsing a pending archive, changing source or leaving the view cancels its
operation. Limits are 128 MB per archive (also for decoded TAR containers),
32 MB per extracted entry, 50,000 directory entries, four member-path levels
and 30 seconds per decoder operation. Unsupported/encrypted files, links,
unsafe or ambiguous entry names and corrupt archives produce a retryable error.
The archive row's download action opens its download view. HTML and Markdown
entries show bounded source; linked workspace assets, quoting and image
annotation are disabled for archive members. Entry Blob URLs are released when
their preview is hidden or closed.

The pinned SDK patch removes its archive plugin from both ESM/CommonJS entry
points and declarations; pnpm overrides remove its exclusive `seek-bzip` and
`xz-decompress` dependencies. Keep that patch aligned when upgrading the SDK.
`jszip` and `pako` remain because Office and other registered viewers share them.
Production builds tree-shake the unregistered SDK plugin JavaScript and its
unused HEIC, HLS and Prism dependencies. Shared parsers remain where needed:
for example, Office uses the TIFF decoder for embedded PPTX images, and
Engineering uses Three.js. Installed transitive packages and the SDK's shared
stylesheet are not removed by JavaScript tree-shaking.
The SDK is loaded only when one of these files is opened. Files are read through
the owning session or registered folder API and passed to the viewer as local
bytes; no external document conversion service is configured. PDF workers,
fonts, CMaps and image decoders are bundled locally, including for the desktop renderer.
Existing text selection/quoting, Markdown, HTML, image annotation and media
controls remain unchanged; CSV/TSV continue to use the source preview. Viewer
chrome follows Shadow's theme, square controls, focus treatment and selected
rows; authored document fonts, colors, diagrams and map tiles are not recolored.
The extra formats are read-only previews, not editors, and do not support
Shadow's text quotes or image annotation. Rendering fidelity varies by format;
some proprietary formats provide only metadata or partial previews. DXF and
supported engineering formats use the built-in renderer; no optional high-fidelity
DWG engine or LibreDWG WASM is installed, so DWG may show only metadata. Multi-file
model references are not integrated. GIS is enabled and uses upstream Leaflet
stylesheet resources from jsDelivr and OpenStreetMap tiles; these requests expose
the viewed map area to the tile provider. The viewer displays a notice for GIS.
Files themselves are still read through the owning Shadow API. Failed
previews expose a retry action; **Download** always retains the original file.
Unavailable remote workdirs never fall back to Main's filesystem.

In a local web conversation, click the title or body of a file attachment card
(including agent `MEDIA:` output) to open the workdir file in a tab. Opening the
same file again selects its existing tab; **Download** remains a separate action.
Images retain their image viewer, and audio/video retain playback controls.
External URLs, private uploads outside the workdir, and remote attachments remain
on their existing media/download path rather than being treated as local files.

You can send follow-up guidance during an active turn or use **Stop request**
to cancel the targeted request. On desktop, **Enter** sends immediately,
**Ctrl+Enter** adds the message to the queue after the current turn without
interrupting or steering it, and **Shift+Enter** inserts a new line.
Holding **Ctrl** changes the send button to a distinct queue icon; clicking
it also queues the message. Queued messages remain after stopping a request.
During tool execution, ordinary guidance joins the next inference, ahead of
queued turns. During model generation, an interrupting Web message starts the
next turn before previously queued messages. The queue keeps its own FIFO order.

Choose **Send immediately** on a waiting **Queue** or **Steer** bubble to request
cancellation of the current turn and run that original message as a separate
priority turn. This keeps its attachments and original model settings. Running
tools may need time to stop. Other pending messages are retained. If the message
is already being consumed, the action does not interrupt or send it again.

A dashed message bubble means the input is still waiting to be included in a model request.
**Queue** waits for the current turn to finish; **Steer** waits for its next
step. The bubble becomes solid when Main passes a request containing that
input to the provider adapter. This does not mean the upstream service has
acknowledged it or that a reply has finished. Failed delivery is marked
separately. If delivery could not be confirmed, check the conversation before
resending. Refreshing restores pending status while Main is running, even if
the message is already saved in history. Dispatch status and the pending queue
are not preserved across a Main restart.
On mobile, Enter keeps its native newline behavior; use the send button or
Ctrl/Cmd+Enter with a hardware keyboard.
Cancellation cannot undo completed side
effects. For stopped or interrupted work, **Continue** resumes from saved
history. Unfinished tools require acknowledgement because they may run again
and repeat side effects. Remote shell calls are different: Continue only
reconciles the Child's durable execution record. A missing or unavailable
receipt stays unknown and pauses the turn; it does not rerun that command.
Inspect partial effects before issuing a new execution request.
Unsent image edits and attachment selections are local draft state, not a
server-side backup.

Choose **Diagnosis** in the conversation heading (or in the phone actions menu)
to open an in-conversation dialog for trace, current prompt, tools, and statistics.
Close it to return to the same conversation, draft, and reading position. The prompt shown
there is not a historical snapshot of every model request; for an export or
development capture, see [session diagnosis](diagnostics.md). Live updates
follow the [shared live transport](realtime-protocol.md); saved history remains
the source of truth after reconnection.

## Writing memory

Local sessions with the `write` tool can create
or overwrite Project wiki Markdown files at `v:memory/<group>/<name>.md`.
Use `match` and `content` for an exact edit after reading the file; ambiguous
matches require more context or `flag: "g"`. Virtual writes do not support append.
The destination is Project memory, independent of the session's working folder.
This does not grant the `write` tool to sessions that lack it.

Through this virtual entry point, `memory/sessions/`, `memory/events/`, hidden
state and non-Markdown files remain protected; use `log` to append logs.
Remote-workdir and call-mode sessions retain their existing virtual-write
restrictions. These are entry-point checks, not an OS sandbox for host commands.

## Requests for input

Session details show cumulative reported token usage in two columns: **Total**
includes the conversation and all nested task/call agents; **Subagents** is the
delegated portion already included in that total. Compact token counts use
K/M/B units in both English and Chinese (for example, `12.3K` and `1.3M`).
All physical segments count,
even when viewing an older segment. Context usage remains the last reported
prompt size for the selected segment, not the cumulative total. Calls made by
Node `infer` and compaction also count. New model calls have independent durable
usage records in both JSONL and SQLite. Legacy calls with response IDs are
deduplicated; older snapshots without call identity retain one known call and
are labeled incomplete, as are calls whose provider did not report tokens.

The message box accepts pasted files as attachments, not just images. In the
Electron desktop app on Windows, copy one or more files in File Explorer and
paste into the message box. They appear in the attachment tray and are uploaded
only when you send. Folders are not attached. A text-only paste of at least
4,000 characters (excluding leading and trailing whitespace) becomes a `.txt`
attachment when the conversation supports non-image uploads. The full paste is
saved unchanged, and any existing draft text stays in the message box. The
model initially receives the file reference, not the file contents. Shorter
pastes and text pasted into a remote conversation stay inline. Native clipboard
reads are limited to 100 files and 100 MiB in total.
Other desktop platforms support native file-URL clipboard lists when supplied
by their file manager; browser support depends on the files exposed by the paste
event. In a remote workspace, only approved images and [audio/video attachments](media-attachments.md)
are accepted. They stay in Main-private uploads and are not copied to the Child.
Choose Copilot GPT-6.3 Astra to listen to a clip or inspect a video natively.

When an agent asks a question in a direct web conversation, choose a suggested
option and **Continue**, or write your own answer in the ordinary message box
below the question. The box is explicitly labeled **Your answer** while a
user-directed question is pending; sending it answers that exact request,
not an ordinary chat message. Images, uploaded files, quotes, and local file
context use the existing composer controls. Images are delivered to the model
alongside the answer; file paths remain attached context. A response may also
consist only of attachments. **Ctrl+Enter** still queues a separate message
and does not answer the question.
Execution views without a message composer retain their dedicated
answer field (**Enter** submits; **Shift+Enter** inserts a new line). A
parent-directed request is read-only to the human and must be answered by the
parent session. The corresponding agent tools are `ask` and `reply`; there is
no `yield` tool alias. Where a channel cannot display native controls, use
`/reply <request-id> <choice>` or `/reply <request-id> text <response>`.
The default wait is indefinite; on timeout a decision can select its default,
but a plain input request fails rather than inventing an answer. These are
question workflows, **not permission or publication approvals**.

For tool discovery, skill editing, MCP configuration, and scheduled
conversations, see [tools and automations](tools-and-automations.md). For
publishing restricted conversation agents, see
[directory BOTs](bots.md). For project-owned bot
instances and QQ delivery limits, see [messaging channels](channels.md).

### Freeform questions in conversation history

An agent's `ask(kind=input)` appears as a separate **Question and answer** card
in the conversation. Reply using the existing message box; after a confirmed
answer receipt arrives, the card keeps the answer and its attachments beside the
original question. This is an information request, not a decision or permission
grant. User, parent-session and caller replies remain distinguished.

On refresh, cards are rebuilt from paired tool calls and results. Only a current
pending request shows a waiting state. A missing or unrecognized receipt means
**No confirmed answer**, not an active wait or success; explicit failure or
cancellation remains unconfirmed. Raw question records remain available in the
card disclosure. Historical records without a tool call in the loaded segment
are not reconstructed from a separate input-history service.

## Usage statistics

Open **Usage** in the Shadow system bar (**Chat · Usage · Settings**). It opens
with **All projects** selected and shows combined totals and trends. **Usage by
project** breaks down the selected summary period, sorted by known tokens. Select
a project from that table or the **Project** filter to inspect its trends and
paginated daily history without leaving Usage. There is no separate Usage page
in the Project Board. Project Spans and Logs are still available under
**Project Board → Agent diagnostics**.

Projects that fail to load are marked unavailable and excluded from totals.
Daily project history includes the recent 31 calendar days and older active
dates. **Refresh** recomputes the statistics for the current scope; opening the
page does not make model requests. The summary defaults to **Past 7 days**; choose
a period to update the four cards (tokens, estimated cost, model call time, and
call count) and the project breakdown.
Large values are compact; hover a value for its precise known subtotal. AI credits
are converted at **100 credits = 1 USD** and combined with native USD estimates in
the summary, daily cost chart and history table. CNY stays separate (no exchange
rate is assumed). The trend charts have their own **7/30 day** window, independent
of the summary selection, with the exact UTC range shown above the plots. Daily
tokens use the main bar chart; estimated cost and cumulative call time appear
below it. ECharts renders these plots with date-axis hover/tap tooltips, automatic
scales and responsive sizing. Focus a chart and use Left/Right or Home/End to
inspect exact dated values (Escape dismisses); **View chart data** also exposes
all dates in the current window as an accessible table. Missing values stay
unknown and are not connected across line-chart gaps; partial estimates are
identified in the tooltip/readout and by dashed marks. Costs include the same
credit-to-USD conversion in every view. There is no date-share pie chart.
**Data completeness** expands
missing-call counts and tracking coverage; **How usage is measured** expands the
statistical definitions below. Both are collapsed initially.

- All dates and boundaries use **UTC**. Seven days means today plus the previous six
  calendar dates, not a rolling 168-hour window. Events completed before the shown
  “as of” instant are included, and charged entirely to their completion date.
- Tokens and costs come from persisted `model_usage` source events, deduplicated
  across physical segments within each logical conversation. Project conversations,
  child calls and automations are included once; inherited assistant snapshots are
  not summed. No other Project's history is included.
- Costs reuse the provider/model estimates recorded at call time, not today's price
  list. They are not invoices. Raw API/storage amounts retain USD, CNY and AI credits;
  this page converts credits to USD for display without rewriting source records.
  Unpriced or incompletely priced calls are marked partial. Missing estimates are
  not zero; dashed token/cost bars identify partial daily subtotals.
- Provider time is the sum of elapsed model-call durations, including failed calls,
  excluding tool execution, user waiting and persistence. Concurrent calls overlap,
  so this is **not elapsed Project work time**. New calls record duration in both
  JSONL and SQLite; older events without duration remain unavailable/partial.
- Values are known subtotals, not reconstructed historical bills. Historical
  sessions without source tracking, undated events and incomplete background
  indexing are disclosed. Partial aggregates may be lower bounds; calls without
  usage or duration remain unknown. Inactive dates with no recorded calls show
  no known token/cost/time value, rather than implying complete telemetry.

The Project-bound `GET /api/project/usage` endpoint requires the same context-read
permission as session profiles, rejects requests when authorization is unavailable,
forwards request cancellation, and returns `Cache-Control: no-store`. It accepts no
Project selector or pricing overrides. The gateway's existing Project route selects
the runtime; statistics come from that Project’s usage index. The all-Projects
view uses the context-authorized host endpoint `GET /api/usage`.

### Daily usage pagination

The summary endpoint returns only the latest 31 UTC calendar dates for charts,
while cumulative totals still include historical source events. Each overview
`daily` row also includes `models`, an array of `{ name, usage }` entries using
the same metrics as the day total. Empty days have no entries; calls without a
model identifier still count toward the day total. Older overview payloads may
omit `models`. Paginated history continues to return only day totals. Daily history is
loaded only after **Load daily history**, via the context-authorized, Project-bound
`GET /api/project/usage/daily?page=1` endpoint (10 dates per page, newest first).
Completeness details use that same current page, never all history. Refresh and
Project switching clear the page. Page responses include total dates, hasMore and
snapshot asOf; no HTTP caching is permitted. Valid pages are decimal integers
1–100000; beyond-end pages are empty and have hasMore=false.

Usage reads never scan session logs. Background indexing reports partial coverage
until complete. An in-memory snapshot (60-second TTL) keeps daily pagination
stable between adjacent reads; after expiry or refresh, new indexed records can
shift pages. Recent zero-activity dates and older active dates comprise daily
history. See [Project usage and recall](project-usage.md) for indexing and timing
semantics.
