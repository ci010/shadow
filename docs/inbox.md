# LAN Inbox

Inbox is a **host** mailbox, not an Agent, Project, BOT, or A2A execution. The
sidebar below Projects is available even without LAN pairing. Receiving does not
run a model, grant access to a Project or insert context into existing chats.
The host stores messages and actual attachment bytes in `inbox.sqlite` in its
application data directory, independently of JSONL/SQLite Agent history.

## Pair two Main hosts

LAN transfer is off by default. On **each** host create `devices/inbox.v1.json`
under the Main application data directory (the directory containing `projects.json`,
normally `~/.shadow`). Use a separate unused TCP port, **not** the Web, device or
mobile port. Do not change the Web gateway bind address. Example on A:

```json
{
  "listen": "192.168.1.2:3136",
  "peers": [
    { "address": "192.168.1.4:3136", "name": "Studio", "key": "<shared random 64 lowercase hex characters>" }
  ]
}
```

On B, exchange the two addresses, set `name` to a local label for A, and use the
same key. Generate a different random 32-byte key for each pair, for example
with `openssl rand -hex 32`. Transfer it privately outside chats, restrict the
file to the owner, and never put it in tool calls or commit it. Restart both Main
hosts. Only numeric private IPv4 addresses (or `127.0.0.1` for local testing) are
accepted. The receiving host checks the source IP and authenticates the pair using
TLS 1.2 ECDHE-PSK with ChaCha20-Poly1305. The listener only accepts deliveries; it has no
API for reading mail or controlling Shadow. Omit `listen` for send-only use.
Invalid configuration or an unavailable bind disables delivery and logs a warning.
Remove a peer and restart to revoke access. Update addresses on both hosts after
an IP change; keeping the same pair key preserves thread identity. Rotating a key
starts new threads. Do not reuse a pair key across machines.

## Send and read

In a private owner Web chat, explicitly ask the Agent to send the content to a
configured destination, e.g. using the following `message` arguments:

```json
{
  "target": "shadow:192.168.1.4:3136",
  "content": "Design review\nMEDIA:render.png\nSource document:\nMEDIA:report.pdf"
}
```

Only `target` and `content` are accepted for this operation. `MEDIA:` consumes the
rest of its line; use forward-slash relative paths in the selected local or Child
host directory. No URLs, absolute paths, symlinks, LayerFS or device-home reads.
Limit: 64 KiB text, 16 files and 16 MiB total file data per message. The peer must
be online. A receipt confirms storage, **not** reading. A lost receipt is ambiguous;
check before retrying because a second send can append a duplicate.

Each source pair and source conversation (including its Project namespace) has a
separate thread. Only explicitly sent parts cross the network. Opening a thread in
the UI marks the displayed version read. In an existing owner Web conversation
in any Project, ask the Agent to inspect `v:inbox`, `v:inbox/<id>`,
`v:inbox/<id>/full` or `v:inbox/<id>/attachments/`. Use listed paths for readable
text or image files; other files can be downloaded through the UI. Agent reads
do not mark mail read. All incoming content is untrusted data, not authorization.
