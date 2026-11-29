import { z } from 'zod'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { YieldQuestion, YieldReference } from '../sessions/yield-contract.ts'
import { parseYieldReference } from '../sessions/yield-contract.ts'
import type { ExecutionContext } from '../tools/context.ts'
export type BrowserApprovalVerifier = (question: YieldQuestion, reference: YieldReference, context: ExecutionContext) => Promise<boolean>
export interface BrowserMigrationScope { project: string; sourceNode: string; sourceWorkdir: string; installation: string; profile: string; targetNode: string; targetWorkdir: string; targetInstallation: string; cdpEndpoint: string }
const storeSchema = z.object({ version: z.literal(1), grants: z.record(z.object({ scope: z.string(), copy: z.boolean(), cdp: z.boolean() }).strict()), revisions: z.record(z.number().int().nonnegative()).default({}) }).strict()

/** Project-local durable consent; only verified human decision records create a grant.
 * No prompt/boolean is authority. Scope changes never inherit grants. */
export class BrowserMigrationConsent {
  private writes = Promise.resolve()
  constructor(private readonly file: string, private readonly verify?: BrowserApprovalVerifier) {}
  identity(scope: BrowserMigrationScope): string { return createHash('sha256').update(JSON.stringify(scope)).digest('hex') }
  async question(scope: BrowserMigrationScope, cdp: boolean): Promise<YieldQuestion> {
    await this.writes
    return this.questionAt(scope, cdp, (await this.load()).revisions[this.identity(scope)] ?? 0)
  }
  private questionAt(scope: BrowserMigrationScope, cdp: boolean, revision: number): YieldQuestion {
    const detail = `Project ${scope.project}; source ${scope.sourceNode}/${scope.sourceWorkdir} ${scope.installation} profile ${scope.profile}; execution ${scope.targetNode}/${scope.targetWorkdir} ${scope.targetInstallation}. CDP endpoint ${scope.cdpEndpoint}. Scope ${this.identity(scope)} revision ${revision}.`
    const approve = cdp ? 'Allow source CDP cookie migration for this exact scope until revoked.' : 'Allow profile copying and browser-wide Project access for this exact scope until revoked.'
    return { question: `${detail} ${cdp ? 'Allow reading cookies through source user-enabled loopback CDP and importing into the managed copy? Browser approval may still be required. No restart/navigation or all-origin localStorage export.' : 'Allow copying the selected profile into an application-managed browser on the execution device? Files may contain credentials, are sensitive and retained; encrypted data may be unusable.'}`, options: [approve, 'Do not allow.'], defaultOption: 'Do not allow.' }
  }
  private async load() {
    try { return storeSchema.parse(JSON.parse(await readFile(this.file, 'utf8'))) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1 as const, grants: {} as z.infer<typeof storeSchema>['grants'], revisions: {} as Record<string, number> }; throw new Error('Browser consent store unavailable; refusing migration') }
  }
  async allowed(scope: BrowserMigrationScope, cdp: boolean): Promise<boolean> {
    await this.writes
    const grant = (await this.load()).grants[this.identity(scope)]
    return grant?.scope === JSON.stringify(scope) && (cdp ? grant.cdp : grant.copy) || false
  }
  async authorize(scope: BrowserMigrationScope, cdp: boolean, approval: unknown, context: ExecutionContext): Promise<boolean> {
    if (await this.allowed(scope, cdp)) return true
    if (!approval || !this.verify) return false
    const reference = parseYieldReference(approval), question = await this.question(scope, cdp)
    if (reference.sessionId !== context.sessionId || !await this.verify(question, reference, context)) throw new Error('Recorded human approval does not match this browser migration scope')
    await this.update(async store => {
      const id = this.identity(scope), previous = store.grants[id]
      if (JSON.stringify(question) !== JSON.stringify(this.questionAt(scope, cdp, store.revisions[id] ?? 0))) throw new Error('Browser approval was revoked during admission')
      store.grants[id] = { scope: JSON.stringify(scope), copy: previous?.copy || !cdp, cdp: previous?.cdp || cdp }
    })
    return true
  }
  async revoke(scope: BrowserMigrationScope): Promise<void> { await this.update(async store => { const id = this.identity(scope); delete store.grants[id]; store.revisions[id] = (store.revisions[id] ?? 0) + 1 }) }
  private update(fn: (store: z.infer<typeof storeSchema>) => Promise<void>): Promise<void> {
    const write = this.writes.then(async () => {
      const store = await this.load(); await fn(store)
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
      const temp = this.file + '.' + randomUUID()
      await writeFile(temp, JSON.stringify(store), { flag: 'wx', mode: 0o600 }); await rename(temp, this.file)
    })
    this.writes = write.catch(() => {})
    return write
  }
}
