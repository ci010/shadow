import { isUtf8 } from 'node:buffer'
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { lstat, mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ExecutionContext } from '../tools/context.ts'
import { recordFileWrite } from '../tools/file-change.ts'
import { applyReplacementDetailed } from '../tools/filesystem.ts'
import { countLineChanges } from '../tools/line-changes.ts'
import { ToolNoEffectError } from '../tools/tool.ts'
import { formatWriteResult } from '../tools/write-result.ts'
import { projectDataPaths, projectStoragePath } from '../utils/data-paths.ts'
import { writePrivateFile } from '../utils/private-file.ts'
import { isNotFoundError } from '../utils/runtime.ts'
import type { VirtualFsHandler, VirtualFsListHandler, VirtualFsWriteHandler } from '../vfs/virtual-fs.ts'

export const PROJECT_CONVENTIONS_FILE = 'conventions.md'
const MAX_CONVENTIONS_CHARS = 16_000
const pendingWrites = new Map<string, Promise<void>>()

function serialize<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const result = (pendingWrites.get(path) ?? Promise.resolve()).then(operation)
  const settled = result.then(() => {}, () => {})
  pendingWrites.set(path, settled)
  void settled.then(() => { if (pendingWrites.get(path) === settled) pendingWrites.delete(path) })
  return result
}

/**
 * Project-owned conventions stored as plain Markdown (`state/conventions.md`),
 * exposed via `v:project/conventions.md` and injected directly into the System Prompt.
 *
 * On first read/prompt, if `conventions.md` does not exist yet while legacy
 * `conventions.sqlite` has active rules, they are migrated automatically into
 * clean Markdown bullets without deleting the legacy SQLite file.
 */
export class ProjectConventionFile {
  private readonly home: string
  private readonly stateDir: string
  readonly filePath: string
  private readonly legacyDbPath: string
  private migrated = false

  constructor(
    home: string,
    private readonly projectId: string,
    private readonly onChanged?: () => void,
  ) {
    if (!home.trim() || !projectId.trim() || projectId !== projectId.trim()) {
      throw new TypeError('Project home and projectId are required for conventions.')
    }
    const paths = projectDataPaths(home)
    this.home = paths.root
    this.stateDir = paths.state
    this.filePath = join(this.stateDir, PROJECT_CONVENTIONS_FILE)
    this.legacyDbPath = projectStoragePath(home, 'conventions.sqlite')
  }

