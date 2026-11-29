import { z } from 'zod'
import { createHash, randomUUID } from 'node:crypto'
import { BrowserMigrationService, BROWSER_STATE_OPERATION, type MigrationRuntime } from './migration-service.ts'
import { BrowserMigrationConsent, type BrowserApprovalVerifier, type BrowserMigrationScope } from './migration-consent.ts'
import { COPY_CHUNK, COPY_MANIFEST_BYTES, parseCopyManifest } from '../execution/filesystem-copy.ts'
import { executionTargetContext } from '../tools/execution-target.ts'
import { executeRemoteFilesystemText } from '../execution/remote-filesystem-client.ts'
import { managedProjectScope } from '../execution/managed-workdir.ts'
import type { ExecutionContext } from '../tools/context.ts'
import { ToolOutcomeUnknownError } from '../tools/tool.ts'
import type { SharedChrome } from './shared-chrome.ts'
import { join } from 'node:path'
import { attachmentTarget } from './session-browsers.ts'

const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('migration-discover'), workspace: z.string().min(1) }).strict(),
  z.object({ action: z.enum(['migrate', 'revoke-migration']), source_workspace: z.string().min(1), execution_workspace: z.string().min(1), source_installation: z.string().min(1), source_profile: z.string().regex(/^(Default|Profile [0-9]+)$/), execution_installation: z.string().min(1), approval: z.unknown().optional(), cdp_approval: z.unknown().optional(), cdp_endpoint: z.string().optional(), allow_partial: z.boolean().optional() }).strict(),
])
type Call = (args: unknown, signal?: AbortSignal) => Promise<any>
export class BrowserMigrationGateway {
  private readonly local: BrowserMigrationService
  private readonly consent: BrowserMigrationConsent
  private busy = false
  constructor(storage: string, browser: SharedChrome, verify?: BrowserApprovalVerifier, localRuntime?: MigrationRuntime, private readonly projectId?: string) {
    this.local = new BrowserMigrationService(join(storage, 'artifacts'), browser, localRuntime)
    this.consent = new BrowserMigrationConsent(join(storage, 'consent.json'), verify)
  }
  async authorizeManaged(choice: import('./shared-chrome.ts').ManagedChromeChoice, approval: unknown, context: ExecutionContext, revoke = false): Promise<string | undefined> {
    if (this.projectId && context.projectId !== this.projectId) return 'Error: browser Project binding mismatch'
    if (!context.projectId || context.remoteWorkdir || context.tools.dynamicOwner !== context.tools || context.tools.executionMode === 'call') return 'Error: local managed browser requires the owning Project session'
    const scope: BrowserMigrationScope = { project: context.projectId, sourceNode: 'main', sourceWorkdir: 'browser-owned', installation: `${choice.browser}:${choice.userDataDir}`, profile: choice.profileDirectory, targetNode: 'main', targetWorkdir: 'project-browser', targetInstallation: `${choice.browser}:${choice.executablePath}`, cdpEndpoint: 'not-used-local-file-copy' }
    if (revoke) { await this.consent.revoke(scope); return JSON.stringify({ revoked: true, note: 'Copy approval revoked; existing managed copy/bindings are retained.' }) }
    if (!await this.consent.authorize(scope, false, approval, context)) return JSON.stringify({ status: 'needs-copy-approval', ready: false, approvalRequest: await this.approval(scope, false) })
    return undefined
  }
  static handles(args: Record<string, unknown>) { return ['migration-discover', 'migrate', 'revoke-migration'].includes(String(args.action)) }
  private async endpoint(workspace: string, context: ExecutionContext) {
    if (/^(device|layerfs):/.test(workspace)) throw new Error('Browser migration requires registered host-directory Workspaces')
    const target = await executionTargetContext({ workspace }, context, BROWSER_STATE_OPERATION)
    if (target.layerfsWorkdir || (!target.cwd && !target.remoteWorkdir)) throw new Error('Browser endpoint unavailable; no fallback')
    const nodeId = target.remoteWorkdir?.nodeId ?? 'main', workdirId = target.remoteWorkdir?.workdirId ?? target.fileChangeTarget?.folderId ?? workspace
    const call: Call = async (args, signal = context.signal) => {
      signal.throwIfAborted()
      if (target.remoteWorkdir) return JSON.parse(await executeRemoteFilesystemText({ ...target.remoteWorkdir, sessionId: context.sessionId, turnId: context.toolCallId ?? randomUUID(), signal }, BROWSER_STATE_OPERATION, args, COPY_MANIFEST_BYTES + COPY_CHUNK * 2))
      if (!context.projectId) throw new Error('Browser migration requires a Project')
      return this.local.call({ nodeId, projectScope: managedProjectScope(context.projectId), workdirId, sessionId: context.sessionId }, args, signal)
    }
    return { nodeId, workdirId, call }
  }
  async execute(input: Record<string, unknown>, context: ExecutionContext): Promise<string> {
    context = { ...context, signal: AbortSignal.any([context.signal, ...(context.tools.dynamicSignal ? [context.tools.dynamicSignal] : [])]) }
    context.signal.throwIfAborted()
    if (this.projectId && context.projectId !== this.projectId) return 'Error: browser Project binding mismatch'
    if (context.recoveringToolCall) throw new ToolOutcomeUnknownError('Browser migration not replayed; inspect target and connect. No automatic overwrite.')
    if (context.tools.dynamicOwner !== context.tools || context.tools.executionMode === 'call' || !context.projectId || !context.tools.has('invoke_tool') || ['browser_setup', 'chrome-devtools__list_pages'].some(name => !context.tools.canUseDynamic(name))) return 'Error: browser migration requires the authorized owning session'
    const args = schema.parse(input)
    if (this.busy) return 'Error: Project browser migration busy'
    this.busy = true
    try {
      if (args.action === 'migration-discover') return JSON.stringify(await (await this.endpoint(args.workspace, context)).call({ action: 'discover' }))
      if (args.cdp_endpoint) attachmentTarget(args.cdp_endpoint)
      const from = await this.endpoint(args.source_workspace, context), to = await this.endpoint(args.execution_workspace, context)
      const scope: BrowserMigrationScope = { project: context.projectId, sourceNode: from.nodeId, sourceWorkdir: from.workdirId, installation: args.source_installation, profile: args.source_profile, targetNode: to.nodeId, targetWorkdir: to.workdirId, targetInstallation: args.execution_installation, cdpEndpoint: args.cdp_endpoint ?? 'source-profile DevToolsActivePort' }
      if (args.action === 'revoke-migration') { await this.consent.revoke(scope); return JSON.stringify({ revoked: true, note: 'Existing copies and browser bindings are retained. No future copying or CDP export is authorized by this grant.' }) }
      if (!await this.consent.authorize(scope, false, args.approval, context)) return JSON.stringify({ status: 'needs-copy-approval', ready: false, approvalRequest: await this.approval(scope, false) })
      const identity = this.consent.identity(scope)
      const target = await to.call({ action: 'discover' })
      if (target.selected) {
        if (target.importedSource !== identity) return 'Error: execution Project browser already selected a different source; no replacement or overwrite'
        return JSON.stringify({ ready: false, initialized: target.initialization === 'ready', initialization: target.initialization, reused: true, copyReport: target.copyReport, next: target.initialization === 'failed' ? 'Storage initialization outcome is uncertain; no automatic API replay or profile overwrite. Existing artifacts are retained for inspection.' : 'Use connect on the execution Workspace to bind and verify list_pages; no profile was recopied.' })
      }
      const cdp = await this.consent.authorize(scope, true, args.cdp_approval, context)
      let sourceId: string | undefined, targetId: string | undefined, publication = false
      try {
        const source = await from.call({ action: 'prepare', source: { installation: args.source_installation, profile: args.source_profile }, ...(cdp ? { cdp: { approved: true, endpoint: args.cdp_endpoint } } : {}) })
        sourceId = z.string().uuid().parse(source.artifact)
        const entries = parseCopyManifest(source.entries)
        if (source.api !== 'exported' && !args.allow_partial) return JSON.stringify({ status: 'needs-cdp-approval', ready: false, copyReport: source.report, apiStatus: source.api, ...(cdp ? {} : { approvalRequest: await this.approval(scope, true) }), next: cdp ? 'Source CDP unavailable or browser approval denied. Enable source browser debugging/approve its own prompt, or explicitly choose allow_partial to initialize without portable cookies. No target browser was initialized.' : 'Ask using these exact fields, then pass the human answer receipt as cdp_approval. Or explicitly choose allow_partial without portable cookies. No target browser was initialized.' })
        const begin = await to.call({ action: 'begin', installation: args.execution_installation, profileDirectory: source.profileDirectory, identity, entries, report: source.report, api: source.api, cookieCount: source.cookieCount })
        targetId = z.string().uuid().parse(begin.artifact)
        for (const entry of entries) if (entry.kind === 'file') {
          const hash = createHash('sha256'); let offset = 0
          while (offset < entry.size) {
            context.signal.throwIfAborted()
            const chunk = await from.call({ action: 'read', artifact: sourceId, path: entry.path, offset })
            if (typeof chunk.data !== 'string' || chunk.data.length > Math.ceil(COPY_CHUNK / 3) * 4) throw new Error('Invalid browser relay chunk')
            const bytes = Buffer.from(chunk.data, 'base64')
            if (!bytes.length || bytes.length > COPY_CHUNK || bytes.length > entry.size - offset || bytes.toString('base64') !== chunk.data) throw new Error('Invalid browser relay encoding')
            hash.update(bytes)
            await to.call({ action: 'write', artifact: targetId, path: entry.path, offset, data: chunk.data })
            offset += bytes.length
          }
          if (hash.digest('hex') !== entry.hash) throw new Error('Browser relay integrity failure')
        }
        publication = true
        const result = await to.call({ action: 'commit', artifact: targetId })
        targetId = undefined
        return JSON.stringify({ ...result, ready: false, initialized: true, status: source.api === 'exported' ? 'initialized' : 'partial', apiStatus: source.api, ...(source.api === 'exported' || cdp ? {} : { approvalRequest: await this.approval(scope, true) }), next: 'Use connect on the execution Workspace. Missing cookie API migration requires a new initialization, never silently refresh an existing copy.' })
      } catch {
        context.signal.throwIfAborted()
        throw new ToolOutcomeUnknownError(`Browser migration did not confirm completion. ${publication ? 'Initialization/publication may have completed; connect/inspect the target before any retry.' : 'No initialization was intentionally requested; private staging may remain until expiry.'} No automatic overwrite, source restart or navigation occurred.`)
      } finally {
        for (const [call, artifact] of [[from.call, sourceId], [to.call, targetId]] as const) if (artifact) await call({ action: 'release', artifact }, AbortSignal.timeout(10000)).catch(() => {})
      }
    } finally { this.busy = false }
  }
  private async approval(scope: BrowserMigrationScope, cdp: boolean) { const question = await this.consent.question(scope, cdp); return { kind: 'decision', question: question.question, options: question.options, default_option: question.defaultOption } }
  async shutdown() { await this.local.reset() }
}
