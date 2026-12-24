# Private Iroh device transport (experimental)

This first slice contains a deployable Relay Auth service, a private-endpoint SDK adapter, the device pairing protocol and a connectivity probe. It **does not turn on Iroh in the normal Main/Child runtime**. The current desktop wizard still creates and accepts only `shadow-child:v1:` HTTP(S) invitations. Do not replace an existing Child profile, open Main's gateway to the Internet or remove working LAN pairings to try this code.

## Try it

With the repository's pinned Node/pnpm toolchain and dependencies installed, from the repository root:

```sh
node --import tsx scripts/iroh-check.ts --local
node --import tsx --test src/network/iroh/*_test.ts src/network/relay-auth/*_test.ts src/cluster/iroh-pairing_test.ts
```

The first command creates two temporary native endpoints on loopback only, with relays disabled, and verifies a random round trip. The tests also cover Relay Auth callbacks, encrypted QUIC delivery of a signed pairing request, approval after restart, temporary grant expiration, direct disconnect and reconciliation. The integrated test uses real HTTP handlers on loopback in place of the public HTTPS origin and simulates the relay's callback. This is not a NAT or production relay test.

For a **self-hosted** instance, follow the [deployment instructions](../deploy/iroh-relay/README.md) first. From a trusted operator machine only, set `SHADOW_RELAY_ADMIN_FILE` to the path of the private admin credential file (not the callback secret), then run:

```sh
node --import tsx scripts/iroh-check.ts --relay https://relay.example.org
```

This makes two short-lived admissions on that server, waits for both home relay connections, dials by endpoint ID and relay URL without direct address hints, exchanges a nonce, closes the endpoints and cancels the admissions. It does not replace the allowed device list, pair a real device or print credentials. Use the same trusted hostname on TCP 443 and 8443. The selected path may be direct even in this test. A successful probe on one computer cannot establish cross-NAT behavior. Operator-provided endpoints must not be taken from an untrusted invitation.

## Integration contract

- One Main controls one relay roster. Only Main has the admin credential. The relay has a different credential for the private callback. `openPrivateEndpoint` uses the minimal preset, explicit relay and protocol v3; no n0 discovery or fallback. Iroh identity keys use a separate slot in the protected device store. Never silently replace a missing paired key.
- In an integration host, supply `RelayController.pairing` to `createMainCluster`, use the attested endpoint for the pairing rate limit key, attach after registry restoration and close on shutdown. `POST /pair/v2/offers` is opt-in and uses the same invitation authority as v1. Approval, rejection and revocation stay with Main. No accounts or usernames. The one-use invitation contains a five-minute PIN offer, target identity, private relay origin and separate random admission ticket; it is encoded, **not encrypted**. Transfer it privately. Never log or persist the encoded invitation.
- The Child proves possession of its Iroh key over HTTPS before dialing. A ticket admits one endpoint for ten minutes, not a Shadow session. The signed receipt lookup cannot extend a grant. Synchronize clocks. Unused offers do not survive a Main restart; submitted pending records outlive both clocks. An expired temporary admission stops new relay connections until Main approves or issues a fresh invitation.
- The bounded pairing stream can only submit a presentation, not arbitrary requests. The Shadow signing key binds the intended device credential and the observed Iroh peer ID to the offer. The same two key holders can recover the same pending receipt after a lost reply. Main still verifies the complete Shadow fingerprint and execution consent. Track approved QUIC connections to disconnect them on revocation. Relay access alone never substitutes for application authorization.
- The local SQLite delivery journal belongs to one Main and must be retained with its registry. Only endpoint IDs, revisions, ticket hashes and deadlines reach Relay Auth, not the PIN, Shadow credentials or workspace. Main sends full approved endpoint snapshots after local approval, on startup and on explicit reconciliation. Failed deliveries retry; conflicting revisions require checking that only one Main is writing and restoring matching backups. A failed registry write must be retried before restart. A callback only gates new relay connections; already-established paths still require local disconnect.
- Remaining integration: runtime startup and shutdown, role-specific credential management, desktop configuration and v2 invitation flow, HTTP and WebSocket transport for execution/workspace, stable identity migration of LAN profiles, and real cross-network acceptance. Do not treat technical probe success as desktop readiness.

