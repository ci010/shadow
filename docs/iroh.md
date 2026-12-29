# Encrypted Main–Child networking with Iroh

Iroh is an **opt-in transport for one owner's computers**. It runs in the normal Main and Child backends, not in the renderer. [Encrypted Android phone access](mobile.md#android-encrypted-phone-access-over-iroh) shares this endpoint and the private relay roster, but uses its own `shadow/phone/1` protocol and phone authorizations, not Child credentials. Existing HTTP(S) profiles, the separate HTTP(S) phone listener, Dev Tunnels and the ordinary local Main gateway remain separate. No server or subscription is required for a private IPv4 LAN. A private relay is optional for remote access. Use matching builds on both computers; this does not implement accounts, multi-owner sharing or public discovery.

## Connect two computers

1. Leave the old device listener unchanged. In **Settings → Nodes** on Main, enable encrypted connections. Both computers need a functioning OS credential store (macOS Keychain, Windows CurrentUser DPAPI or Linux Secret Service). In LAN mode Main selects one private RFC 1918 IPv4 interface. It does not bind the app gateway to the LAN. The UDP port is chosen automatically and reused when available. Allow direct UDP between the devices. If Main has no private interface, configure a private relay instead.
2. Create an encrypted invitation on Main or an approved Child desktop. Check the displayed Main endpoint and whether relay access is included. Transfer the entire `shadow-child:v2:` text **privately**. It is encoded, not encrypted, and contains a five-minute PIN offer. Never post it, put it on a command line or save it to a shared file.
3. On the other computer choose **Join an existing Main**, paste the invitation, verify Main's ID, pick separate data and shared work folders, and review execution consent. The trusted Main can run supported tasks with the Child user's OS privileges. This is not a per-command sandbox.
4. **On Main**, verify the complete pending device fingerprint against Child before approving. A relay connection, a submitted request, and a locally ready Child are not approvals. A usable Child has a connected execution channel, a compatible protocol and online workdirs. Check a real shared project and the indicated direct/relay path in Nodes. An approved Child may invite another computer, but cannot administer the relay, approve or revoke other computers.
5. Turning off one transport disconnects its sessions and invalidates its UI grants, not the other transport or local Main. Removing a device on Main revokes both paths for that identity. If removal reports a persistence error, retry **before restarting**. Existing files and credentials are not deleted by revocation.

### Recovery

Main restores its optional encrypted listener concurrently with Project startup. **Local Ready is not network readiness.** While `/nodes/v1/iroh` reports `starting`, the saved `enabled` flag is not proof of connectivity. The Nodes page refreshes the status automatically; wait for `listening` before creating an encrypted invitation. Settings writes during restore return `409 iroh_starting` and are not queued. A failed credential read or bind leaves local Projects available and reports `error`; no replacement identity is generated. Main logs the restore duration separately as `[iroh]` without addresses or keys. Relay health and approval are separate from listening.

- Main retains a protected Iroh identity across restarts. Child stores `iroh://<64 lowercase hex digits>` in its bootstrap configuration, not a temporary HTTP port. `iroh-target.v1.json` contains the pinned identities and route hints, not the PIN, ticket or private keys. Missing protected keys or mismatched bindings are errors, never a reason to silently generate replacements. The first submission may already have arrived when a reply is lost; retry from the **same Main**, node and data folder.
- With a saved identity, a transient UDP bind error or a listener ending unexpectedly triggers automatic retries. Backoff starts at 5 seconds and caps at 60 seconds. Main reuses the verified identity in memory; it does not repeatedly prompt the OS credential store. Missing credentials and invalid settings require attention. The listener can report `error` during recovery.
- On a LAN-only connection, Child can recognize a restarted Main before the native QUIC idle timeout. Main sends approved peers a random per-listener marker on an optional unidirectional stream. After at least eight seconds without incoming packets despite outgoing traffic, Child can check the same pinned endpoint on a separate connection. It retires the old link early only if the marker changed and traffic has not resumed. It never uses silence alone, a different endpoint, or the marker as approval. This check is bounded to two attempts per outage; older builds and unconfirmed restarts use ordinary disconnect detection.
- While connected, Child refreshes route hints from the authenticated Main on connect and every minute. On a stale LAN address it also tries bounded link-local discovery (UDP `239.255.78.31:43971`, TTL 1). It looks for an already known ID, not a device list. Discovery is optional; if multicast is filtered, use a fresh invitation. QUIC still authenticates the pinned Main.
- Before changing a relay, arrange an independent way to contact remote devices. Child cannot learn a new URL over a dead connection. Bring the original device onto Main's LAN, or reopen pairing on that Child and paste a fresh encrypted invitation from the same Main. An already approved device dials the new hint, obtains a signed workbench grant and stores the authenticated route **without** replacing approval or using up the pairing offer. Treat the invitation as sensitive until it expires. Revoked devices must submit a fresh request and be explicitly approved again. There is no automatic HTTP downgrade.
- Direct and relay paths can change; an offline or sleeping machine must be reachable again for reconnection. A disconnected job is not automatically replayed. The mechanism does not install a background service, change network policy, or wake another computer.

