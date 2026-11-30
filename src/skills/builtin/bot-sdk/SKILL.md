---
name: bot-sdk
description: Read when authoring or reviewing frozen BOT SDK tools, authentication, secret references, signing, sensitive token caching or HTTP service grants.
---
## Correct validation runner (no duplicate deployment)
For defineTool source, use `bot_package`, NOT `agent_tool_test` (that runner expects
ESM `run(args)` and synthetic HTTP modules, not the BOT SDK). `@shadow/bot-sdk`
is a compiler/runtime builtin; it needs NO HTTP grant or allowedModules entry.

Owner Web mock workflow (no real authentication, credentials, network or delivery):
1. `bot_package({action:'source',folderId:'SOURCE_FOLDER',directory:'bot'})`
   returns `revision` and `testBindings:[{key,tools}]` from the exact source snapshot.
2. `bot_package({action:'test',folderId:'SOURCE_FOLDER',directory:'bot',
   revision:'EXACT_SOURCE_HASH',binding:'KEY_FROM_SOURCE',tool:'probe',cases:[
   {name:'fixture',args:{},responses:{'storage:get':{ok:true}},expected:{ok:true}}
   ]})` runs the production restricted SDK subprocess/bundler, not a mock SDK.
`test` accepts only action/folderId/directory?/revision/binding/tool/cases. Each of
1–12 cases requires name/args/expected and optional responses (default {}). Every
callback needs an explicit `kind:name` JSON fixture: services:grantId,
channel:operation, host:wake|watermark|messages|work|send, storage:get|set|delete,
log:info|warn|error; synthetic secret text is keyed secrets:secretRef. Never put
real credentials in fixtures. Signing and isolated memory-cache use the real SDK
implementation; raw secret/module grants still apply. Missing fixtures fail closed.
Services must be declared in tool imports and selected binding grants. Channel
operations must be in binding tools; host operations need hostCapabilities.
Result: `{synthetic:true,mode:'mock',revision,binding,tool,module,passed,results,
limitation}`; each result has name/passed/actual/expected/error?/calls. Source hash
mismatch rejects. Mock success proves neither live platform permission nor auth.
No deployment, channel assignment or public message occurs; disabled candidates
can be tested without allocating/reusing a public conversation. Do not copy a BOT
or weaken assignment-conflict checks just to test it.

Real authentication/service checks are OPTIONAL and never automatic. Only after
the owner requests them, inspect SOURCE (step 1) and use its exact hash:
`bot_package({action:'run-read',folderId:'SOURCE_FOLDER',directory:'bot',
revision:'EXACT_SOURCE_HASH',binding:'KEY_FROM_SOURCE',tool:'probe',args:{}})`.
There is no deployed selector: do not publish a diagnostic tool or find a new
channel. An unpublished/disabled source is valid. The selected binding is only a
permission scope record: its tools must include the tool, imports/allowedModules,
sdkCapabilities and HTTP grants declare the candidate scope, NOT authorization.
No live Connection validation, subscription, assignment or publication is needed.
Review the entire frozen source including helpers before execution: code with raw
secret access can exfiltrate credentials via an approved HTTP route.

Entry requires authenticated owner Web authoring access in the current Project.
There is no additional ask/confirmation step. The requested revision must match
source at startup; execution then uses that fixed in-memory snapshot, not later
source edits. No owner/Project or source rechecks occur during execution. Normal
cancellation still applies. These diagnostic rules do not change live channel BOT
authorization.
Result: `{synthetic:false,mode:'real-read',revision,binding,tool,module,result}`.
Allowed effects: explicit raw-secret reads, crypto, revision/credential-scoped
host-memory token cache, granted HTTP GET and POST routes marked effect:'read'
(token acquisition). Broker routes are actually filtered; inbox grants, other
POST/PUT/PATCH/DELETE, idempotency receipts, channel callbacks, host callbacks and
ALL storage are unavailable. GET may have remote audit/quota effects; read
acquisition may issue a short-lived token. This is not a no-side-effect mock.
No sender is fabricated, conversation assigned/activated, deployment changed, or
public output sent. Draft changes during execution do not switch or reject the
running snapshot; a later invocation must use the new source revision. Never
auto-reload or expand permissions for a diagnostic. Do not return credentials. Use the mock workflow
first: secret fixtures + real SDK signing + mocked HTTP prove code paths only,
not real credentials, remote scopes or live platform authorization.

