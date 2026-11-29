import { z } from 'zod'
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { discoverManagedBrowsers, selectManagedBrowser, type DiscoveredBrowser } from './managed-browsers.ts'
import { copyUserProfile, type ProfileCopyReport } from './profile-copy.ts'
import { SharedChrome } from './shared-chrome.ts'
import { exportCookies, importCookies, sourceCdpEndpoint } from './state-cdp.ts'
import { COPY_READ, COPY_WRITE, executeCopyFilesystem, parseCopyManifest } from '../execution/filesystem-copy.ts'

export const BROWSER_STATE_OPERATION = 'browser.state'
const selector = z.object({ installation: z.string().min(1), profile: z.string().min(1) }).strict()
const reportSchema = z.object({ status: z.enum(['ready', 'ready_with_warnings']), copiedFiles: z.number().int().nonnegative(), absent: z.array(z.string()), warnings: z.array(z.object({ stage: z.string(), code: z.string(), item: z.string(), osCode: z.string().optional() })), loginData: z.enum(['not_migrated', 'unverified']), message: z.string() }).strict()
export const migrationArgs = z.discriminatedUnion('action', [
  z.object({ action: z.literal('discover') }).strict(),
  z.object({ action: z.literal('prepare'), source: selector, cdp: z.object({ approved: z.literal(true), endpoint: z.string().optional() }).strict().optional() }).strict(),
  z.object({ action: z.literal('read'), artifact: z.string().uuid(), path: z.string(), offset: z.number().int().nonnegative() }).strict(),
  z.object({ action: z.literal('release'), artifact: z.string().uuid() }).strict(),
  z.object({ action: z.literal('begin'), installation: z.string(), profileDirectory: z.string().regex(/^(Default|Profile [0-9]+)$/), identity: z.string().regex(/^[a-f0-9]{64}$/), entries: z.unknown(), report: reportSchema, api: z.enum(['not-requested', 'needs-cdp-approval', 'exported']), cookieCount: z.number().int().nonnegative() }).strict(),
  z.object({ action: z.literal('write'), artifact: z.string().uuid(), path: z.string(), offset: z.number().int().nonnegative(), data: z.string() }).strict(),
  z.object({ action: z.literal('commit'), artifact: z.string().uuid() }).strict(),
])
type Args = z.infer<typeof migrationArgs>
export interface MigrationOwner { nodeId: string; projectScope: string; workdirId: string; sessionId: string }
interface Artifact { owner: string; directory: string; timer: NodeJS.Timeout; busy: boolean; target?: { id: string; choice: ReturnType<typeof selectManagedBrowser>; report: ProfileCopyReport; identity: string; api: string; cookieCount: number }; }
export interface MigrationRuntime {
  discover(): Promise<DiscoveredBrowser[]>
  copy: typeof copyUserProfile
  endpoint: typeof sourceCdpEndpoint
  export: typeof exportCookies
  import: typeof importCookies
}
const native: MigrationRuntime = { discover: discoverManagedBrowsers, copy: copyUserProfile, endpoint: sourceCdpEndpoint, export: exportCookies, import: importCookies }

/** Pairing-scoped instance. Handles are session+Project+node+workdir owned, never paths.
 * The executor must admit this ONLY through an authenticated Project directory binding.
 * Cookies live solely in private artifact files/chunks, not MCP results or model text. */