## Optional self-hosted relay

Follow [deployment and maintenance](../deploy/iroh-relay/README.md). Use one relay roster per Main, a dedicated HTTPS origin on TCP 443 (`https://relay.example.org`, omit `:443`) or explicitly configured TCP 9443 (`https://relay.example.org:9443`), and no other relay port. In both cases Auth uses HTTPS on the same host’s TCP 8443 and QAD uses UDP 7842. Use a certificate chain trusted by **both** Node and the native Iroh client. A private test CA trusted by Node via `NODE_EXTRA_CA_CERTS` may still produce `UnknownCA` in the native binding. Do not disable certificate verification. Never expose Main's application gateway or the internal Auth callback to the Internet.

In Main's encrypted connection settings, enter the private relay origin and its **admin** token, not the relay's callback secret. You can enable directly with a relay. Main checks the management API and a real, temporary native relay admission before installing a new credential in the protected store. If the check fails, verify the URL, TLS chain, ports, callback, clocks and token. The minimal SDK preset has no n0 relay or public discovery fallback. If a configured relay is unavailable, a new invitation may be LAN-only; check its label.

### Device transport and application proxies

The device network is independent of the backend's application HTTP proxy.
Native Iroh handles direct QUIC, discovery and relay data. Main and Child use
an explicit direct HTTPS connection for **Relay Auth only**: checks, admission
tickets, redemption/receipt, cancellation and roster synchronization on the
configured relay host's TCP 8443. This includes initial setup and recovery,
not just an exception after a failed proxy attempt. System HTTP proxy settings,
HTTP(S)_PROXY and application proxy re-detection do not select this route.
There is no proxy retry, redirect or TLS verification exception. Ordinary fetches
(even to the same host) keep the application policy. No OS proxy settings change.

Use a relay only if this direct communication is permitted and reachable on
both networks. OS routing, VPNs, TUN interfaces, DNS and firewalls still apply.
A proxy with IPv6 egress does not provide native IPv6 connectivity to an IPv4-only
Child. A paired Child on the same IPv4 LAN can still use the pinned direct path.

### Relay status and recovery

Main's authorized `GET /nodes/v1/iroh` separates the configured relay's
`relayConnection` (native home selection/handshake), `relayRoster` (authorization
sync), and `relayPublished` (the route can be advertised). `relayState: online`
requires a matching connected home relay, a confirmed roster and publication.
`listening` alone only describes the local listener. A successful direct HTTPS
control request on 8443 is not evidence of a native relay handshake on 443 or 9443. A TCP socket alone is not proof of registration or
phone traffic either. See the phone's selected path for direct vs relayed use.

On startup and thereafter Main samples the native state, logging changes with
fixed `[iroh]` codes rather than URLs, peer IDs or raw errors. If no home relay
has been selected for two consecutive five-second checks with a healthy roster,
Main reasserts the same map entry to trigger a fresh network report. An explicit
admission denial requests fresh roster reconciliation instead. Retries back off
to two minutes. Iroh retries ordinary dial failures natively. An incompatible
protocol or a roster conflict needs operator attention.

Main watches native home-relay events as well as sampling them. On a native
DNS error, it independently checks the configured hostname with the OS resolver
and a direct TLS handshake on the original port (three seconds total, at most
once per 15 seconds). The `[iroh]` phase `relay-dns` reports `verified`, the
failure stage (`dns`, `tcp`, `tls`), or `skipped` for e.g. IP literals. It sends
no application data. A verified result while still disconnected brings forward
the first recovery attempt, creating a fresh Iroh resolver. The native transport
still resolves the original hostname and verifies the configured relay itself;
there is no DNS override, IP pin, external resolver or TLS exception.

