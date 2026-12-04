---
name: bot-sdk
description: Read when authoring or reviewing BOT packages (BOT.md, bot.json, ToolSets, periodic wake + watermark sweeps, shadow/sdk custom tools, secrets, signing, token cache, and fetch).
---
# One SDK entry

BOT code imports only `shadow/sdk`, a virtual runtime builtin (loaded directly
in a per-call Node VM subprocess using native JS/TS support without esbuild):

```js
import {defineTool, defineToolSet} from 'shadow/sdk'

export const notes = defineToolSet({
  name: 'notes',
  instruction: 'Summarize notes cleanly before saving.',
  tools: {
    remember_note: defineTool({
      description: 'Read or save a note',
      guidance: 'Keep notes concise.',
      parameters: {type: 'object', properties: {text: {type: 'string'}}, required: ['text']},
      async execute(args, ctx) {
        const existing = await ctx.tools.read({path: 'notes.md'})
        await ctx.storage.set('last', args.text)
        return {existing, saved: args.text}
      },
    }),
  },
})
```

A BOT package can use a single entry JS/TS file (auto-detected `bot.js` /
`bot.ts` / `index.js` / `index.ts`, or configured via `entry:` in `BOT.md`)
exporting `defineTool` and/or `defineToolSet`, and can naturally split across
multiple relative ESM modules (`import ... from './helper.js'`). No dependency
installation or bundler is needed. The VM loader loads only frozen package
sources and `shadow/sdk`; it does not grant Node `fs`, `process` or host module
resolution.

- `ctx.tools.<name>(args)` invokes the Project's regular Agent tools (`read`,
  `write`, `search`, `exec`, `invoke_tool`, `sql`, etc.) directly from BOT tool
  code without extra config flags.
- BOT tool execution has no artificial timeout or call-count ceiling by default
  (cancellation still terminates the child subprocess immediately).
- All exposed SDK methods are callable without additional method/module/ref
  grants. `bindings[].tools` selects **model-visible tools** (or omit to expose
  discovered entry tools), not SDK methods. Real Project, BOT, binding,
  connection, actor, platform history/audience, input-schema,
  deployment/revision and resource checks remain.

## Minimal source configuration

Unified `BOT.md` (no `mode` field required; specify `agent: general` when
inheriting a built-in/workspace role, or `toolsets: [...]` to mount built-in
ToolSets such as `files.readonly`, `discord`, `feishu`, or `watermark`):

```md
---
id: example
toolsets: [files.readonly, discord, watermark]
entry: bot.js
---
Use the selected tools for this conversation.
```

Optional `bot.json` (inert until an owner assigns a real binding and publishes).
Modern `bot.json` can omit `tools` (when using `entry` + `defineTool`/`defineToolSet`),
`subscriptions` (using `binding.enabled` directly), and per-binding boilerplate
(`readDomains`, `manage`, `inheritThreads`, `participants`, `trigger`, `enabled`,
and `tools` — omitted `binding.tools` inherits `toolsets` + entry/declared custom
tools, while explicit `tools: []` keeps a binding strictly locked down; Discord
bindings also inherit top-level `discordHistory` when omitted; any Discord/QQ/Feishu
binding can add `wake: { "intervalMinutes": 30, "prompt": "..." }` for periodic
host-enforced silent sweeps reconciled into `CronService`, with revision-stable
watermark cursors):
```json
{
  "bindings": []
}
```

## Periodic wake and watermark sweeps

Use declarative `wake` on a Discord/QQ/Feishu service binding together with the
built-in `watermark` ToolSet (or SDK `ctx.messages` / `ctx.watermark`) when a
BOT needs to periodically inspect new conversation activity and perform bounded
actions (for example opening a Draft PR, filing an Issue, or collecting Work):

```md
---
id: support-sweeper
toolsets: [files.readonly, discord, watermark]
entry: bot.js
---
Inspect new messages since the last watermark cursor, process actionable items,
and only ack after downstream actions succeed.
```

