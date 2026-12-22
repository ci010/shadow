import { z } from 'zod'
import { BrowserMigrationGateway } from '../browser/migration-gateway.ts'
import { discoverManagedBrowsers, selectManagedBrowser, managedBrowserNames } from '../browser/managed-browsers.ts'
import type { ManagedChromeChoice } from '../browser/shared-chrome.ts'
import { isAbsolute } from 'node:path'
import { attachmentTarget, type BrowserTarget } from '../browser/session-browsers.ts'
import type { ExecutionContext } from './context.ts'
import type { Tool, ToolParameters } from './tool.ts'

const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('connect'), instance: z.string().min(1).optional() }).strict(),
  z.object({ action: z.literal('discover') }).strict(),
  z.object({ action: z.enum(['managed', 'revoke-managed']), browser: z.enum(managedBrowserNames).optional(), installation: z.string().min(1).optional(), profile: z.string().trim().min(1).optional(), executablePath: z.string().trim().min(1).optional(), userDataDir: z.string().trim().min(1).optional(), profileDirectory: z.string().regex(/^(Default|Profile [0-9]+)$/).optional() }).strict(),
  z.object({ action: z.literal('autoConnect'), channel: z.enum(['stable', 'beta', 'dev', 'canary']), userDataDir: z.string().trim().min(1).optional() }).strict(),
  z.object({ action: z.literal('attach'), endpoint: z.string().min(1) }).strict(),
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('close'), instance: z.string().min(1) }).strict(),
])

