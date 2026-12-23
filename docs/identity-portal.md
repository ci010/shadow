# Unified desktop enrollment and optional HTTPS team workbench (experimental)

One Main hosts the team. An account represents a person, not a node. Multiple approved computers and browser profiles can have independent bindings to that account. All members see all Projects and current and future Web history; subscriptions are preferences, not access grants. Only enable for a mutually trusted team. Keep Main's gateway local, use the separate trusted device listener and never share launch credentials.

## Desktop: one invitation, one request, Main approves

1. **New instance only.** In the desktop setup wizard choose Main, select **Create the first team member**, enter the first username, read the sharing notice and type the exact confirmation. This requires an empty Main data directory. The Main desktop represents this first member and retains local platform controls. Leave this option off for personal use. For an existing instance use the explicit local CLI procedure below, not a new Main. Restarting an interrupted setup does not replay consent.
2. **Enable networking** on Main under Settings → Nodes. Use a reachable address and review the [transport and execution requirements](desktop-pairing.md). A loopback-only address cannot be used from another computer. The desktop flow does not need the optional browser listener.
3. **New member:** Main chooses **Invite a new member** and privately transfers the entire invitation. On Child, paste it under **Join an existing team**, choose a new username and name this computer. An existing name cannot be claimed this way.
4. **Another computer for an existing member:** on a trusted signed-in device choose the avatar → **Add device** → **Generate Child invitation**. Paste that invitation on the new Child. The original account is filled in and read-only. No second user invitation or browser code. The issuer must still be bound when Main approves. Each invitation is private, single-use and valid for five minutes; do not forward a personal invitation to another person. Reissue after expiry or Main restart.
5. **Both paths:** select separate Child data and work folders, verify the Main endpoint and explicitly approve transport and execution scope. Submit, then compare the complete fingerprint with Main. Main checks the person, account intent and device, then approves or rejects. Submission is not approval, and approval is not a live execution connection. The credential alone does not select a member. Main creates a new account or links the existing account against the approved device credential. A failed snapshot cannot by itself create a usable binding.
6. **Manage access:** avatar → **Account and devices** shows personal links; **Project subscriptions** is separate. Removing a personal Child link stops its personal workspace access, not its execution service. For a lost machine, **also revoke the node on Main**. Revoking a node blocks that credential without deleting the person's account. Main retains sole team enrollment approval. The native mobile owner gateway is not a team browser binding.

A rejected request, unlinked Child or upgraded device without a personal association cannot be treated as the first member. If the old execution node is still approved, revoke it on Main first. Use **Pair again** on the Child recovery screen with a fresh invitation for the same Main, retaining the device identity and directories. This interrupts running Child work. Do not delete the credential store or pair against a different Main as a recovery shortcut.

## Before upgrading a previous identity preview

**Stop old binaries, back up the instance and update both ends together.** Main and the CLI migrate the identity database transactionally to schema v4. Upgrading v3 preserves browser bindings, invitations, sessions, recovery codes, accounts and preferences. v1/v2 users retain accounts and team data but must re-enroll via `--recover`; legacy verification material is retired. No upgrade rewrites JSONL/SQLite conversation logs. Do not downgrade. No prior device is assigned a user on inference. In team mode old approved execution nodes need explicit re-pairing for personal desktop access. Resolve or reject old pending requests before upgrade.

## Optional Web access

Set `SHADOW_IDENTITY_ORIGIN` only to enable the separate HTTPS listener. A browser can join a personal account without installing an execution node; its binding grants no device approval or local execution rights. A `shadow-child:v1:` invitation is **not** a browser invitation.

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
3. **Another device.** On the new browser enter the account and device name. In the signed-in workbench choose the avatar → **Add device** (standalone portal: `/account`), then enter the eight digits displayed in the new browser. Confirm the device label and code only for a device you are setting up yourself. Within three minutes, return to the new browser and continue. The code identifies a request, not a login secret. Approval requires a trusted desktop principal or the original browser's signature. Completion requires the new browser's separate key. Restarting Main cancels pending requests. Revoke lost bindings from any remaining trusted device.
4. **Optional emergency code.** Generate one from `/account` only if wanted. Store it outside Shadow, e.g. in a password manager. The code is shown once; Main stores only its digest. Issuing a replacement invalidates the previous code. The username and code alone allow account takeover, so treat the code like a master secret. Recovery consumes it and revokes previous browser sessions and personal Child bindings. Neither recovery method removes the local Main owner or revokes execution nodes; revoke lost nodes separately on Main. Generate a new code after recovery if needed.
5. **Manual recovery.** If no trusted device or code is available, the operator must verify the person independently. Run `node src/identity/invite-cli.ts /absolute/Main/dataDir alice --recover` in a private Main terminal. Type the exact requested confirmation. This immediately revokes existing browser bindings and sessions, personal Child links and recovery material for that user. Privately give the person the new ten-minute, one-use invitation. If it expires, repeat this procedure. No HTTP recovery-administrator route exists.

This proves control of a browser key, not physical possession of a particular machine, biometric verification or a hardware-backed key. Clearing site storage loses the local key. Only trust the operator, software and scripts served on this origin. Do not rely on application-level controls to isolate untrusted people with shell or filesystem access.

## Enable the shared workbench (explicit, one-time decision)

**Only enable for a mutually trusted team.** All current and future enrolled people will see existing and future Web conversation histories in every Project. No private Projects or sensitivity tiers. They can use the model budget, shared knowledge, workspaces and ordinary agent tools including command execution where available. Review existing data before enabling.

1. Back up the instance and enroll the intended first person. The initial user is the first successfully enrolled account, not the first browser to open the workbench.
2. Run `pnpm build:app`. Source Main expects `app/dist` in the checkout; bundled Main expects `app/dist` beside its `src` directory. Keep application assets separate from user workspaces.
3. Run `node src/identity/team-enable-cli.ts /absolute/Main/dataDir alice` locally (built: `node dist/src/identity/team-enable-cli.js ...`). Read the disclosure and type the exact confirmation. Pressing Enter alone cancels. Existing initial user selection cannot be changed through the portal. The next normal Main start applies this opt-in.
4. Main associates previously unowned Web conversations with that initial person in each Project without changing historical authors, rewriting logs, overwriting existing claims or converting BOT/automation sources into people. Use `/` for the Vue workbench and `/account` for personal devices. Other people's Web conversations are readable; **Quote in new conversation** copies explicit selections to your own draft, not the entire model context. Shared Project knowledge and tools remain shared.

The browser uses same-origin HTTPS and SSE. It receives no owner or Child credentials. Platform approvals, provider configuration, native pickers, host Inbox, interactive I/O, active HTML previews and administrative integrations are not at desktop parity. Use the original authorized platform surfaces where required.

Validation: `node --import tsx --test src/identity/*_test.ts` (OpenSSL CLI needed for the temporary HTTPS fixtures).
