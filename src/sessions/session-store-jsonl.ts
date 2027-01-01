import { parseAgentPromptDraft } from '../agent/context/sub-override.ts'
import { isPromptVersion } from '../agent/context/prompt-version.ts'
import { parseExecutionInference } from '../agent/llm-config.ts'
import { ConversationArchive } from './conversation-archive.ts'
import { normalizeWorkExecutorMetadata } from './work-executor-metadata.ts'
import { parseChannelSource, parseServiceGeneration } from '../channels/passive-contract.ts'
import { parseSessionFocus, parseStoredSelfMetadata } from './session-metadata.ts'
import { parseTaskRecord } from './task-record.ts'
import { FreshAutomationStateStore } from './fresh-automation-state.ts'
import { retirementReceiptSchema } from './retirement-contract.ts'
import { join } from 'node:path'
import { automaticWorkSessionSchema } from '../cron/work-dispatch-contract.ts'
import { readStatePool } from './state-read-pool.ts'
import { appendFile, type FileHandle, lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { type BigIntStats, readFile as readFileCallback } from 'node:fs'
import { promisify } from 'node:util'
import { parseSessionName } from './session-name.ts'
import type {
  SessionLogReadOptions,
  SessionState,
  SessionStore,
  StoredMessage,
} from './session-store.ts'
import { streamJsonlLines, streamJsonlObjects } from '../utils/jsonl.ts'
import { safeSessionId } from '../utils/paths.ts'
import { parseAutomationSessionRef } from '../cron/contracts.ts'
import { validateOwnership, OwnershipValidationError } from '../projects/ownership.ts'
import { normalizeInitiativeMetadata } from './initiative-metadata.ts'
import { normalizeStoredTopicSessionFields, parseTopicSessionFields } from './topic-contract.ts'
import { parsePhysicalIdVersion, SessionIdentityError } from './session-identity.ts'
import { parseStoredTeam } from './stored-team.ts'
import { parseWorkPolicy } from './work-policy.ts'
import { RECOVERY_TAIL_BYTES, RECOVERY_TAIL_ROWS, validateAutomationReply, parseFinalReplyTimes, parseContextResetAt, parseDecisionOwner } from './session-store.ts'
import { parseChannelBoundary } from '../channels/integration-contract.ts'

// Keep the asynchronous chunked reader, without creating a FileHandle and
// a chain of promises per pointer file during large directory scans.
const readFile = promisify(readFileCallback)

const MAX_DISPLAY_LOGS = 512

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs
}

