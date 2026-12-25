# Encrypted Main–Child networking with Iroh

Iroh is an **opt-in transport for one owner's computers**. It runs in the normal Main and Child backends, not in the renderer. Existing HTTP(S) profiles, phone access, Dev Tunnels and the ordinary local Main gateway are separate. No server or subscription is required for a private IPv4 LAN. A private relay is optional for remote access. Use matching builds on both computers; this does not implement accounts, multi-owner sharing or public discovery.

## Connect two computers

1. Leave the old device listener unchanged. In **Settings → Nodes** on Main, enable encrypted connections. Both computers need a functioning OS credential store (macOS Keychain, Windows CurrentUser DPAPI or Linux Secret Service). In LAN mode Main selects one private RFC 1918 IPv4 interface. It does not bind the app gateway to the LAN. The UDP port is chosen automatically and reused when available. Allow direct UDP between the devices. If Main has no private interface, configure a private relay instead.
2. Create an encrypted invitation on Main or an approved Child desktop. Check the displayed Main endpoint and whether relay access is included. Transfer the entire `shadow-child:v2:` text **privately**. It is encoded, not encrypted, and contains a five-minute PIN offer. Never post it, put it on a command line or save it to a shared file.
3. On the other computer choose **Join an existing Main**, paste the invitation, verify Main's ID, pick separate data and shared work folders, and review execution consent. The trusted Main can run supported tasks with the Child user's OS privileges. This is not a per-command sandbox.
4. **On Main**, verify the complete pending device fingerprint against Child before approving. A relay connection, a submitted request, and a locally ready Child are not approvals. A usable Child has a connected execution channel, a compatible protocol and online workdirs. Check a real shared project and the indicated direct/relay path in Nodes. An approved Child may invite another computer, but cannot administer the relay, approve or revoke other computers.
5. Turning off one transport disconnects its sessions and invalidates its UI grants, not the other transport or local Main. Removing a device on Main revokes both paths for that identity. If removal reports a persistence error, retry **before restarting**. Existing files and credentials are not deleted by revocation.

### Recovery

Main restores its optional encrypted listener concurrently with Project startup. **Local Ready is not network readiness.** While `/nodes/v1/iroh` reports `starting`, the saved `enabled` flag is not proof of connectivity. The Nodes page refreshes the status automatically; wait for `listening` before creating an encrypted invitation. Settings writes during restore return `409 iroh_starting` and are not queued. A failed credential read or bind leaves local Projects available and reports `error`; no replacement identity is generated. Main logs the restore duration separately as `[iroh]` without addresses or keys. Relay health and approval are separate from listening.

- Main retains a protected Iroh identity across restarts. Child stores `iroh://<64 lowercase hex digits>` in its bootstrap configuration, not a temporary HTTP port. `iroh-target.v1.json` contains the pinned identities and route hints, not the PIN, ticket or private keys. Missing protected keys or mismatched bindings are errors, never a reason to silently generate replacements. The first submission may already have arrived when a reply is lost; retry from the **same Main**, node and data folder.
- While connected, Child refreshes route hints from the authenticated Main on connect and every minute. On a stale LAN address it also tries bounded link-local discovery (UDP `239.255.78.31:43971`, TTL 1). It looks for an already known ID, not a device list. Discovery is optional; if multicast is filtered, use a fresh invitation. QUIC still authenticates the pinned Main.
- Before changing a relay, arrange an independent way to contact remote devices. Child cannot learn a new URL over a dead connection. Bring the original device onto Main's LAN, or reopen pairing on that Child and paste a fresh encrypted invitation from the same Main. An already approved device dials the new hint, obtains a signed workbench grant and stores the authenticated route **without** replacing approval or using up the pairing offer. Treat the invitation as sensitive until it expires. Revoked devices must submit a fresh request and be explicitly approved again. There is no automatic HTTP downgrade.
- Direct and relay paths can change; an offline or sleeping machine must be reachable again for reconnection. A disconnected job is not automatically replayed. The mechanism does not install a background service, change network policy, or wake another computer.

## Optional self-hosted relay

Follow [deployment and maintenance](../deploy/iroh-relay/README.md). Use one relay roster per Main, a dedicated HTTPS origin on TCP 443, Auth HTTPS on the same host's TCP 8443, QAD on UDP 7842, and a certificate chain trusted by **both** Node and the native Iroh client. A private test CA trusted by Node via `NODE_EXTRA_CA_CERTS` may still produce `UnknownCA` in the native binding. Do not disable certificate verification. Never expose Main's application gateway or the internal Auth callback to the Internet.

In Main's encrypted connection settings, enter the private relay origin and its **admin** token, not the relay's callback secret. You can enable directly with a relay. Main checks the management API and a real, temporary native relay admission before installing a new credential in the protected store. If the check fails, verify the URL, TLS chain, ports, callback, clocks and token. The minimal SDK preset has no n0 relay or public discovery fallback. If a configured relay is unavailable, a new invitation may be LAN-only; check its label.