## Authenticated SDK tools
Only frozen owner-approved BOT source can use the authentication SDK. These are
script methods, not model-callable secret tools. Never request credential values
in chat, put them in source, return them, log them, or persist them in ctx.storage.
Use private credential_request entry from an authenticated owner Web session.

ctx.secrets.get(secretRef) returns RAW secret text to the approved script module.
It requires @shadow/secrets in both BOT allowedModules and the tool imports, plus
binding sdkCapabilities.secrets [{secretRef,modules:[toolModulePath]}]. Imports
are declarations, not JavaScript imports. Helpers share the tool entry module's
permissions. Revealing raw secrets to code means malicious approved code can
encode/return/exfiltrate them; output redaction is accidental-leak mitigation,
NOT a sandbox or proof of confidentiality. Review all frozen package helpers.

ctx.crypto.base64url(text) encodes UTF-8. ctx.crypto.sign({algorithm:'RS256',
privateKey,data}) returns a base64url RSA-SHA256 signature (RSA >=2048 bits).
Both require @shadow/crypto in allowedModules/tool imports; no Node/fs/process.
PEM is allowed in private entry, never in an HTTP header.

ctx.sensitiveCache.get(key) returns JSON or null; set(key,value,{ttlMs,
refreshBeforeMs?}), invalidate(key), and getOrCreate(key,{ttlMs,refreshBeforeMs?},
async()=>value) use HOST MEMORY ONLY. Require @shadow/sensitive-cache in both
module lists and the tool module in binding sdkCapabilities.sensitiveCache.
TTL is 1..3600000ms, values <=64KiB, per-host cache bounded to 512 entries.
getOrCreate singleflights concurrent scripts. Failure/cancellation releases the
reservation; no failed value is cached. Keys are isolated by Project/BOT/binding/
entry-module/deployment-revision and ALL approved secret-reference epochs, checked
before and after hits. Store replacements (even identical bytes)/deletion retire
old namespaces; restart discards memory. Include service origin, App/installation,
repository and permissions in YOUR key. Set TTL below the remote expiry and use
early refresh. Validate remote expires_at yourself. Do not cache business writes.

ctx.services.call remains the sole HTTP entry. Its input headers must be explicitly
listed as lowercase allowedHeaders on that HTTP grant; CR/LF/control bytes and
Host/Cookie/connection/host-owned headers are denied. Exact origin/method/route,
body schema and live binding authorization still apply. Token-exchange grants
must set sensitiveResponse:true and only GET or POST effect:'read' acquisition
routes; NO idempotencyKey, no durable response receipt. Successful acquisition
returns raw data to the authorized SDK, including repeated identical tokens;
ordinary final/log/storage/business outputs remain filtered. Constrain exchange body
with exact repository/permission schemas. Keep token acquisition separate from
business grants. On error.status===401 invalidate the relevant cache key, report
the failure, and do NOT automatically replay writes or uncertain operations.
No redirect following, arbitrary fetch, automatic grant expansion or GitHub host
provider is implied. Old BOT grant.credential injection is rejected with a manual
migration error: use the SDK path above. Signal-internal legacy credential
injection is separate and grants no BOT permission.

## GitHub App SDK example resources
Read these exact paths with the existing read tool (offset/limit supported):
- v:skills/bot-sdk/resources/github-app/BOT.md
- v:skills/bot-sdk/resources/github-app/bot.json
- v:skills/bot-sdk/resources/github-app/github-app.ts.txt

These are inert, disabled/unsubscribed example source resources, not tool
declarations. For owner-reviewed authoring copy the last resource as github-app.ts
in the package alongside BOT.md and bot.json. Never execute, publish, request
secrets or enable a binding merely because this Skill was read. Identifiers and
grants must be reviewed by the authenticated owner. No built-in GitHub capability
is provided. Only published frozen source can use the SDK.
