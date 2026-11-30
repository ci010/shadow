import { createHash, randomUUID, createPrivateKey, sign } from 'node:crypto'
import { z } from 'zod'
import { encodeJson } from '../script-runtime/json-boundary.ts'

export const SdkCapabilities = z.object({
  secrets: z.array(z.object({ secretRef: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/), modules: z.array(z.string().min(1).max(256)).min(1).max(64) }).strict()).max(32).default([]),
  sensitiveCache: z.array(z.string().min(1).max(256)).max(64).default([]),
}).strict()
export type SdkCapabilities = z.infer<typeof SdkCapabilities>
const key = z.string().min(1).max(256)
const ttl = z.number().int().min(1).max(3_600_000)
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** Host memory only. Entries and singleflight reservations never enter receipts or disk. */
export class BotSensitiveCache {
  private entries = new Map<string, { key: string; scope: string; value: unknown; expires: number }>()
  /** Metadata only; never clone or serialize cached values. Scope is an opaque digest. */
  list(): { id: string; key: string; scope: string; expiresAt: number }[] {
    this.prune()
    return [...this.entries].map(([id, entry]) => ({ id, key: entry.key, scope: entry.scope, expiresAt: entry.expires })).sort((a, b) => a.key.localeCompare(b.key))
  }
  delete(id: string): void {
    this.entries.delete(id)
    this.pending.get(id)?.release()
    this.pending.delete(id)
  }
  private pending = new Map<string, { owner: string; done: Promise<void>; release(): void }>()
  constructor(private readonly now = Date.now, private readonly capacity = 512) {}
  private closed = false
  close(): void {
    this.closed = true
    this.entries.clear()
    for (const active of this.pending.values()) active.release()
    this.pending.clear()
  }
  private prune() { for (const [k, v] of this.entries) if (v.expires <= this.now()) this.entries.delete(k) }
  async call(scope: string, operation: string, input: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted()
    if (this.closed) throw new Error('Sensitive cache is closed')
    this.prune()
    const k = digest([scope, key.parse(input.key)])
    if (operation === 'invalidate') {
      z.object({ key }).strict().parse(input)
      this.entries.delete(k); this.pending.get(k)?.release(); this.pending.delete(k)
      return null
    }
    if (operation === 'get' || operation === 'acquire') {
      z.object({ key }).strict().parse(input)
      for (;;) {
        signal.throwIfAborted()
        if (this.closed) throw new Error('Sensitive cache is closed')
        const cached = this.entries.get(k)
        if (cached && cached.expires > this.now()) return { hit: true, value: structuredClone(cached.value) }
        if (operation === 'get') return { hit: false }
        const active = this.pending.get(k)
        if (!active) break
        await new Promise<void>((resolve, reject) => {
          const abort = () => { cleanup(); reject(new Error('Sensitive cache wait aborted')) }
          const cleanup = () => signal.removeEventListener('abort', abort)
          signal.addEventListener('abort', abort, { once: true })
          void active.done.then(() => { cleanup(); resolve() })
          if (signal.aborted) abort()
        })
      }
      if (this.pending.size >= this.capacity) throw new Error('Sensitive cache busy')
      const owner = randomUUID()
      let release!: () => void
      const done = new Promise<void>(resolve => { release = resolve })
      this.pending.set(k, { owner, done, release })
      return { hit: false, owner }
    }
    const parsed = z.object({ key, owner: z.string().uuid().optional(), value: z.unknown().optional(), ttlMs: ttl.optional(), refreshBeforeMs: z.number().int().min(0).optional() }).strict().parse(input)
    const active = this.pending.get(k)
    if (operation === 'release') {
      if (active && active.owner === parsed.owner) { active.release(); this.pending.delete(k) }
      return null
    }
    if (operation !== 'set' || parsed.value === undefined || parsed.ttlMs === undefined) throw new Error('Invalid sensitive cache operation')
    if (parsed.owner && active?.owner !== parsed.owner) throw new Error('Sensitive cache reservation expired')
    const text = encodeJson(parsed.value, 'sensitive value')
    if (Buffer.byteLength(text) > 65_536) throw new Error('Sensitive cache value exceeds bound')
    if ((parsed.refreshBeforeMs ?? 0) >= parsed.ttlMs) throw new Error('Invalid refresh interval')
    this.prune()
    if (!this.entries.has(k) && this.entries.size >= this.capacity) this.entries.delete(this.entries.keys().next().value!)
    this.entries.set(k, { key: parsed.key, scope, value: JSON.parse(text), expires: this.now() + parsed.ttlMs - (parsed.refreshBeforeMs ?? 0) })
    active?.release(); this.pending.delete(k)
    return null
  }
  /** Always called when the owning child exits, including cancellation/failure. */
  release(scope: string, input: { key: string; owner: string }): void {
    const k = digest([scope, input.key]); const active = this.pending.get(k)
    if (active?.owner === input.owner) { active.release(); this.pending.delete(k) }
  }
}

export interface SensitiveSdkOptions {
  projectId: string; botId: string; bindingKey: string; revision: string
  capabilities: SdkCapabilities
  resolveSecret(ref: string): Promise<string | undefined>
  credentialVersion(ref: string): Promise<string | undefined>
  cache: BotSensitiveCache
}

export async function credentialScope(options: SensitiveSdkOptions, module: string): Promise<string> {
  const refs = options.capabilities.secrets.filter(grant => grant.modules.includes(module)).map(grant => grant.secretRef).sort()
  const versions = await Promise.all(refs.map(async ref => {
    const version = await options.credentialVersion(ref)
    if (!version) throw new Error('Credential unavailable')
    return [ref, version]
  }))
  return digest([options.projectId, options.botId, options.bindingKey, options.revision, module, versions])
}

/** Generic RSA signature primitive. Key/data stay inside the restricted invocation's capability boundary. */
export function sdkSign(input: Record<string, unknown>): string {
  const value = z.object({ algorithm: z.literal('RS256'), privateKey: z.string().max(16_384), data: z.string().max(65_536) }).strict().parse(input)
  const key = createPrivateKey(value.privateKey)
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error('RSA key required')
  return sign('RSA-SHA256', Buffer.from(value.data), key).toString('base64url')
}