export const browserConnectionGuide = `Cross-node setup: migration-discover with an explicit registered workspace inspects that node only. migrate selects source_workspace/source_installation/source_profile independently from execution_workspace/execution_installation. No source path is ever an executable/root on the execution node. Native permission prompts authorize profile migration and optional CDP export separately. Honor denial; never request chat approvals or pass receipts. File copying is default; cookies may be locked or nonportable. Without approved/available source CDP, migrate returns needs-cdp-approval before target initialization; explicit allow_partial initializes file-only and reports partial. CDP is source-node loopback/user-enabled only; never restart/navigate the source or bypass browser prompts. Cookies import before managed readiness; no general all-origin localStorage CDP export. Subsequent connect uses the existing copy without recopying/importing.\nEveryday entry: connect (optional instance). It reuses a session binding or the approved Project managed choice, restoring the same copy after a crash, and returns actual list_pages results. Multiple bindings require instance. Without a choice, connect matches current inventory to exactly one allowed profile, or requests native permission for the sole candidate. Otherwise needs-selection lists candidates without copying or launching. Ask only to disambiguate installation/profile, never for approval or paths. Use managed with installation ID and profile for an explicit selection, then connect. Shadow checks native browser-wide access before binding. One-time permission ends with the binding. Respect a denial. Never launch against the original directory. Recognized Chrome, Edge, Brave and Chromium installations are supported; source must match brand AND channel. Custom layouts require explicitly approved attach. Discovery reads only bounded Local State profile labels, never credentials/history/cookies, and does not launch or copy.
Copies only key data from the selected profile: Cookies, Login Data, Web Data, Preferences, Secure Preferences (and SQLite sidecars), Local Storage, Session Storage, IndexedDB, Network, plus root Local State. History, other profiles, caches and runtime locks are omitted. Source files are read-only; never remove locks, bypass OS locks, or require the user to close their browser. Each source read/copy failure (including Local State and changed files) skips only that item with a structured warning: stage, source-relative item, safe code and OS code, never file contents/native error text. Optional missing items appear in absent, not warning floods. browser_setup returns copyReport with ready/ready_with_warnings, copiedFiles, absent, warnings, loginData and message. Relay warnings to the user: missing data may require signing in again. Even if all key data fails, launch the usable copy and clearly state no login data migrated; never claim complete login inheritance. Invalid source roots/boundaries, destination infrastructure failures, cancellation, invalid executables and shared-choice conflicts remain blocking. Linked/unsupported individual entries are skipped with warnings, never followed. Metadata checks are not atomic snapshots; encrypted credentials may not transfer. The original initialization report survives cross-session reuse and crash restart; reuse does not refresh/copy again. Copies are sensitive and retained, never written back or silently refreshed.
All sessions in this Project runtime share ONE managed browser process and its pages, but must bind explicitly and retain independent tool permissions/registries. Other Projects do not share it. Use list_pages and explicit pageId; coordinate concurrent edits to the same page. A different source cannot replace a running Project choice. close/sleep/reset disconnect only that session; the Project manager owns process shutdown. After a crash reconnect using the SAME choice; the existing copy is reused without overwriting. A new Project runtime makes a new unique copy; old copies remain for user-controlled cleanup.
Compatibility only when explicitly requested: autoConnect uses Chrome 144+ user-enabled debugging (chrome://inspect/#remote-debugging and Chrome's approval prompt), chosen channel and optional root; attach uses a supplied already-enabled loopback CDP endpoint for Chrome/Edge/Brave/Electron. These access a human-owned browser directly, NOT the default isolation policy. Explain browser-wide access and obtain explicit approval; never silently fall back to them. Chrome 136+ rejects debugging flags against its default root. Do not bypass this protection.`
export class BrowserSetupTool implements Tool {
  readonly name = 'browser_setup'
  readonly readonly = (args: Record<string, unknown>) => args.action === 'list' || args.action === 'discover' || args.action === 'migration-discover'
  readonly description = 'Start with connect: reuse a binding or managed choice, otherwise match one approved current profile or request native permission for a unique candidate. Verify list_pages. Ask only to disambiguate needs-selection; discover is inventory-only. Use managed for explicit selection. Project shared copy, never launch the original. Report copyReport warnings and possible re-login. Explicit attach/autoConnect require separate native permission for live browser-wide access. Honor denial; no chat approvals. close disconnects; revoke-managed invalidates access but retains data. Cross-node: migration-discover on each registered Workspace, then migrate with source and execution selectors. Native profile migration and CDP export permissions are separate; allow_partial explicitly accepts file-only migration. Use revoke-migration to revoke.'
  readonly parameters: ToolParameters = {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['connect', 'discover', 'managed', 'autoConnect', 'attach', 'list', 'close', 'revoke-managed', 'migration-discover', 'migrate', 'revoke-migration'] },
      workspace: { type: 'string', description: 'migration-discover: registered host Workspace on the node to inspect; metadata only, no copy or launch.' },
      source_workspace: { type: 'string', description: 'migrate/revoke-migration: source registered Project Workspace; browser-owned service discovers its standard profile roots, never reads the workspace for browser data.' },
      execution_workspace: { type: 'string', description: 'migrate/revoke-migration: execution registered Project Workspace on Main or Child. Never interprets another node path locally.' },
      source_installation: { type: 'string', description: 'migrate/revoke-migration: exact installation ID from migration-discover on source.' },
      source_profile: { type: 'string', description: 'migrate/revoke-migration: discovered Default or Profile N, not an arbitrary path.' },
      execution_installation: { type: 'string', description: 'migrate/revoke-migration: installation ID from execution node discovery; executable resolved only on that node.' },
      cdp_endpoint: { type: 'string', description: 'migrate/revoke-migration: explicitly approved source loopback CDP endpoint; omit to use selected source root DevToolsActivePort. Never starts/restarts/navigates the source.' },
      allow_partial: { type: 'boolean', description: 'migrate: explicitly initialize without cookie API migration if CDP is unavailable/declined. File data can be encrypted or locked; report remains partial. No later silent refresh.' },
      installation: { type: 'string', description: 'managed: stable ID from discover, e.g. edge:stable; no paths needed.' },
      profile: { type: 'string', description: 'managed: discovered display name or directory; omit when unique or reusing shared choice.' },
      browser: { type: 'string', enum: [...managedBrowserNames], description: 'managed only; optional discovered browser family. Source root must match this installation and channel; never substitute another browser profile.' },
      executablePath: { type: 'string', description: 'Legacy managed override only; agent-discovered absolute executable in a recognized Chrome/Edge/Brave/Chromium installation with matching standard source root. Custom programs are rejected.' },
      profileDirectory: { type: 'string', description: 'managed only; explicitly selected Default or Profile N directory in userDataDir.' },
      channel: { type: 'string', enum: ['stable', 'beta', 'dev', 'canary'], description: 'autoConnect only; explicitly chosen Chrome installation channel.' },
      userDataDir: { type: 'string', description: 'Legacy managed override: agent-discovered source data ROOT (not Default/Profile N). autoConnect: optional root for an already-running user-authorized browser.' },
      endpoint: { type: 'string', description: 'attach only; user-selected, already-enabled loopback CDP HTTP origin or browser WebSocket URL.' },
      instance: { type: 'string', description: 'connect/close: binding ID returned by this session; required for connect when multiple bindings exist. close disconnects, never closes the browser.' },
    },
    required: ['action'], additionalProperties: false,
  }
  constructor(private setup: (
    request: { action: 'connect'; instance?: string; discover: typeof discoverManagedBrowsers } | { action: 'open' | 'revoke'; target: BrowserTarget } | { action: 'list' } | { action: 'close'; instance: string },
    context: ExecutionContext,
  ) => Promise<string>, private readonly selectedChoice: () => ManagedChromeChoice | undefined = () => undefined,
    private readonly inventoryProvider = discoverManagedBrowsers,
    private readonly migration?: BrowserMigrationGateway) {}
  async discover() { return this.inventoryProvider() }
  workAdmission(args: Record<string, unknown>): 'cleanup' | undefined {
    const request = requestSchema.safeParse(args)
    return request.success && request.data.action === 'close' ? 'cleanup' : undefined
  }
  async execute(args: Record<string, unknown>, context: ExecutionContext): Promise<string> {
    if (BrowserMigrationGateway.handles(args)) {
      if (!this.migration) return 'Error: Project browser migration unavailable'
      return this.migration.execute(args, context)
    }
    if (context.remoteWorkdir) return 'Error: browser_setup is unavailable for Child workspaces; no Main browser fallback.'
    const result = requestSchema.safeParse(args)
    if (!result.success) return `Error: invalid browser_setup arguments: ${result.error.message}`
    const request = result.data
    if (request.action === 'discover') {
      const bindings = await this.setup({ action: 'list' }, context)
      if (/^(Error|Blocked):/.test(bindings)) return bindings
      return JSON.stringify({ guide: browserConnectionGuide, bindings, sharedChoice: this.selectedChoice(), installations: await this.discover() })
    }
    if (context.tools.executionMode === 'call' || context.tools.dynamicOwner !== context.tools) {
      if (request.action !== 'list') return context.tools.rejectExecution('Leaf calls may borrow browser bindings; only their owner may connect or disconnect.')
    }
    if (request.action === 'connect') return this.setup({ ...request, discover: () => this.discover() }, context)
    if (request.action === 'managed' || request.action === 'revoke-managed') {
      if (request.profile && request.profileDirectory) return 'Error: choose profile name OR exact profileDirectory, not both.'
      if ((request.executablePath || request.userDataDir) && (request.installation || request.profile)) return 'Error: do not combine legacy path overrides with installation/profile selectors.'
      try {
        let choice: ManagedChromeChoice
        const shared = this.selectedChoice()
        if (request.executablePath || request.userDataDir) {
          if (!request.browser || !request.executablePath || !request.userDataDir || !request.profileDirectory || !isAbsolute(request.userDataDir) || !isAbsolute(request.executablePath)) return 'Error: legacy managed overrides require browser, absolute executable/root and profileDirectory.'
          choice = { browser: request.browser, executablePath: request.executablePath, userDataDir: request.userDataDir, profileDirectory: request.profileDirectory }
        } else if (shared) {
          if ((request.browser && request.browser !== shared.browser) || (request.profileDirectory && request.profileDirectory !== shared.profileDirectory)) return 'Error: Project already selected another shared profile/browser.'
          if (request.installation || request.profile) {
            // Validate only explicit constraints against the existing Project choice.
            // Unrelated installations/profiles must not trigger a fresh selection.
            const inventory = (await this.discover()).filter(item => item.browser === shared.browser && item.executable === shared.executablePath && item.userDataDir === shared.userDataDir)
            if (inventory.length !== 1 || (request.installation && inventory[0].id !== request.installation)) return 'Error: Project already selected another shared profile/browser, or its installation could not be verified.'
            if (request.profile) {
              const resolved = selectManagedBrowser(inventory, { profile: request.profile })
              if (resolved.profileDirectory !== shared.profileDirectory) return 'Error: Project already selected another shared profile/browser.'
            }
          }
          choice = shared
        } else choice = selectManagedBrowser(await this.discover(), request)
        return this.setup({ action: request.action === 'revoke-managed' ? 'revoke' : 'open', target: { mode: 'managed', ...choice, arguments: [] } }, context)
      } catch (error) { return 'Error: ' + (error instanceof Error ? error.message : String(error)) }
    }
    if (request.action === 'autoConnect') {
      if (request.userDataDir && !isAbsolute(request.userDataDir)) return 'Error: userDataDir must be an absolute user-identified data root.'
      return this.setup({ action: 'open', target: { mode: 'autoConnect', channel: request.channel, userDataDir: request.userDataDir,
        arguments: ['--auto-connect', `--channel=${request.channel}`, ...(request.userDataDir ? [`--user-data-dir=${request.userDataDir}`] : [])],
      } }, context)
    }
    if (request.action === 'attach') {
      try { return await this.setup({ action: 'open', target: attachmentTarget(request.endpoint) }, context) }
      catch (error) { return `Error: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (request.action === 'list' || request.action === 'close') return this.setup(request, context)
    return 'Error: invalid browser action'
  }
}