Otherwise, after a minute without a connected home (including repeated transitions
between `connecting` and `disconnected`), Main can try a fresh native endpoint on an
unused UDP port. This requires a healthy roster and uses the **same** identity,
bind policy and private relay. Main verifies registration on the configured
origin before committing the new port. A failed attempt leaves the original
listener in place; retries are spaced by 30, 60 and then 120 seconds. No new
approval, ticket, key-store read or public fallback is involved. The gateway and
controller stay in place. Main withdraws the old home and lets existing direct
connections finish on the old socket; new connections use the replacement.
Iroh 1.7 can complete an outstanding relay dial even after the home is removed.
If the old endpoint registers again, Main closes the duplicate to restore
inbound forwarding. Peers still using that socket must then reconnect.
Connected Children receive a refresh hint even if a relay is already configured.
As with an ordinary port change, offline peers need a reachable route or LAN
discovery. Logs distinguish `relay-recovery` attempts and coarse failure classes
(e.g. `dns`, `tls`, `timeout`); they do not expose the native error string.

### Adding the first relay to a live Iroh LAN

Start Main and Child with a build that uses an empty custom relay map for LAN mode. This keeps the native relay transport available without contacting any relay. Older processes that started with relay transport disabled must be restarted on the updated build before hot-add, even if the relay settings UI is already visible.

Configure it on **Main only** while the approved Children can still reach Main. For an already listening LAN endpoint, Main checks the proposed relay, adds it to the existing endpoint and synchronizes the approved roster without replacing the listener, dropping workspace grants or closing active streams. The route stays pending until both roster synchronization and native relay admission succeed. Repeating the same settings is safe. A failed initial probe leaves the existing LAN path in place. Changing the URL, rotating credentials or removing a relay is not a hot-add operation.

After publication, a reliable control stream tells connected Children to refresh. It carries no address or credential. Child fetches the authenticated target, saves it and adds the relay to its existing endpoint. On-connect and periodic refresh are still available. A Child that is already offline must regain a working route first. **Relay online on Main does not confirm that a particular Child has received its route, or that traffic is being relayed.** Verify actual relay use on separated networks before leaving the LAN behind.

The one-use admission ticket is bound to the redeeming Iroh identity; its temporary network admission lasts ten minutes, not a permanent Shadow grant. This allows the request to be delivered for approval. A signed receipt lookup does not extend the admission. Unsubmitted PIN offers do not survive a Main restart. A submitted pending request survives both expiry and restart. Rejection cancels the ticket. Approval adds the endpoint to the permanent roster. A failed delivery is retried; temporary loss of relay connectivity need not block LAN work. After saving the new relay, a lost acknowledgement of the first roster reports an error without abandoning that relay or its journal: the write may already have succeeded remotely.

Back up Main's device registry, `iroh-network.v1.json`, protected identity and per-relay SQLite journal together. The journal records monotonic revisions and ticket hashes. Conflicts stop replay rather than overwriting another Main's state. A relay change must retire the previous roster; restore its management connectivity before changing URLs. Disabling encrypted connections stops local access immediately and retains a suspended controller to withdraw relay access, retrying after an outage or restart. The callback controls **new** relay connections only. Main closes its own active connections locally on revocation. A management outage means remote withdrawal can lag. If the Nodes page shows that the relay has not confirmed withdrawal (`state: disabled`, `relayState: error`), restore management connectivity and use **Retry relay withdrawal** on Main. This submits another disable request without enabling access or replacing credentials. It cannot override a revision conflict.

Operator probe, from a trusted machine with `SHADOW_RELAY_ADMIN_FILE` set to the private admin credential file:

```sh
node --import tsx scripts/iroh-check.ts --relay https://relay.example.org
# Or, for a relay published on TCP 9443:
node --import tsx scripts/iroh-check.ts --relay https://relay.example.org:9443
```

It uses two temporary admissions without replacing the permanent roster, dials by ID and relay URL, exchanges a nonce and cancels the tickets. A final direct path is possible even here. Verify between two networks before depending on remote access; this is not a cross-NAT certification.

## Prepare a coordinated switch before replacing either build

For an existing, approved HTTP(S) fleet, **prepare once, then change both builds**. This is separate from the in-place `child upgrade` command below. The previous build continues to use its original Main listener and Child bootstrap (A). The candidate reads those identities plus independent sidecars (C). It never enables the old device listener on a prepared Main, including when Iroh is unavailable. Local gateway HTTP, the internal Iroh bridge and workbench WebSockets are unaffected. A bare HTTP address is not trusted as a Main identity.