export class BrowserMigrationService {
  private artifacts = new Map<string, Artifact>()
  private pending = 0
  private readonly lifetime = new AbortController()
  private readonly active = new Set<Promise<unknown>>()
  constructor(private readonly storage: string, readonly browser: SharedChrome, private readonly runtime: MigrationRuntime = native) {}
  private key(owner: MigrationOwner) { return JSON.stringify([owner.nodeId, owner.projectScope, owner.workdirId, owner.sessionId]) }
  private retain(owner: MigrationOwner, directory: string): [string, Artifact] {
    const id = randomUUID()
    const artifact: Artifact = { owner: this.key(owner), directory, busy: false, timer: setTimeout(() => { void this.drop(id).catch(() => {}) }, 10 * 60_000).unref() }
    this.artifacts.set(id, artifact)
    return [id, artifact]
  }
  private async drop(id: string): Promise<void> {
    const artifact = this.artifacts.get(id)
    if (!artifact) return
    if (artifact.busy) { artifact.timer.refresh(); return }
    this.artifacts.delete(id); clearTimeout(artifact.timer)
    if (artifact.target) await executeCopyFilesystem(artifact.directory, artifact.owner, COPY_WRITE, { action: 'abort', id: artifact.target.id }, AbortSignal.timeout(10000))
    await rm(artifact.directory, { recursive: true, force: true })
  }
  async call(owner: MigrationOwner, input: unknown, signal: AbortSignal): Promise<unknown> {
    this.lifetime.signal.throwIfAborted()
    const operation = this.execute(owner, input, AbortSignal.any([signal, this.lifetime.signal]))
    this.active.add(operation)
    try { return await operation } finally { this.active.delete(operation) }
  }
  private async execute(owner: MigrationOwner, input: unknown, signal: AbortSignal): Promise<unknown> {
    const args = migrationArgs.parse(input)
    signal.throwIfAborted()
    if (args.action === 'discover') return { installations: await this.runtime.discover(), selected: !!this.browser.selectedChoice(), initialization: this.browser.initializationState(), importedSource: this.browser.importedSource(), copyReport: this.browser.copyReport() }
    if (args.action === 'prepare' || args.action === 'begin') {
      if (this.artifacts.size + this.pending >= 16) throw new Error('Browser artifact limit reached')
      this.pending++
      let directory: string | undefined
      try {
        await mkdir(this.storage, { recursive: true, mode: 0o700 })
        directory = await mkdtemp(join(this.storage, 'artifact-'))
        if (args.action === 'prepare') {
          const choice = selectManagedBrowser(await this.runtime.discover(), args.source)
          const report = await this.runtime.copy(choice, join(directory, 'profile'), signal, { open, maxBytes: 1024 * 1024 * 1016, maxEntries: 2044 })
          let api: 'needs-cdp-approval' | 'exported' = 'needs-cdp-approval', cookieCount = 0
          if (args.cdp) {
            try {
              const endpoint = await this.runtime.endpoint(choice.userDataDir, args.cdp.endpoint, signal)
              const cookies = await this.runtime.export(endpoint, signal)
              signal.throwIfAborted()
              await writeFile(join(directory, 'cookies.json'), JSON.stringify(cookies), { flag: 'wx', mode: 0o600 })
              cookieCount = cookies.length; api = 'exported'
            } catch { signal.throwIfAborted() /* approved but unavailable/denied; do not restart browser */ }
          }
          const entries = JSON.parse(await executeCopyFilesystem(directory, this.key(owner), COPY_READ, { action: 'manifest', path: '' }, signal))
          const [artifact] = this.retain(owner, directory); directory = undefined
          return { artifact, entries, report, profileDirectory: choice.profileDirectory, api, cookieCount,
            localStorage: 'File copy only; no all-origin CDP snapshot. Encrypted/locked file data may be unusable.' }
        }
        if (this.browser.selectedChoice()) throw new Error('Project browser already selected; connect reuses without refreshing')
        const installation = (await this.runtime.discover()).find(item => item.id === args.installation)
        if (!installation) throw new Error('Execution installation unavailable')
        const choice = { browser: installation.browser, executablePath: installation.executable, userDataDir: installation.userDataDir, profileDirectory: args.profileDirectory }
        const entries = parseCopyManifest(args.entries)
        // Destination is private, but still refuse unreviewed browser/root data.
        const allowed = ['Cookies', 'Login Data', 'Web Data', 'Preferences', 'Secure Preferences', 'Local Storage', 'Session Storage', 'IndexedDB', 'Network']
        for (const entry of entries) {
          const path = entry.path
          if (path === '' || path === 'profile' || path === 'profile/Local State' || path === `profile/${args.profileDirectory}` || path === 'cookies.json') continue
          const prefix = `profile/${args.profileDirectory}/`
          if (!path.startsWith(prefix) || !allowed.some(name => { const part = path.slice(prefix.length); return part === name || part.startsWith(name + '/') || ['-wal', '-shm', '-journal'].some(s => part === name + s) })) throw new Error('Artifact contains unsupported profile data')
        }
        const begin = JSON.parse(await executeCopyFilesystem(directory, this.key(owner), COPY_WRITE, { action: 'begin', path: 'payload', entries }, signal))
        const [artifact, retained] = this.retain(owner, directory)
        retained.target = { id: begin.id, choice, report: args.report, identity: args.identity, api: args.api, cookieCount: args.cookieCount }
        directory = undefined
        return { artifact }
      } finally { this.pending--; if (directory) await rm(directory, { recursive: true, force: true }) }
    }
    const artifact = this.artifacts.get(args.artifact)
    if (!artifact || artifact.owner !== this.key(owner)) throw new Error('Browser artifact unavailable or foreign owner')
    if (artifact.busy) throw new Error('Browser artifact busy')
    if (args.action === 'release') { await this.drop(args.artifact); return { released: true } }
    artifact.busy = true; artifact.timer.refresh()
    try {
      if (args.action === 'read') {
        if (artifact.target) throw new Error('Not a source artifact')
        return JSON.parse(await executeCopyFilesystem(artifact.directory, artifact.owner, COPY_READ, { action: 'chunk', path: args.path, offset: args.offset }, signal))
      }
      const target = artifact.target
      if (!target) throw new Error('Not a target artifact')
      if (args.action === 'write') return JSON.parse(await executeCopyFilesystem(artifact.directory, artifact.owner, COPY_WRITE, { action: 'chunk', id: target.id, path: args.path, offset: args.offset, data: args.data }, signal))
      await executeCopyFilesystem(artifact.directory, artifact.owner, COPY_WRITE, { action: 'commit', id: target.id }, signal)
      // After publication this artifact belongs to SharedChrome and MUST NOT be cleaned up on uncertain startup.
      this.artifacts.delete(args.artifact); clearTimeout(artifact.timer)
      const payload = join(artifact.directory, 'payload')
      await this.browser.adoptImported(target.choice, target.identity, join(payload, 'profile'), target.report, async (endpoint, initializationSignal) => {
        if (target.api === 'exported') {
          const file = join(payload, 'cookies.json')
          const cookies = JSON.parse(await readFile(file, 'utf8'))
          await this.runtime.import(endpoint, cookies, initializationSignal)
          await rm(file) // profile owns its encrypted copy; don't retain plaintext export
        }
      }, signal)
      await this.browser.ensure(target.choice, signal)
      return { ready: true, copyReport: target.report, storageReport: { cookies: target.api === 'exported' ? 'accepted' : 'needs-cdp-approval', accepted: target.api === 'exported' ? target.cookieCount : 0, persistence: 'unverified', localStorage: 'file-copy-only' } }
    } finally { artifact.busy = false }
  }
  async reset(): Promise<void> {
    this.lifetime.abort(new Error('Browser migration service closed'))
    await Promise.allSettled([...this.active])
    await Promise.all([...this.artifacts.keys()].map(id => this.drop(id)))
  }
}
