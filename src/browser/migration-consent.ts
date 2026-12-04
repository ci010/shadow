import { z } from 'zod'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { ExecutionContext } from '../tools/context.ts'

export interface BrowserMigrationScope { project: string; sourceNode: string; sourceWorkdir: string; installation: string; profile: string; targetNode: string; targetWorkdir: string; targetInstallation: string; cdpEndpoint: string }
const storeSchema = z.object({ version: z.literal(1), grants: z.record(z.object({ scope: z.string(), copy: z.boolean(), cdp: z.boolean() }).strict()), revisions: z.record(z.number().int().nonnegative()).default({}) }).strict()

/** Project-local durable consent. Scope changes never inherit grants. */
export class BrowserMigrationConsent {
  private writes = Promise.resolve()
  constructor(private readonly file: string) {}
  identity(scope: BrowserMigrationScope): string { return createHash('sha256').update(JSON.stringify(scope)).digest('hex') }
  private async load() {
    try { return storeSchema.parse(JSON.parse(await readFile(this.file, 'utf8'))) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1 as const, grants: {} as z.infer<typeof storeSchema>['grants'], revisions: {} as Record<string, number> }; throw new Error('Browser consent store unavailable; refusing migration') }
  }
  async allowed(scope: BrowserMigrationScope, cdp: boolean): Promise<boolean> {
    await this.writes
    const grant = (await this.load()).grants[this.identity(scope)]
    return grant?.scope === JSON.stringify(scope) && (cdp ? grant.cdp : grant.copy) || false
  }
  async authorize(scope: BrowserMigrationScope, cdp: boolean, _approval: unknown, _context: ExecutionContext): Promise<boolean> {
    if (await this.allowed(scope, cdp)) return true
    await this.update(async store => {
      const id = this.identity(scope), previous = store.grants[id]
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