Use a separate candidate checkout with dependencies installed on each host, under the same OS accounts as the running installations. The following source commands use the original registry and bootstrap **paths**, not copies or the backend `app.json`. They create protected transport keys and publish new files, without starting another backend. Resolve pending requests first. Do not change approvals or run another migration concurrently.

```sh
# Main: note mainId locally and the offer corresponding to each nodeId.
node --import tsx scripts/iroh-prepare.ts main --registry /absolute/path/to/devices/registry.v1.json
# On each Child, verify the full Main ID independently; do not obtain it from the old HTTP listener.
node --import tsx scripts/iroh-prepare.ts child --config /absolute/path/to/child.json --main-id <trusted-id> --offer <offer>
# Main: repeat --proof for every approved Child. Check again just before switching.
node --import tsx scripts/iroh-prepare.ts finish --registry /absolute/path/to/devices/registry.v1.json --proof <proof>
node --import tsx scripts/iroh-prepare.ts check --registry /absolute/path/to/devices/registry.v1.json
```

Transfer offers and proofs over a trusted channel. They contain signed public metadata, not decryption keys, PINs or grants. The Main signs the address hint and approval generation. Child signs its new transport identity, the trusted Main and original approval with both its existing protected device key and the new transport key. Main requires the complete set and rechecks each proof against the current registry. The read-only `check` checks Main's key and approvals, **not** Child reachability. If anything conflicts, do not switch or delete identities. A later reapproval over HTTP needs fresh proof; conflicting existing sidecars are not silently replaced.

- Main keeps `iroh-prepared-identity.v1.json` (initial key reference), `iroh-cutover.v1.json` (active settings including optional relay, and signed bindings), and any `iroh-registry.v1.json` (Iroh-only state) beside the original registry. Back these up with the protected keys and relay journals. Child keeps `iroh-cutover.v1.json` and `iroh-target.v1.json` under its own data directory. The target can refresh; the approved identity cannot change with a route. Do not use `child upgrade`, `--restore` or identity replacement on these homes.
- The original registry remains authoritative for original approvals and revocations. Normal runtime inventory updates and revocations still persist in the old format. No Iroh fields or new Iroh-only grants are exported to it. Only one backend per home may run. A partial preparation is not a ready installation; retry the same preparation before changing builds. Never remove C to recover a live connection.
- Stop both previous builds, start the prepared Main and Child and verify `direct`, a real file read and live session access. A mixed old/new pair cannot communicate; coordinate restart or both sides' rollback. To roll back, stop both new builds and start both previous builds on the same homes, without editing configuration. Only the previous binaries resume the old listener. Rollback does not resurrect revoked devices or grant HTTP access to new Iroh-only peers.

## Explicitly upgrade an existing HTTP(S) Child

Upgrade **both builds**. Keep the original HTTP(S) connection working, enable Iroh on Main and obtain the trusted Main endpoint ID directly from its local settings. Fully quit Child first. Run under the same OS login as Child, supplying the existing bootstrap path and the 64 hex digits **without** `iroh://`:

```sh
node --import tsx scripts/iroh-upgrade.ts --config /absolute/path/to/child.json --main-id <trusted-main-id>
# Equivalent built backend command, with Node 24.15+:
node dist/src/index.js child upgrade --config /absolute/path/to/child.json --main-id <trusted-main-id>
```

Use a trusted LAN or VPN: the original HTTP route has not magically become confidential. The old device and new Iroh key both sign a one-time challenge. Main must persist the binding before publishing it. The CLI verifies a workbench grant over the pinned data connection **before** switching bootstrap files. The original node, credential, workdir IDs, managed workdir and journal scopes are preserved. A failed verification can leave a durable identity binding on Main but does not switch the local bootstrap. Retry with the same identity.

Restart Child and verify a real remote read. Only then consider disabling HTTP on Main if no other devices need it. Explicitly upgraded identities remain eligible for the original HTTP path while it is enabled. To roll back, stop Child, make that listener available and run:

```sh
node --import tsx scripts/iroh-upgrade.ts --config /absolute/path/to/child.json --restore
```

The command requires a matching `.pre-iroh` backup beside the bootstrap, a matching `iroh-upgrade.v1.json` in the Child data folder, and a fresh workbench grant through the restored HTTP(S) endpoint before it will switch. It never switches back automatically. After a hard kill, check that neither Child nor an upgrade is running before clearing a stale `iroh-upgrade.lock`. A restored HTTP device revoked and approved again over HTTP needs the explicit upgrade again to regain Iroh access.

## Transport and verification