The one-use admission ticket is bound to the redeeming Iroh identity; its temporary network admission lasts ten minutes, not a permanent Shadow grant. This allows the request to be delivered for approval. A signed receipt lookup does not extend the admission. Unsubmitted PIN offers do not survive a Main restart. A submitted pending request survives both expiry and restart. Rejection cancels the ticket. Approval adds the endpoint to the permanent roster. A failed delivery is retried; temporary loss of relay connectivity need not block LAN work. After saving the new relay, a lost acknowledgement of the first roster reports an error without abandoning that relay or its journal: the write may already have succeeded remotely.

Back up Main's device registry, `iroh-network.v1.json`, protected identity and per-relay SQLite journal together. The journal records monotonic revisions and ticket hashes. Conflicts stop replay rather than overwriting another Main's state. A relay change must retire the previous roster; restore its management connectivity before changing URLs. Disabling encrypted connections stops local access immediately and retains a suspended controller to withdraw relay access, retrying after an outage or restart. The callback controls **new** relay connections only. Main closes its own active connections locally on revocation. A management outage means remote withdrawal can lag.

Operator probe, from a trusted machine with `SHADOW_RELAY_ADMIN_FILE` set to the private admin credential file:

```sh
node --import tsx scripts/iroh-check.ts --relay https://relay.example.org
```

It uses two temporary admissions without replacing the permanent roster, dials by ID and relay URL, exchanges a nonce and cancels the tickets. A final direct path is possible even here. Verify between two networks before depending on remote access; this is not a cross-NAT certification.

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

`shadow/device/1` accepts a bounded signed pairing presentation, not arbitrary HTTP requests. `shadow/device-data/1` multiplexes independent streams over one approved QUIC connection. Child binds a dynamic `127.0.0.1` listener; each socket gets one stream. Main maps verified peers to a dedicated device-only loopback listener. No request chooses a TCP target. The existing signed execution challenge, scoped UI grant and one-use live WebSocket ticket still apply. Electron injects the grant only into eligible requests from the trusted renderer. Vue keeps ordinary HTTP, uploads, Range and the [ticketed live WebSocket](realtime-protocol.md). Iroh execution heartbeats run every 15 seconds, independent of workbench events.

The framed bridge prioritizes initial and small interactive writes, reserves 8 KiB, and adapts its bulk in-flight budget from 4 to 512 KiB based on acknowledgements. Fast links can send a full 64 KiB read; slower links use smaller frames. A logical half-close leaves the reverse ACK path usable. Each connection supports up to 24 streams; aggregate Node socket write queues start backpressure at 2 MiB with a 3 MiB hard ceiling. This does **not** bound total process RSS, native QUIC buffers or OS buffers.

Run from the worktree root after installing the pinned toolchain:

```sh
node --import tsx scripts/iroh-check.ts --local
node --import tsx scripts/iroh-acceptance.ts local 45
node --import tsx scripts/iroh-acceptance.ts local 90 --restart
node --import tsx scripts/iroh-acceptance.ts local 300 --long-idle --reconnect
# Windows only, real DPAPI with disposable identities:
node --import tsx scripts/iroh-acceptance.ts local 120 --dpapi --reconnect
node --import tsx --test src/network/iroh/*_test.ts src/network/relay-auth/*_test.ts src/cluster/iroh-pairing_test.ts src/runtime/main/iroh-network_test.ts scripts/iroh-upgrade_test.ts
SHADOW_ELECTRON_LAB=integrated node --import tsx --test desktop/src/runtime-authorization.electron.node-test.ts
```

The acceptance script uses isolated synthetic homes and in-memory key stores, the Main runtime, Child CLI, production connector and test desktop IPC. It verifies approval, route recovery, a Child-issued invitation without administrative access, subscription, an actual remote session and Child file read, coexistence with HTTP and revocation. Local mode also upgrades an approved legacy Child and checks that rollback requires a reachable, authorizing legacy listener. The long run repeats the read after 195 seconds. `integrated` runs sandboxed Electron against the real device path, validates iframe isolation and a 4 MiB media range, disconnects, reconnects and revokes; it is a test renderer, not a complete Vue wizard walkthrough. `direct` and `bridge` are controls with a legacy pairing.

For two trusted computers, run `node --import tsx scripts/iroh-acceptance.ts main <Main-private-IPv4> 240` on Main. Set `IROH_ACCEPT_MAIN` on Child to the printed `id@ip:port` and run `node --import tsx scripts/iroh-acceptance.ts child <Child-private-IPv4> 240`. Verify both disposable public IDs out-of-band, then write the displayed Child ID to the temporary file named by Main. No real invitation or credentials are needed. Require **both** processes to pass.

`--restart` is a separate local, in-memory test. It closes and recreates the Main host in the same process without replacing Child or the workbench live client. A readiness barrier lets that client observe an unavailable Project, then requires the original chat, navigation and activity subscriptions to recover on the same replacement WebSocket. It checks a changed Child file through the original session, grant renewal and revocation. It is not an Electron process restart or a cross-network test. Do not combine it with `--reconnect` or `--dpapi`.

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