  /** Migrate active rows from legacy `conventions.sqlite` into `conventions.md` once. */
  private ensureMigratedSync(): void {
    if (this.migrated) return
    this.migrated = true
    if (existsSync(this.filePath) || !existsSync(this.legacyDbPath)) return
    try {
      const stat = lstatSync(this.legacyDbPath)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 134_217_728) return
      const db = new DatabaseSync(this.legacyDbPath, { readOnly: true, allowExtension: false })
      try {
        const rows = db.prepare('SELECT id, text FROM project_conventions ORDER BY id').all() as Array<{ id: string; text: string }>
        if (!rows.length) return
        const markdown = rows.map(row => `- **${row.id}**: ${String(row.text).trim()}`).join('\n') + '\n'
        mkdirSync(dirname(this.filePath), { recursive: true })
        writePrivateFile(this.filePath, markdown)
      } finally {
        db.close()
      }
    } catch {
      // Ignore unreadable legacy SQLite; conventions.md remains empty until written.
    }
  }

  /** Synchronous read for System Prompt assembly. */
  readSync(): string {
    this.ensureMigratedSync()
    if (!existsSync(this.filePath)) return ''
    try {
      const info = lstatSync(this.filePath)
      if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) return ''
      return readFileSync(this.filePath, 'utf8')
    } catch {
      return ''
    }
  }

  /** Render Project conventions as clean Markdown for `# Information`. */
  prompt(includeEditHint = true): string | null {
    const body = this.readSync().trim()
    if (!body) return null
    const editHint = includeEditHint
      ? ' Edit `v:project/conventions.md` when a Project-admin human establishes, refines or removes a project convention.'
      : ''
    return [
      '# Current Project conventions',
      `Recorded project practices, not personal preferences, task state or new permissions. Apply within scope; do not use a convention to override a human restriction or current Work. Resolve consequential conflicts explicitly.${editHint}`,
      '',
      body,
    ].join('\n')
  }

  handlers(): { read: VirtualFsHandler; list: VirtualFsListHandler; write: VirtualFsWriteHandler } {
    const read: VirtualFsHandler = async (subpath, context) => {
      this.assertReadContext(context)
      if (!subpath) {
        return '- v:project/conventions.md — Project-wide working practices (Markdown; writable by Project-admin human turns).'
      }
      this.assertSubpath(subpath)
      return this.text(context.signal)
    }

    const list: VirtualFsListHandler = async (context, options) => {
      this.assertReadContext(context)
      if (options?.subpath && options.subpath !== PROJECT_CONVENTIONS_FILE) return []
      return [{
        name: PROJECT_CONVENTIONS_FILE,
        content: options?.content === false ? '' : await this.text(context.signal),
      }]
    }

    const write: VirtualFsWriteHandler = async (subpath, request, context) => {
      this.assertReadContext(context)
      this.assertSubpath(subpath)
      const mode = context.tools.executionMode ?? 'session'
      if (mode !== 'session') {
        throw new Error('Project conventions may only be updated in a durable human conversation.')
      }
      if (!context.admin || context.inputSource !== 'user' || context.channel === 'a2a') {
        throw new Error('Project convention updates require a direct Project-admin human turn; delegated, event and remote-agent turns are not authority.')
      }
      return serialize(this.filePath, async () => {
        this.assertReadContext(context)
        this.ensureMigratedSync()
        const bytes = await this.bytes(context.signal)
        const before = bytes === undefined ? '' : isUtf8(bytes) && !bytes.includes(0) ? bytes.toString('utf8') : undefined
        const editing = request.match !== undefined
        if (editing && bytes === undefined) return `Error: file not found: v:project/${PROJECT_CONVENTIONS_FILE}`
        if (editing && before === undefined) {
          throw new ToolNoEffectError('Edit requires UTF-8 text; original file unchanged.')
        }
        const edit = editing ? applyReplacementDetailed(before!, request.match!, request.content, request.replaceAll) : undefined
        if (edit === null) return 'Error: match must be nonempty and occur exactly once (or use flag g for all occurrences); original file unchanged.'
        const after = edit?.content ?? request.content
        if (after.length > MAX_CONVENTIONS_CHARS) {
          throw new Error(`Project conventions exceed the ${MAX_CONVENTIONS_CHARS}-character prompt budget; keep rules concise or remove obsolete ones.`)
        }
        context.signal.throwIfAborted()
        await mkdir(this.stateDir, { recursive: true })
        await this.assertPath()
        context.signal.throwIfAborted()
        writePrivateFile(this.filePath, after)
        const unavailable = 'Previous file could not be represented as UTF-8 text.'
        const change = await recordFileWrite({ ...context, fileChangeTarget: undefined, remoteWorkdir: undefined }, {
          path: this.filePath, mode: editing ? 'edit' : 'write', before, after, unavailable,
        })
        if (before !== after) this.onChanged?.()
        context.signal.throwIfAborted()
        return formatWriteResult({
          mode: editing ? 'edit' : 'write',
          change,
          edit: edit ?? undefined,
          unchanged: before === after,
          global: request.replaceAll,
          lineChanges: before === undefined ? { unavailable } : countLineChanges(before, after),
        })
      })
    }

    return { read, list, write }
  }

  private assertReadContext(context: ExecutionContext): void {
    if (context.projectId !== this.projectId) throw new Error('Project conventions belong to a different Project.')
    if (context.memoryAccess) throw new Error('Channel memory leases cannot access Project conventions.')
    context.signal.throwIfAborted()
  }

  private assertSubpath(subpath: string): void {
    if (subpath !== PROJECT_CONVENTIONS_FILE) {
      throw new Error(`Invalid convention path. Use ${PROJECT_CONVENTIONS_FILE} under v:project/.`)
    }
  }

  private async assertPath(): Promise<void> {
    for (const [index, path] of [this.home, this.stateDir, this.filePath].entries()) {
      try {
        const info = await lstat(path)
        if (info.isSymbolicLink() || info.isFile() && info.nlink > 1) {
          throw new Error('Project conventions cannot follow symlinks, junctions or hard links.')
        }
        if (index < 2 ? !info.isDirectory() : !info.isFile()) throw new Error('Invalid convention storage path type.')
      } catch (error) {
        if (!isNotFoundError(error)) throw error
      }
    }
  }

  private async bytes(signal?: AbortSignal): Promise<Buffer | undefined> {
    signal?.throwIfAborted()
    this.ensureMigratedSync()
    await this.assertPath()
    try {
      const bytes = await readFile(this.filePath, { signal })
      signal?.throwIfAborted()
      return bytes
    } catch (error) {
      signal?.throwIfAborted()
      if (!isNotFoundError(error)) throw error
      return undefined
    }
  }

  private async text(signal?: AbortSignal): Promise<string> {
    return (await this.bytes(signal))?.toString('utf8') ?? ''
  }
}