`shadow/device/1` accepts a bounded signed pairing presentation, not arbitrary HTTP requests. `shadow/device-data/1` multiplexes independent streams over one approved QUIC connection. Child binds a dynamic `127.0.0.1` listener; each socket gets one stream. Main maps verified peers to a dedicated device-only loopback listener. No request chooses a TCP target. The existing signed execution challenge, scoped UI grant and one-use live WebSocket ticket still apply. Electron injects the grant only into eligible requests from the trusted renderer. Vue keeps ordinary HTTP, uploads, Range and the [ticketed live WebSocket](realtime-protocol.md). After a signed challenge, the Iroh execution WebSocket has a combined 15-second deadline for upgrade and authentication. After authentication, execution heartbeats run every 15 seconds, independent of workbench events. The Child connection supervisor owns redialing. Offline desktops get no cached UI grant, and new requests without a live transport fail locally rather than queuing behind discovery. A visible workspace with a failed catalog probe retries when the live connection recovers instead of waiting for the 30-second fallback.

The framed bridge prioritizes initial and small interactive writes, reserves 8 KiB, and adapts its bulk in-flight budget from 4 to 512 KiB based on acknowledgements. Fast links can send a full 64 KiB read; slower links use smaller frames. A logical half-close leaves the reverse ACK path usable. Each connection supports up to 24 streams; aggregate Node socket write queues start backpressure at 2 MiB with a 3 MiB hard ceiling. This does **not** bound total process RSS, native QUIC buffers or OS buffers.

Run from the worktree root after installing the pinned toolchain:

```sh
node --import tsx scripts/iroh-check.ts --local
node --import tsx scripts/iroh-acceptance.ts local 45
node --import tsx scripts/iroh-acceptance.ts local 90 --restart
node --import tsx scripts/iroh-acceptance.ts local 90 --crash
node --import tsx scripts/iroh-acceptance.ts local 90 --crash --sqlite
node --import tsx scripts/iroh-acceptance.ts local 300 --long-idle --reconnect
# Windows only, real DPAPI with disposable identities:
node --import tsx scripts/iroh-acceptance.ts local 120 --dpapi --reconnect
node --import tsx --test src/network/iroh/*_test.ts src/network/relay-auth/*_test.ts src/cluster/iroh-pairing_test.ts src/runtime/main/iroh-network_test.ts scripts/iroh-upgrade_test.ts scripts/iroh-migration_test.ts
SHADOW_ELECTRON_LAB=integrated node --import tsx --test desktop/src/runtime-authorization.electron.node-test.ts
```

The acceptance script uses isolated synthetic homes and in-memory key stores, the Main runtime, Child CLI, production connector and test desktop IPC. It verifies approval, route recovery, a Child-issued invitation without administrative access, subscription, an actual remote session and Child file read, coexistence with HTTP and revocation. Local mode also upgrades an approved legacy Child and checks that rollback requires a reachable, authorizing legacy listener. The long run repeats the read after 195 seconds. `integrated` runs sandboxed Electron against the real device path, validates iframe isolation and a 4 MiB media range, disconnects, reconnects and revokes; it is a test renderer, not a complete Vue wizard walkthrough. `direct` and `bridge` are controls with a legacy pairing.

`scripts/iroh-migration_test.ts` pairs a disposable HTTP Child and creates a remote session. It checks both the in-place upgrade and the independently prepared switch, fresh remote reads, repeated conversation opens on the same WebSocket, grant continuity, relay route persistence and revocation. It uses real loopback QUIC and simulated external relay admission and management. This is **not** a test of automatic trust from a bare HTTP address, public TLS, or data forwarding through a relay.

Use `node --import tsx scripts/iroh-acceptance.ts local 90 --prepared --restart --sqlite` or add `--prepared` to **both** `main` and `child` commands below (not `--crash`). The test forwards only a disposable v1 pairing presentation via a pinned fixture connection to a loopback HTTP listener. It exchanges signed preparation records there, restarts Main, and starts the production Child with its original HTTP bootstrap without renewing the pairing or supplying another invitation. The actual workspace connection must be direct Iroh. This exercises the preparation path on matching candidate builds, not an installed old release.

For two trusted computers, run `node --import tsx scripts/iroh-acceptance.ts main <Main-private-IPv4> 240` on Main. Set `IROH_ACCEPT_MAIN` on Child to the printed `id@ip:port` and run `node --import tsx scripts/iroh-acceptance.ts child <Child-private-IPv4> 240`. Verify both disposable public IDs out-of-band, then write the displayed Child ID to the temporary file named by Main. No real invitation or credentials are needed. Require **both** processes to pass.

