---
name: bot-sdk
description: Read when authoring or reviewing frozen BOT SDK tools, authentication, secret references, signing, sensitive token caching or HTTP service grants.
---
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
