import { createHash, randomUUID } from 'node:crypto'
import { renameSync } from 'node:fs'
import { mkdir, open, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod'
import type {
  PermissionAction, PermissionActivity, PermissionDecision, PermissionEntry,
  PermissionPrompt, PermissionResource, PermissionSnapshot,
} from './contract.ts'

const MAX_ENTRIES = 512
const MAX_BYTES = 4 * 1024 * 1024
const PROMPT_MS = 120_000
const text = z.string().min(1).max(512).refine(s => s === s.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s))
const resourceSchema = z.object({
  capability: z.enum(['browser.managed-profile', 'browser.live-attach', 'browser.profile-migration',
    'browser.cdp-export', 'desktop.control', 'clipboard.read']),
  deviceId: text, resourceId: text, projectId: text.optional(), label: text,
})
const stateSchema = z.object({
  version: z.literal(1),
  entries: z.array(resourceSchema.extend({ decision: z.enum(['allow', 'block']) }).strict()).max(MAX_ENTRIES),
}).strict()

function keyOf(r: PermissionResource): string {
  return createHash('sha256').update(JSON.stringify([r.deviceId, r.capability, r.resourceId, r.projectId])).digest('hex')
}

class StaleRequest extends Error {
  constructor() { super('Permission request no longer pending') }
}

type Listener = (resource: PermissionResource) => void | Promise<void>
interface Pending {
  prompt: PermissionPrompt
  timer: NodeJS.Timeout
  waiters: Set<(granted: boolean) => void>
}

/** One writer per Shadow home. Only explicit policy survives a process restart. */
export class PermissionBroker {
  private readonly file: string
  private entries = new Map<string, PermissionEntry>()
  private readonly groups = new Map<string, Pending>()
  private readonly activity: PermissionActivity[] = []
  private readonly listeners = new Set<Listener>()
  private closed = false
  private failed = false
  private tail: Promise<void>

  constructor(file: string) {
    this.file = file
    this.tail = this.load().catch(() => { this.failed = true })
  }

