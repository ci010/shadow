# Mobile client and release boundary

Shadow's Capacitor application is a **client of an existing Main**, not a
Main runtime or execution Child. Vue assets are bundled with the native app;
the Node backend, provider credentials, agent loop, SQLite/JSONL history,
shells and MCP processes remain on Main or supported desktop Children.
Capacitor does not embed Node. A mobile installation does not advertise shell
or workdir execution support.

Native phone pairing grants owner access but does not create an execution
node. Pair only your own phone. Phone activity does not establish desktop
occupancy on Main.

This is an initial implementation, not evidence of App Store acceptance or
physical-device release certification. Native signing, installation, Keychain /
Keystore behavior, background/resume and TLS access must be verified on real
iOS and Android devices. See [native builds and signing](../mobile/README.md).

## Android: encrypted phone access over Iroh

This is a client connection, **not** a Child enrollment. Start the matching Main build with encrypted connections enabled, then on **Main → Settings → Nodes → Phone access** select **Create encrypted Android invitation**. Do not enable the separate HTTP phone listener. Send the complete `Shadow-Phone/2` text privately to your own Android device, paste it in **Phone pairing details**, leave **Allow LAN HTTP** off and connect. Pairing is LAN-only over a direct private path. An invitation includes the pinned Main endpoint and a one-use five-minute code; protect it like a password. Do not use the desktop Child invitation. Existing HTTP(S) phone installations do not migrate silently: disconnect the old session and use a new encrypted invitation.

The Android app protects a persistent Iroh identity using Android Keystore. A loopback-only bridge carries the bundled WebView's HTTP and ticketed WebSockets over authenticated QUIC streams (`shadow/phone/1`); no public HTTP listener is added. Main binds each mobile authorization, resource ticket and live connection to the phone's verified Iroh peer. A new valid invitation from the same Main can replace a lost authorization for that phone, invalidating its previous grants. **Disconnect phone** on Main revokes it. Turning off the old HTTP listener does not revoke encrypted phones. Do not expect execution folders or node administration on a phone.

**Home and work on the same Android phone.** Keep the original encrypted pairing.
On the other LAN, choose **Add Main** in **Main connection** or on the
connecting/error screen. Give the computer an optional local name and paste its
own encrypted Android invitation. The phone stores up to eight independent
pairings in native secure storage. Older single encrypted pairings are recognized
without a new invitation. Pairing the same Main again replaces only that grant.
The separate HTTP(S) mode remains single-Main; it does not participate in discovery.

With multiple pairings, on launch or foreground return the phone checks only
saved endpoint IDs on the active Wi-Fi or Ethernet link. A unique reply takes
priority over the previous Main, even if the previous one has a private relay.
If several respond, the current Main (last verified Main at startup) is kept
only if it also replied. Otherwise, including on cellular or when multicast is
blocked, **Choose a Main** appears before a new connection is attempted. Even
if only one Main has a relay, tap the one you want. Relay labels describe the
saved configuration, not live availability. Only the selected Main is tried;
retries do not switch to another Main. With just one pairing, normal automatic
reconnection is unchanged.
No MAC address, Wi-Fi name, location permission or IP-based trust is required.
Discovery only selects a candidate: the pinned Iroh peer and the corresponding
phone authorization must still verify before the workbench opens. Returning
from a file picker keeps its original Main. An open chat is not redirected in
place just because the network changes.

Switching ends the previous workbench connection without revoking its grant.
Unsent attachments and in-memory-only drafts do not move between computers.
**Disconnect current Main and revoke access** removes only the selected grant;
if disconnected offline, also revoke it on that Main.

On LAN, look for **Direct** in the phone connection details or the Main phone list. Android can check for changed private hints using bounded link-local discovery; QUIC still checks the fixed Main ID. If the network filters multicast and the old address no longer works, reconnect with a fresh invitation on the new LAN. The client revalidates when foregrounded and retries transient failures without replaying chat requests. No background availability guarantee is made.