function unchanged(a: BigIntStats, b: BigIntStats): boolean {
  return sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

// This is an optional read optimization. A failed probe must neither block a
// write nor turn a successful append into an error that callers might retry.
async function displayStat(path: string): Promise<BigIntStats | undefined> {
  const stat = await lstat(path, { bigint: true }).catch(() => undefined)
  // createSessionLog([]) writes a lone LF, not a record.
  if (stat?.isFile() && stat.size > 1n && stat.size <= Number.MAX_SAFE_INTEGER) return stat
}

async function hasFinalLf(file: FileHandle, size: number): Promise<boolean> {
  const tail = Buffer.alloc(1)
  return size > 0 && (await file.read(tail, 0, 1, size - 1)).bytesRead === 1 && tail[0] === 10
}

async function readStateFile(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function parseStoredState(raw: string): SessionState {
  let value: unknown
  try { value = JSON.parse(raw) }
  catch { throw new OwnershipValidationError('Invalid session state JSON; original data was preserved') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new OwnershipValidationError('Invalid session state metadata')
  }
  const state = normalizeStoredTopicSessionFields(normalizeInitiativeMetadata(
    validateOwnership(value as Record<string, unknown>),
  )) as unknown as SessionState
  if (!isPromptVersion(state.promptVersion)) delete state.promptVersion
  if (state.promptDraft !== undefined) state.promptDraft = parseAgentPromptDraft(state.promptDraft)
  if (state.executionInference !== undefined) state.executionInference = parseExecutionInference(state.executionInference)
  if (typeof state.sessionId !== 'string' || !state.sessionId.trim()) throw new SessionIdentityError('Missing session identity')
  if (state.automaticWork !== undefined) state.automaticWork = automaticWorkSessionSchema.parse(state.automaticWork)
  if (state.task !== undefined) state.task = parseTaskRecord(state.task)
  if (state.focus !== undefined) state.focus = parseSessionFocus(state.focus)
  if (state.generatedTitle !== undefined) state.generatedTitle = parseSessionName(state.generatedTitle)
  if (state.name !== undefined) state.name = parseSessionName(state.name)
  if (state.chatName !== undefined) state.chatName = parseSessionName(state.chatName)
  parsePhysicalIdVersion(state.physicalIdVersion)
  parseContextResetAt(state.contextResetAt)
  parseContextResetAt(state.lastUserMessageAt)
  if (state.finalReplyTimes !== undefined) state.finalReplyTimes = parseFinalReplyTimes(state.finalReplyTimes)
  parseContextResetAt(state.completedAt)
  if (state.retirement !== undefined) retirementReceiptSchema.parse(state.retirement)
  parseServiceGeneration(state.serviceGeneration)
  state.channelSource = parseChannelSource(state.channelSource, state.sessionId, state.projectId, state.channelIdentityMigration)
  parseChannelBoundary(state.channelBoundary)
  parseDecisionOwner(state.decisionOwnerSessionId)
  if (state.workPolicy !== undefined) state.workPolicy = parseWorkPolicy(state.workPolicy)
  if (state.automation !== undefined) state.automation = parseAutomationSessionRef(state.automation)
  validateAutomationReply(state)
  Object.assign(state, parseTopicSessionFields(state))
  if (state.team !== undefined || state.teamParentSessionId !== undefined) state.team = parseStoredTeam(state.sessionId, state)
  return normalizeWorkExecutorMetadata({ ...state, ...parseStoredSelfMetadata(state) })
}

/**
 * JSONL-file-backed session store.
 *
 * Layout under `sessionsDir`:
 * - `<safeKey>.json`  — active state pointer (JSON)
 * - `<sessionId>.jsonl` — append-only session log (one JSON object per line)
 */
export class JsonlSessionStore implements SessionStore {
  declare archiveConversation: NonNullable<SessionStore['archiveConversation']>
  declare queryConversationArchives: NonNullable<SessionStore['queryConversationArchives']>
  declare isConversationArchived: NonNullable<SessionStore['isConversationArchived']>
  declare readArchivedLogRange: NonNullable<SessionStore['readArchivedLogRange']>

  private readonly fileOperations = new Map<string, Promise<unknown>>()
  private readonly displayLogs = new Map<string, { stat: BigIntStats; lineage: string }>()

  private readonly fresh: FreshAutomationStateStore
  constructor(private sessionsDir: string) {
    this.fresh = new FreshAutomationStateStore(sessionsDir, 'jsonl')
    new ConversationArchive(sessionsDir).install(this)
  }
  archiveRevision = () => this.fresh.revision()
  readArchivedState = (id: string) => this.fresh.archived(id)
  queryArchivedStates = (query?: import('./session-store.ts').ArchivedStateQuery) => this.fresh.query(query)
  countArchivedStates = (query?: import('./session-store.ts').ArchivedStateQuery) => this.fresh.count(query)
  archiveFeatureStates = (projectId?: string) => this.fresh.features(projectId)
  archiveState = (state: SessionState) => this.fresh.archive(state)
  listArchiveReferences = () => this.fresh.references()
  close(): void { this.fresh.close() }

  async init(): Promise<void> {
    await mkdir(this.sessionsDir, { recursive: true })
  }

  // ── State management ────────────────────────────────────────────────────

  async getState(sessionKey: string): Promise<SessionState | null> {
    const active = await this.fresh.getActive(sessionKey)
    if (active) return { ...active, ...parseStoredSelfMetadata(active) }
    const raw = await readStateFile(this.statePath(sessionKey))
    return raw === undefined ? null : parseStoredState(raw)
  }

  async saveState(sessionKey: string, state: SessionState): Promise<void> {
    state = { ...state, ...parseStoredSelfMetadata(state) }
    validateAutomationReply(state)
    if (state.statePersistence) {
      if (sessionKey !== state.sessionId) throw new Error('Fresh automation key mismatch')
      if (await readStateFile(this.statePath(sessionKey)) !== undefined) throw new Error('Existing legacy state cannot opt into fresh automation persistence')
      return this.fresh.save(state)
    }
    if (await this.fresh.has(sessionKey)) throw new Error('Fresh automation policy cannot be removed')
    if (state.focus !== undefined) state = { ...state, focus: parseSessionFocus(state.focus) }
    if (state.generatedTitle !== undefined) state = { ...state, generatedTitle: parseSessionName(state.generatedTitle) }
    if (state.name !== undefined) state = { ...state, name: parseSessionName(state.name) }
    if (state.chatName !== undefined) state = { ...state, chatName: parseSessionName(state.chatName) }
    state = normalizeInitiativeMetadata(validateOwnership({ ...state, ownershipVersion: state.ownershipVersion ?? 2 })) as unknown as SessionState
    if (state.automaticWork !== undefined) state.automaticWork = automaticWorkSessionSchema.parse(state.automaticWork)
    if (state.task !== undefined) state.task = parseTaskRecord(state.task)
    parseAutomationSessionRef(state.automation)
    parsePhysicalIdVersion(state.physicalIdVersion)
    parseContextResetAt(state.contextResetAt)
    parseContextResetAt(state.lastUserMessageAt)
    if (state.finalReplyTimes !== undefined) state.finalReplyTimes = parseFinalReplyTimes(state.finalReplyTimes)
    parseContextResetAt(state.completedAt)
    if (state.retirement !== undefined) retirementReceiptSchema.parse(state.retirement)
    parseServiceGeneration(state.serviceGeneration)
    const channelSource = parseChannelSource(state.channelSource, state.sessionId, state.projectId, state.channelIdentityMigration)
    parseChannelBoundary(state.channelBoundary)
    parseDecisionOwner(state.decisionOwnerSessionId)
    state = { ...state, workPolicy: parseWorkPolicy(state.workPolicy) }
    state = { ...state, ...parseTopicSessionFields(state) }
    if (state.team !== undefined || state.teamParentSessionId !== undefined) state.team = parseStoredTeam(state.sessionId, state)
    const contents = JSON.stringify({ ...state, channelSource }, null, 2)
    await this.queueFileOperation(this.statePath(sessionKey), async () => {
      await mkdir(this.sessionsDir, { recursive: true })
      const staging = `${this.statePath(sessionKey)}.${crypto.randomUUID()}.pending`
      try {
        await writeFile(staging, contents)
        await rename(staging, this.statePath(sessionKey))
      } finally {
        await rm(staging, { force: true })
      }
    })
  }

  async listSessions(): Promise<
    Array<
      {
        sessionId: string
        name?: string
        segmentIndex: number
        lastActivityAt?: string
        folderId?: string
        touchedFolderIds?: string[]
        sessionKind?: SessionState['sessionKind']
        topic?: SessionState['topic']
        createdBySessionId?: string
        teamParentSessionId?: string
      }
    >
  > {
    const results: Array<
      {
        sessionId: string
        name?: string
        segmentIndex: number
        lastActivityAt?: string
        folderId?: string
        touchedFolderIds?: string[]
        sessionKind?: SessionState['sessionKind']
        topic?: SessionState['topic']
        createdBySessionId?: string
        teamParentSessionId?: string
      }
    > = []
    try {
      const entries = (await readdir(this.sessionsDir, { withFileTypes: true }))
        .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      const reads = await readStatePool(entries, async entry => {
        try { return { raw: await readStateFile(join(this.sessionsDir, entry.name)) } }
        catch (error) { return { error } }
      })
      for (const read of reads) {
        // Apply I/O and validation errors in directory order, as in the serial reader.
        if ('error' in read) throw read.error
        const raw = read.raw
        if (raw === undefined) continue
        const parsed = parseStoredState(raw)
        results.push({
          sessionId: parsed.sessionId,
          ...(parsed.name !== undefined ? { name: parsed.name } : {}),
          segmentIndex: parsed.segmentIndex ?? 0,
          lastActivityAt: parsed.lastActivityAt,
          folderId: typeof parsed.folderId === 'string' ? parsed.folderId : undefined,
          ...(Array.isArray(parsed.touchedFolderIds) && parsed.touchedFolderIds.length > 0
            ? { touchedFolderIds: parsed.touchedFolderIds.filter((id): id is string => typeof id === 'string' && id.length > 0) }
            : {}),
          ...parseTopicSessionFields(parsed),
        })
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    results.push(...await this.fresh.summaries())
    return results
  }

  async listAllStates(): Promise<Record<string, SessionState>> {
    const result: Record<string, SessionState> = {}
    try {
      const entries = (await readdir(this.sessionsDir, { withFileTypes: true }))
        .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      // Parse as reads complete to interleave validation with I/O. The pool
      // orders both types of failure and returns states in directory order.
      const states = await readStatePool(entries, async entry => {
        const raw = await readStateFile(join(this.sessionsDir, entry.name))
        return raw === undefined ? undefined : parseStoredState(raw)
      })
      for (const state of states) if (state) result[state.sessionId] = state
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    Object.assign(result, await this.fresh.listActive())
    return result
  }

  async deleteState(sessionKey: string): Promise<void> {
    if (await this.fresh.has(sessionKey)) throw new Error('Fresh automation history deletion is not supported')
    await this.queueFileOperation(this.statePath(sessionKey), async () => {
      await rm(this.statePath(sessionKey), { force: true })
    })
  }

  // ── Session log operations ──────────────────────────────────────────────

  async readRecoveryTail(id: string, boundary: (row: Record<string, unknown>) => boolean) {
    await using file = await open(this.logPath(id), 'r').catch(error => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!file) return { rows: [] }
    const stat = await file.stat()
    if (!stat.isFile()) return undefined
    const rows: Record<string, unknown>[] = []
    let offset = stat.size
    let carry: Buffer | undefined
    // Grow backwards on one descriptor. Keep a split record as bytes until
    // its leading newline (or BOF) is found, even across UTF-8 boundaries.
    scan: while (offset > 0) {
      const consumed = stat.size - offset
      const length = Math.min(offset, consumed ? consumed * 3 : 16 * 1024, RECOVERY_TAIL_BYTES - consumed)
      if (!length) return undefined
      offset -= length
      const chunk = Buffer.allocUnsafe(length)
      if ((await file.read(chunk, 0, length, offset)).bytesRead !== length) return undefined
      const buffer = carry ? Buffer.concat([chunk, carry]) : chunk
      let end = buffer.length - 1
      if (buffer[end] !== 10) return undefined
      while (end >= 0) {
        const previous = end ? buffer.lastIndexOf(10, end - 1) : -1
        if (previous < 0 && offset) {
          carry = buffer.subarray(0, end + 1)
          break
        }
        const line = buffer.toString('utf8', previous + 1, end)
        end = previous
        if (!line.trim()) continue
        if (rows.length >= RECOVERY_TAIL_ROWS) return undefined
        let row: Record<string, unknown>
        try { row = JSON.parse(line) } catch { return undefined }
        rows.push(row)
        if (boundary(row)) break scan
      }
    }
    return (await file.stat()).size === stat.size ? { rows: rows.reverse() } : undefined
  }

  // Assumes a single live writer. Stat detects out-of-band changes between
  // operations, not an in-place external rewrite racing the append itself.
  async displayLogVersion(physicalId: string): Promise<{ stamp: string; lineage: string } | undefined> {
    const path = this.logPath(physicalId)
    return this.queueFileOperation(path, async () => {
      const stat = await displayStat(path)
      const previous = this.displayLogs.get(path)
      this.displayLogs.delete(path)
      if (!stat) return undefined
      let lineage: string
      if (previous && unchanged(previous.stat, stat)) {
        lineage = previous.lineage
      } else {
        // Never infer prefix equality from growth. A cold or externally
        // changed file needs both a complete final line and a new lineage.
        try {
          await using file = await open(path, 'r')
          if (!await hasFinalLf(file, Number(stat.size)) || !unchanged(stat, await file.stat({ bigint: true }))) return undefined
        } catch { return undefined }
        lineage = crypto.randomUUID()
      }
      this.rememberDisplayLog(path, stat, lineage)
      // Within a lineage every successful append strictly increases size.
      return { stamp: `${lineage}:${stat.size}`, lineage }
    })
  }

  async *readSessionLog(
    sessionId: string,
    options: SessionLogReadOptions = {},
  ): AsyncIterable<Record<string, unknown>> {
    const filePath = this.logPath(sessionId)
    const { strict, after, position } = options
    if (strict) {
      await using file = await open(filePath, 'r')
      const info = await file.stat()
      if (!info.isFile() || !await hasFinalLf(file, info.size)) {
        throw new Error('Missing or torn session log; repair history before retrying')
      }
    }
    let found = false
    let end: number | undefined
    for await (const obj of streamJsonlObjects<Record<string, unknown>>(filePath, {
      after,
      onLineEnd: position ? cursor => { end = cursor } : undefined,
      onParseError: strict ? () => { throw new Error('Malformed or torn session log; repair history before retrying') } : undefined,
    })) {
      if (strict && (!obj || typeof obj !== 'object' || Array.isArray(obj))) throw new Error('Invalid session log record')
      found = true
      if (end !== undefined) position?.(end)
      yield obj
    }
    if (strict && !after && !found) throw new Error('Missing or empty session log')
  }

  async appendMessages(
    sessionId: string,
    messages: StoredMessage[],
  ): Promise<void> {
    if (messages.length === 0) return
    await mkdir(this.sessionsDir, { recursive: true })
    const filePath = this.logPath(sessionId)
    const lines = messages.map((m) => JSON.stringify(m)).join('\n')
    await this.appendLog(filePath, `${lines}\n`, messages.some(message => message.work_kickoff))
  }

  async createSessionLog(
    sessionId: string,
    events: Record<string, unknown>[],
  ): Promise<void> {
    await mkdir(this.sessionsDir, { recursive: true })
    const filePath = this.logPath(sessionId)
    const lines = events.map((e) => JSON.stringify(e)).join('\n')
    await this.queueFileOperation(filePath, async () => {
      this.displayLogs.delete(filePath)
      await writeFile(filePath, `${lines}\n`)
    })
  }

  async appendRawEvents(
    sessionId: string,
    events: Record<string, unknown>[],
  ): Promise<void> {
    if (events.length === 0) return
    await mkdir(this.sessionsDir, { recursive: true })
    const filePath = this.logPath(sessionId)
    const lines = events.map((e) => JSON.stringify(e)).join('\n')
    await this.appendLog(filePath, `${lines}\n`)
  }

  async deleteSessionLog(sessionId: string): Promise<void> {
    const path = this.logPath(sessionId)
    await this.queueFileOperation(path, async () => {
      this.displayLogs.delete(path)
      await rm(path, { force: true })
    })
  }

  async liveLogStamp(physicalId: string): Promise<string | undefined> {
    const file = await lstat(this.logPath(physicalId), { bigint: true })
    return file.isFile() ? `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}` : undefined
  }

  async countSessionLog(sessionId: string): Promise<number> {
    let count = 0
    for await (const _ of streamJsonlLines(this.logPath(sessionId))) {
      count++
    }
    return count
  }

  async readFirstRecord(sessionId: string): Promise<Record<string, unknown> | null> {
    for await (const obj of streamJsonlObjects<Record<string, unknown>>(this.logPath(sessionId))) {
      return obj
    }
    return null
  }

  // ── Internal helpers ────────────────────────────────────────────────────

  private rememberDisplayLog(path: string, stat: BigIntStats, lineage: string): void {
    this.displayLogs.set(path, { stat, lineage })
    if (this.displayLogs.size > MAX_DISPLAY_LOGS) this.displayLogs.delete(this.displayLogs.keys().next().value!)
  }

  private async appendLog(path: string, lines: string, flush = false): Promise<void> {
    await this.queueFileOperation(path, async () => {
      const previous = this.displayLogs.get(path)
      if (!previous) return appendFile(path, lines, { flush })
      // Invalidate first so a failed or partial write cannot extend a lineage.
      this.displayLogs.delete(path)
      const before = await displayStat(path)
      await appendFile(path, lines, { flush })
      if (!before || !unchanged(previous.stat, before)) return
      const after = await displayStat(path)
      if (after && sameFile(before, after) && after.size === before.size + BigInt(Buffer.byteLength(lines))) {
        this.rememberDisplayLog(path, after, previous.lineage)
      }
    })
  }

  // Windows cannot atomically replace the same state file in parallel. Log
  // probes also need to be ordered with mutations, never observing a partial write.
  private async queueFileOperation<T>(path: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.fileOperations.get(path) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(operation)
    this.fileOperations.set(path, pending)
    try { return await pending }
    finally { if (this.fileOperations.get(path) === pending) this.fileOperations.delete(path) }
  }

  private statePath(sessionKey: string): string {
    return join(this.sessionsDir, `${safeSessionId(sessionKey)}.json`)
  }

  private logPath(sessionId: string): string {
    return join(this.sessionsDir, `${sessionId}.jsonl`)
  }

}