  private async load() {
    const file = await open(this.file, 'r').catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!file) return
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('Invalid permission store')
      const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await file.readFile()))
      // Reject oversized arrays before the validator allocates per-record diagnostics.
      if (!Array.isArray(raw?.entries) || raw.entries.length > MAX_ENTRIES) throw new Error('Invalid permission store')
      const data = stateSchema.parse(raw)
      const entries = new Map<string, PermissionEntry>()
      for (const entry of data.entries) {
        const key = keyOf(entry)
        if (entries.has(key)) throw new Error('Duplicate permission')
        entries.set(key, { ...entry, key })
      }
      this.entries = entries
    } finally {
      await file.close()
    }
  }

  private serialize<T>(fn: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(fn)
    this.tail = result.then(() => {}, () => {})
    return result
  }

  private record(entry: PermissionEntry, action: string) {
    const { capability, deviceId, label } = entry
    this.activity.unshift({ at: new Date().toISOString(), capability, deviceId, label, action })
    if (this.activity.length > 100) this.activity.pop()
  }

  async decision(resource: PermissionResource): Promise<PermissionDecision> {
    const parsed = resourceSchema.safeParse(resource)
    return this.serialize(() => {
      if (!parsed.success || this.closed || this.failed) return 'block'
      return this.entries.get(keyOf(parsed.data))?.decision ?? 'ask'
    })
  }

  async request(resource: PermissionResource, { projectId, signal }: { projectId: string; signal?: AbortSignal }): Promise<boolean> {
    const parsed = resourceSchema.safeParse(resource)
    if (!parsed.success || !text.safeParse(projectId).success || signal?.aborted) return false
    const r = parsed.data
    if (r.projectId !== undefined && r.projectId !== projectId) return false
    const key = keyOf(r)
    // Register under the lock but never hold it waiting for the owner.
    const { promise, resolve } = Promise.withResolvers<boolean>()
    await this.serialize(() => {
      if (this.closed || this.failed || signal?.aborted) return resolve(false)
      let entry = this.entries.get(key)
      this.expire(key)
      let group = this.groups.get(key)
      if (!group && (!entry || entry.decision === 'ask') && this.groups.size >= 32) return resolve(false)
      if (!entry) {
        if (this.entries.size >= MAX_ENTRIES) return resolve(false)
        // The first backend-supplied display label is pinned, never identity or policy.
        entry = { ...r, key, decision: 'ask' }
        this.entries.set(key, entry)
      }
      entry.lastUsedAt = new Date().toISOString()
      if (entry.decision !== 'ask') {
        this.record(entry, entry.decision)
        return resolve(entry.decision === 'allow')
      }
      const initiator = !group
      if (!group) {
        const prompt = {
          ...r, label: entry.label, id: randomUUID(), requestedBy: projectId,
          expiresAt: new Date(Date.now() + PROMPT_MS).toISOString(),
        }
        const timer = setTimeout(() => this.finish(key, 'expired'), PROMPT_MS).unref()
        group = { prompt, timer, waiters: new Set() }
        this.groups.set(key, group)
        this.record(entry, 'ask')
      }
      if (group.waiters.size >= 64) return resolve(false)
      const cancel = () => {
        // Never transfer the initiating request's one-time approval to a follower.
        if (initiator) this.finish(key, 'cancelled')
        else settle(false)
      }
      const settle = (granted: boolean) => {
        signal?.removeEventListener('abort', cancel)
        group.waiters.delete(settle)
        resolve(granted && !signal?.aborted)
      }
      group.waiters.add(settle)
      signal?.addEventListener('abort', cancel, { once: true })
    })
    return promise
  }

  private expire(key: string) {
    const group = this.groups.get(key)
    if (group && Date.parse(group.prompt.expiresAt) <= Date.now()) this.finish(key, 'expired')
  }

  private finish(key: string, action: string) {
    const group = this.groups.get(key)
    if (!group) return
    clearTimeout(group.timer)
    this.groups.delete(key)
    this.record(this.entries.get(key)!, action)
    let first = true
    for (const settle of group.waiters) {
      settle(action === 'allow' || (action === 'once' && first))
      first = false
    }
  }

  pending(): PermissionPrompt[] {
    for (const key of this.groups.keys()) this.expire(key)
    return [...this.groups.values()].map(g => ({ ...g.prompt }))
  }

  async snapshot(): Promise<PermissionSnapshot> {
    return this.serialize(() => {
      if (this.closed || this.failed) throw new Error('Permission store unavailable; reset required')
      return structuredClone({ entries: [...this.entries.values()], pending: this.pending(), activity: this.activity })
    })
  }

  private checkPrompt(key: string, id: string) {
    this.expire(key)
    if (this.groups.get(key)?.prompt.id !== id) throw new StaleRequest()
  }

  private async save(next: Map<string, PermissionEntry>, key?: string, id?: string) {
    const entries = [...next.values()].filter(e => e.decision !== 'ask').map(({ key, lastUsedAt, ...entry }) => entry)
    const data = JSON.stringify({ version: 1, entries })
    if (Buffer.byteLength(data) > MAX_BYTES) throw new Error('Permission store full')
    const tmp = `${this.file}.${randomUUID()}.tmp`
    await mkdir(dirname(this.file), { recursive: true })
    try {
      await writeFile(tmp, data, { flag: 'wx', mode: 0o600, flush: true })
      // Cancellation can run while staging. No yield between recheck and replacement.
      if (this.closed) throw new StaleRequest()
      if (key && id) this.checkPrompt(key, id)
      renameSync(tmp, this.file)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }

  private async change(action: PermissionAction, ignoreMissing = false) {
    const notify: PermissionResource[] = []
    try {
      await this.serialize(async () => {
        const reset = action.action === 'reset'
        if (this.closed || (this.failed && !reset)) throw new Error('Permission store unavailable')
        const next = new Map(this.entries)
        let key: string | undefined
        let id: string | undefined
        if (reset) next.clear()
        else {
          if (action.action === 'resolve') {
            id = action.id
            key = [...this.groups].find(([, group]) => group.prompt.id === id)?.[0]
            if (!key) throw new Error('Permission request no longer pending')
            this.checkPrompt(key, id)
            if (action.decision === 'once' || action.decision === 'dismiss') return this.finish(key, action.decision)
          } else if (action.action === 'set') key = action.key
          else throw new Error('Invalid permission action')
          const current = next.get(key)
          if (!current) {
            if (ignoreMissing) return
            throw new Error('Unknown permission')
          }
          const decision = action.decision
          if (decision !== 'allow' && decision !== 'block' && decision !== 'ask') throw new Error('Invalid decision')
          next.set(key, { ...current, decision })
        }
        const affected = key === undefined ? [...this.entries.values()] : [this.entries.get(key)!]
        try {
          await this.save(next, key, id)
        } catch (error) {
          if (error instanceof StaleRequest) throw error
          // Do not serve a previously cached Allow after a failed policy change.
          this.failed = true
          for (const k of this.groups.keys()) this.finish(k, 'failed')
          notify.push(...this.entries.values())
          throw new Error('Could not save permissions')
        }
        for (const entry of affected) {
          const decision = next.get(entry.key)?.decision ?? 'ask'
          this.expire(entry.key)
          if (this.groups.has(entry.key)) this.finish(entry.key, decision)
          else this.record(entry, reset ? 'reset' : decision)
          if (decision !== 'allow') notify.push(entry)
        }
        this.entries = next
        this.failed = false
      })
    } finally {
      // Lifecycle callbacks may themselves query policy. Never await them under the queue lock.
      await Promise.all(notify.flatMap(entry => [...this.listeners].map(async listener => listener(resourceSchema.parse(entry)))))
    }
  }

  async apply(action: PermissionAction): Promise<void> {
    await this.change({ ...action })
  }

  async revoke(resource: PermissionResource): Promise<void> {
    await this.change({ action: 'set', key: keyOf(resourceSchema.parse(resource)), decision: 'ask' }, true)
  }

  onRevoke(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  close(): void {
    this.closed = true
    for (const key of this.groups.keys()) this.finish(key, 'closed')
    this.listeners.clear()
  }
}

let current: PermissionBroker | undefined
export function setPermissionBroker(value: PermissionBroker | undefined): void {
  if (current !== value) current?.close()
  current = value
}
export function permissionBroker(): PermissionBroker | undefined { return current }
