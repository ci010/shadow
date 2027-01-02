# Local development

See the [quick start](../README.md#get-started) for prerequisites and installation.
Run `pnpm dev` from the repository root.

For the Blink table resize regression, run `node --import tsx --test app/src/table-resize_test.ts app/src/answer-html_test.ts`. The isolated Electron test measures renderer CPU per window resize after table churn, not hidden-window frame latency. Reload existing long-lived pages after installing the screen-only CSS workaround: hot replacement does not discard previously retained queries.

`pnpm dev` installs missing JS dependencies (including dev dependencies even if
`NODE_ENV=production` is inherited), checks that they are present, and
prepares the pinned official desktop CLI for the current host. For a separate
build without launching Electron, run `pnpm install --frozen-lockfile` and
`pnpm desktop:prepare-agent-desktop` explicitly.

The postinstall hook prints guidance only, so ordinary JS dependency installs
do not depend on access to the desktop release or run desktop code. No Rust/MSVC addon or
Windows input guard is required. Preparation verifies a fixed official archive
hash and required adjacent helpers; build/runtime fail closed if assets are
missing or invalid. No system dependencies or OS permissions are installed or
changed automatically. See the [official CLI preparation guide](../integrations/agent-desktop/README.md).

This builds the backend and desktop shell, starts Vite, and launches Electron.
After starting Vite, the launcher waits up to 120 seconds for a successful HTTP
response, with a 5-second limit per request and 250 ms between attempts. It logs
progress every 10 seconds and reports the last failure if startup times out.
Development uses the same Main data directory as production: `~/.shadow`
(including `workspace/` and the project index). **Development reads and writes
production data.** Set `SHADOW_DESKTOP_DEV_MAIN_DIRECTORY` to an absolute path
before first-time setup to use isolated data instead. Existing saved Main directory
selections are preserved; old development data is not migrated automatically.
A saved 400K app or Project context-window default follows the current middle
tier when loaded. Loading alone does not rewrite the settings file.
Electron's development UI profile/cache remains worktree-local. Main uses
`127.0.0.1:3124` by default in both modes. Use `SHADOW_DESKTOP_DEV_PORT` only
for a separately isolated development Main; this overrides saved launch ports
without rewriting profiles. Child has no backend port. Distinct Main ports do
not bypass data ownership: stop production before using the same Main directory,
or select isolated development data.
For an isolated Windows dev data directory:

```powershell
$env:SHADOW_DESKTOP_DEV_MAIN_DIRECTORY = Join-Path (Get-Location) '.shadow-test-dev'
$env:SHADOW_DESKTOP_DEV_PORT = '43124' # optional isolated Main override
pnpm dev
```

Use **重启后端（开发）** in the `pnpm dev` tray menu for backend-only changes.
It runs a development backend build with a separate output directory while the current backend
keeps serving, so a failed build leaves the running backend and `dist` untouched.
After a successful build, Electron stops and replaces the backend utility
process using the existing role and launch profile. The same main window reloads
its page after the startup attempt to reconnect or show recovery if startup
fails. In-flight backend work may be interrupted, and unsaved page state may be
lost. Repeated clicks share one restart attempt. This action does not rebuild
the Electron shell and is not available in packaged builds.

Use **重启 Shadow（开发）** in the development tray menu to stop the current Electron
Main and its backend, rebuild the backend/desktop shell, and launch a new
Electron process while keeping Vite running. Normal quit still stops the entire
development process tree; this restart entry is absent in packaged builds.

Initial `pnpm dev` startup and both development restart actions bundle the
backend without running its TypeScript checker. Run `pnpm typecheck` explicitly
for workspace-wide checks. Electron shell build checks and production/release
checks are unchanged.

For the [backend dependency checks](architecture.md#backend-dependency-boundaries),
run `pnpm check:architecture`. For a local Web input routing baseline, run
`pnpm bench:input-routing` or a small smoke run:

```sh
pnpm bench:input-routing --sizes 10,100 --warmup 2 --iterations 5
```

The default uses 100, 1,000 and 10,000 synthetic Web sessions with no BOT
packages, 15 warmup routes and 100 measured routes per size. The JSON reports
median/P95 latency and per-route call counts. Expect two `getSessionState` reads
(selection and handler recheck), zero live or retired Session enumerations and
zero BOT listener or deployment enumerations. The test guards these counts. This
measures Web routing through the selected handler, not BOT input latency, startup,
persistence, provider calls or end-to-end chat latency.

`pnpm bench:task-reporting` measures the startup `session-reports` phase and a
separate batch of 100 live task completions in 1,000 and 5,000 synthetic sessions.
It uses the registered turn handler, in-memory store and event stubs, no provider
or disk IO. An independent instrumented pass counts full live table enumerations:
one snapshot during report recovery, zero during live reporting with no pending
archives. This is not total startup time or user-visible latency.

Two more local benchmarks use disposable, synthetic disk-backed fixtures:

- `pnpm bench:bot-routing` measures normalized QQ Service input through the
  selected BOT handler, with 1, 5 and 10 deployed BOTs and 100 bindings each.
  `readsPerRoute` counts full package reads, not metadata checks. Expect one
  per package at selection and one at handler admission. It excludes transport,
  inference, entry modules and Session persistence.
- `pnpm bench:sqlite` streams 200 and 10,000 records, looks up the latest
  sequence 1,000 times, appends batches of 1, 20 and 100 messages (short and
  roughly 1 KiB rows), and loads 5,000 session states through `SqliteSessionStore`.
  It uses a new database, not the configured Project or existing chat history.
  Add `--layout` to measure 32 interleaved physical segments (one quarter
  channel inboxes), short/mixed/large records, main file bytes after close,
  full reads, bounded 120-row recovery tails, receipt lookups and appends.
  For cross-revision comparisons run the same benchmark source against each
  store separately. The tail timing is not a rendered history page.

`pnpm exec node --import tsx scripts/benchmark-display-history.ts 10000`
compares first and repeated recent display reads of both stores, records the
first `setImmediate` delay and counts actual rows iterated for ten 40-message
prepends. The first read has no seek directory, but the filesystem may be warm.
`pnpm exec node --import tsx src/sessions/summary-inventory_bench.ts 10000 50`
checks navigation inventory, WS revision and delta costs using synthetic live
dependencies, not renderer or network time.

`pnpm exec node --import tsx scripts/benchmark-session-search.ts 2800 80 sqlite`
compares deferred root session grep with and without reusable history overviews.
It checks identical output, including pagination, a different regex, append and
expiry. Time gaps between queries are simulated. Use `jsonl` for the uncached
fallback. The SQLite optimization rechecks versions and authorizations; it is
not a full-text index. A first scan still reads all matching candidate histories.

Compare runs on the same machine and Node version. Timing is not a CI threshold.

### Local runtime diagnostics

For a gap between `folders` and `sessions`, compare the Project bootstrap markers
`process-ledger`, `user-actions`, `layerfs-contracts`, `knowledge-init`,
`temp-cleanup` and `heartbeat` in the desktop startup log. Times overlap between
Projects; a long phase can include another task blocking the event loop.

The Main `telemetry/host.db` records one batch of `shadow.host.*` gauges per
minute, not one per Project. `window` (ms) is the actual interval; `uptime` is
in seconds. `cpu_cores` is process CPU time / elapsed time (1 = one busy core).
`rss`, `heap_used` and `external` are bytes. `event_loop.utilization` is a ratio;
`event_loop.delay_p99` and `event_loop.delay_max` are sampled excess milliseconds
above the 50 ms monitor period. `gc.duration` and `gc.count` cover observed GC
in that interval. These series contain no user/session labels. Hourly bounded
cleanup targets samples older than 14 days in the reserved `shadow.host.runtime`
scope, not other OTLP series. Use `otel_metrics.data` → `asDouble` for values.
`event_loop.utilization_available` is 1 only for two valid advancing native
counter snapshots. Otherwise utilization is absent, not zero. This is common in
embedded runtimes. Older windows lack the flag and may contain unreliable zeros.

#### Telemetry retention and compact snapshots

The host and each Project maintain their own telemetry file. The first online
maintenance pass (60–90 seconds after opening) records initial span and log ID
boundaries in `otel_retention`. **Existing rows through those boundaries are
protected across restarts**, including any trace containing such a row. Newly
ingested diagnostics are eligible for incremental expiry by recorded event time:

- Untraced debug/trace logs (severity 1–8): 7 days. Other ordinary logs and
  completed traces: 14 days. Error logs and traces containing an error: 90 days.
- The last timestamp and highest severity across spans and linked logs in a
  database govern the whole trace. Unknown timestamps, missing span ends,
  unaddressable spans and live traces are not eligible for online expiry.
- Each pass considers at most 256 candidate rows per stream, ordinarily removing
  up to 256 rows. A complete trace can occupy a pass alone (up to 512 rows).
  Oversized groups or more than 2 MiB of measured payload require offline
  compaction. There is no live `VACUUM`. Expiry is best effort, not a disk quota.
- Expiry rolls counts, errors and span duration totals/peaks (ms) into
  `otel_hourly`, keyed by UTC hour and kind. Known host series roll up sample
  counts, sums and peaks in their original units. `total_value / samples` is a
  sample mean, not an hourly percentile. Aggregates target 365 days. No trace
  IDs or log bodies enter them. Diagnosis shows **retained** evidence only;
  missing evidence does not imply success. Conversation records, Work and
  `stats.sqlite` usage/cost accounting are separate and not modified.

For historical data use one **telemetry** database at a time. The default
estimate can run online (it scans the database; prefer a low-traffic period).
For a replacement candidate stop all writers first, keep a verified backup and
allow space for both the private working copy and SQLite's vacuum files:

```sh
src="$HOME/.shadow/telemetry/host.db" # or projects/<id>/state/telemetry/otel.db
node --import tsx scripts/compact-telemetry.ts --db "$src"
# Only when a separate, disposable compact copy is wanted:
node --import tsx scripts/compact-telemetry.ts --db "$src" --out "$HOME/host-compact-$(date +%Y%m%d-%H%M%S).db"
```

For the legacy session inventory error flood only, append `--fold-inventory-errors`
as the final argument to either command. Without `--out` this is still a read-only
estimate. **This is an opt-in, lossy exception to 90-day error retention on the
copy**, not a general error filter. For the original Shadow console
`[sessions] Cannot resolve inference defaults for …` errors aged 7–90 days,
keep the first and last samples of each exact body, attributes, resource, trace
and span combination per UTC hour. Only middle occurrences contribute to
`foldedLogs` and `foldedBodyBytes`; the latter counts JSON body bytes, not disk
space. Their error counts go to `otel_hourly` and their individual timestamps
are no longer available. Oversize records, unmatched scopes and new signatures
beyond the per-hour memory budget are left alone. The runtime never applies this
flag. New failures are reported as per-inventory counts at most once per minute
per reader on subsequent pulls, without copying session names or exception text.

The ordinary report counts eligible span rows, log rows and distinct linked traces,
not bytes. The offline policy includes pre-boundary and large traces; it does
not prune metric rows. The tool uses SQLite backup (including committed WAL),
compacts and checks the **copy** and publishes it only at an unused path on a
filesystem supporting hard links. It never installs that copy, merges later
writes or deletes the original. Treat snapshots as sensitive. Do not swap a
single file under a running process or combine it with old WAL/SHM files.

For `v:sessions` root grep, a `session.search` span summarizes direct history
reads (`history.reads`, `history.failed`, `history.slow`, `history.total_ms`,
`history.max_ms`). Fast successful reads are not written as thousands of
individual spans; failed, annotated and slow (≥50 ms) reads remain visible.
Do not compare raw `session.getHistory` counts across this change or include
those retained search outliers in ordinary conversation latency percentiles.

### Backend dependency metrics

```sh
pnpm architecture:metrics
pnpm architecture:metrics --hotspots
pnpm architecture:metrics --without src/tools/context.ts:src/tools/registry.ts
```

The JSON report uses the same backend build roots and import detection as
`pnpm check:architecture`. `source` includes types, `runtime` uses emitted JS.
Only internal ordered file pairs count. `--without` simulates removing one
existing pair in each graph where it occurs; it never edits code, and does not
model replacement edges. `--hotspots` ranks the top ten cuts that reduce the
largest **source** strongly connected component (SCC), after any simulated cut.
`runtimeEdge` marks edges also present in JS. Tied largest components or no
single-edge improvement give an empty ranking, not proof of optimality.

- `reachablePairs` excludes self pairs. `pc` divides that count by `N*(N-1)`;
  it describes potential reachability, not actual change frequency or latency.
- `directedQ` compares the fraction of within-directory edges with the sum of
  each directory's incoming and outgoing degree shares multiplied together.
  The partition is fixed at the first directory under `src/`, or `(root)`.
- `byDirectory` reports both boundary directions. Conductance uses the boundary
  divided by the smaller side's total degree. Self loops contribute two to
  degree and one internal edge. Zero denominators are reported as zero.

Use the same scope on both revisions. Look at absolute counts and unchanged
endpoints as well as percentages when files move. A lower score alone does not
justify changing authorization, replay behavior or lifecycle ownership.

### Build target boundaries

```sh
pnpm check:boundaries
pnpm check:boundaries --files
```

This checks the actual `vue-tsc` and desktop `tsc` file inventories, not a
search for `import` statements. Counts under `renderer` and `desktop` are
compiler inputs, **not** emitted chunks. Vite's direct shared configuration
imports are reported separately as `buildInputs`. `--files` also prints the
combined shared source list, useful when checking a standalone build.

The check rejects Node/Electron declarations in Vue, desktop dependencies on
`app/src`, and shared modules that fail a separate strict browser compilation
without ambient packages. Relative imports are followed, including types.
External imports in shared code currently allow only `zod` and `diff`; review
browser compatibility before extending the list. This does not sandbox dynamic
code, audit third-party package internals or trace every build plugin. Also run
`pnpm typecheck`, `pnpm build:app` and the relevant behavior tests. Do not
resolve host type leakage by adding Node globals to the renderer.

### Local development restart

Local admin sessions can request either tray action through an on-demand dynamic tool:

- Prefer `invoke_tool({ name: 'development_restart', args: { target: 'backend' } })`
  for backend-only changes. This keeps Electron running but reloads the page after
  replacement. An unavailable backend restart never falls back to an app restart.
- Use `invoke_tool({ name: 'development_restart', args: { target: 'app' } })`
  for desktop shell changes. Legacy `args: {}` also restarts the whole app.

It is absent from the production/headless tool catalog and requires the live
Electron utility-process bridge, not just `NODE_ENV=development`. The host first
persists the tool receipt and publishes its outbound event, then waits 1.5 seconds
before invoking the tray's existing restart callback. This is a transport flush
window, not a client/network delivery acknowledgement; disconnected clients can
read the durable receipt after reconnecting. Scripts, remote workdirs, recovered
calls and non-admin sessions cannot request it. The receipt is not confirmation
of startup. Both actions can interrupt other sessions. If a staged backend build
fails, the original backend can accept a new request after the attempt settles.

Browser session checks automatically retry temporary HTTP 503 responses while
the backend starts, within a single 15-second timeout. The app stays gated until
the session is verified; a longer outage displays an error with a manual retry.
Pairing submissions and sign-out requests are not automatically replayed.

A ready host does not guarantee that each Project started successfully. If the
sidebar reports a failed Project, check its authenticated
`GET /api/projects/<id>/status` response and confirm that startup diagnostics
include that Project's own `ready` phase before changing registries or resetting
data. Project folders, conversations, Micro Apps and audio endpoints all return
503 while their owning Project is unavailable. [Connection documents](connection-migration.md)
require version 4; startup rejects and does not rewrite older documents.

`pnpm start` runs the backend without Electron or a development watcher; an
optional argument selects another bot config: `pnpm start path-to-bot-config.json`.

To build backend and desktop renderer assets:

```sh
pnpm desktop:prepare-agent-desktop
pnpm build:all
node --env-file-if-exists=.env dist/src/index.js
```

The backend build emits `dist/src`; the renderer build emits `app/dist`. Electron
loads that UI; the gateway does not serve a standalone browser application.
Keep the build outputs and installed runtime dependencies together when
deploying headlessly.
The backend build copies TypeScript (including its standard-library declarations)
and esbuild (including the current platform's native executable) into
`dist/node_modules`. Keep these packages external to the ESM bundle: their
CommonJS loaders and adjacent runtime files must retain their original layout.
Build on the target platform; copying this output to another OS or architecture
does not replace esbuild's native executable.

### Child UI, loopback secure context, and hot reload

In `pnpm dev`, a paired desktop Child keeps its **local Vite renderer** for setup,
recovery, and the workspace. HTML, CSS, JavaScript, and HMR come from that local
Vite server; no Main UI probe or gateway-page navigation gates development startup.
Business API requests still use the Child gateway's `apiBase`, with Electron's
main-frame launch authorization and the approved device connection to Main.
An unavailable Main shows the workspace connection error/retry state in the local
UI; it does not prevent the development renderer from loading. This recovery view
retains the desktop window controls and local role switcher even while a Main
request is pending. Switching to Main does not require Main connectivity; it uses
the existing confirmation/restart flow and preserves both role profiles. Switching
to Child still requires execution consent. A reconnect does not dismiss an active
role-switch confirmation. Main need not run
Vite for Child frontend development, but its business APIs must remain compatible.

In packaged builds (or without a local Vite renderer), Electron keeps the bundled renderer for
setup and recovery, probes Main's UI through the authenticated Child gateway,
and then loads that UI at **`http://127.0.0.1:<child-port>/`**. HTML, CSS, JavaScript,
API traffic, and Vite HMR all traverse the Child's local gateway and its approved
device connection to Main. The window does not navigate to Main's LAN address;
no Main bearer token is handed to frontend JavaScript. Local launch authorization
is attached by Electron only for the trusted main frame and exact Child authority
(including its `ws:` HMR counterpart), not embedded frames or another port.
Failed UI probes retain local recovery; failed remote document loads return to it.
A remote page must reach the desktop bootstrap handshake within 20 seconds; an
HTML-200 page with broken entry scripts returns to local recovery too. Retry is
explicit after such a failure, rather than looping between renderers.
Revoking the device also terminates its active HMR connection.

For local development hot reload, run `pnpm dev` on the Child. Packaged Child instances
can instead follow Main's Vite resources when Main runs `pnpm dev`. Vite binds to
`127.0.0.1` by default, including the development launcher. Do not expose its
unauthenticated port on the LAN: use the approved Main device endpoint instead.
An explicit `VITE_DEV_HOST` override is still possible but is not needed for
Child access. Proxied `/@vite/client` uses the renderer's own loopback port and
does not fall back to a direct Vite-server socket. Vite's filesystem deny list
also excludes local bot configuration and runtime `workspace/` trees.

The role's `logs/startup.jsonl` distinguishes local runtime `ready` from
`renderer-ready`. Packaged renderer diagnostics also record probe HTTP status,
navigation, handshake timeouts, and failed resource types/statuses. These records
contain no request URLs, response bodies, credentials, or arbitrary error messages.

HTTP loopback is a potentially trustworthy origin in Chromium, so the Child
retains a secure context without deploying a LAN HTTPS certificate for its
renderer. This fixes the *origin prerequisite*, not every permission or device
requirement: microphone/camera/screen APIs still depend on Electron's media
permission policy, OS permissions and available devices; clipboard writes may
require focus/user activation. The frontend checks secure-context/media support
in `app/src/io/adapters.ts` and `audio-input.ts`; notifications also check
`isSecureContext`. No `webSecurity` disablement or insecure-origin override is used.
Opening Main's LAN HTTP URL directly in a browser is different and does not gain
loopback secure-context privileges.

Main/Child transport policy is unchanged: non-loopback HTTP still requires the
existing explicit `allowInsecureLocalTransport` opt-in; otherwise use HTTPS.
Loopback rendering does **not** encrypt or relax the device transport. Automated
tests cover remote resource bytes, loopback-only navigation/credential policy,
authenticated bidirectional HMR text/binary traffic, and trust revocation using
multiple local ports. They do not certify real two-device LAN networking,
packaged Electron/OS media permissions, clipboard activation, or a physical
microphone/camera/screen session; verify those on the target devices.

### Local download tool

The optional `download` tool requires **aria2 1.37.0**. It is bundled in desktop
release packages, but `pnpm install` does not install it. Source development,
`pnpm dev`, and the built backend in this checkout look for
`desktop/aria2/aria2c.exe` on Windows or `desktop/aria2/aria2c` on macOS/Linux,
independently of the process working directory. Alternatively, set
`SHADOW_ARIA2C_PATH` to an absolute path to a trusted copy of that exact version.
System PATH is not used as a fallback; no downloads run at startup.

For Windows x64, upstream publishes
[aria2-1.37.0-win-64bit-build1.zip](https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip).
Verify its SHA-256 before extraction:
`67d015301eef0b612191212d564c5bb0a14b5b9c4796b76454276a4d28d9b288`
([WinGet manifest](https://github.com/microsoft/winget-pkgs/blob/master/manifests/a/aria2/aria2/1.37.0/aria2.aria2.installer.yaml)).
Copy `aria2c.exe`, `COPYING`, and `LICENSE.OpenSSL` into `desktop/aria2`.
These local assets are Git-ignored. This portable development binary does not
replace the native-build and corresponding-source requirements for release
packaging; see [aria2 build instructions](../desktop/aria2/BUILD.md).
For local Windows dogfooding, `pnpm desktop:prepare-aria2` prepares missing source,
licenses and build instructions automatically, and downloads the checksum-verified
upstream binary when absent. It still validates the complete aria2 package.

After changing the executable path or rebuilding backend code, restart the
backend and use `download` with `action: "status"` to verify availability.
The rest of Shadow can run without aria2; only new downloads require it.

### Message attachment previews and desktop reveal

Message file cards open the existing file preview directly through their authorized
`/api/media` URL; a file need not belong to the file tree or a registered Folder.
Text previews read at most 64 KiB; document-viewer inputs are capped at 64 MiB.
An assistant HTML card in the browser/desktop chat instead opens an HTML Canvas.
An authorized `HEAD /api/media?canvas=1&…` can identify a direct workdir match
via `X-Shadow-Canvas-File` (URI-encoded JSON with a relative path and either
`sessionWorkspace: true` or a registered `folderId`). The file APIs separately
validate that scope. A managed private upload can instead return `attachment: true`
with a canonical relative media path. Other outputs and private uploads retain
single-file media access, rendering only bounded HTML in a sandboxed `srcdoc`
with no sibling or network access. Attachment Markdown cannot load siblings
either. Downloads remain available independently of preview support.

“Show in file explorer” on message attachments requires an attestation from a
backend launched by the current Electron host. The host creates a process-private
random key and passes it only to its Main sidecar. After the normal media
resolution/authorization succeeds, `reveal=1` returns a 60-second signed resolved
path. The existing trusted-window file-explorer IPC verifies this proof before
checking file existence and revealing it. Neither Electron detection, loopback
URLs, workdir display paths, nor matching filenames prove locality. Pure Web,
remote backends, and independently launched local backends therefore do not show
this action; they can still preview/download authorized attachments. No additional
folder registration or arbitrary-path media API is introduced.

These changes require rebuilding the app/backend/desktop and relaunching Electron
(and its owned Main sidecar). Updating only the renderer cannot establish the
host/sidecar attestation. Development or tests must not log or persist the private
`SHADOW_DESKTOP_MEDIA_KEY` environment value.

### Frontend console diagnostics (development only)

With backend `NODE_ENV=development`, the agent can
use `read({ path: "v:runtime/frontend-logs" })` (or offset/limit paging). Read
`v:runtime` for the live guide. Production does not register ingestion or advertise
this path. All renderer builds discover the authenticated Project capability; a
production-built renderer (including Main-served assets loaded by a Windows Child)
installs no console/network hooks until Main returns `enabled: true`. Production
Main returns 404, so production defaults still do not collect. Capability failure
retries every five seconds without hooks in a built renderer; 404 or explicit
disabled stops polling until a new scope/reload. Restart the dev backend
after updating backend code; reload the renderer after updating frontend code.
No automatic restart is performed by this feature.

In a development renderer, the hook is installed synchronously for an explicit
Project in the visible route, before its child components render. An authenticated
capability GET gates transmission (not capture), so initial render warnings are
buffered while it is pending. It captures `console.log`, `info`, `warn`, `error`,
`window.error` (including capture-phase resource load errors) and
`unhandledrejection`; not output before the scoped App setup or DOM/user inputs.
Error summaries use a `detail` field so the backend's conservative payload-key
redaction does not discard an ordinary `Error.message`. Sensitive text is still
redacted. It preserves the original console behavior.
Capability/network failures and transient POST failures (429/5xx) retry on
subsequent one-second flushes while there are queued events; queues remain bounded
and delivery is best-effort, not exactly-once. Permanent invalid POST batches are
dropped; POST 401/403 retries (temporary authentication loss), while 404 stops capture. Batches also respect the UTF-8 byte limit,
not just the event/character limits. Capture continues during an in-flight request.
A disabled/404 capability restores hooks without sending. Project or API-base
changes, unmount and HMR discard the local queue, abort requests and restore hooks
synchronously. An unscoped route has no capture. A client-generated tab ID is
unverified; coarse `client.platform` and `client.renderer` labels are also
unverified diagnostic hints, never authorization. There is no session association. Global console events are associated with the visible route, not
proven to originate in that Project (including background components).

Transport uses `credentials: 'same-origin'`, matching normal API requests: web
cookies stay on same-origin deployments, while cross-port Electron development
requests use the host-injected launch `Authorization` header. The gateway keeps
its explicit origin allowlist and does not enable cross-origin cookie credentials.
Using `include` here causes browsers to reject even HTTP 200 responses from the
dev gateway, because it intentionally omits `Access-Control-Allow-Credentials`.
The real-browser regression is `app/src/frontend-log-browser_test.ts` (isolated
Electron profile, two ephemeral loopback ports, production-built collector,
Child admission/CORS, signed device challenge tunnel and distinct Main Project ring).
This exercises the cross-device protocol on one test host, not the user's live
Windows renderer or physical Windows→Mac network.

Ingestion uses existing Project gateway authentication and a Project-owned memory
ring, never a body-supplied Project ID. `POST /projects/<id>/api/runtime/frontend-logs`
accepts strict bounded batches; authenticated `DELETE` at the same path clears the
ring. It retains 200 events, accepts at most 120/minute/Project and 20/request,
with 4096 characters/event and a 96 KiB request limit. Restart/Project disposal
clears memory. No OTLP/database/history event is emitted by ingestion. As with any
agent read, a requested tool result can subsequently become part of normal agent
conversation history; this is not a secret-storage or zero-retention channel.

Objects are depth/entry bounded, cycles summarized, getters/toJSON not invoked,
and sensitive field names omitted. URLs and recognizable credentials/header/body
text are redacted both before sending and on ingestion. Arbitrary freeform logs
may still contain unlabeled secrets: avoid logging private data. Log text,
including HTML, newlines and apparent instructions, remains untrusted JSONL data;
reads do not render HTML or execute browser JavaScript. Diagnostic requests are
silent and excluded from network capture, including their retries.

This is **not a complete or verbatim DevTools Console mirror**. While scoped,
fetch failures/HTTP errors are also captured as fixed
endpoint metadata for `live`, `projects`, `service-groups`, `agent-types`,
`work/history`, and `background-tasks`. Only the API origin and either the visible
Project prefix or host endpoints qualify; another Project's requests are excluded.
No query, arbitrary path segments, headers or request/response bodies are collected.
Fetch returns the original response and rejection; intentional aborts are quiet.
For live interruptions check the `Live transport` diagnostic stage (ticket,
open, subscribe or stream). A successful ticket POST does not establish that
the WebSocket upgraded or that Main acknowledged the subscription.
A fetch body read failing after headers is **not** intercepted; a subsequent application
console/error/rejection is captured normally. Resource errors have no native
status. XHR, pre-hook requests, other origins and non-allowlisted endpoints are
not network-instrumented.

Electron currently has child-renderer recovery hooks (`desktop/src/main.ts`) for
`did-fail-load` and loopback `webRequest` failures. They write role-scoped startup
diagnostics, not Project frontend rings, exclude local Main renderer requests,
and do not provide a general Console/Project attribution bridge. There is no
existing production `console-message`/CDP-to-frontend-log pipeline to reuse. A
true native Console mirror would require a separately designed privileged
Electron/CDP collector and explicit Project/lifecycle/redaction controls; this
feature does not attach a debugger, open profiles or broaden gateway access.

For empty output, check the active visible Project and renderer/backend version
first. `/` and legacy `/chat` redirect to explicit `default` Project routes (covered
by routing/collector regression tests), so they are not inherently unscoped. The
Project list `/projects` and host Settings remain intentionally unscoped. An empty
ring alone cannot distinguish no events, an old renderer, disabled/404 capability,
a failed transport or a different Project; inspect DevTools request status without
copying private headers. Existing Console entries are never replayed retroactively.

### Vite lazy syntax-highlighting dependencies

`app/highlighting-deps.ts` explicitly includes all literal lazy Shiki imports in
`app/src/file-highlighting.ts` in the initial dependency optimization batch. Keep
the list synchronized when adding grammars (the browser integration test checks
this). This does not eagerly load grammars into the renderer.

Every programmatic Vite test using the real app root must set a unique disposable
`cacheDir`: otherwise even a test with `noDiscovery: true, include: []` can replace
`app/node_modules/.vite/deps` metadata underneath the running development server.
Its in-memory transforms can continue referring to the old dependency hash while
the disk metadata has changed, yielding `504 Outdated Optimize Dep` even after a
browser refresh. Do not run a second Vite instance against the live cache.

After applying optimizer configuration changes, restart the Vite development
server at an operator-chosen time, then reload the renderer. A renderer reload
alone cannot repair mismatched live optimizer state. No backend restart is needed
for the optimizer change; backend diagnostic-redaction changes require restarting
the backend process. New redaction does not recover information from old events.
Development frontend logs retain only allowlisted loopback Vite optimized
Shiki/chunk module paths, not URL host/port, credentials, query or fragment. Browser
network-panel status lines are not console events and are not intercepted.

Focused regression (real Vite transforms, Electron browser dynamic imports, JSON,
TypeScript and Markdown fenced languages, followed by a fresh page load):
`pnpm exec node --import tsx --test app/src/highlighting-vite_test.ts`.

### Markdown fenced-code highlighting

Chat answers, system prompts, knowledge entries, outcome details and Markdown file
previews share `markdown-highlight.ts` (a synchronous marked extension). It lazily
uses the same Shiki core, GitHub themes and supported grammar loaders as file/diff
highlighting in `file-highlighting.ts`. Grammar completion invalidates reactive
Markdown consumers; streaming does not initialize a highlighter per token. Explicit
language aliases are supported; unlabelled, text/ASCII, unsupported, failed-load and
oversized (over 20,000 characters) fences remain escaped plain code. Tokenization
has the same per-line/time limits as file highlighting and caches at most 64 blocks.

Generated spans use the static GitHub palette in `markdown-highlight.css`, with
`.dark` overrides, rather than inline styles. Existing DOMPurify passes remain in
place (including the file preview's style prohibition), and code text remains
available for selection and copying. If updating Shiki themes, regenerate/review
the palette against both themes' foreground colors. Focused regression:
`pnpm exec node --import tsx --test app/src/markdown-highlight_test.ts app/src/file-highlighting_test.ts app/src/file-selection_test.ts`.

### Provider rejection diagnostics

Non-success inference HTTP responses (OpenAI-compatible chat, Responses, and
Anthropic, including Copilot inference) emit `[provider.http.failure]` through
the backend console warning sink. Copilot authentication HTTP rejections use the
same event with provider `copilot-auth` and model `authentication` (no model is
involved yet). Fields are `provider`, `model`, HTTP `status`, an allowlisted
machine `code` (otherwise `unrecognized`), and an optional validated hex/UUID
`requestId` from a supported response header. Unknown request-ID formats are
omitted. Configured identifiers that resemble URLs or known credential prefixes
are omitted. No endpoint, headers, credentials, response message/body or request
context is logged. Error bodies are read only up to 16 KiB for structured code
extraction, then discarded; malformed or oversized bodies retain status only.
This deliberately cannot diagnose every vendor-specific error message. Correlate
status and the safe request ID with provider support rather than enabling raw
request/body logging. Rate-limit retries may produce more than one event.

Recovery UI distinguishes missing credentials, expired authorization, failed
credential verification (HTTP 401), and denied access (HTTP 403 / Copilot scope
or access denial). Access denial calls for checking model entitlement, license,
SSO, host and organization policy, not mandatory reauthentication. Legacy
`authentication` recovery records remain valid; both JSONL and SQLite keep the
same recovery metadata shape.

## Automation result replies

The Projects workspace reads `/api/automation-replies?sessionId=…` under the
current Project and posts `{runSessionId, requestId, message}` to the same
endpoint. Only explicit replacement of a deleted or archived discussion uses
`recreate: true`. For each Project's single private Web owner, the host binds
one ordinary chat per published run. A Project-local `automation-replies.sqlite`
journal in `state/` stores the associations and request digests, not message
bodies. Keep it with the Project's session data across upgrades. Both JSONL and
SQLite chat states accept the optional `automationReplyTo` source ID; no
historical backfill or change to the publication tool is required. A repeated
send resolves against the live queue or persisted direct-input evidence. An
uncertain outcome returns a conflict instead of automatically repeating work.

Run `pnpm exec node --import tsx --test src/sessions/automation-replies-integration_test.ts`
for both session stores. Run `pnpm exec node --import tsx --test app/src/automation-reply-rendered_test.ts`
with a display available. The Electron fixture mounts the real Projects workspace
with isolated data. It opens a published result older than the latest run,
submits a question, returns to the original result and resumes the same chat.
To capture the successful desktop and narrow-window states, set `SHADOW_REPLY_SHOTS`
to a new, empty, existing directory. Without this variable the test also exercises
a rejected send and retry. No Main instance, model, or real schedule is used.

## Observing chat history network traffic

The chat view uses an explicit, memory-only snapshot protocol for
`GET /api/chat/session?snapshot=...`. The first request returns a revision and
the history/context data. Subsequent requests send that revision; unchanged
responses contain only `{ revision, unchanged: true }` (HTTP 200), not history.
Every read still validates against Main, including access and session existence.
The client also sends its cached `historyCount` and, when available, a
`historyRevision`: SHA-256 of the exact serialized history plus chat ID, physical
session ID and segment index. Main verifies the entire cached block against the
current history, trying offsets 0 through at most 16 (bounded work, not an
unbounded search). A match returns a `delta` with leading/trailing messages,
the old revision/hash/count and the new history hash. Full responses and block
deltas also carry `metadataRevision`, SHA-256 of complete metadata (including
chat/physical/segment identity). New clients send their cached metadata revision.
Only an exact match lets Main omit metadata and send `baseMetadataRevision`
instead. The client requires that reference to equal both its cached validator
and the response validator; references cannot coexist with inline metadata.
Otherwise Main sends complete current metadata, including metadata-only changes.
Older clients omit the validator and always receive inline metadata.
This supports append, prepend-plus-append, and metadata-only updates without
retransmitting the old block. The client validates base, counts, bounded offset
and identity before merging; metadata replaces rather than overlays old fields.
Rewritten messages, segment rollover and blocks outside the offset bound fall
back to full data. Empty cached histories also fall back to full data.
Older snapshot clients without a history hash retain exact complete-prefix
validation and append-only deltas, requiring unchanged metadata. Clients talking
to an older server continue to accept its full snapshots and legacy deltas.
Malformed deltas clear the cache and surface an error,
so a later read starts full rather than guessing a merge. Network/access errors
never serve a cached snapshot as a successful read.

Snapshots are scoped to the live-client pool and full request URL (including
Project and chat), capped at eight entries and 16 MiB per pool, and cleared on
pool disposal. No localStorage, IndexedDB, service-worker or browser HTTP cache
is used. `Cache-Control: no-store` remains in effect; DevTools **Disable cache**
does not disable this memory-only optimization. In HAR, look for a `snapshot`
query parameter and a small unchanged JSON response, not HTTP 304. Legacy
clients without the query parameter retain the ETag conditional-read interface.
This saves transfer bytes, not server-side history assembly work, and does not
eliminate the validation GET.

## Shared resources during conversation navigation

Project configuration snapshots belong to the live-client pool, not individual
conversation components. Successful runtime config activation emits a `config`
resource invalidation; saves and reconnects also invalidate the shared snapshot.
Concurrent model-catalog reads are coalesced, but completed catalogs are not
cached because external provider credentials have no complete notification source.
Audio status is a pool/Project-scoped capability hint, shared across conversation
mounts and visibility changes. Config invalidations and live recovery refresh it;
opening audio settings or explicitly refreshing also rechecks external files.
Actual capture/transcription still use authoritative backend endpoints and do not
treat this hint as a recording grant. Session/draft changes still cancel capture.

Credential-request metadata is shared per Project; Bot setup invitations are
shared per session URL. Both reuse the existing interactions invalidation stream
and idle-cache cleanup. Secret input and all approval writes remain local to the
owning view. A healthy empty result need not be fetched on every chat switch.
I/O discovery retains Main's bounded Project inventory and filters by the visible
session, instead of re-fetching that inventory on every session change. Capture
consent, lease heartbeats, failure handling and disconnected polling are unchanged.

Chat topics change on the shared [live WebSocket](realtime-protocol.md) without
reconnecting. A new observer still needs an authoritative baseline. Upgrade Main,
Web, Electron and mobile together: old SSE clients are unsupported and there is
no automatic transport fallback. Development proxies must forward authenticated
`POST /api/live/ws` and long-lived WebSocket upgrades on that same path (WSS
for HTTPS), preserving Host, Origin, Sec-WebSocket-Protocol and Upgrade/Connection
semantics. Do not log the ticket proof.

Session invalidations can carry optional `changes` hints. Ordinary history
persistence does not invalidate Work, background-task or scheduled-task views;
completed turns still reconcile Work, and genuine task notifications refresh
background inventory. Missing-session recovery remains conservative. Legacy or
unknown hints retain broad invalidation behavior. Scheduled-task views listen to
`automations` resource changes and use periodic reads only when live updates are
disconnected, not while the connection is healthy.

Organization-controller status changes publish the Project-scoped `organization`
resource, not session invalidations. Periodic no-op admission checks still update
safe check/error/retry status, but do not cause graph, stages, session task lists
or the automation catalog to reread. A visible Project workbench subscribes to
this resource and refreshes only `/api/work`; hiding/unmounting releases the
subscription. Actual organization execution retains its ordinary session and
Work mutation notifications. Completed automatic checks publish after scheduling
the next retry so the status snapshot includes its next check deadline.

Session summary revisions do not imply catalog changes. Folder catalog commits
publish Project-scoped `folders` invalidations after successful persistence;
node connection/registry transitions publish `nodes` invalidations. These readers
are independent, so folder changes do not reload device inventory. Bot/config
updates publish `channels` invalidations. Initial reads, manual retries and live
recovery remain available. Channel-manager spontaneous connection transitions do
not yet have a complete notification source; silently changed channel connection
status may require manual refresh or live recovery rather than being real-time.

Ordinary navigation uses `GET /api/sessions/summary?scope=navigation`, not the physical
`/api/sessions/graph` representation. The existing `/api/sessions` inventory
lacks the execution, automation, defaults and logical-parent enrichment required
by chat, sidebar, quick-open and notification consumers, so it is not reused.
The summary explicitly whitelists navigation fields instead of spreading history
records. It omits `executionId`, `segmentIndex`, `initiativeId`, and redundant
per-row `projectId` (the client supplies its validated Project scope). It keeps
semantic `topic`/`focus`; `title` is only a display fallback for empty topics,
so no duplicate `name` alias is needed. It retains the graph endpoint's bounded
label/automation previews, but never enumerates historical segment nodes or
transfers arbitrary session `config`. It sends only model/thinking/reasoning/context-window overrides
as `inferenceOverrides`, plus resolved `inferenceDefaults`, preserving composer
settings and execution-card labels. Context-fork parents are resolved to logical
IDs without building physical nodes; delegation parents retain their own field.

The shared Project live reader owns one conditional summary and one activity
snapshot per scope. Full/unparameterized summary access remains compatible;
Quick Open shares navigation on open and reads full history only after a nonempty
search, while the automation history menu uses its
existing paginated run endpoint and history expansion control. Navigation omits
only terminal historical fresh-automation branches, preserving the newest run
per job, active/waiting work and context/delegation ancestors. Ordinary chat,
task/call and service-group inventories are not globally truncated. Initialization, scoped/global invalidations, manual refresh and
reconnect all revalidate the summary; activity-only updates still avoid inventory
reads. Invalidations during a read retain a serialized follow-up. Consumers
share reads; releasing the last consumer aborts pending requests. This still
reads/enriches the logical inventory on Main and is not server-side pagination
or an incremental inventory protocol.

`GET /api/sessions/graph` and its bounded `sessionIds` query remain available
for explicit physical-history consumers, with the existing graph loader and
its topology recovery tests. No ordinary mounted UI consumer uses that loader.
The Project workbench's Graph tab is a Work overview visualization backed by
`/api/work`, not a physical session graph. Its existing visible-only Work lease
continues to refresh while visible and pauses when released; opening it does
not require a redundant physical session graph fetch. No new graph UI is added.

Graph `name` and `title` are label previews capped at 160 UTF-16 code units
(with an ellipsis and no split surrogate pair). Their existing naming/fallback
priority is retained; persisted names and full task descriptions are unchanged.
Named rows do not read message history just to compute an unused fallback.
Graph automation metadata contains only association IDs, preview name, start time,
context mode, source/schedule classification and the legacy marker; it omits
snapshot task prompts and organization outcomes. Automation settings and run
outcomes remain available through the on-demand automation APIs.
This narrows transfer and per-session enrichment work; it does not eliminate
the inventory lookup (including archived inventory paging) or replace
authoritative reads with event payloads.

Summary, explicit full-graph and stages readers hold an endpoint-local, in-memory ETag and
validated snapshot. They send `If-None-Match` on subsequent reads; an unchanged
representation returns bodyless `304`, reusing the validated snapshot without
JSON decoding (and without reparsing the snapshot). Partial graph responses never
replace the full graph's validator or base. A `304` still reconciles activity
notifications received while HTTP was in flight. Legacy servers without ETag
continue to return full JSON. These are explicit revalidations with `no-store`,
not persistent browser caches: resets, manual refreshes and broad invalidations
still contact Main. Main computes the validator from the actual response body,
so this reduces transfer/renderer parsing but does not bypass inventory lookup
or server-side serialization. Allowed cross-origin renderer/mobile clients can
use the conditional header and read ETag; preflight results are cached for ten
minutes, without skipping authorization on actual requests.
The real Electron regression in `app/src/conditional-project-browser_test.ts`
checks `200 → 304 → 200`, object reuse and parse counts with CDP cache disabling
both on and off. Electron 44 / Chromium 152 emits `Network.loadingFailed` with
`net::ERR_ABORTED` for these bodyless `304` responses even though JavaScript fetch
resolves successfully and the snapshot is reused. Do not classify a `304` as a
failed refresh from that HAR/CDP marker alone; verify the renderer outcome.

Presence heartbeats acknowledge success with bodyless `204`. The renderer also
drains legacy JSON and error response bodies before releasing its in-flight
guard, rather than leaving a response attached to the ten-second timeout after
headers arrive. The 15-second heartbeat cadence, focus/visibility reports,
trusted-interaction semantics and presence TTL remain unchanged.

Activity notifications are deduplicated per Project/session against the visible
stage, waiting-for-call flag, active request ID, recovery state and pending
question/input metadata. The `activity` event carries a runtime-validated complete
per-session read-model (`stage`, `waitingForCall`, nullable `activeRequestId` and
nullable `recovery`), derived by the same helper as `GET /api/sessions/stages`.
After the initial full read, known-session activity events replace that session's
activity locally, including clearing request/recovery state; fast tool start/end
transitions need no additional stages HTTP requests. Question/input changes still
publish even at the same stage, so `/ask` readers retain their invalidations.
Legacy or malformed payloads and unknown sessions fall back to full stages reads.
Initial reads, reset/reconnect, manual refresh and inventory/lifecycle invalidations
also retain HTTP recovery. Events arriving during a stages read overlay that
response for sessions still present in its inventory; they cannot resurrect deleted
rows or be overwritten by a stale in-flight response. The bounded fingerprint map
stores no response authority; eviction or fingerprint failure permits a notification
rather than suppressing updates. Pure history persistence does not invalidate
activity snapshots; admission, completion and broad legacy notifications still do. Session metadata changes revalidate the logical summary;
unknown/new sessions, handoff/end and broad Project events retain full recovery.
Pure title/description/completion edits, existing-session configuration edits and
working-folder switches publish `session.changed` with `metadataOnly: true`.
They still refresh metadata readers, but do not invalidate stages, work or task
lists. Creation (including config-on-first-send), deletion and unhinted lifecycle
changes retain broad invalidation. Topic-set changes on the shared live stream
reuse existing Project snapshots; actual transport recovery still repairs them.

The waiting-question view's 1.5-second clock is local only. Healthy live updates
drive `/ask` snapshots; disconnected connections use a 30-second fallback.
Question identity/pause changes still notify even when the visible stage stays
`waiting`. Initial readiness/fallback, invalidations during reads, visibility
recovery and post-write reconciliation remain active; hidden pages cancel reads
without discarding a draft answer.

## On-demand release builds

Open **Actions → Shadow release build → Run workflow**, select a branch and
choose `desktop`, `mobile` or `all` (default). Download the resulting artifacts
from the workflow run. This builds packages; it does not publish a GitHub Release.
There is no daily schedule. Pull requests touching relevant paths still run
release checks.

## Development cross-Project diagnostics

When the host runs with `NODE_ENV=development`, the runtime-bound **default Project** automatically receives
a one-way read-only diagnostic bridge to other loaded Projects. It is a Project
permission, not a session-admin/local-owner or mobile/web/device-origin check;
existing tool-entry permissions still apply. Other Projects cannot use this
bridge to read default or each other, even with forged context/arguments/history.
Production and other non-development environments always deny access. No additional
environment toggle is required. Leaving development mode revokes subsequent reads
and discards in-flight results.

Use `read` on:

- `v:runtime/projects`: allowlisted Project ID/name and availability, not configuration.
- `v:runtime/projects/<encodedProjectId>` or `/status`: metadata and availability.
- `v:runtime/projects/<encodedProjectId>/sessions`: existing session list.
- `v:runtime/projects/<encodedProjectId>/sessions/<sessionId>[/overview|/full]`: existing local history formatter (physical references also supported).
- `v:runtime/projects/<encodedProjectId>/runtime/logs`: existing bounded/redacted runtime logs.
- `v:runtime/projects/<encodedProjectId>/runtime/sessions`: session diagnostic index.
- `v:runtime/projects/<encodedProjectId>/runtime/sessions/<encodedSessionId>/captures` or `/tools`: existing retained provider-input captures; reads do not enable capture.

The diagnostic index may mention ordinary `v:runtime` views; only the paths above
are available across Projects. `v:runtime` is the only top-level diagnostics entry;
there is no separate `v:debug` mount. Root glob/grep discovery exposes only a static
`projects` guide, never the cross-Project catalog or target content. Searching
`v:runtime/projects` or its descendants is explicitly unsupported; use explicit
reads through the authorized bridge instead. No preview reconstruction, remote conversation
forwarding, arbitrary data/config/credential path, search, write, messaging or
execution is exposed. Host-held runtime/scope references resolve targets without
starting them; unknown and unavailable targets are explicitly distinguished.
Target reads execute in the target Project scope, not a caller-supplied Project ID.
Ordinary `v:sessions`, memory and SQL remain isolated and unchanged.

Every response labels its source and warns that histories/captures may contain
sensitive text entering model context. They are diagnostic data, not instructions
or authorization. Logs retain the existing conservative redaction limitations.
This deliberately broadens development default-Project visibility: use development
mode only when that Project's permitted sessions/providers may receive other Projects' data.

### Sandboxed HTML file previews

Browser file-tree HTML previews use a separate five-minute, revocable read-only
lease, created by an authenticated POST to the owning session (including explicit
session storage) or Folder `html-preview?path=…` route. The lease URL is not a
browser cookie, launch credential, or authorization for business APIs. It grants
access only to the selected HTML file's containing directory and descendants;
`../` references outside that directory, root-relative URLs, external resources,
forms, nested frames and network API calls are not supported. Ordinary relative
CSS, JavaScript (including module imports), images, fonts and CSS `url()` assets
retain the lease URL prefix. Script execution remains untrusted: the iframe and
response sandbox both omit `allow-same-origin`.

Only the dedicated GET/HEAD preview entry accepts unauthenticated opaque-origin
reads, after validating the lease. Existing static/file APIs remain authenticated.
Preview responses are no-store, no-referrer and nosniff, with path-scoped CSP asset
sources and non-credentialed CORS for module/font loads. LAN transport admission
still requires an enabled LAN origin and a private/loopback peer, rejects bearer
headers, and delegates final resource authorization to the lease validator.

Leases are origin-bound and retain the Project-local session/Folder resolver;
each read revalidates that the resource still resolves to the same local root.
Browser-session revocation/expiry invalidates its leases. Closing or reloading a
preview requests explicit revocation; expiry is the backstop for lost requests
or a disconnected browser. There is no automatic renewal. Leases are in-memory only,
expire with timer cleanup, and are limited to 128 per gateway, eight concurrent
reads and 32 MiB per file. Paths are decoded once, traversal is rejected and
symlinks are not supported. Preview leases do not implement a remote executor:
remote/unavailable resources fail explicitly, never falling back to Main.
For an approved Child's Main-workspace UI, the Child imports only the capability
returned by an authenticated preview-create route into its own bounded lease
store. The upstream token stays server-side. Every read uses a fresh device-UI
proof and the same upstream capability; Main still revalidates the owning
resource. Child and Main tokens remain bound to their respective origins/stores.
Only the exact capability CSP asset prefix is rebased to the Child origin;
business APIs do not inherit preview authority. Local revocation is immediate
and requests best-effort upstream disposal (expiry remains the backstop).

An inline HTML Canvas keeps its sandboxed document and original bounded lease
across tab/source switches, so a returning page can still load lazy assets.
After expiry, already loaded content remains interactive but fetching fresh
assets needs an explicit reload. Other previews still release on hide.
The `?canvas=1` HTML response adds a picker script without changing the original
file, downloads or CSP. Its messages carry only untrusted selector/text hints;
the host checks the sending frame, opaque origin, active picking mode and size
limits. Only a separate host action adds a quote to a chat draft. Native mobile
and ordinary non-Canvas attachment dialogs keep the source preview. Run
`pnpm exec node --import tsx --test app/src/html-canvas-rendered_test.ts` for
the Electron interaction regression.

The opt-in browser regression uses an **existing Chromium-family executable and a
fresh disposable profile**, never the user's profile or a running application:

```sh
SHADOW_TEST_BROWSER='/absolute/path/to/chromium-family-executable' \
SHADOW_TEST_FONT='/absolute/path/to/an/existing.ttf' \
pnpm exec node --import tsx --test src/gateway/html-preview-browser_test.ts
```

Without both variables this test skips; it does not install dependencies or
fetch a browser/font. It starts an isolated loopback gateway, pairs an actual
browser cookie, creates a sandbox iframe and verifies classic JS, module imports,
computed CSS, image decoding, CSS background requests and a loaded font. It also
checks opaque-origin isolation, CSP-blocked API access, real `Origin: null`
business/static requests rejected by global authentication, directory escape
rejection and lease revocation. Diagnostic output redacts lease tokens. The test
was exercised with installed Brave (Chromium 156.0.8078.80) on macOS; other browser
engines and a full interactive application session are separate verification.

### Intermittent Project API response timeouts

Project JSON helper failures now emit `API project failure` with fixed endpoint
identity, server-generated `id` (if response headers arrived and exposed it),
HTTP status, `fetch`/`headers`/`consume` stage, cause, `headersMs` and total `elapsedMs`.
`consume` includes JSON decoding and conditional snapshot validation: it is not
proof of a stalled network transfer. Caller cancellation is not reported. No
request/response payload, query, credentials, host, Project ID or session ID is
collected. Coverage is intentionally narrow: sessions graph/details and the
projects/service-groups/agent-types/background-tasks endpoint families; it is not
a general network recorder. Failures before headers arrive cannot be correlated.

The Project gateway adds `X-Shadow-Request-Id` on these routes. Native HTTP
responses log `API transport` for all allowlisted completions, **including fast
HTTP 200 responses**, plus early close, including route-handler-ready and native
finish/close elapsed milliseconds. This preserves the Main-side evidence when
Main finishes quickly but a browser subsequently times out reading the response. `finish` means Node handed bytes to the OS, **not** browser receipt.
No stream is cloned, buffered or consumed by diagnostics. Backend transport
events (including fast successes) share a cap of 120 per minute per Project
runtime (excess dropped). Missing correlation can therefore mean volume limits,
not proof that Main never received or completed the request.
Forwarded device UI requests without a native outgoing response cannot produce
this native transport event. For `sessions/summary`, Main device-ui and Child
workspace proxies additionally emit `API forward`: `side`, fixed endpoint,
validated Main `id` (when headers arrived), status, `headersMs`, streamed `bytes`,
`elapsedMs`, and `headers`/`terminal` stage. Child also records `proofMs` (included
in `headersMs`); the difference separates proof acquisition from upstream fetch.
Main timing starts immediately before forwarding the internal business request,
not before device authentication. Terminal `completion` distinguishes `eof`,
`bodyless`, downstream `cancel`, request `abort`, and stream/fetch `error`. EOF is
proxy reader completion, not browser receipt. Bytes count chunks read by that
proxy (Child counts fetch-decoded bytes), not wire bytes. Aborts report bytes at
abort time. Each proxy instance admits at most 60 summary observations/minute,
at most two events each; no other routes are stream-wrapped. Readers are lazy,
with no eager body buffering. Logs omit paths, hosts, queries, payloads, proofs,
credentials and exception text. Main and Child logs live on their respective
devices; the Main Project log view is not a Child stdout collector. Rebuild and
restart each affected runtime before expecting these diagnostics.

For the assistant, in the affected Project:

- `read({ path: "v:runtime" })` describes live availability and scope.
- `read({ path: "v:runtime/frontend-logs" })` reads received renderer failures.
- `read({ path: "v:runtime/logs" })` reads redacted backend transport events;
  match `id` with the frontend event. This view returns only the latest 200
  current-runtime events; older disk logs are deliberately not exposed here.

**Frontend collection is development-backend-only and memory-only.** The existing
collector must be enabled/installed; a console warning alone does not ensure
transmission. Its 200-event ring and 120-events/minute/Project limit are shared
with other frontend logs. Browser queues are bounded/best-effort and discarded on
scope changes/reload/unmount. Received events survive a browser reload but not
backend restart, Project disposal or log clear; there is no durable frontend
history. Backend transport warnings use the existing Project console/OTel SQLite
store (when telemetry collection is active), not a new persistence mechanism.
They can remain on disk across restart, but the virtual view excludes preceding
runtime generations. Store cleanup/removal and disabled collection can make logs
unavailable; no new retention guarantee is introduced.

To export the **received frontend ring**, use the affected Project in the already
signed-in, same-origin Web UI. In browser DevTools Console run this bounded
snippet (it derives the Project from the current page; no pasted token):

```js
const project = location.pathname.match(/^\/projects\/([^/]+)(?:\/|$)/)?.[1];
if (!project) throw new Error('Open the affected Project page first');
const result = await fetch(`/projects/${project}/api/runtime/frontend-logs?download=1`, { credentials: 'same-origin' });
if (!result.ok) throw new Error(`Diagnostics unavailable: HTTP ${result.status}`);
const href = URL.createObjectURL(await result.blob());
const link = document.createElement('a'); link.href = href;
link.download = 'shadow-frontend-logs.jsonl'; link.click();
setTimeout(() => URL.revokeObjectURL(href), 1000);
```

This is a manual export, not a new UI button; it uses existing browser auth and
returns the same redacted ring the assistant reads. A 404 usually means frontend
collection is unavailable on that backend (not an invitation to change config).
Cross-origin Vite/Electron/Child deployments should use assistant direct-read or
open their authenticated same-origin Web UI; do not copy credentials into console
or URLs. Session Diagnosis “Export for agent” is session evidence, **not** this
frontend ring. Review exports before sharing.

Activation requires an updated backend and renderer reload/rebuild as appropriate;
this change does not restart anything, enable development mode or retrospectively
recover an earlier incident. Capture the next occurrence before restarting.