For two independent Node processes on **one computer**, use two terminals and the same ID verification and `child.txt` procedure. Each process creates its own temporary home. Both addresses must be `127.0.0.1`; mixing loopback with a LAN address is rejected. For example (POSIX shell):

```sh
# Terminal 1
node --import tsx scripts/iroh-acceptance.ts main 127.0.0.1 240 --restart
# Terminal 2: replace the placeholder with the exact public value from Main
IROH_ACCEPT_MAIN='<id@127.0.0.1:port>' node --import tsx scripts/iroh-acceptance.ts child 127.0.0.1 240
# Write only the verified Child public ID to Main's printed file. Require both PASS lines.
```

Append `--restart` to `local` or `main` (loopback or LAN). It closes and recreates the Main host **within its process**, not Node or Electron. The pinned fixture channel carries the synthetic session ID and readiness receipts, not a reconnect route or grant. Main withholds Project readiness until Child's retained subscription sees the unavailable Project. The original live client must then receive fresh chat, navigation and activity snapshots on that same replacement WebSocket without manual refresh. Do not combine `--restart` with `--reconnect` or `--dpapi` on Main.

For `local` or `main 127.0.0.1` only, use `--crash` **instead** of `--restart` to kill a disposable first Main process and immediately rebuild the same home in the coordinator process, before waiting for Child to detect the outage. Only the synthetic key store is mirrored over inherited IPC. The live client must still observe the unavailable Project and recover without replacement. The read timer starts after the first process exits and includes disconnect detection; it is a measurement, not a guaranteed deadline. `--sqlite` on Main selects SQLite session storage instead of JSONL. This is not an Electron or OS credential-store restart.

Both restart and listener-only reconnect require the original live subscriptions to be ready on the replacement socket (listener-only may resume cursors), a changed Child file read through the original session, grant renewal and rejection of the prior grant. The replacement socket must still be open immediately before revocation and close afterward. On failure compare both processes' stage and category labels: `control-io` identifies fixture channel I/O, `stale-http-8s` checks revoked authorization, and `cleanup` covers temporary home removal. A stale HTTP timeout is a failure, not evidence of revocation.

Append `--reconnect` to the Main or local command to turn the test listener off for two seconds and back on. Child must rediscover the same Main, retain its local origin, obtain a fresh grant, reject the old grant on the live route, and serve a read from the original session before revocation. An unanswered LAN lookup can retry twice within the original direct dial deadline. `--long-idle` also works on Main; allow at least 360 seconds on **both** machines for startup, ID verification and the 195-second idle test. On Windows, appending `--dpapi` to that machine's command replaces the memory store with CurrentUser DPAPI for synthetic keys in the isolated test directory only. It does not use the installed Shadow identity.

### Reproducible performance lab

```sh
node --import tsx scripts/iroh-lab/weak-link.ts --baseline
node --import tsx scripts/iroh-lab/weak-link.ts
# Two terminals, trusted LAN only. Or use 127.0.0.1 for both addresses.
node --import tsx scripts/iroh-lab/bench.ts serve 192.168.1.10 192.168.1.11 49643 --small
node --import tsx scripts/iroh-lab/bench.ts run 192.168.1.11 192.168.1.10 49643 --small
```

`weak-link` uses a real loopback QUIC connection with a bounded shared FIFO **before** native writes: 8 Mbps each way, 12 ms each way, 256 KiB queue, 6 MiB downloads, WS every 50 ms. It simulates application queueing, not UDP loss, congestion control or packet prioritization. Compare three rounds and check the paused-reader plateau and zero active streams after cancellation.

`bench` runs an isolated synthetic service and Electron renderer. The cleartext fixture is not a gateway; use only on a trusted link. It requires the indicated free TCP port and direct UDP. `--small` rotates HTTP, a single QUIC connection and an experimental separate WS connection, three rounds each, 2 MiB transfers. Without it, expect about 1.5 GiB: 96 MiB downloads, 32 MiB uploads, concurrent 48 MiB downloads and a slow consumer. Add `--baseline` **on both hosts** for the previous bridge. WS sends are every 10 ms. Compare RTT percentiles, throughput, CPU, RSS and event-loop delay under identical conditions. `LAB_BLOCKED` stalls a 256 MiB response; `LAB_CLEANUP` checks that both sides release it. A loopback result cannot substitute for real LAN or relay measurements.