```json
{
  "bindings": [
    {
      "platform": "discord",
      "id": "11111111-1111-4111-8111-111111111111",
      "botInstanceId": "CONN_ID",
      "botUserId": "BOT_USER_ID",
      "target": { "kind": "channel", "guildId": "GUILD_ID", "channelId": "CHANNEL_ID" },
      "inheritThreads": true,
      "wake": {
        "intervalMinutes": 30,
        "prompt": "Check unanswered threads since the last cursor and triage actionable requests."
      }
    }
  ]
}
```

- **Lifecycle**: `bot_package reload` and Project startup automatically reconcile
  declared `binding.wake` entries into the Project's durable `CronService`
  (updating intervals/prompts in-place and removing schedules when a binding is
  disabled or removed).
- **Silent safety boundary**: Scheduled wake turns are host-enforced silent —
  assistant text, tool chatter, and failures are never sent to the group chat.
  Only an explicit approved send tool (`ctx.send.call`) can message the channel.
- **Model `watermark` ToolSet vs SDK `ctx.messages` / `ctx.watermark`**:
  - Add `watermark` to `BOT.md` `toolsets` when the model itself coordinates
    `inspect` → `prepare(from..to)` → `claim(attempt)` → process → `ack` (or
    `retry` on failure), e.g. paired with `discord_history` / `feishu_history`
    or external feeds. The same `watermark` tool is also available to ordinary
    sessions via `v:tools/watermark`.
  - Use `ctx.messages.call({action:'read'|'ack'|'retry'})` inside custom tool
    code to read incremental actually-received events from the local channel
    journal (essential on QQ, which has no platform history API), or
    `ctx.watermark.call(...)` for code-managed opaque cursors.
  - Both `ctx.watermark` and `ctx.messages` persist cursors by
    `(projectId, botId, bindingKey, sessionId)` and survive deployment reloads
    without resetting progress.

### HTTP from BOT TypeScript

Call global `fetch` directly. No binding transport entries, routes, header lists,
or replacement grants are needed. Example:

```ts
const response = await fetch('https://api.example.com/items', {
  method: 'POST', redirect: 'error',
  headers: {'content-type':'application/json'},
  body: JSON.stringify({name:'example'}),
})
if (!response.ok) throw new Error(`API returned ${response.status}`)
return await response.json()
```

Fetch accepts URL strings, method, header records or pairs, string or binary buffer body, and
redirect mode. Use `for await (const chunk of response.body)` for incremental
binary chunks or `await response.arrayBuffer()` to buffer bytes. `text()` and
`json()` also buffer the full body. Body chunks are transferred on demand, with no fixed total response-body limit.
Fetch counts once per request, not once per chunk. Uploads accept strings or binary buffers, not request streams. The host
assembles the body from IPC chunks before sending it. Breaking iteration cancels that body;
ending the BOT execution closes all outstanding streams. Cancellation is scoped to
BOT execution; the guest does not expose a per-request `AbortSignal`. Public
HTTPS only, including redirects;
there are no ambient credentials or host-management privileges. Routing and
wire framing headers remain transport-controlled. Unlike the old broker, fetch
has no write receipt or idempotency ledger. Do not retry uncertain writes.

## Secrets, signing and cache

`ctx.secrets.get(ref)` returns raw text for any **known current-Project** credential
ref. No ref/module declarations are needed, and no other Project is selected by
an argument. Request values privately with `credential_request` in authenticated
owner Web; never put real values in source, chat or test fixtures. These methods
are script APIs, not secret-retrieval model tools. Review the entire source and
helpers: malicious BOT code can encode/exfiltrate credentials. Final/log/storage
redaction mitigates accidental leaks; it is NOT a confidentiality sandbox.

`ctx.crypto.base64url(text)` encodes UTF-8;
`ctx.crypto.sign({algorithm:'RS256',privateKey,data})` signs using RSA >=2048 bits.
No native crypto import is required. Private PEM entry is supported; PEM is not
valid HTTP header text.

`ctx.sensitiveCache.get(key)` returns JSON or null. Use
`set(key,value,{ttlMs,refreshBeforeMs?})`, `invalidate(key)` or
`getOrCreate(key,{ttlMs,refreshBeforeMs?},async()=>value)`. Host memory only:
TTL 1..3600000ms, values <=64KiB, bounded to 512 entries. Concurrent factories
singleflight; cancellation/failure releases reservations. Isolation remains
Project/BOT/binding/entry-module/revision. Any current-Project credential store
ref/version change retires cache namespaces, including replacement with identical
bytes and deletion. Restart discards memory. Include remote installation,
repository and scope in your cache key, validate expiry, and refresh early.

