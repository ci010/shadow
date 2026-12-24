# Two-device Electron pairing

This is the trusted-network test path: one Electron installation runs **Main**,
and a second installation runs **Child**. Main owns projects, conversations and
providers; Child supplies execution on its own machine. Use matching builds on
both devices. This is not a production distributed-release certification.

Use Electron for Main and Child. [Native mobile access](mobile.md) does not
create an execution node.

**Before reverting from a multi-user build:** previously approved Children
stay paired and regain the trust of the sole owner's devices. **Do not downgrade
directly if anyone else's devices are paired.** Revoke those devices on Main
first and verify that only your own trusted devices remain approved. Generate
fresh device invitations for unfinished account-based invitations. Existing
account data is left on disk but is no longer read.

## Encrypted or legacy transport?

For a new computer, see [encrypted Iroh setup](iroh.md). Enable encrypted
connections in **Settings → Nodes**; a private LAN needs no server. A private
relay is optional for use across networks. The address/port and explicit
cleartext steps below apply to **Legacy HTTP connection**, not Iroh. The two
listeners can coexist. An existing HTTP(S) Child can [upgrade explicitly](iroh.md#explicitly-upgrade-an-existing-https-child)
without deleting its identity or workdirs.

## Main workspace on Child

After Main approves the request, Child opens Main's projects,
conversations and shared workspace without a second invitation or login. The
packaged Child uses its bundled renderer; development uses its local Vite
renderer. For HTTP(S), both send workspace HTTP and the shared realtime WebSocket
directly to the paired Main address. For Iroh the Child sidecar binds an ephemeral
loopback bridge to that Main only. Execution keeps its own authenticated channel;
Iroh multiplexes the channels on one encrypted connection. The bridge does not
serve a separate app. Local status uses scoped IPC; application files, previews and uploads
still refer to Main's workspace, not Child's home. If the paired endpoint has a
reverse-proxy path prefix, previews and their assets and release requests use
that same prefix.

The Child obtains a revocable device workspace grant with its existing protected
signing key. This grant never enters Vue. An approved Child desktop can create
a device invitation, but only Main can approve, reject or revoke devices, change
Main's network settings or manage phone access. A paired Child has access to the
owner's workspace, not a separate account. Disable both transports to suspend
all paired workspace grants and connections, or revoke a single device. Ordinary Main desktop access remains on the same gateway.

Saved Child profiles, paired endpoints and credential references continue to
work; any legacy Child launch port is ignored. Upgrade both ends together. If
connection recovery reports an error, check the saved Main address and network
state and wait for reconnect; don't re-pair an approved device merely because its
workspace probe failed. Workspace HTTP availability and execution connection
status are separate.

The built-in private LAN/VPN binding uses HTTP with explicit consent. Device
proof does not encrypt data or guard against a network intermediary; use a
trusted encrypted VPN or authenticated Dev Tunnel for non-local traffic.

## Before starting

- Put both devices on a trusted LAN or VPN. The built-in device listener uses
  unencrypted HTTP with explicit consent on both sides. A VPN may encrypt its
  own tunnel; Shadow does not add TLS to this listener.
- Do not forward this port to the Internet or use it on an untrusted network.
  PINs, protocol payloads and remote job data traverse this connection.
  Device authentication does not make cleartext transport confidential.
- Use a private IPv4 interface assigned to Main. LAN, link-local and
  carrier-grade NAT/VPN addresses are supported. Wildcard/public-address
  binding and IPv6 are not part of this listener's setup.
- Child needs an accessible protected credential store: Windows CurrentUser
  DPAPI, macOS Keychain, or Linux Secret Service with `secret-tool`. Linux
  normally needs an unlocked login keyring and a working user D-Bus session.
  A missing or locked store fails; there is no plaintext-key fallback.
- Both applications must remain running. Closing an active Child window hides
  it and keeps its runtime and connection running. Reopen it from the Shadow
  system-tray/menu-bar icon (or the Dock on macOS); choose **Quit** in the tray
  menu to stop it. Main's window-close behavior is unchanged.
  This does not install an autostart service, configure the OS firewall, or wake
  a sleeping device. Quitting Electron, ending the dev launcher, logout or
  shutdown stops Child; window hiding is not an independent OS service.

## Pair the devices

1. In the first-run wizard choose **Set up Main on this computer**. On Main,
   open **Settings → Nodes** and select
   **Main's network address** on the LAN/VPN the other device can reach.
   **Port settings** defaults to `3124` (allowed range `1024` through `65535`).
   Acknowledge the trusted-network HTTP warning, then select **Enable device
   connection**. Main's app gateway remains at `127.0.0.1:3124` and enables
   authenticated device ingress there. A selected private LAN address keeps
   its separate device-scoped listener; the Main owner APIs are not served there.
2. In **Settings → Nodes** on Main or an approved Child desktop, create a
   device invitation. Transfer the complete one-use invitation privately to
   your other computer before expiry. It contains Main's endpoint and pairing
   secrets; encoding is not encryption. Only Main can approve the request.
3. On the second Electron installation choose **Join an existing Main** and
   paste the complete **Main invitation**. Verify Main's address. Name the
   computer, select separate **Child data folder** and
   **Shared work folder** paths, review transport and execution consent and
   choose **Submit access request**. Child uses its OS credential store;
   the shared folder is advertised as `desktop-workdir` after authentication.
4. Under **Verify pending devices** on Main, compare the full **Device identity
   fingerprint** with Child. Check both the fingerprint and execution-consent
   boxes, then choose **Approve device**. Use **Reject request** for a mismatched
   or unexpected request.
5. Wait for a real **Connected** state, a compatible execution protocol, and
   workdir advertisements with support for the required operations.
   A submitted request, a locally ready Child backend and an approved registry
   record are not, by themselves, evidence of a connected Child.

Pairing authorizes the trusted Main to invoke supported Child capabilities.
Commands run with the Child user's OS permissions. Workdir routing and file
checks are not an OS sandbox, and this flow does not add per-command approval
prompts.

Before a credential reference or an Iroh route has been saved, a failed attempt
can correct the endpoint, HTTP opt-in and shared work folder while retaining
the same node identity, protected key and home. A submitted Iroh request pins
its Main even if the response was lost; retry with an invitation from that Main. The PIN clears after each attempt. A saved
pairing or pending reference pins the endpoint/scope; retry resumes it rather
than silently pairing a different Main.

## Authenticated Dev Tunnel on the shared Main port

Enable device connections on Main. The Dev Tunnel reaches the same Main
loopback port as the Main desktop app (`127.0.0.1:3124`), even if a separate LAN
address is selected. If you don't need LAN access, select **This device only**.
The optional secondary loopback setting is only needed to keep an existing
non-default device-only tunnel address alive. Turning off device connections
revokes device ingress on both addresses without shutting down the desktop app.

On Main, with
the CLI signed in, create and configure the tunnel once, then host that same ID:

```powershell
$deviceTunnel = 'shadow-child-yourname'
devtunnel create $deviceTunnel
devtunnel port create $deviceTunnel -p 3124 --protocol auto
devtunnel host $deviceTunnel
```

Replace `<device-tunnel-id>` with your tunnel ID. Do not enable anonymous access. On Child, sign in
with an authorized account and keep `devtunnel connect <device-tunnel-id>`
running. Confirm the CLI forwards local `127.0.0.1:3124`. Use a fresh complete
invitation that names that loopback endpoint, not a LAN invitation, separate
legacy ID/PIN fields or the tunnel's web URL. Keep the same tunnel and client-side port for
reconnect; the Child pins the endpoint used during pairing. Device approval is
still required. The loopback HTTP legs are local to the two machines; this does
not change the security requirements for the LAN listener.

## Inspect device state from an agent session

In authorized owner Web execution, read `v:devices` for a snapshot including
paired devices without a registered Project workspace. The root does not probe
endpoints. An exact returned device path adds Project-visible workdirs,
operations and a live Shadow process probe where supported. Online status and
anonymous occupancy do not grant permission to browse or execute. See
[device inventory and occupancy](tools-and-automations.md#device-inventory-and-occupancy).

## Run an OS command on Child without registering a workspace

When `v:devices` reports `deviceExecWorkspace`, pass that `device:<nodeId>`
selector as `workspace` to `exec`. This is available in private owner Web sessions,
including background/event continuations and controlled call/task children.
Host-recorded same-Project execution lineage is required; automation,
channel/service sessions and fork-only ancestry do not convey access. No new user
message is required for a continuation.
The command starts in the home directory of the account running Shadow on
Child; change directory inside `script` if needed.
This neither registers a Workspace nor changes the conversation's execution
location. An unavailable Child never falls back to Main. OS commands run with
the Child account's permissions; the starting directory is not an OS sandbox.

## Optional direct Child home reads and searches

To use `read` and `search` directly in Child home, update both
peers and set `"allowDeviceHome": true` in the Child bootstrap configuration.
For desktop installations this is `bootstrap/runtime-config.v1.json` under
that Child profile's Electron user-data directory. Quit Child before changing
this setting, retain its existing configuration, and restart it. Omission or
`false` disables direct home reads and searches; it does not change the default
working directory for paired OS-shell execution.

When `v:devices` reports `deviceHomeWorkspace`, authorized owner Web execution can
pass the reported `deviceHomeWorkspace` value (`device:<nodeId>`) explicitly
as `workspace` in `read` or `search`, with `path: "~"` for the home directory.
A registered Workspace selector does not grant Child home access.
For a Windows Child, `~/AppData/Local/Temp/capture.png` and the file's fully
qualified Windows path both work when the file is inside that Child account's
home. Direct reads return supported images as image content. Paths outside the
home, including targets of links or junctions, are denied without falling back
to Main.
Direct `write`, workspace switching, and automatic workspace registration are
not part of this target.

## Prove that work runs on Child

Create a small, non-sensitive text file in the Child work directory with
content that does not exist on Main. In Main's new-conversation composer, select
the connected Child workdir as the execution location, then send the first
message to create that remote conversation.

Ask the agent to read the file and execute a harmless foreground command in
that directory. Verify the returned content and working directory belong to
Child. The command must be appropriate for the Child OS, not Main's OS.
Disconnect Child and verify the remote location becomes unavailable rather
than silently executing on Main.

Remote sessions still use Main's configured provider. File access and a
foreground OS-shell command are useful first checks; do not start with remote
browser automation, Main-host script computation, attachments or background processes. A Main-authorized JavaScript script can bridge filesystem tools and authorized OS commands to the selected Child; the JavaScript itself does not run on the Child.
Those are not implied by successful pairing. See the
[remote locality contract](architecture.md#locality-contract) for supported
operations and remaining limits.

## Restart and connection recovery

Role/configuration and the credential reference survive Electron restart.
The protected private key stays in the Child's OS credential store. Main
persists the approved device registry and the explicitly enabled network
settings. Existing pairings do not require another PIN on each launch.

When Main restarts, Child reconnects through the device challenge protocol.
When Child restarts, it restores its existing identity. Pending approval or a
disconnected Main must remain visible as such, not as a successful connection.
An offline device does not become a local execution fallback.

Main's network setting is stored in `device-network.v1.json` beside its
cluster registry. If a saved interface disappears, Main itself still starts;
Nodes reports the device-listener error. Select the current address and retry.
Keep Main's address stable. A successfully paired Child's endpoint is pinned;
the current recovery UI retries that saved connection. Automatic LAN discovery
and endpoint migration are not implemented.
Restoring the saved Main address/port restores the existing connection; do not
delete identity data as an ordinary troubleshooting step.

**Turn off listener** stops this listener and disconnects its attached
Children. It is not device revocation: the trusted identity remains persisted,
so re-enabling the same endpoint permits reconnect.

To revoke a Child, open **Settings → Nodes**, expand that computer’s row and choose **Remove device** in the authorized Main desktop
and confirm the device name. Main saves the revocation, disconnects that device,
and rejects its existing credentials on reconnect, including after Main restarts.
Removed devices leave the active list and remain under **Removed devices**.
Conversation history and files on Child are retained. In-flight remote work may
be interrupted; disconnecting does not guarantee that OS commands already
started on Child have stopped.

The earlier native build tested below left shell processes running when its
Child backend was force-killed. Current workdir shells use the independent
supervision and durable reconciliation described in
[crash-safe remote shell recovery](#crash-safe-remote-shell-recovery).
Disconnect alone still does not prove an outcome, and completed side effects
are not rolled back. Inspect affected files before requesting a new execution.
Other unfinished tools can run again after explicit acknowledgement; see
[stopped and interrupted work](using-shadow.md).

If removal cannot be saved, the device is still revoked in memory and disconnected.
Retry removal before restarting Main so the revocation becomes durable.
After revocation, choose **Pair again…** on Child's workspace recovery screen,
then **Restart and pair again**. Restarting can interrupt tasks but preserves
the device identity and folders. Paste a fresh invitation from the same Main,
then verify the fingerprint and approve the new request on Main.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| No suitable address on Main | Connect its LAN/VPN first. `127.0.0.1` is only for same-machine testing. |
| Device port already in use | Pick an unused port on Main and use the resulting endpoint on Child. |
| Child cannot reach Main | Check the selected interface, port, network isolation and OS firewall. Allow only the intended trusted network; do not open public access. |
| Key-store error | Unlock/restore the OS credential store in the same user login session, then retry. Do not replace it with a plaintext file. |
| PIN rejected or expired | Generate and paste a fresh complete device invitation. |
| Pending approval | Compare the fingerprint on both devices and approve the correct request on Main. |
| Approved but offline | Keep both apps running; check the listener and network. Approval is not an online signal. |
| Device administration unavailable in a browser | Use the Main Electron window. An approved Child desktop can create invitations, but cannot approve or revoke devices. |
| UI still says Child setup is unavailable | Rebuild/update and restart Electron. Vite hot reload does not update the main process or backend. |

## Verification boundary

Electron invokes the compiled backend entry as
`index.js child pair --config <absolute-config-path>` in Electron Node mode.
The bounded pairing request, including the PIN, travels through stdin, never
command-line arguments. Packaged builds use
`resources/backend/dist/src/index.js`; source-only pairing scripts are not
required. Child readiness, status, inventory and shutdown use inherited IPC,
not an HTTP endpoint.

The automated integration uses real local TCP HTTP/WebSocket connections,
production pairing and Child runtime code, persisted device references and
registry state, and Child-only filesystem/process work in disposable
directories. It exercises wrong-PIN/fingerprint rejection, pending approval,
disconnect/reconnect and restart. Its injected test key store is not OS
Keychain/Secret Service acceptance.

Separately, the compiled entry was exercised under Electron Node and plain Node
with a synthetic real Windows DPAPI credential, including reuse of the saved
reference. This does not establish native macOS/Linux credential-store behavior.

A companion case starts the actual Main host and creates a remote conversation
through its project-scoped HTTP API, verifies Child-backed folder/file access,
and checks provider-free command history and remote locality after Main restart.
Neither case requires a provider account or sends prompts to an external model.

Passing those checks is not a two-physical-device test, macOS/Linux packaging
acceptance, firewall validation, OS credential-store certification, or full
remote-tool parity. Run the workflow above on the intended devices and test
builds before relying on unattended operation.

### Crash-safe remote shell recovery

Remote workdir shells now use an independent Node guardian, not backend exit
hooks. On Windows, the guardian launches the system Windows PowerShell C#
controller, creates the command suspended, assigns a kill-on-close Job Object,
then resumes it. PowerShell compilation or ownership failures do not fall back
to an unowned command. On macOS/Linux, a second independent Node controller
owns a dedicated process group. A stdin gate prevents the command from starting
until the outer guardian has acknowledged its group ID. If the outer guardian
dies, the controller stops the group and saves its receipt; if the controller
dies, the outer guardian stops the acknowledged group and leaves the execution
outcome unknown. Runtime IPC closure, cancellation, and the 128 KiB output limit
stop the owned command tree. Deadline-enforced foreground shells also stop on
their original deadline. Negotiated `shell.untilExit` execution instead uses that
deadline only for admission: `exec.timeout_ms` is a Main wait window (default
120s, 0 transfers immediately), not a process lifetime. Wait-window expiry
transfers to the existing `bg:` manager without killing the Child process.
Background read/completion/continuation/cancel use the same Project/owner controls
as local exec. Turn abort after transfer does not cancel the background process.
Cancel before admission/while writing its journal claim cannot be lost merely
because the underlying executor has not created a job yet; after starting, cancel
waits for terminal cleanup acknowledgement. A missing acknowledgement after 10s
is reported as unconfirmed, never as successful cleanup. Windows adds PowerShell
startup overhead; locked-down environments that prohibit `Add-Type` fail
explicitly.

Child stores credential-scoped admission tombstones, bounded output, and final
receipts in `shell-executions-v1` beneath its data directory. New Main uses the
advertised `workdir.process.execute-once` and `workdir.process.reconcile`
operations in workdir execution-v2 job envelopes. Until-exit lifetime is an
explicitly advertised shell implementation feature, not a new permission grant.
Older Children without `shell.untilExit=true` refuse the request before journal
claims or process start and must be updated for background execution. Execution identity is
derived from the saved tool call and its physical session identity, then scoped
by Project. Records are retained rather than expired into permission to rerun.

A lost receipt for a still-pending synchronous tool pauses the session without
fabricating a tool result or allowing the model to retry automatically. An exec
that already returned a `bg:` ID is different: its runtime-owned background task
reports `failed` with **OUTCOME UNKNOWN**, possibly still running, and do not
rerun. That background handle has no reconnect/reconcile tool; inspect the Child
journal and side effects. Original-call reconciliation remains an internal
recovery API, not an exposed background recovery command. **Continue** queries the original admission:
it returns saved output when available, otherwise keeps the outcome unknown.
It never starts a missing remote shell command. This also applies to legacy
calls without journal records, changed execution scope, and unavailable records
after history/segment changes. The user must inspect partial effects and issue a
new request if re-execution is desired. Other unfinished tools retain their
existing replay behavior, with explicit acknowledgement in the UI and resume API.
JSONL and SQLite preserve that recovery metadata, including legacy histories.
A late independent process receipt may supersede an earlier unknown-outcome
diagnostic. It never supersedes an already known terminal execution outcome.

This is not rollback, exactly-once side effects, or an OS sandbox. POSIX processes
that deliberately leave their owned process group are outside this ownership
model. The earlier single-layer POSIX guardian had a confirmed cleanup failure
when killed, recorded in the
[guardian-loss acceptance](#guardian-loss-acceptance--2026-10-03). The
[two-layer repair](#posix-supervision-repair-and-native-retest--2026-10-03)
passed the individual-supervisor and Child-plus-outer-guardian cases. Loss of
both POSIX supervision processes together, power loss and filesystem corruption
remain outside that evidence. An unavailable receipt remains unknown. The
legacy raw `process.execute` protocol is not the durable workdir-shell path.

Native release CI runs the process-owner SIGKILL, descendant-write cessation,
journal replay, project-isolation, and both-storage recovery regressions in
`src/execution/processes/guardian_test.ts`, `src/execution/shell-journal_test.ts`,
and `src/sessions/session-recovery_test.ts`.

## Physical Windows/macOS acceptance — 2026-10-03

Both directions were exercised with unchanged packaged Electron 44.1.1
application entries, separate test profiles and native backend sidecars:

| Main | Child | Result |
| --- | --- | --- |
| Windows x64 | macOS 26.4.1 / Apple Silicon | Passed the bounded checks below |
| macOS 26.4.1 / Apple Silicon | Windows x64 | Passed the bounded checks below |

The packages were built natively from the same local source, including
uncommitted changes and the packaging repairs found during this run. Their
release-manifest source fingerprint was
`24f363bb9d62794982b6e0e4b6cc59681830e474f316731ee8083ee18922b26a`.
Both native package-verification commands passed. This was not an Actions run
of an older pushed revision.

The checks covered fingerprint approval, real connected workdir advertisements,
macOS Keychain and Windows CurrentUser DPAPI, remote conversation creation,
Child-only text reads/writes and previews, Unicode filenames/content, foreground
OS commands, the Child's default shell, nonzero exit reporting, Git status/diff,
and allocation of a managed remote session directory. A deterministic
loopback-only OpenAI-compatible test provider drove the real session/tool loop;
no external model account was used. The shared-directory command results
identified `Darwin` on Mac and `Win32NT` on Windows, with their Child-local paths.

Closing either Child window kept the connection alive. Turning off the device
listener and quitting Child made existing previews and new remote-folder
requests fail with HTTP 503 rather than use Main's filesystem. Re-enabling the
listener, restarting each Child, and restarting each Main restored the same
approved node identity and existing remote conversation without another PIN.
Graceful application shutdown also released the owned control/device listeners.

Device traffic used the physical trusted LAN directly, not an SSH forwarding
tunnel. SSH forwarded only loopback renderer diagnostics for automation. Windows
needed an explicitly approved firewall exception restricted to the Mac's IP,
the test listener address/port and the tested executable. The Mac login Keychain
had to be unlocked by its user; a locked store correctly prevented pairing.
The copied-source preparation also had to exclude transient test files rather
than archive a source tree while another test was writing into it.
The test applications, local provider fixtures, diagnostic tunnel and temporary
firewall exception were stopped or removed afterward; the isolated packages and
test profiles were retained for reproduction.

These results do not certify every remote tool, real-provider behavior,
macOS Intel, installation/upgrade, Developer ID/notarization, OS services,
sleep/wake, address changes, prolonged unattended operation or arbitrary
network failures. The existing WIP locality and trusted-network limits still
apply.

### Failure and revocation follow-up — 2026-10-03

The same Windows x64 and macOS arm64 packages and source fingerprint were
subsequently exercised in both directions. No runtime code changed during this
follow-up. Each interruption probe started a foreground OS-shell command with
a descendant process that repeatedly appended timestamped records to a
Child-only test file. Starts, writes, completion markers and process liveness
were observed independently of the session transcript.

| Scenario | Physical observation |
| --- | --- |
| Cancel an active request | Both command trees stopped, writes stopped, and the session became cancelled. A new user input closed the unfinished call/result pair without rerunning the command. Reusable sessions intentionally retain an unfinished call for explicit Continue until then. |
| Remote command deadline | A 4.5-second deadline terminated both process trees before their 18-second probes completed. Main persisted an explicit `deadline-expired` result. |
| Turn off the listener during execution | Both probes stopped in this run. Main persisted `remote-node-unavailable`, reported the process state as unknown, and returned HTTP 503 for remote previews. Re-enabling the listener recovered the same identity and original session without replaying the command. This is not a packet-loss or network-blackhole test. |
| Force-kill the Main backend | Child stopped the active command tree. Restarting Main preserved the session with `interrupted` recovery metadata and did not automatically replay the unfinished tool. |
| Force-kill the Child backend | **Earlier-build defect:** both probes continued writing and reached their own 20-second completion after the backend died. Main correctly reported an unknown state and did not replay the command after Child restart. The probe's own finite duration, not Shadow cleanup, stopped these orphaned processes. |
| Remove a connected Child during execution | Each real packaged Nodes UI showed the named confirmation, moved the device to Removed devices and removed its available capabilities. The active probe stopped in this run. Remote previews and new remote-session requests returned HTTP 503 with `capability-revoked`. |
| Restart both apps after removal | The revoked registry state survived full application restart. The unchanged Child node ID/fingerprint remained offline, and its old public credential identity was refused a new challenge with HTTP 404 `credential_not_available`. History and Child files remained. The Child UI currently gives a general authentication/unavailability message rather than identifying revocation specifically. |

macOS also performed two actual Deep Idle sleep/wake cycles, one idle and one
with both directions executing. `pmset` recorded 45 seconds asleep in each
cycle, followed by the specifically scheduled wake. Both directions recovered
their existing identities and original sessions. During the in-flight cycle,
the Mac Child probe resumed and completed once; with Mac as Main, the Windows
Child probe was interrupted and Main saved an explicit unknown-state remote
error after waking. Neither command was replayed. Recovery therefore does
**not** mean an interrupted task always continues transparently. These short
cycles do not cover long sleep, overnight operation or interface/address changes.

Sleep scheduling required user-approved native administrator authorization
through a GUI helper launched by LaunchServices; SSH-launched authorization
did not present a usable prompt. The user unlocked the Mac after waking for
the real removal UI checks. Locked/hidden windows intentionally pause inventory
refresh; a direct API check is not evidence that a hidden UI refreshed.

An initially launched Windows app outlived its launcher's output pipe, causing
an Electron `EPIPE` error dialog during shutdown. The isolated test process was stopped,
then relaunched with persistent stdout/stderr log files and a waiting launcher
before the successful revocation persistence check. This was a test-launcher
lifetime issue, not evidence of failed registry persistence.

Acceptance reports, native power logs, process observations and packaged UI
screenshots were retained with the test artifacts. The two isolated test
pairings are now deliberately **revoked**, not reusable connected fixtures.
The test apps, fixture providers, diagnostic tunnel and narrow firewall
exception were cleaned up after the follow-up; no test-owned wake events remain.

### Independent-supervision retest — 2026-10-03

After implementing crash-safe supervision and reconciliation, matching native
Windows x64 and macOS arm64 Electron packages were rebuilt from the current
local source, including its uncommitted changes. Both package-verification
commands passed, and the working source still matched the accepted packages'
source fingerprint after the physical run:
`ebb90420467bbedea2f536548c21c448115b2f11811c306fcf08c97fae0525f8`.
These were native builds, not an Actions run of an older revision.

Fresh, isolated profiles were paired in both directions through the packaged
bootstrap and device-approval paths, using Keychain and DPAPI. The earlier
revoked pairings were not reset. The real session/tool loop again passed
Child-only reads/writes and previews, Unicode paths/content, explicit and
default foreground shells, nonzero exit reporting, Git status/diff, and managed
remote-session allocation.

All ten physical fault cases passed, five in each Main/Child direction:

| Scenario | Result on both Child platforms |
| --- | --- |
| Force-kill Child backend | The independent guardian stopped the command and its descendant. Restart plus explicit Continue recovered the original `execution-interrupted` receipt, not a new command. |
| Force-kill Main backend | Child stopped the command tree. Restart preserved pending recovery; explicit Continue recovered the original `cancelled` receipt. |
| Cancel active request | The command tree stopped. The pending call remained until acknowledged Continue reconciled its `cancelled` receipt. |
| Command deadline | A six-second original deadline stopped the 20-second probe and persisted `deadline-expired`. |
| Turn off listener during execution | The command tree stopped. Reconnection restored the same identity without replay; acknowledged Continue recovered its original `cancelled` receipt. |

Each probe independently checked its parent/descendant PIDs, Child-only writes,
start markers and natural-completion markers. Both processes were no longer
running within the ten-second observation bound; writes stopped, no probe
completed naturally, and each command started exactly once, including after
reconnection and recovery. In all eight pending-recovery cases, the resume API
rejected missing replay acknowledgement with HTTP 409. Both actual Main
renderers also showed disabled Continue until the checkbox was selected;
clicking it reconciled the Child-crash receipt and cleared recovery. Packaged
UI screenshots and detailed reports were retained.

Focused regressions also passed: Windows reported 65 passes and one POSIX-only
skip in the combined supervision/journal/session/client/UI-logic selection,
21 passes and one skip in the real-transport selection, and native macOS
reported 14 passes for supervision/journal/capability-shell tests. These
selections overlap; they are not independent totals or the full test suite.
The shared release preparation passed the existing typechecks and builds.

The four native applications, both local provider fixtures and the diagnostic
SSH tunnel were stopped. Process/listener checks on both hosts found no
remaining test apps or test listeners, and the scoped firewall exception was
removed and verified absent. Packages, reports and the fresh paired profiles
were retained for reproduction; those profiles are not running services.

The limitations in [crash-safe recovery](#crash-safe-remote-shell-recovery)
still apply. In particular, this does not prove rollback, exactly-once side
effects, simultaneous guardian failure, power-loss recovery or arbitrary
network-blackhole behavior. Sleep/wake and revocation observations above
belong to the earlier build and were not rerun for this revision. Real external
providers, long-running unattended operation, installation/upgrade,
notarization and macOS Intel remain outside this acceptance.

### Guardian-loss acceptance — 2026-10-03

The same native packages and source fingerprint
`ebb90420467bbedea2f536548c21c448115b2f11811c306fcf08c97fae0525f8`
were then tested with faults in the supervision layer itself, not just its Child
backend owner. The source fingerprint was rechecked after the run. Each
foreground command started a descendant writing every 200 ms, with a 12-second
remote deadline and a separate 24-second finite test lifetime.

| Child | Fault | Command cleanup | Durable recovery |
| --- | --- | --- | --- |
| Windows x64 | Kill Node guardian | Command and descendant stopped; no natural completion or writes past deadline | No independent process receipt; outcome remained unknown |
| Windows x64 | Kill Node guardian and Child backend together | Command and descendant stopped; no natural completion or writes past deadline | Restarted Child retained admission without a final process receipt; outcome remained unknown |
| Windows x64 | Kill PowerShell Job Object controller | Command and descendant stopped; no natural completion or writes past deadline | Surviving Node guardian saved `supervisor-failed`, not a successful execution receipt |
| macOS arm64 | Kill Node guardian | **Failed:** command and descendant continued past the deadline and completed their own 24-second lifetime, with 119 writes | No independent process receipt; outcome remained unknown |
| macOS arm64 | Kill Node guardian and Child backend together | **Failed:** same deadline overrun and natural completion, with 119 writes | Restarted Child retained admission without a final process receipt; outcome remained unknown |

Thus Windows passed all three tested cleanup cases; macOS failed both. The Mac
probes stopped because their deliberately finite fixtures ended, not because
Shadow recovered ownership. Protecting against Child backend loss is not the
same guarantee as protecting against guardian loss. The macOS supervision
layer still needs additional cleanup ownership; these results must not be
reported as complete crash-safe process containment.

This describes the earlier single-layer build. The repair and its separately
fingerprinted native acceptance are recorded below; the failed observations
remain historical evidence, not the current implementation's result.

Replay safety passed separately in all five cases. Each command and descendant
started exactly once. Two explicit Continue attempts per case, followed by a
third after force-killing and restarting Main, all preserved the pending
unknown outcome without rerunning the command or fabricating a tool result.
Every attempt without acknowledgement returned HTTP 409. The five recoveries
survived Main restart, and both packaged renderers continued showing the
recovery notice with unchecked acknowledgement and disabled Continue.

The test runner records cleanup and replay safety as separate outcomes, and
retains process ancestry, start/write/completion observations, journal evidence
and screenshots. No runtime implementation changed during this acceptance.
No sleep, power-loss, Linux guardian-loss or long-duration tests were performed.

### POSIX supervision repair and native retest — 2026-10-03

The additional independent POSIX controller and launch gate were implemented
without another compiler dependency, OS service or package dependency. The
controller and outer guardian provide reciprocal process-group cleanup, and
reconciliation now accepts a late authoritative process receipt after an
earlier unknown diagnostic. Admission-gate tests also kill the controller
before acknowledgement and prove that the command never starts.

Matching Windows x64 and macOS arm64 Electron packages were rebuilt and
verified from source fingerprint
`6ca340a51e04da24bb6487dd2b5db93b8570278c2bb84db9d840bab59a3e9b34`,
which still matched the working source after native acceptance. Fresh isolated
profiles used the native Keychain/DPAPI pairing path and the deterministic
loopback providers.

To avoid requiring another administrator prompt, this round used an
explicitly different transport arrangement: Windows Main listened only on
loopback, and Mac Child reached it through an SSH reverse forward also bound
only to loopback. Mac Main to Windows Child still used the direct trusted LAN.
Both directions executed on the two physical devices, but this round is not a
fresh direct-LAN/firewall acceptance for Windows Main. No new firewall exception
was installed, and the previous exception remained removed.

All six supervision-layer cleanup checks passed:

| Fault | macOS Child | Windows Child |
| --- | --- | --- |
| Kill outer Node guardian | Command tree stopped; original independent `execution-interrupted` receipt reconciled | Command tree stopped; missing receipt remained unknown |
| Kill outer Node guardian and Child backend together | Command tree stopped; restarted Child reconciled the original independent receipt | Command tree stopped; restarted Child retained unknown outcome |
| Kill platform controller | Outer guardian stopped the command group; missing receipt remained unknown | Job Object stopped the command tree; saved `supervisor-failed` remained unknown |

No probe completed naturally, wrote past its deadline, or started more than
once. Main restart preserved the two reconciled Mac outcomes and the four
remaining unknown recoveries; further Continue attempts never replayed a
command or fabricated a result. Both packaged renderers retained the explicit
acknowledgement controls for pending unknown outcomes.

The original ten cases also passed again: Child crash, Main crash, cancellation,
deadline and listener interruption in both directions. Child-only file and
preview operations, Unicode, default/explicit shells, nonzero exits, Git and
managed directories passed in the rebuilt applications. Thus this round covers
16 native fault cases, not just host-Node regression tests.

The focused Windows selection passed serially with 68 passes and three
platform skips; the native Mac host-Node selection passed all 19 cases. Shared
release preparation passed all existing typechecks/builds. An earlier parallel
Windows run hit a JSONL rename `EPERM`; its isolated 42-case session/UI-logic
rerun and the complete serial selection passed. No unrelated storage change
was made to conceal that transient failure.

All four test apps, both providers and the SSH forwards were stopped. Final
checks found no test listeners or supervisor processes on either host, and no
temporary Windows firewall exception remained. Packages, profiles and evidence
were retained; the fresh Mac Child profile requires its temporary loopback
forward and is not a standalone LAN pairing.

The two-layer design is not kernel-enforced POSIX containment. Losing both
POSIX supervisors, deliberately escaping the process group, power loss and
corrupt storage remain outside the tested guarantee. Sleep/wake, Linux native
packaging, real providers and prolonged unattended operation were not tested
in this round.
