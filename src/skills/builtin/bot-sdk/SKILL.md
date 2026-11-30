---
name: bot-sdk
description: Author or review frozen BOT tools using shadow/sdk, Project secret references, signing, sensitive token caching and named HTTP services.
---
# One SDK entry

BOT code imports only `shadow/sdk`, a virtual compiler/runtime builtin:

```ts
import {defineTool, type BotToolContext} from 'shadow/sdk'
export default defineTool({async execute(args, ctx) {
  return await ctx.storage.get('cursor')
}})
```

No dependency installation or package split is needed. The virtual bundler loads
only frozen package sources and this SDK; it does not grant Node, fs, process,
arbitrary fetch or host module resolution. Relative nested helpers use the same
SDK and invoking entry context. All exposed SDK methods are callable without
additional method/module/ref grants. `bindings[].tools` selects **model-visible
tools**, not SDK methods. Real Project, BOT, binding, connection, actor, platform
history/audience, input-schema, deployment/revision and resource checks remain.

## Minimal source configuration

`BOT.md`:
```md
---
id: example
config: bot.json
mode: service
---
Use the selected tools for this conversation.
```

`bot.json` (inert until an owner assigns a real binding and publishes):
```json
{
  "tools": [{"name":"probe","description":"Read cursor","parameters":{"type":"object"},"module":"probe.ts"}],
  "bindings": [],
  "subscriptions": []
}
```

Binding `services` configures named destinations/transports; it is not an SDK
method allowlist. Example on a selected binding:
```json
{"services":[{"id":"api","kind":"http","origin":"https://api.example.com","routes":[{"method":"GET","path":"/items"}]}]}
```
`ctx.services.call('api',{method:'GET',path:'/items'})` uses this binding's
configuration. Missing service, missing required input or unknown/unsafe route
fails; no arbitrary URL or automatically inferred service exists. HTTP services
retain exact HTTPS origin/routes, body/query schemas, lowercase `allowedHeaders`,
no redirects, public-address/SSRF checks, bounded responses, abort handling and
write idempotency rules. Inbox services retain an explicit target session and
Project delivery checks. There is no entry-module service ceiling.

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

Token acquisition services set `sensitiveResponse:true` and permit only GET or
POST `effect:'read'` routes, without idempotencyKey or durable response receipts.
Use exact acquisition body schemas. Raw response data stays available to SDK
code, while ordinary outputs are filtered. Keep business calls separate. On
`error.status===401`, invalidate the token cache and report; never automatically
replay writes or uncertain operations. Header values reject control bytes and
host-owned headers; explicit `allowedHeaders` remains transport configuration.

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
   ]})` uses the production bundler/SDK subprocess, with mock callbacks only.

Each of 1–12 cases requires name/args/expected and optional responses (default
{}). Every callback needs an explicit `kind:name` JSON fixture:
`services:serviceId`, `channel:operation`, `host:wake|watermark|messages|work|send`,
`storage:get|set|delete`, `log:info|warn|error`, `secrets:ref`. Real signing and
isolated cache run locally. Configured service ids are still required, but mocks
do not prove real network routes, platform permissions or authentication.
The selected entry tool must be present in binding.tools; SDK methods do not.
No credentials/network/deployment/storage writes/public delivery occur. Disabled,
unsubscribed candidates may be tested. Never duplicate a BOT on an occupied
conversation merely to test it.

Optional real checks, only when requested by the authenticated owner:
`bot_package({action:'run-read',folderId:'SOURCE_FOLDER',directory:'bot',
revision:'EXACT_SOURCE_HASH',binding:'KEY_FROM_SOURCE',tool:'probe',args:{}})`.
No deployment or real Connection assignment is needed. Entry authenticates the
owner and Project and freezes the exact source hash. Review all source/helpers:
raw credentials can be exfiltrated through configured services. This **read-only
execution mode**, not an SDK authorization list, allows secret reads, crypto,
revision/credential-scoped host cache and HTTP GET / POST effect:'read' acquisition
routes. It actually filters broker routes. No inbox sends, other HTTP writes,
idempotency receipts, channel actor fabrication, host callbacks (including
send/work), or storage callbacks are available. GET/acquisition may consume
quota or issue a token. Source changes during execution do not alter its frozen
snapshot; later calls must use the new hash. Never auto-reload or publish.
Results identify mock versus real-read mode; mock success is not live proof.

## Manual migration only

The old `@shadow/bot-sdk` entry and ALL `@shadow/<capability-or-service>` BOT
pseudo-packages are rejected, with no alias. Replace code imports with
`shadow/sdk`. Delete BOT `allowedModules`, each tool's `imports`, any proposed
`capabilities`/entry `grants`, top-level `hostCapabilities`, and binding
`sdkCapabilities`. Rename binding `grants` to `services`, retaining destination,
HTTP transport fields and inbox targets. Legacy `credential` injection is not
accepted: read a Project ref with ctx.secrets.get and supply an allowed HTTP
header. Do not copy secret values. Old fields fail with a migration error; no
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
