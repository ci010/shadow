import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join, toNamespacedPath } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'

export const immutableImageSchema = z.string().regex(/^(?:[a-zA-Z0-9._/-]+@)?sha256:[a-f0-9]{64}$/)
export const repositorySchema = z.string().url().refine((value) => {
  const u = new URL(value)
  return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash
}, 'Credential-free HTTPS repository required')

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/)

export const sandboxModeSchema = z.enum(['sandbox', 'host'])
export type LayerFSSandboxMode = z.infer<typeof sandboxModeSchema>

/**
 * LayerFS 2.x immutable resource registration schema.
 *
 * - `store` + `layerfsProject` form the `<store>/<project>` ref.
 * - `machine` selects the LayerFS 2.x machine (`linux-host`, `macos-host`, `docker`, etc.).
 * - `sandboxMode`: `'sandbox'` requires an immutable `image`; `'host'` mounts via `{ host: true }`
 *   without requiring a container image (`macos-host` or non-root Linux `--host`).
 * - `baselineRef` is a 66-hex (or even-length hex) commit ID verified via `commit.get`.
 */
export const resourceSchema = z.object({
  name: identifier,
  runtimeId: identifier,
  store: identifier,
  layerfsProject: identifier,
  machine: identifier,
  sandboxMode: sandboxModeSchema.default('sandbox'),
  baselineRef: z.string().regex(/^(?:[a-f0-9]{2})+$/),
  image: immutableImageSchema.optional(),
  source: z.object({
    repository: repositorySchema,
    commit: z.string().regex(/^[a-f0-9]{40}$/),
  }).strict(),
}).strict().superRefine((value, ctx) => {
  if (value.sandboxMode === 'sandbox' && !value.image) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['image'],
      message: 'An immutable sha256 image reference is required when sandboxMode is "sandbox".',
    })
  }
})

export const resourceRecordSchema = z.object({
  name: identifier,
  runtimeId: identifier,
  store: identifier,
  layerfsProject: identifier,
  machine: identifier,
  sandboxMode: sandboxModeSchema,
  baselineRef: z.string().regex(/^(?:[a-f0-9]{2})+$/),
  image: immutableImageSchema.optional(),
  source: z.object({
    repository: repositorySchema,
    commit: z.string().regex(/^[a-f0-9]{40}$/),
  }).strict(),
  revision: z.string().uuid(),
  projectId: z.string().min(1),
}).strict()

export type LayerFSResourceInput = z.input<typeof resourceSchema>
export type LayerFSResource = z.infer<typeof resourceRecordSchema>

/**
 * Isolated LayerFS 2.x immutable resource catalog stored at
 * `<home>/layerfs-v2-catalog/resources.sqlite`. Legacy v1.1 `layerfs-catalog/`
 * directories are neither read nor modified.
 */
export class LayerFSResourceCatalog {
  private readonly file: string

  constructor(directory: string, readonly projectId: string) {
    if (!projectId) throw new Error('Project ID required')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.file = toNamespacedPath(join(directory, 'resources.sqlite'))
    this.transaction((db) => {
      db.exec(
        'CREATE TABLE IF NOT EXISTS scope (project TEXT PRIMARY KEY); ' +
        'CREATE TABLE IF NOT EXISTS resources (revision TEXT PRIMARY KEY, document TEXT NOT NULL); ' +
        'CREATE TABLE IF NOT EXISTS resource_workspaces (binding TEXT PRIMARY KEY)',
      )
      const rows = db.prepare('SELECT project FROM scope').all()
      if (rows.length && (rows.length !== 1 || rows[0]!.project !== projectId)) {
        throw new Error('Resource catalog belongs to another Project')
      }
      if (!rows.length) {
        db.prepare('INSERT INTO scope VALUES (?)').run(projectId)
      }
    })
  }

  private transaction<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(this.file)
    try {
      db.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE')
      const result = fn(db)
      db.exec('COMMIT')
      return result
    } finally {
      db.close()
    }
  }

  private read<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(this.file, { readOnly: true })
    try {
      return fn(db)
    } finally {
      db.close()
    }
  }

  private decode(row: Record<string, unknown> | undefined): LayerFSResource {
    if (!row) throw new Error('Unknown resource ID')
    const value = resourceRecordSchema.parse(JSON.parse(String(row.document)))
    if (value.projectId !== this.projectId || value.revision !== row.revision) {
      throw new Error('Invalid resource identity')
    }
    return value
  }

  register(input: LayerFSResourceInput): LayerFSResource {
    const parsed = resourceSchema.parse(input)
    const value = resourceRecordSchema.parse({
      ...parsed,
      revision: randomUUID(),
      projectId: this.projectId,
    })
    return this.transaction((db) => {
      db.prepare('INSERT INTO resources VALUES (?, ?)').run(value.revision, JSON.stringify(value))
      return value
    })
  }

  bindWorkspace(binding: string): void {
    this.transaction((db) => {
      db.prepare('INSERT OR IGNORE INTO resource_workspaces VALUES (?)').run(binding)
    })
  }

  hasWorkspace(binding: string): boolean {
    return this.read((db) => !!db.prepare('SELECT binding FROM resource_workspaces WHERE binding = ?').get(binding))
  }

  get(id: string): LayerFSResource {
    return this.read((db) => this.decode(db.prepare('SELECT * FROM resources WHERE revision = ?').get(id)))
  }

  list(): LayerFSResource[] {
    return this.read((db) => db.prepare('SELECT * FROM resources ORDER BY rowid').all().map((row) => this.decode(row)))
  }
}