For remote use configure a [private Iroh relay](iroh.md#optional-self-hosted-relay) on Main. The phone uses only that private relay, not a default public service. Leave the paired app open while it can still reach Main: authenticated hints refresh on connection, resume and approximately every 20 seconds in the foreground. A phone already out of reach cannot learn a new relay until it reconnects. The private relay roster includes paired phone endpoint IDs, not workbench grants. Remote revocation can lag local revocation during a relay management outage. With a working private relay, an authenticated connection can still optimize to a direct network path. Check **Relay** on a network without direct connectivity to confirm forwarding. LAN testing alone is not proof of cellular reachability.

**Optional mobile data fallback while on Wi-Fi.** For an encrypted Android
pairing with a saved private relay, enable **Use mobile data if Wi-Fi fails to
connect** under **Main connection** or on the connection screen. This phone-wide
preference is off by default. It can incur mobile data charges, including chat
and file transfers. Ordinary Android default-network use is unchanged.

Shadow first tries the selected Main on the default network. If session
verification fails transiently on Wi-Fi, a foreground retry can request a
validated cellular network (up to six seconds). Only the private `:cellular`
Iroh service is bound to that network, not the WebView, other apps or the whole
phone. It uses the existing phone identity and the **same** pinned Main and
private relay, without LAN discovery or saved LAN addresses. Iroh can negotiate
a direct path via NAT traversal or carry traffic through the relay. **Mobile
data fallback active** identifies the network separately from **Direct** or
**Relay**. A working Wi-Fi relay connection does not need a cellular retry.

No new cellular attempt is made for pairing, LAN-only targets, a denied grant
or an unselected Main. VPNs, Data Saver, carrier restrictions or unavailable
mobile data may prevent fallback. Failed fallback attempts back off for a
minute while normal connection retries continue. Disabling the switch, changing
Main, losing the network or leaving the app without the optional foreground
chat service releases the fallback. Returning to the app checks the default
network again. No chat submission is replayed.

Android forwards default-network changes and foreground resumes to Iroh, even
while a dial is pending. An unavailable relay alone never tears down a healthy
direct connection. With an active network, the phone can rebuild its transport
after 30 seconds of repeated failed dials or stream opens, or sustained sends
without replies. It keeps the same loopback origin and Keystore identity, closes
the stale endpoint before attaching the configured relay, and leaves retrying
requests to the client. It does not replay chat messages. Repeated rebuilds back
off up to two minutes. The native `ShadowIroh.status()` includes a coarse
`relayHealth` code and a per-tunnel `transportRebuilds` count; these are separate
from the selected connection path. No session token or raw dial error is logged.

## Separate HTTP(S) mobile endpoint (iOS and compatible Android clients)

### Trusted LAN: use the desktop app (no environment variables)

In the authorized Main desktop app, open **Settings → Nodes → Phone access → Phone access settings**. Review the
unencrypted LAN HTTP warning, acknowledge it, then choose **Enable / retry phone
access**. Main automatically selects a private RFC1918 IPv4 interface and starts
a separate phone-only listener (default port 3125). Its address, pairing-code
action, authenticated session list and disconnect controls appear in the same
section. Paste the complete **Phone pairing details** into the native Shadow
phone app; explicitly enable **Allow LAN HTTP** on the phone as well.

The opt-in and port are persisted in the app's devices directory as
`mobile-network.v1.json` and restored at startup. No listener is started by
default. Turning access off disconnects all phone sessions and invalidates codes
and resource tickets. After a network change, retry to select a current address;
check the displayed endpoint if multiple LAN/VPN interfaces are present. On
failure, the UI shows the cause (no private interface, occupied port, or system
permission); select a different port or reconnect to the LAN and retry. This
does not modify the firewall. If necessary, allow the running Shadow backend
only on your trusted LAN through the operating system's normal controls.

LAN HTTP is unencrypted, including codes, bearer tokens and conversations.
Never port-forward it to the Internet. This listener serves only authenticated
phone traffic, not the desktop app, local administration, browser login, device
pairing or Vite. Main still requires a launch credential, supplied by Electron.
The ordinary local gateway remains unchanged. This flow is for the native app,
not a mobile browser. Prefer the HTTPS deployment below outside a trusted LAN.

### Operator-managed HTTPS (optional)

Existing `SHADOW_MOBILE_*` environment configuration remains supported and takes
precedence over app settings; the UI labels this read-only override. Remove the
overrides and restart Main before switching to app-managed LAN settings.
Headless deployments use their existing protected launch-credential setup.

Set these in Main's process environment before starting it:

```powershell
$env:SHADOW_MOBILE_ORIGIN = 'https://shadow.example.com'
$env:SHADOW_MOBILE_PORT = '3125'
```

This starts an additional HTTP listener on **127.0.0.1:3125 only**. Put a trusted
HTTPS reverse proxy on the same host in front of that listener, using exactly
the configured public origin and a certificate trusted by the phone. Prefer a
private VPN with HTTPS for personal deployments. A minimal Caddy site is:

```caddyfile
shadow.example.com {
    reverse_proxy 127.0.0.1:3125
}
```

Obtain certificates and configure DNS/network access through the operator's
normal deployment process. This feature does not install Caddy, alter firewalls,
provision DNS, expose a development server, or disable certificate validation.
Do not proxy the ordinary Main gateway, inspector, Vite, or device listener to
the mobile endpoint. Do not set the upstream listener to a public interface.
Do not enable request-body, authorization-header, or query-string logging on
the proxy: resource URLs contain short-lived read tickets.

Forward both authenticated `POST /api/live/ws` and long-lived WSS upgrades on
that path to the same phone listener. Preserve the public `Host`, native
`Origin`, `Sec-WebSocket-Protocol` offers and selection, and WebSocket
`Upgrade`/`Connection` semantics. Allow CORS preflight and keep connections
open across idle periods. Do not log the subprotocol header: it carries a
one-use proof. Use trusted TLS end to end between
the phone and the reverse proxy; the unencrypted hop is loopback on Main.
The backend does not trust forwarded headers to determine a caller's address.
The configured origin is an operator assertion about this HTTPS deployment,
not automatic TLS provisioning. Public Internet deployment still requires
operator-managed rate limits, updates and operational review.

## Pair, disconnect and revoke

Choose **Create phone pairing code** in **Settings → Nodes → Phone access**. Expand **Phone access settings** to see paired sessions or **Disconnect phone**.
Choose **Copy phone pairing details** and paste the result in the phone app. **Pairing grants owner access to application data and
actions**, including projects, chat, configuration and provider setup; it is not
a multi-user or read-only authorization model. Do not share codes with others.
Runtime control, device pairing/network administration and cluster endpoints
are not exposed by the mobile gateway.

Successful pairing creates a long-lived authorization with **no fixed expiry**,
valid until removed on this computer or disconnected on the phone. Pairing codes
still expire after five minutes and can only be used once; that countdown is not
an expiry for the paired phone. The phone stores the bearer in native
Keychain/Keystore storage, not localStorage or Capacitor Preferences. Main
persists only the necessary token hashes and authorization metadata in its
versioned `devices/mobile-authorizations.v1.json` device authorization snapshot
(owner-only atomic writes), alongside the Child registry, not in session history
JSONL or SQLite. Ordinary Main restarts preserve paired authorization. A corrupt
snapshot prevents the phone listener from starting rather than silently granting
access or replacing trust state. A failed durable grant/revocation write is an
error, not a successful pairing/disconnection; retry it before assuming removal.
There is no background refresh token. Live streams and short-lived resource
tickets are not restored across restarts.

The new pairing/session protocol uses `version: 2, expiresAt: null`. Updated
clients still accept an unexpired version-1 credential and migrate its secure
record only after Main successfully authenticates it and returns a version-2
session response. Missing expiry fields, expired old credentials and malformed
responses are not treated as permanent authorization. Old Main versions kept
phone authorization only in memory, so a grant lost on upgrading/restarting old
Main cannot be recovered: pair once again with the updated Main and phone app.
The native encrypted-storage container and device-only protection are unchanged.

Disconnecting revokes the authorization. If a phone disconnects while offline,
only its local credential can be cleared; remove its session on Main to confirm
remote revocation. Use **Disconnect phone** next to the relevant session in Nodes → Phone access → Phone access settings.

Revocation and shutdown abort associated live streams and invalidate resource
tickets; shutdown does not expire the paired authorization. File access tickets
remain short-lived (one minute), even for a permanently paired phone. Listing
sessions does not return their secrets. Browser cookies,
desktop launch credentials and Child keys cannot authenticate
at the mobile gateway.

## Project and workspace navigation on phones

After pairing, the menu in the single phone header opens Main's existing project
catalog and conversations. Projects show a unified chat list. To start in a
registered workspace, choose **New conversation**, then the project and workspace.

When a session list or activity snapshot is unchanged, Main passes through
HTTP 304 and its validator so the client can reuse that project's snapshot.
Redirects remain blocked. On the encrypted phone link, an idle HTTP connection
finishes its QUIC send stream normally after a completed response so slow
readers can drain buffered bytes. This does not extend the keep-alive timeout.

The header title opens the retained editor views. Conversation actions belong to
the focused conversation, while explorer files and project documents use the
shared editor header. **Browse files** opens a dismissible sheet on phones rather
than reserving a desktop-width blank column. A draft without file roots explains
how to choose a workspace or start a conversation. Native Android system-bar
insets use Capacitor's injected safe-area variables, with browser `env()` fallback.
Rendered regression tests exercise the mobile client context, initial drafts,
project/workspace selection, retained documents and narrow layouts; they do not
replace a real Android/iOS status-bar, keyboard and pairing check.

## Transport and mobile lifecycle

The bundled app connects to a validated HTTPS Main origin, or an explicitly
acknowledged private numeric LAN HTTP origin. Native origins
`capacitor://localhost` (iOS) and `https://localhost` (Android) have an explicit
CORS policy; CORS alone never grants access. Redirects from proxied application
APIs are rejected rather than forwarding credentials to another origin.

Upgrade Main and the phone app together. The [shared live protocol](realtime-protocol.md)
has no SSE fallback. Authenticated fetch sends the existing paired bearer on
`POST /api/live/ws`. The app offers the returned protocol and one-use proof,
not the bearer, as WebSocket subprotocols on the same path (WSS for HTTPS,
WS for opted-in LAN HTTP). The ticket expires after 15 seconds and is bound to
the native Origin, listener and Host. The phone listener does not accept direct
upgrades without a ticket. Logout or revocation closes the live socket.
Reconnecting requires a fresh ticket; history paging and recovery reads still
use authenticated HTTP.

Media elements and downloads cannot attach bearer headers. The authenticated
client requests a sixty-second ticket for an exact approved resource URL.
Eligible resources are session media, session/folder raw files, and I/O artifacts.
Interactive HTML previews are source-only on mobile; tickets do not authorize
linked static-page trees. Raw resource responses carry a restrictive sandbox CSP.
These tickets authorize only GET/HEAD (including range reads), not API mutations
or other resources, and expire with the parent session. The general API token
never appears in a URL. Responses are not cacheable.

A ticketed fetch never includes the pairing bearer. On a 401 the app can
request a new ticket for the same file and retry the read once. A denied
business request or ticket issuance checks `/mobile/v1/session` separately;
only confirmed revocation or expiry clears the pairing, not a failed download.
On Android 10 and later downloads go to the system Downloads collection.
Android 7–9 opens the system Save As picker after the transfer. No broad
storage permission is needed. Keep the app open until the transfer completes.

The phone is not an always-online execution node. Main continues accepted work
while the app is backgrounded or offline; foreground re-entry checks the
session and reconnects live updates against committed history. Notification
delivery, background task execution and offline agent operation are not part of
this release. Agent-requested camera, microphone and screen-capture I/O remain
unavailable in the native client. Manual file selection/uploads and forms remain available.

On phones, tap **+** in a new or existing conversation to select photos, take a
photo, record video or record an audio attachment. The system picker may offer
files instead of direct capture depending on the device. In secure contexts with
MediaRecorder, audio recording stays in the sheet. Stop to attach (automatic
at 10 minutes), or cancel, dismiss the sheet or background the page to discard.
Otherwise the system audio picker is used. Attachments stay in the draft until
sent; recording does not invoke transcription. Native permission changes require
a rebuilt app.

### Image delivery (matching Main, desktop and Android builds)

**Original** is the default: the app uploads the full photo. If selected,
**Standard** may resize large camera JPEGs before upload (2048 px long edge,
JPEG quality 0.86, only if smaller). Standard is not a metadata scrubber: unsupported images,
small photos, likely screenshots and unsuccessful conversions can be sent
unchanged. Choose Original for fine details or archival use. The viewer can
only retrieve the version actually uploaded. Upload progress counts completed
files, not bytes. Cancelling an upload keeps the draft; retry is an explicit
send/queue action, never automatic replay of an unconfirmed chat submission.

The bundled client and desktop display history use session- and segment-scoped
image references. A visible bubble requests a thumbnail (up to 420 px); opening
it requests a preview (up to 1280 px) and **View original** loads the available
full image. Animated originals may have still previews. Derived images are
best-effort; unsupported conversions can return the stored image instead.
The cache is bounded in memory, not part of the encrypted offline text copy.
Original uploads are checked against their recorded digest when different from
the model copy. Older messages have only their saved image, which may already
have been optimized. Removing a private upload can make its original unavailable.

On paired Android and Iroh Child connections, these authorized `/api/media`
requests use the same encrypted transport as chat. No additional listener or
HTTP downgrade is needed. JPEG, PNG, GIF and WebP uploads above 5 MiB use
the streaming endpoint. The 5 MiB / 25 million pixel budget applies to the
model copy, not the original on Main. Over-budget photos are automatically
reduced; animated originals retain their animation, but a reduced model copy
uses the first frame. Device, transport, disk, decoder safety and provider
limits still apply. If processing fails before admission, the bubble identifies
the image by number. Retry reads the original uploads again instead of replaying
the previous turn. Failed delivery entries are runtime-only.

Future camera/file/location execution capabilities would require
a separate native Child implementation and protocol/lifecycle work.

## Why not mobile Main or the existing Child?

The current Main and Child implementations depend on Node APIs, host processes,
desktop credential-store adapters and filesystem ownership. Capacitor supplies
a WebView and native plugin bridge, not those backend facilities. iOS suspends
ordinary background applications; Android foreground services and background
network access are restricted. Neither platform promises a permanent WebView
worker or connection.

Sources checked for the architecture decision:

- [Capacitor runtime and native bridge](https://capacitorjs.com/docs)
- [Capacitor build environments](https://capacitorjs.com/docs/getting-started/environment-setup)
- [Capacitor production security](https://capacitorjs.com/docs/guides/security)
- [Apple background execution](https://developer.apple.com/documentation/uikit/extending-your-app-s-background-execution-time)
- [Apple App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/)
- [Android foreground services](https://developer.android.com/develop/background-work/services/fgs)
- [Android Doze and App Standby](https://developer.android.com/training/monitoring-device-state/doze-standby)

Android can be built on Windows with its native SDK/JDK toolchain. iOS requires
macOS and Xcode, locally or on CI. An unsigned Android release build or iOS
simulator build is a compilation artifact, **not a signed installable store
release**. Store distribution additionally requires publisher identifiers,
signing credentials, developer accounts and platform acceptance.

### One-copy phone pairing

On Main, open **Nodes → Phone access**, enable access on a trusted network,
then create a phone pairing code. **Copy phone pairing details** copies one
`Shadow-Phone/1` payload containing the canonical origin, one-use code and expiry.
Send it privately to your phone and paste the complete text into the single
**Phone pairing details** field. HTTP still requires a separate, unchecked-by-default
**Allow LAN HTTP** confirmation. Nothing in pasted text grants transport consent.
The original address / code / expiry clipboard format remains accepted, including
extra whitespace or line breaks. Invalid origins, paths, codes and expired details
are rejected; create a fresh code on Main if it expired or was already used.
Pasted secrets are cleared on submission and are never placed in URLs or browser storage.

### File picker and background safety

On Android over Iroh, switching apps keeps the workbench, scroll position and
unsent draft **in memory**, hidden and inert. New Main requests, presence and
resource renewals pause. Under **Settings → Main connection → Background
connection limit**, choose immediate disconnect, 30 seconds, 1, 5, 15 or 30
minutes (default 30 minutes), 1 or 2 hours, or **As long as possible**. Existing
choices are preserved. This is a local upper bound, not a guarantee; even without
an app deadline, Android, network loss, missed heartbeats or the bounded event
queue may end the connection sooner. It does not change the subscription timeout.

**Keep this chat connected on Android** is an optional user-started foreground
service for the current encrypted connection. It requires a nonzero limit and
notification access. The service notification has a stop action. It can increase
battery use; no push registration, boot start or wake lock is used. Stopping the
service leaves normal foreground chat available. The app does not start a new
workbench connection in the background. On return, it verifies the pinned peer
and session before showing chat. Buffered events are delivered in order; after
a lost parked socket the same verified client requests deltas from the last
applied cursors. A changed epoch, expired journal or changed identity can require
new snapshots. No pending write is replayed.

### Encrypted local copies (Android over Iroh)

**Settings → Main connection → Save recent chats and text drafts on this phone**
is on by default. Turning it off deletes the local copies for all Mains. The app uses
an Android Keystore key and private, backup-excluded storage. The copy is bound
to the Main identity, phone identity and grant; it is not an authorization. It
contains a bounded recent list (30 titles per Project, up to six lists), up to
12 ordinary direct conversations (up to 40 recent text messages each), and up to
24 text drafts (65,536 UTF-16 units each). A 2 MiB per-grant limit may evict older
entries earlier. This is not a backup. Tool traces, file bytes, unsent file
selections and streaming partial results are not restored. Older browser drafts
are not imported into a new phone grant.

With the same authorization, the app can show a read-only saved preview while
refreshing an available conversation. Cached text uses the same Markdown renderer
and message bubbles as live history. If Main verification fails transiently
after checking the pinned bridge, **Unlock saved conversations** uses the system
screen lock. Offline reading is text only, within 24 hours of the last successful
verification, for up to five minutes per unlock. It never enables API calls or
sends. Leaving the app locks the reader. While offline, remote changes including
revocation cannot be known immediately. Disconnecting locally or receiving a
confirmed revocation removes that grant's copy. The shared offline key is deleted
when the last pairing is removed or local copies are disabled.

The separate HTTP(S) client still tears down the chat on ordinary backgrounding.
During a system picker it can retain the original file input and attachment draft
while the view is hidden, but not the socket. Files and credentials are never
persisted to browser storage to preserve a picker draft.