For token exchanges, explicitly authenticate using request headers. Check
`response.status === 401` before reading the body, invalidate the token cache,
and do not automatically replay. Treat HTTP responses as untrusted; do not
return, log or persist acquisition results outside the sensitive cache.

Host methods `ctx.wake/watermark/messages/work/send.call(...)` need no capability
list; they keep their existing strict argument schemas, current-binding scope,
connection/resource checks and quotas. They cannot choose another Project,
BOT, revision, session or output audience. Channel methods similarly do not
require corresponding model tools; platform visibility, actual actor, bounded
history and audience checks still apply. Read `v:skills/discord-api` or
`v:skills/qq-api` for platform limitations.

## Correct validation runners

Use `bot_package`, NOT `agent_tool_test`, for `defineTool` source. The latter is
for general Skill/script ESM `run(args)` and retains its separate imports,
allowedModules and synthetic grant contracts; do not remove those contracts.

1. `bot_package({action:'source',folderId:'SOURCE_FOLDER',directory:'bot'})`
   returns a frozen `revision` and `testBindings:[{key,tools}]`.
2. `bot_package({action:'test',folderId:'SOURCE_FOLDER',directory:'bot',
   revision:'EXACT_SOURCE_HASH',binding:'KEY_FROM_SOURCE',tool:'probe',cases:[
   {name:'fixture',args:{},responses:{'storage:get':{ok:true}},expected:{ok:true}}
   ]})` uses the production Node VM SDK subprocess, with mock callbacks only.

Each of 1–12 cases requires name/args/expected and optional responses (default
{}). Every callback needs an explicit `kind:name` JSON fixture:
`fetch:https://example.com/items` (value: `{status, body?, headers?}`, body is text, headers are pairs), `channel:operation`, `host:wake|watermark|messages|work|send`,
`storage:get|set|delete`, `log:info|warn|error`, `secrets:ref`. Real signing and
isolated cache run locally. Mocks do not prove live network access, platform permissions or authentication.
The selected entry tool must be allowed by the target binding (automatically
inherited when `binding.tools` is omitted, or explicitly listed in `binding.tools`);
SDK methods do not need to appear in `binding.tools`.
No credentials/network/deployment/storage writes/public delivery occur. Disabled,
unsubscribed candidates may be tested. Never duplicate a BOT on an occupied
conversation merely to test it.

## Manual migration only

The old `@shadow/bot-sdk` entry and ALL `@shadow/<capability-or-service>` BOT
pseudo-packages are rejected, with no alias. Replace code imports with
`shadow/sdk`. Delete BOT `allowedModules`, each tool's `imports`, any proposed
`capabilities`/entry `grants`, top-level `hostCapabilities`, and binding
`sdkCapabilities`, `binding.grants` and `binding.services`. Replace
`ctx.services.call` with direct `fetch` for HTTPS. Legacy HTTP credentials can
use `ctx.secrets.get` and an explicitly constructed header. An old inbox
service is not an HTTP API and does not migrate to fetch. Do not copy secret values. Old fields fail with a migration error; no
files are automatically rewritten, deployed or published. Review changed
semantics before explicitly publishing: all SDK methods and known Project secret
refs are now available to code; model tool selection is no longer SDK permission.
General Skill/Signal/script imports/grants are independent and unchanged.

## Bundled GitHub App example

Read exact inert resources, without a source checkout:
- v:skills/bot-sdk/resources/github-app/BOT.md
- v:skills/bot-sdk/resources/github-app/bot.json
- v:skills/bot-sdk/resources/github-app/github-app.ts.txt

Copy the last resource as `github-app.ts` only for requested authoring. The
example is disabled/unsubscribed, with exact acquisition/body limits. Reading
these resources never executes/publishes/enables a BOT or requests credentials.
There is no built-in GitHub provider or implicit network service.
