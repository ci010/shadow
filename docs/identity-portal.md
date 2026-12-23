# Device-first HTTPS identity and team workbench (experimental)

Main can serve a separate Chinese-language account page. The listener is off unless `SHADOW_IDENTITY_ORIGIN` is set. Registering accounts does **not** enable the workbench. Every enrolled account sees the ID and name of every non-deleting Project. Subscriptions are personal preferences, not access grants.

Keep Main's original gateway local and owner controls enabled. Never distribute launch credentials. Desktop, mobile gateway and approved Child connections are not personal account bindings. Child nodes are not users. Use the same browser URL on each device to access the team workbench as a person.

## Before upgrading a previous identity preview

**Back up the instance first, stop old binaries, and plan to re-enroll every existing account.** Opening the identity database from Main or the CLI migrates it in a transaction to schema v3. Accounts, enrollment order, team opt-in, conversation ownership, read/follow state and subscriptions survive. Old invitations, login sessions, browser bindings, verification material and recovery codes are invalidated. Do not downgrade a migrated database. The old separate seed-key file is not needed or deleted. Use the local `--recover` procedure below for each existing user; a normal invitation never replaces an account. The migration does not rewrite JSONL/SQLite conversation logs.

## Configure an instance

Use a dedicated HTTPS hostname, **not shared with other services even on different ports** (cookies are host-scoped). Install a certificate with the correct SAN and a chain trusted by all clients. No forwarded-header trust is needed. Set these variables only for the intended Main process:

```sh
export SHADOW_IDENTITY_ORIGIN=https://people.example.org:8443
export SHADOW_IDENTITY_BIND=192.168.1.20
export SHADOW_IDENTITY_CERT=/absolute/private/fullchain.pem
export SHADOW_IDENTITY_TLS_KEY=/absolute/private/privkey.pem
```

The bind address defaults to `127.0.0.1`; only loopback or RFC1918 IPv4 is accepted. Use a canonical HTTPS origin with an explicit port 1024–65535 and no trailing slash. An IP URL like `https://192.168.1.20:8443` requires a matching IP SAN and trusted certificate. No plain HTTP LAN access or certificate exceptions. Protect the TLS key and Main data directory with private OS permissions. Restrict incoming connections to trusted clients. Never log or share invitation codes, recovery codes or session cookies. Keep the origin stable: changing the host or port requires a new browser binding.

Start Main normally. Removing the origin setting disables the listener on next start without removing confirmed team ownership checks. Existing users and device registrations are retained.

## Join, use and recover

1. **First device.** In a private local terminal, run `node src/identity/invite-cli.ts /absolute/Main/dataDir alice` (built: `node dist/src/identity/invite-cli.js ...`). The directory contains `projects.json`. Names start with a lowercase ASCII letter and contain up to 32 lowercase letters, digits, `_` or `-`. The local operator must identify the recipient and hand over the invitation privately: possession authorizes the initial binding. It is single-use, expires in ten minutes and is invalidated by reissuing. Open `/account`, select the invitation option and enter it with a device name. No public registration or automatic owner privileges.
2. **Daily use.** A browser profile stores one non-exportable P-256 private key in IndexedDB. Main keeps the public key, not a persistent bearer credential. To resume, the browser signs a one-use, one-minute challenge including origin, operation and payload. Main issues a separate Secure, HttpOnly, SameSite=Strict session cookie for one hour. Opening the workbench, refreshing account identity on focus or sending chat can renew a session with less than 30 minutes left. Polling and background SSE do not. The device key remains trusted until revoked. Logout ends the session and suppresses automatic login; anyone using the unlocked profile can still click to resume. To change accounts or leave a shared computer, revoke the current device. Do not use shared or temporary browser profiles.
3. **Another device.** On the new browser enter the account and device name. In the original signed-in browser, enter the eight digits displayed on the new device at `/account`. Confirm the device label and code only for a device you are setting up yourself. Within three minutes, return to the new device and continue. The code identifies a request, not a login secret. Authorization requires the original device's signed approval, and completion requires the new device's separate key. Restarting Main cancels pending requests. Revoke lost bindings from any remaining trusted device.
4. **Optional emergency code.** Generate one from `/account` only if wanted. Store it outside Shadow, e.g. in a password manager. The code is shown once; Main stores only its digest. Issuing a replacement invalidates the previous code. The username and code alone allow account takeover, so treat the code like a master secret. Recovery consumes it and revokes **all** previous devices and sessions. Generate a new code after recovery if needed.
5. **Manual recovery.** If no trusted device or code is available, the operator must verify the person independently. Run `node src/identity/invite-cli.ts /absolute/Main/dataDir alice --recover` in a private Main terminal. Type the exact requested confirmation. This immediately revokes all existing devices, sessions and recovery material for that user. Privately give the person the new ten-minute, one-use invitation. If it expires, repeat this procedure. No HTTP recovery-administrator route exists.

This proves control of a browser key, not physical possession of a particular machine, biometric verification or a hardware-backed key. Clearing site storage loses the local key. Only trust the operator, software and scripts served on this origin. Do not rely on application-level controls to isolate untrusted people with shell or filesystem access.

## Enable the shared workbench (explicit, one-time decision)

**Only enable for a mutually trusted team.** All current and future enrolled people will see existing and future Web conversation histories in every Project. No private Projects or sensitivity tiers. They can use the model budget, shared knowledge, workspaces and ordinary agent tools including command execution where available. Review existing data before enabling.

1. Back up the instance and enroll the intended first person. The initial user is the first successfully enrolled account, not the first browser to open the workbench.
2. Run `pnpm build:app`. Source Main expects `app/dist` in the checkout; bundled Main expects `app/dist` beside its `src` directory. Keep application assets separate from user workspaces.
3. Run `node src/identity/team-enable-cli.ts /absolute/Main/dataDir alice` locally (built: `node dist/src/identity/team-enable-cli.js ...`). Read the disclosure and type the exact confirmation. Pressing Enter alone cancels. Existing initial user selection cannot be changed through the portal. The next normal Main start applies this opt-in.
4. Main associates previously unowned Web conversations with that initial person in each Project without changing historical authors, rewriting logs, overwriting existing claims or converting BOT/automation sources into people. Use `/` for the Vue workbench and `/account` for personal devices. Other people's Web conversations are readable; **Quote in new conversation** copies explicit selections to your own draft, not the entire model context. Shared Project knowledge and tools remain shared.

The browser uses same-origin HTTPS and SSE. It receives no owner or Child credentials. Platform approvals, provider configuration, native pickers, host Inbox, interactive I/O, active HTML previews and administrative integrations are not at desktop parity. Use the original authorized platform surfaces where required.

Validation: `node --import tsx --test src/identity/*_test.ts` (OpenSSL CLI needed for the temporary HTTPS fixtures).
