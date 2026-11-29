# Browser profiles across Main and Child devices

`browser_setup` can copy a selected standard Chromium-family profile from one
registered Project Workspace's node to another node's managed browser. Main→Main,
Main→Child, Child→Main and Child→Child use the same flow. Workspace selectors are
identity/admission anchors, **not browser-data directories**. Do not register a
personal browser profile as a Workspace, supply another node's paths, or enable
another LAN listener.

## Setup and approval

1. Invoke `browser_setup` with `action: "migration-discover", workspace: "<source>"`
   and again with the execution Workspace. Discovery returns that node's installed
   browser IDs and minimal available profile names; it does not launch or copy.
2. Invoke with these fields:

   ```json
   {
     "action": "migrate",
     "source_workspace": "<source registered Workspace>",
     "source_installation": "brave:stable",
     "source_profile": "Default",
     "execution_workspace": "<execution registered Workspace>",
     "execution_installation": "brave:stable"
   }
   ```

3. `needs-copy-approval` returns canonical `approvalRequest` fields. Call `ask`
   with those **exact** decision fields. Pass the approved answer receipt reference
   (`sessionId`, `physicalId`, `requestId`) as `approval`. A boolean, unrelated
   approval, custom answer, deferred decision or invalidated record is not approval.
4. Copy is file-first, best-effort and source-read-only. Files that are locked,
   changing or unavailable yield `copyReport` warnings. Copying an encrypted cookie
   database between operating systems does **not** make its credentials usable.
   Unless `allow_partial: true` was explicitly selected, unavailable/unapproved
   cookie API migration returns `needs-cdp-approval` **before target initialization**.
5. For portable cookies, use the returned exact decision question and pass its
   human answer receipt as `cdp_approval`. Source service reads the selected root's
   existing `DevToolsActivePort`, or the explicitly chosen source-node loopback
   `cdp_endpoint`. The endpoint is part of the approval scope. The source browser
   must already support/user-enable debugging and may present its own approval
   prompt. Shadow does not restart the source, remove locks, navigate its pages,
   scan ports, decrypt native credential stores or bypass Chrome protections.
   If approval was granted but CDP is unavailable/denied, the result remains
   `needs-cdp-approval`, without demanding the same Shadow approval again.
6. Alternatively, explicitly choose `allow_partial: true` to initialize a usable
   file-only copy. Its status remains `partial`, and cookie API results are
   separate from file-copy results. Some/all sites may require signing in again.
7. Initialization imports approved cookies **before exposing the managed endpoint**.
   `initialized: true` is not a successful MCP page probe: `ready` stays false.
   Select the execution Workspace and invoke normal `connect` to bind adapters and
   verify actual `list_pages`. Main and Child keep existing independent session
   permissions and Project-shared browser behavior.

### Once means once, within the approved scope

Main persists server-verified copy and CDP grants in the Project runtime's private
`browser-migration/consent.json`. Scope includes Project, source node/Workspace,
source installation/profile, execution node/Workspace/installation and chosen CDP
endpoint (or selected-root endpoint discovery). Subsequent setup, sessions and Main
restarts reuse that scope's grant without another copy confirmation. Changes of
scope require another human decision. Browser-owned artifacts are independently
bound to node, pairing-scoped service instance, Project, Workspace and session.
Existing device/Project transport authentication remains in force on every RPC;
this does not add repeated LAN verification or a new listener.

Local `managed` also verifies and persists a one-time receipt from its returned
`needs-copy-approval` question. Its scope is the exact local browser source root,
profile, executable and Project browser. `revoke-managed` accepts the same local
selectors; `revoke-migration` accepts the same cross-node selectors as `migrate`.
Revocation persists a new consent revision: even the previously valid receipt
cannot reauthorize the revoked scope. New approval is required for future copying.
Revocation does not delete retained copies, stop a shared process, or remove
already-imported credentials from existing browser data.

## Lifecycle and limitations

- Repeated `migrate` against the same selected source reports reuse and never
  recopies or overwrites it. A different source cannot replace the Project choice.
  `connect`, adapter reconnect and managed process crash recovery reuse the same
  initialized copy; they do not replay cookie imports. An uncertain/failed API
  initialization blocks automatic replay/connection instead of claiming readiness.
- A new Project runtime can make a new uniquely named copy under the same approved
  scope. Old managed copies are retained, never silently overwritten or written
  back to the source. Initial setup is not a continuous profile synchronization.
- Cookie results report protocol acceptance/count, not persistence or login
  correctness. Session cookies remain session cookies; expired cookies or browser
  policy can change results after restart. `Storage.getCookies` fields that are
  not `CookieParam` fields are not blindly sent back to `Storage.setCookies`.
- Local Storage, Session Storage, IndexedDB and related data use the existing
  file whitelist. There is **no all-origin localStorage CDP export/import**.
  Missing, encrypted, locked and changing files remain explicitly unverified.
- Browser-owned temporary artifacts use private modes, a ten-minute idle lease,
  at most 16 active/pending artifacts per service, bounded preparation and the
  existing copy engine's 2,048-entry/1-GiB manifest, confinement, SHA-256 integrity
  and sequential 64-KiB chunks. Source artifacts are released after transfer;
  successful destination plaintext cookie exports are removed after API import.
  Failed/uncertain initialized output is retained rather than deleted on a guess.
- Cookie bytes and manifests travel only inside host-owned artifact RPCs; tool
  results contain reports/counts, not cookie values. `browser.state` uses the same
  non-replayable, payload-free terminal job/tombstone lifecycle as binary copy in
  LocalExecutor, RemoteExecutor and the authenticated node dispatcher. No raw
  cookie export is sent through ordinary MCP/model results or durable job history.
- Ordinary Child MCP sources retain their local grant checks. An imported managed
  Project browser is served through that Project's prepared browser manager without
  requiring another static Child browser grant. It cannot change the remote
  executable or source root via MCP tool arguments.

## Source and regression evidence

Implementation: `src/browser/migration-{gateway,consent,service}.ts`,
`src/browser/state-cdp.ts`, `src/browser/shared-chrome.ts`,
`src/runtime/production-child.ts`, `src/tools/browser-setup.ts`,
`src/tools/invoke-tool.ts`, `src/execution/copy-job-lifetime.ts`.

Focused tests use only synthetic project-local profiles and in-memory executors or
loopback fixture CDP servers: `src/browser/migration_test.ts`,
`src/browser/state-cdp_test.ts`, `src/cluster/copy-retention_test.ts`, plus the existing
browser setup/shared browser/profile-copy/copy relay suites. They cover all four
node combinations, exact human-record consent, restart/revoke/scope isolation,
file-first/CDP-unavailable/partial states, pre-ready import and no automatic replay,
artifact ownership and transport retention. They are **not live multi-device
browser acceptance**. No real profile, credential store or browser approval prompt
is read or driven by these tests.