## Scheme C: opt-in Electron and LAN lab

These experiments are **not** a production proxy or an invitation endpoint. There is no client-selected TCP target and no change to startup. The tests use synthetic credentials and isolated temporary data. Do not expose the test listener on an untrusted network. The lab ALPN, cleartext LAN rendezvous and test allow-list are only for comparing transports, not for pairing real machines.

From the worktree root, run the full Main device-listener fixture twice (on Windows set the environment variable in the shell). This checks actual PIN pairing, an approved device grant, a sandboxed Electron window using the existing request authorizer, project access, a WebSocket ticket/subscription, denial in an iframe, Range response integrity, and forced disconnection. It uses a minimal renderer page, not the full Vue UI or a provider call.

```sh
SHADOW_ELECTRON_LAB=direct node --import tsx --test desktop/src/runtime-authorization.electron.node-test.ts
SHADOW_ELECTRON_LAB=bridge node --import tsx --test desktop/src/runtime-authorization.electron.node-test.ts
```

For comparative load tests, use two terminals on a trusted LAN. Replace the example IPs with addresses of the two authorized machines (or use 127.0.0.1 for both on one computer). Only use a free high port. Do not point this at an existing service.

```sh
# Machine A: one synthetic HTTP/WebSocket fixture, limited to B; expires after 180s
node --import tsx scripts/iroh-lab/bench.ts serve 192.168.1.10 192.168.1.11 49643
# Machine B: isolated Electron renderer + local Node byte bridge
node --import tsx scripts/iroh-lab/bench.ts run 192.168.1.11 192.168.1.10 49643
```

The two hosts require TCP on the indicated fixture port and direct UDP for native QUIC; both Iroh endpoints disable relays and public discovery. No changes to the firewall are made. The fixture accepts one client ID from the selected source address. It has no access to the real gateway. Expect about 1.5 GiB of synthetic traffic. Raw output is JSON lines; compare the median of three direct and three bridged rounds (ABBAAB), same fixture. Each round downloads 96 MiB, uploads 32 MiB, downloads two 48 MiB responses concurrently and pauses the renderer before consuming 32 MiB. The renderer measures echo WebSocket RTT in ms with 10 ms sends during each phase. Times include Chromium; slow phase includes the deliberate pause. CPU is process time relative to a single core (can exceed 100% with native threads); Child backend samples exclude Electron. RSS and socket high-water statistics include process reuse across rounds, not total OS/QUIC buffers. The loop histogram uses 10 ms sampling.

`LAB_BLOCKED` is a separate test with a TCP reader that does not consume any of 256 MiB for 4.5s. It records cumulative bytes accepted by the origin writer (including buffers) every 750 ms and requires production to plateau. `LAB_CLEANUP` requires both ends to release their streams after this client abort; a failure counter increment here is the deliberate reset. This is a short backpressure experiment, not proof of a long-run memory bound. The bridge caps concurrent streams, serializes each direction, waits for drain and uses bounded chunks; it still needs production authorization, lifetime and resource policies before integration.

For a bandwidth-constrained LAN append `--small` to the **run** command. This uses 2 MiB per transfer (including two concurrent 2 MiB downloads) and rotates three paths three times: `direct` (native HTTP/WS), `bridge` (one QUIC connection with separate streams), `split` (WebSocket echo on an independent QUIC connection via a second loopback port). The blocked-reader test remains 256 MiB. `split` is a scheduling experiment with synthetic echo, **not** a change to Shadow's ticket origin. The real paired workbench fixture still tests a single route. A difference between rounds is not by itself proof of a transport bottleneck; compare RTT distributions, event-loop and in-flight counters on the same network.
