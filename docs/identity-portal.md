# Opt-in HTTPS identity portal (experimental)

The Main process can serve a **separate** Chinese-language account and subscription portal. It is off unless `SHADOW_IDENTITY_ORIGIN` is set. It lists every non-deleting Project's ID and name to every enrolled person. Only enable this if that disclosure is intended. Subscribing is a saved individual preference, not a grant or notification subscription.

This is not an access control layer for the existing workbench. Keep its gateway local and its original owner controls enabled. Portal accounts cannot open the workbench, issue owner approvals, execute tools or inspect chats. Do not distribute owner credentials to participants. Existing desktop, mobile, Child and gateway authorizations are unchanged and cannot be revoked from the portal. Child execution nodes are not users. The same portal is available in a supported browser regardless of node role.

## Configure a test instance

Use a dedicated DNS name, e.g. `people.example.org` pointing to the Main LAN address, **not shared with other HTTPS services even on different ports** (browser cookies are host-scoped). Provision a certificate with the correct SAN and a chain trusted by all participating devices. No proxy or forwarded-header trust is needed. Set these variables only for the intended Main process:

```sh
export SHADOW_IDENTITY_ORIGIN=https://people.example.org:8443
export SHADOW_IDENTITY_BIND=192.168.1.20
export SHADOW_IDENTITY_CERT=/absolute/private/fullchain.pem
export SHADOW_IDENTITY_TLS_KEY=/absolute/private/privkey.pem
export SHADOW_IDENTITY_SEED_KEY=/absolute/private/totp-key.bin
```

Use the actual interface address; bind defaults to `127.0.0.1` and accepts loopback or RFC1918 IPv4 only. Use a canonical HTTPS origin without a trailing slash, explicit port 1024–65535. Limit firewall access to trusted clients. `https://192.168.1.20:8443` works with an IP SAN and trusted certificate **without Passkeys**. Plain HTTP LAN origins, including mobile HTTP exceptions, are unsupported. Never ignore certificate errors. For Passkeys use a stable, browser-eligible DNS relying party and a recent browser supporting the WebAuthn JSON helpers and user verification.

Create the separate 32-byte random binary seed key once, e.g. `node -e "require('node:fs').writeFileSync(process.env.SHADOW_IDENTITY_SEED_KEY, require('node:crypto').randomBytes(32), {flag:'wx',mode:0o600})"`. Protect the files and Main data directory with private OS permissions, outside shared folders. The local machine, operator and processes with access to these files must be trusted. Back up the key separately from `<Main dataDir>/identity/users.sqlite`. The key protects TOTP seeds using AES-256-GCM; replacing or losing it breaks TOTP verification. Never copy the database or keys into another instance. Do not log request bodies, cookies, tickets, or screenshots of enrollment.

Start Main normally with that environment. To disable the listener on the next start, remove the origin variable. This does not erase users or invalidate unexpired bindings. Legacy JSONL/SQLite histories are neither assigned to the first user nor migrated to the identity database.

## Enroll and recover

1. In a private local operator terminal, from the checkout run `node src/identity/invite-cli.ts /absolute/Main/dataDir alice` (built entry: `node dist/src/identity/invite-cli.js ...`). Use the instance directory containing `projects.json`. Names are lowercase ASCII starting with a letter, then letters, digits, `_` or `-`, up to 32 characters. There is no public signup or first-user owner privilege.
2. Hand the invitation to the named person over a trusted private channel. It expires in ten minutes. Reissuing replaces a pending invitation, never an enrolled account. Visit the configured origin `/`, enter the ticket and manually add the displayed secret to Authenticator (time based, SHA-1, six digits, 30 seconds). The secret is shown once. Restart, cancellation, reload or five failed attempts require a fresh invitation. Enter the current code and a device label. Save the long binding code offline, separately from the phone.
3. A new browser profile, cleared cookies or an expired/revoked binding requires the username, binding code **and** a fresh TOTP. Each accepted time step is single-use across devices. Keep clocks synchronized; wait for the next code before another operation. Five invalid codes in five minutes temporarily block verification. If all devices are lost this same flow restores access; revoke missing devices afterwards. A signed-in user with TOTP can rotate the binding code without invalidating existing devices. There is no bypass for loss of both the binding code and all bindings, or for loss of the authenticator.
4. One browser profile holds one binding. It is a 90-day opaque Secure, HttpOnly, SameSite=Strict cookie, not a hardware ID or proof of possession of a non-exportable key. The separate one-hour session also requires the binding. Logout ends only the session; resume is manual. Revoke the current binding before leaving a shared computer. Server-side revocation also invalidates active sessions on that binding.
5. Enrolling a Passkey requires a signed-in session and fresh TOTP. Once enrolled, resume requires a verified Passkey or fresh TOTP on a bound device. A synchronized Passkey never authorizes a new device on its own. Up to 12 keys are supported. Resetting all keys requires TOTP and revokes all other devices because it restores device-only resume; remove obsolete copies from the password manager separately.

The portal does not implement shared conversation browsing, read-only enforcement for peers, personal references, read/follow state or user-scoped model contexts. Those require user-aware authorization throughout the workbench and realtime routes before any chat access can be granted.

Validation: `node --import tsx --test src/identity/*_test.ts` (OpenSSL CLI required for temporary trusted HTTPS fixtures).
