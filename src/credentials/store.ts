import { createPrivateKey, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { writePrivateFile } from '../config/store.ts'

const nameSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)
const valueSchema = z.string().min(1).max(16_384).refine(value => {
  if (!/[\x00-\x1f\x7f]/.test(value)) return true
  // Multiline is exclusively a well-formed private PEM, not arbitrary header text.
  if (!/^-----BEGIN (RSA |EC |)PRIVATE KEY-----\r?\n[\s\S]+\r?\n-----END (RSA |EC |)PRIVATE KEY-----\r?\n?$/.test(value) || /[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/.test(value)) return false
  try { createPrivateKey(value); return true } catch { return false }
}, 'Credential must be single-line text or a valid private PEM key')
export function isCredentialValue(value: unknown): value is string { return valueSchema.safeParse(value).success }
const documentSchema = z.object({ version: z.literal(1), values: z.record(nameSchema, valueSchema) }).strict()

/** Host-owned storage. Only explicitly authorized SDK modules receive raw values; models do not. */
export class CredentialStore {
  private readonly path: string
  private values: Record<string, string>
  private readonly versions = new Map<string, string>()
  /** Opaque process-local epoch; re-saving identical bytes also invalidates derived credentials. */
  version(name: string): string | undefined {
    if (!this.resolve(name)) return undefined
    if (!this.versions.has(name)) this.versions.set(name, randomUUID())
    return this.versions.get(name)!
  }

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.path = join(directory, 'credentials.json')
    try {
      this.values = documentSchema.parse(JSON.parse(readFileSync(this.path, 'utf8'))).values
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Could not load Project credentials; repair the credential store before starting.', { cause: error })
      this.values = {}
    }
  }

  names(): string[] { return Object.keys(this.values).sort() }

  resolve(name: string): string | undefined {
    nameSchema.parse(name)
    return Object.hasOwn(this.values, name) ? this.values[name] : undefined
  }

  put(name: string, value: string): void {
    nameSchema.parse(name)
    valueSchema.parse(value)
    const next = { ...this.values, [name]: value }
    writePrivateFile(this.path, JSON.stringify({ version: 1, values: next }))
    this.values = next
    this.versions.set(name, randomUUID())
  }

  delete(name: string): void {
    nameSchema.parse(name)
    const next = { ...this.values }
    delete next[name]
    writePrivateFile(this.path, JSON.stringify({ version: 1, values: next }))
    this.values = next
    this.versions.set(name, randomUUID())
  }
}
