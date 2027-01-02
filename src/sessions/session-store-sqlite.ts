import { parseAgentPromptDraft } from '../agent/context/sub-override.ts'
import { isPromptVersion } from '../agent/context/prompt-version.ts'
import { parseExecutionInference } from '../agent/llm-config.ts'
import { ConversationArchive } from './conversation-archive.ts'
import { normalizeWorkExecutorMetadata } from './work-executor-metadata.ts'
import { parseChannelSource, parseServiceGeneration } from '../channels/passive-contract.ts'
import { automaticWorkSessionSchema } from '../cron/work-dispatch-contract.ts'
import { parseSessionFocus, parseStoredSelfMetadata } from './session-metadata.ts'
import { parseTaskRecord } from './task-record.ts'
import { FreshAutomationStateStore } from './fresh-automation-state.ts'
import { retirementReceiptSchema } from './retirement-contract.ts'
import { DatabaseSync as Database } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { transaction } from '../utils/sqlite.ts'
import { initializeSessionSchema, LOG_BY_PHYSICAL, SqliteLogWriter } from './sqlite-log.ts'
import type {
  SessionConfig,
  SessionLogReadOptions,
  SessionParent,
  SessionState,
  SessionStore,
  StoredMessage,
} from './session-store.ts'
import { parseWorkdirRef } from './locality.ts'
import { isExecutionMode } from './execution-mode.ts'
import { RECOVERY_TAIL_BYTES, RECOVERY_TAIL_ROWS, validateAutomationReply, parseFinalReplyTimes, parseSessionRecovery, parseContextResetAt, ContextResetMetadataError, parseDecisionOwner, DecisionOwnerMetadataError } from './session-store.ts'
import { parseAutomationSessionRef } from '../cron/contracts.ts'
import { normalizeInitiativeMetadata, parseInitiativeId, InitiativeMetadataError } from './initiative-metadata.ts'
import { validateOwnership, OwnershipValidationError } from '../projects/ownership.ts'
import { normalizeStoredTopicSessionFields, parseTopicSessionFields, TopicMetadataError } from './topic-contract.ts'
import { ownsPhysicalSegment, parsePhysicalIdVersion } from './session-identity.ts'
import { parseSessionName, SessionNameError } from './session-name.ts'
import { parseStoredTeam } from './stored-team.ts'
import { parseWorkPolicy, WorkPolicyError } from './work-policy.ts'
import { parseChannelBoundary, ChannelBoundaryMetadataError } from '../channels/integration-contract.ts'

const MAX_RETRIES = 3
const BASE_DELAY_MS = 50
const PROTOTYPE_VERSION = 1
const LOG_PAGE_ROWS = 256
const LOG_PAGE_CHARS = 256 * 1024
const LOG_SLICE_MS = 4

type SessionMetadata = Omit<
  SessionState,
  'sessionId' | 'segmentIndex' | 'lastActivityAt' | 'lastKnownTokens'
>

interface SessionPrototypeV1 {
  version: 1
  metadata: SessionMetadata & Record<string, unknown>
}

const SESSION_METADATA_KEYS = new Set<keyof SessionMetadata>([
  'lastUserMessageAt',
  'finalReplyTimes',
  'executionInference',
  'retirement',
  'channelBoundary',
  'channelSource',
  'channelIdentityMigration',
  'serviceGeneration',
  'workPolicy',
  'automaticWork',
  'name',
  'focus',
  'sessionNotes',
  'followUp',
  'sessionFollowUp',
  'generatedTitle',
  'exposureId',
  'realtimeHub',
  'chatName',
  'physicalIdVersion',
  'sessionKind',
  'topic',
  'createdBySessionId',
  'teamParentSessionId',
  'team',
  'topicRequestHash',
  'decisionOwnerSessionId',
  'ownershipVersion',
  'automation',
  'automationReplyTo',
  'automationVersion',
  'projectId',
  'config',
  'parent',
  'workspaceRoot',
  'workdir',
  'agentType',
  'initiativeId',
  'folderId',
  'touchedFolderIds',
  'workingContext',
  'reportTo',
  'originUser',
  'promptVersion',
  'subDraft',
  'promptDraft',
  'description',
  'children',
  'preloadTools',
  'mode',
  'executionStatus',
  'recovery',
  'contextResetAt',
  'executionId',
  'parentSessionId',
  'executionKey',
  'parentToolCallId',
  'completionReported',
  'task',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSessionParent(value: unknown): value is SessionParent {
  return isRecord(value) && typeof value.id === 'string' &&
    (value.physicalId === undefined || typeof value.physicalId === 'string') &&
    (value.index === undefined || typeof value.index === 'number')
}

function isPreloadTools(
  value: unknown,
): value is Record<string, string[]> {
  return isRecord(value) &&
    Object.values(value).every((args) =>
      Array.isArray(args) && args.every((arg) => typeof arg === 'string')
    )
}

function parseMetadata(sessionId: string, value: unknown): SessionMetadata | null {
  if (!isRecord(value)) return null
  value = normalizeStoredTopicSessionFields(normalizeInitiativeMetadata(validateOwnership(value)))
  if (!isRecord(value)) return null

  const metadata: SessionMetadata = { ownershipVersion: 2, ...parseTopicSessionFields(value), ...parseStoredSelfMetadata(value) }
  if (value.team !== undefined || value.teamParentSessionId !== undefined) metadata.team = parseStoredTeam(sessionId, value)
  if (value.lastUserMessageAt !== undefined) metadata.lastUserMessageAt = parseContextResetAt(value.lastUserMessageAt)
  if (value.finalReplyTimes !== undefined) metadata.finalReplyTimes = parseFinalReplyTimes(value.finalReplyTimes)
  if (value.retirement !== undefined) metadata.retirement = retirementReceiptSchema.parse(value.retirement)
  if (value.serviceGeneration !== undefined) metadata.serviceGeneration = parseServiceGeneration(value.serviceGeneration)
  if (value.channelIdentityMigration !== undefined) {
    if (value.channelIdentityMigration !== 1) throw new Error('Invalid channel identity migration marker')
    metadata.channelIdentityMigration = 1
  }
  if (value.channelSource !== undefined) metadata.channelSource = parseChannelSource(value.channelSource)
  if (value.channelBoundary !== undefined) metadata.channelBoundary = parseChannelBoundary(value.channelBoundary)
  if (value.automaticWork !== undefined) metadata.automaticWork = automaticWorkSessionSchema.parse(value.automaticWork)
  if (value.workPolicy !== undefined) metadata.workPolicy = parseWorkPolicy(value.workPolicy)
  if (value.focus !== undefined) metadata.focus = parseSessionFocus(value.focus)
  if (value.name !== undefined) metadata.name = parseSessionName(value.name)
  if (value.generatedTitle !== undefined) metadata.generatedTitle = parseSessionName(value.generatedTitle)
  if (typeof value.exposureId === 'string') metadata.exposureId = value.exposureId
  if (value.realtimeHub === true) metadata.realtimeHub = true
  if (value.chatName !== undefined) metadata.chatName = parseSessionName(value.chatName)
  if (value.decisionOwnerSessionId !== undefined) metadata.decisionOwnerSessionId = parseDecisionOwner(value.decisionOwnerSessionId)
  if (value.physicalIdVersion !== undefined) metadata.physicalIdVersion = parsePhysicalIdVersion(value.physicalIdVersion)
  if (value.automation !== undefined) metadata.automation = parseAutomationSessionRef(value.automation)
  if (value.automationReplyTo !== undefined) {
    if (typeof value.automationReplyTo !== 'string') throw new TypeError('Invalid automation reply origin')
    metadata.automationReplyTo = value.automationReplyTo
  }
  if (value.automationVersion === 1) metadata.automationVersion = 1
  if (value.recovery !== undefined) metadata.recovery = parseSessionRecovery(value.recovery)
  if (value.contextResetAt !== undefined) metadata.contextResetAt = parseContextResetAt(value.contextResetAt)
  if (value.task !== undefined) metadata.task = parseTaskRecord(value.task)
  if (value.completedAt !== undefined) metadata.completedAt = parseContextResetAt(value.completedAt)
  if (typeof value.completed === 'boolean') metadata.completed = value.completed
  if (typeof value.completionReported === 'boolean') metadata.completionReported = value.completionReported
  if (isExecutionMode(value.mode)) metadata.mode = value.mode
  if (['pending', 'running', 'waiting', 'completed', 'failed', 'cancelled'].includes(String(value.executionStatus))) {
    metadata.executionStatus = value.executionStatus as SessionState['executionStatus']
  }
  if (value.executionInference !== undefined) metadata.executionInference = parseExecutionInference(value.executionInference)
  if (isRecord(value.config)) metadata.config = value.config as SessionConfig
  if (isPromptVersion(value.promptVersion)) metadata.promptVersion = value.promptVersion
  if (isRecord(value.subDraft) && typeof value.subDraft.revision === 'string' && typeof value.subDraft.markdown === 'string') {
    metadata.subDraft = { revision: value.subDraft.revision, markdown: value.subDraft.markdown }
  }
  if (value.promptDraft !== undefined) metadata.promptDraft = parseAgentPromptDraft(value.promptDraft)
  if (isSessionParent(value.parent)) metadata.parent = value.parent
  const workdir = parseWorkdirRef(value.workdir)
  if (workdir) metadata.workdir = workdir

  for (
    const key of [
      'projectId',
      'workspaceRoot',
      'agentType',
      'initiativeId',
      'folderId',
      'workingContext',
      'reportTo',
      'originUser',
      'description',
      'executionId',
      'parentSessionId',
      'executionKey',
      'parentToolCallId',
    ] as const
  ) {
    if (typeof value[key] === 'string') metadata[key] = value[key]
  }
  if (value.parentSessionId === null) metadata.parentSessionId = null

  if (
    Array.isArray(value.children) &&
    value.children.every((child) => typeof child === 'string')
  ) {
    metadata.children = value.children
  }
  if (Array.isArray(value.touchedFolderIds)) {
    const valid = value.touchedFolderIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    if (valid.length > 0) metadata.touchedFolderIds = [...new Set(valid)]
  }
  if (isPreloadTools(value.preloadTools)) {
    metadata.preloadTools = value.preloadTools
  }

  return metadata
}

/**
 * Retry a synchronous SQLite operation with exponential backoff.
 * Targets transient errors like SQLITE_BUSY (WAL contention).
 * Yields the event loop between retries via `setTimeout`.
 */
async function withRetry<T>(label: string, fn: () => T): Promise<T> {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      return fn()
    } catch (err) {
      const isBusy = err instanceof Error &&
        (err.message.includes('SQLITE_BUSY') ||
          err.message.includes('database is locked'))
      if (!isBusy || attempt === MAX_RETRIES) {
        console.error(
          `[sqlite-store] ${label} failed after ${attempt + 1} attempt(s):`,
          err,
        )
        throw err
      }
      const delay = BASE_DELAY_MS * 2 ** attempt
      console.warn(
        `[sqlite-store] ${label} SQLITE_BUSY, retry ${
          attempt + 1
        }/${MAX_RETRIES} in ${delay}ms`,
      )
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
  throw new Error('unreachable')
}

/**
 * SQLite-backed session store.
 *
 * Stores all session state and log data in a single SQLite database file
 * (`sessions.db`) under the sessions directory.
 *
 * Tables:
 * - `session_states` — one row per logical session key
 * - `session_segments` — one integer key per physical ID
 * - `session_logs`   — ordered raw records for each segment
 *
 * Write operations use `withRetry` to handle transient SQLITE_BUSY errors
 * with exponential backoff, keeping retry logic inside the store layer.
 */
export class SqliteSessionStore implements SessionStore {
  declare archiveConversation: NonNullable<SessionStore['archiveConversation']>
  declare queryConversationArchives: NonNullable<SessionStore['queryConversationArchives']>
  declare isConversationArchived: NonNullable<SessionStore['isConversationArchived']>
  declare readArchivedLogRange: NonNullable<SessionStore['readArchivedLogRange']>

  private db: Database
  private prototypeMetadataExtras = new Map<string, Record<string, unknown>>()
  private stmtGetState: ReturnType<Database['prepare']>
  private stmtGetAllStates: ReturnType<Database['prepare']>
  private stmtRecoveryTail: ReturnType<Database['prepare']>
  private stmtReceipt: ReturnType<Database['prepare']>
  private stmtUpsertState: ReturnType<Database['prepare']>
  private stmtListSessions: ReturnType<Database['prepare']>
  private stmtDeleteState: ReturnType<Database['prepare']>
  private readonly writer: SqliteLogWriter
  private stmtLiveLogStamp: ReturnType<Database['prepare']>
  readonly searchableLogVersions = true
  private readonly displayConnection = randomUUID()
  private stmtDisplayVersion: ReturnType<Database['prepare']>
  private stmtLogPage: ReturnType<Database['prepare']>
  private stmtDeleteLog: ReturnType<Database['prepare']>
  private stmtCountLog: ReturnType<Database['prepare']>
  private stmtReadFirstLog: ReturnType<Database['prepare']>

  private readonly fresh: FreshAutomationStateStore
  archiveRevision = () => this.fresh.revision()
  readArchivedState = (id: string) => this.fresh.archived(id)
  queryArchivedStates = (query?: import('./session-store.ts').ArchivedStateQuery) => this.fresh.query(query)
  countArchivedStates = (query?: import('./session-store.ts').ArchivedStateQuery) => this.fresh.count(query)
  archiveFeatureStates = (projectId?: string) => this.fresh.features(projectId)
  archiveState = (state: SessionState) => this.fresh.archive(state)
  listArchiveReferences = () => this.fresh.references()

  constructor(sessionsDir: string, options: { readOnly?: boolean } = {}) {
    this.fresh = new FreshAutomationStateStore(sessionsDir, 'sqlite', options.readOnly)
    const dbPath = join(sessionsDir, 'sessions.db')
    const dir = dirname(dbPath)
    if (!options.readOnly && dir && dir !== '.') mkdirSync(dir, { recursive: true })

    this.db = new Database(dbPath, { readOnly: options.readOnly ?? false })
    try {
      initializeSessionSchema(this.db, options.readOnly ?? false)
      // ── Prepared statements ──
      this.stmtGetState = this.db.prepare(
        'SELECT key, segment_count, last_activity_at, last_known_tokens, prototype FROM session_states WHERE key = ?',
      )
      this.stmtRecoveryTail = this.db.prepare(`SELECT data FROM session_logs WHERE ${LOG_BY_PHYSICAL} ORDER BY seq DESC`)
      this.stmtReceipt = this.db.prepare('SELECT physical_id FROM session_logs JOIN session_segments ON id = segment_id WHERE receipt = ?')
      this.stmtGetAllStates = this.db.prepare(
        'SELECT key, segment_count, last_activity_at, last_known_tokens, prototype FROM session_states',
      )
      this.stmtUpsertState = this.db.prepare(`
        INSERT INTO session_states (key, segment_count, last_activity_at, last_known_tokens, prototype)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          segment_count = excluded.segment_count,
          last_activity_at = excluded.last_activity_at,
          last_known_tokens = excluded.last_known_tokens,
          prototype = excluded.prototype
      `)
      this.stmtListSessions = this.db.prepare(
        'SELECT key, segment_count, last_activity_at, last_known_tokens, prototype FROM session_states',
      )
      this.stmtDeleteState = this.db.prepare(
        'DELETE FROM session_states WHERE key = ?',
      )
      this.writer = new SqliteLogWriter(this.db)
      this.stmtLiveLogStamp = this.db.prepare(
        `SELECT seq FROM session_logs WHERE ${LOG_BY_PHYSICAL} ORDER BY seq DESC LIMIT 1`,
      )
      // Two index seeks and the external change counter in one SQLite snapshot.
      this.stmtDisplayVersion = this.db.prepare(`
        SELECT data_version,
          (SELECT seq FROM session_logs WHERE segment_id = s.id ORDER BY seq LIMIT 1) AS first_seq,
          (SELECT seq FROM session_logs WHERE segment_id = s.id ORDER BY seq DESC LIMIT 1) AS last_seq
        FROM session_segments s CROSS JOIN pragma_data_version WHERE physical_id = ?`)
      this.stmtLogPage = this.db.prepare(`
        SELECT seq, data FROM session_logs WHERE ${LOG_BY_PHYSICAL}
        AND seq > ? AND seq <= ? ORDER BY seq LIMIT ${LOG_PAGE_ROWS}`)
      this.stmtLogPage.setReturnArrays(true)
      this.stmtDeleteLog = this.db.prepare('DELETE FROM session_segments WHERE physical_id = ?')
      this.stmtCountLog = this.db.prepare(
        `SELECT COUNT(*) as cnt FROM session_logs WHERE ${LOG_BY_PHYSICAL}`,
      )
      this.stmtReadFirstLog = this.db.prepare(
        `SELECT data FROM session_logs WHERE ${LOG_BY_PHYSICAL} ORDER BY seq ASC LIMIT 1`,
      )
      new ConversationArchive(sessionsDir, options.readOnly, 'sqlite').install(this, this.readArchiveSource.bind(this))
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  async init(): Promise<void> {
    // Schema already created in constructor; nothing async needed.
  }

  // ── State management ────────────────────────────────────────────────────

  /** Shared by the offline JSONL converter; decoding needs no open database. */
  static decodeStateRow(row: {
    key: string
    segment_count: number
    last_activity_at: string | null
    last_known_tokens: number | null
    prototype: string | null
  }, unknownFields?: Map<string, Record<string, unknown>>): SessionState {
    let metadata: SessionMetadata = {}
    if (!row.prototype) throw new OwnershipValidationError('Missing session prototype metadata')
    if (row.prototype) {
      try {
        const parsed: unknown = JSON.parse(row.prototype)
        if (
          isRecord(parsed) && parsed.version === PROTOTYPE_VERSION &&
          isRecord(parsed.metadata)
        ) {
          metadata = parseMetadata(row.key, parsed.metadata) ?? {}
          // Most rows have no forward-compatible fields. Avoid allocating and
          // retaining an empty object per session on every inventory read.
          let extras: Record<string, unknown> | undefined
          for (const key of Object.keys(parsed.metadata)) {
            if (key === 'projectName' || key === 'initiativeName' || SESSION_METADATA_KEYS.has(key as keyof SessionMetadata)) continue
            extras ??= Object.create(null) as Record<string, unknown>
            extras[key] = parsed.metadata[key]
          }
          if (extras) unknownFields?.set(row.key, extras)
          else unknownFields?.delete(row.key)
        } else {
          throw new OwnershipValidationError('Unsupported session prototype version or metadata')
        }
      } catch (error) {
        if (error instanceof ChannelBoundaryMetadataError || error instanceof WorkPolicyError || error instanceof SessionNameError || error instanceof OwnershipValidationError || error instanceof InitiativeMetadataError || error instanceof TopicMetadataError || error instanceof ContextResetMetadataError || error instanceof DecisionOwnerMetadataError) throw error
        throw new OwnershipValidationError('Invalid session prototype metadata')
      }
    }
    parseChannelSource(metadata.channelSource, row.key, metadata.projectId, metadata.channelIdentityMigration)
    const state = normalizeWorkExecutorMetadata({
      sessionId: row.key,
      segmentIndex: row.segment_count ?? 0,
      lastActivityAt: row.last_activity_at ?? undefined,
      lastKnownTokens: row.last_known_tokens ?? undefined,
      ...metadata,
    })
    validateAutomationReply(state)
    return state
  }

  private parseRow(row: Parameters<typeof SqliteSessionStore.decodeStateRow>[0]): SessionState {
    return SqliteSessionStore.decodeStateRow(row, this.prototypeMetadataExtras)
  }

  async getState(sessionKey: string): Promise<SessionState | null> {
    const active = await this.fresh.getActive(sessionKey)
    if (active) return { ...active, ...parseStoredSelfMetadata(active) }
    const row = this.stmtGetState.get(sessionKey) as
      | {
        key: string
        segment_count: number
        last_activity_at: string | null
        last_known_tokens: number | null
        prototype: string | null
      }
      | undefined
    if (!row) return null
    return this.parseRow(row)
  }

  async saveState(sessionKey: string, state: SessionState): Promise<void> {
    state = { ...state, ...parseStoredSelfMetadata(state) }
    validateAutomationReply(state)
    if (state.statePersistence) {
      if (sessionKey !== state.sessionId) throw new Error('Fresh automation key mismatch')
      if (this.stmtGetState.get(sessionKey)) throw new Error('Existing legacy state cannot opt into fresh automation persistence')
      return this.fresh.save(state)
    }
    if (await this.fresh.has(sessionKey)) throw new Error('Fresh automation policy cannot be removed')
    state = validateOwnership({ ...state, ownershipVersion: state.ownershipVersion ?? 2 }) as unknown as SessionState
    const prototype: SessionPrototypeV1 = {
      version: PROTOTYPE_VERSION,
      metadata: {
        ...this.prototypeMetadataExtras.get(sessionKey),
        lastUserMessageAt: parseContextResetAt(state.lastUserMessageAt),
        finalReplyTimes: parseFinalReplyTimes(state.finalReplyTimes),
        retirement: state.retirement === undefined ? undefined : retirementReceiptSchema.parse(state.retirement),
        workPolicy: parseWorkPolicy(state.workPolicy),
        automaticWork: state.automaticWork === undefined ? undefined : automaticWorkSessionSchema.parse(state.automaticWork),
        name: state.name === undefined ? undefined : parseSessionName(state.name),
        completed: state.completed,
        completedAt: parseContextResetAt(state.completedAt),
        followUp: state.followUp,
        sessionFollowUp: state.sessionFollowUp,
        sessionNotes: state.sessionNotes,
        focus: state.focus === undefined ? undefined : parseSessionFocus(state.focus),
        generatedTitle: state.generatedTitle === undefined ? undefined : parseSessionName(state.generatedTitle),
        exposureId: state.exposureId,
        realtimeHub: state.realtimeHub,
        serviceGeneration: parseServiceGeneration(state.serviceGeneration),
        channelIdentityMigration: state.channelIdentityMigration,
        channelSource: parseChannelSource(state.channelSource, state.sessionId, state.projectId, state.channelIdentityMigration),
        chatName: state.chatName === undefined ? undefined : parseSessionName(state.chatName),
        decisionOwnerSessionId: parseDecisionOwner(state.decisionOwnerSessionId),
        ...parseTopicSessionFields(state),
        team: parseStoredTeam(sessionKey, state),
        ownershipVersion: 2,
        physicalIdVersion: parsePhysicalIdVersion(state.physicalIdVersion),
        projectId: state.projectId,
        config: state.config,
        executionInference: parseExecutionInference(state.executionInference),
        parent: state.parent,
        workspaceRoot: state.workspaceRoot,
        workdir: state.workdir,
        agentType: state.agentType,
        initiativeId: parseInitiativeId({ ...state }),
        folderId: state.folderId,
        ...(state.touchedFolderIds?.length ? { touchedFolderIds: [...new Set(state.touchedFolderIds)] } : {}),
        workingContext: state.workingContext,
        automation: parseAutomationSessionRef(state.automation),
        automationReplyTo: state.automationReplyTo,
        automationVersion: state.automationVersion,
        reportTo: state.reportTo,
        originUser: state.originUser,
        promptVersion: state.promptVersion,
        subDraft: state.subDraft,
        promptDraft: state.promptDraft,
        description: state.description,
        children: state.children,
        preloadTools: state.preloadTools,
        mode: state.mode,
        executionStatus: state.executionStatus,
        recovery: state.recovery,
        contextResetAt: parseContextResetAt(state.contextResetAt),
        channelBoundary: parseChannelBoundary(state.channelBoundary),
        executionId: state.executionId,
        parentSessionId: state.parentSessionId,
        executionKey: state.executionKey,
        parentToolCallId: state.parentToolCallId,
        completionReported: state.completionReported,
        task: state.task === undefined ? undefined : parseTaskRecord(state.task),
      },
    }
    await withRetry('saveState', () =>
      this.stmtUpsertState.run(
        sessionKey,
        state.segmentIndex,
        state.lastActivityAt ?? null,
        state.lastKnownTokens ?? null,
        JSON.stringify(prototype),
      ))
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
    const rows = this.stmtListSessions.all() as Array<{
      key: string
      segment_count: number
      last_activity_at: string | null
      last_known_tokens: number | null
      prototype: string | null
    }>
    const result = rows.map(r => {
      const state = this.parseRow(r)
      return {
        sessionId: r.key,
        ...(state.name !== undefined ? { name: state.name } : {}),
        segmentIndex: r.segment_count ?? 0,
        lastActivityAt: r.last_activity_at ?? undefined,
        folderId: state.folderId,
        ...(state.touchedFolderIds?.length ? { touchedFolderIds: state.touchedFolderIds } : {}),
        ...parseTopicSessionFields(state),
      }
    })
    return [...result, ...await this.fresh.summaries()]
  }

  async listAllStates(): Promise<Record<string, SessionState>> {
    const rows = this.stmtGetAllStates.all() as Array<{
      key: string
      segment_count: number
      last_activity_at: string | null
      last_known_tokens: number | null
      prototype: string | null
    }>
    const result: Record<string, SessionState> = {}
    for (const row of rows) {
      result[row.key] = this.parseRow(row)
    }
    Object.assign(result, await this.fresh.listActive())
    return result
  }

  async deleteState(sessionKey: string): Promise<void> {
    if (await this.fresh.has(sessionKey)) throw new Error('Fresh automation history deletion is not supported')
    await withRetry('deleteState', () => this.stmtDeleteState.run(sessionKey))
    this.prototypeMetadataExtras.delete(sessionKey)
  }

  // ── Session log operations ──────────────────────────────────────────────

  async readRecoveryTail(id: string, boundary: (row: Record<string, unknown>) => boolean) {
    const rows: Record<string, unknown>[] = []
    let bytes = 0
    for (const { data } of this.stmtRecoveryTail.iterate(id) as Iterable<{ data: string }>) {
      bytes += Buffer.byteLength(data)
      if (bytes > RECOVERY_TAIL_BYTES || rows.length >= RECOVERY_TAIL_ROWS) return undefined
      let row: Record<string, unknown>
      try { row = JSON.parse(data) } catch { return undefined }
      rows.push(row)
      if (boundary(row)) break
    }
    return { rows: rows.reverse() }
  }

  hasChannelReceipt(state: SessionState, inputId: string): boolean {
    // Native IDs are not unique across conversations. Never infer ownership
    // from a prefix match or from an uncommitted future segment.
    for (const row of this.stmtReceipt.iterate(inputId)) {
      if (ownsPhysicalSegment(state, String(row.physical_id))) return true
    }
    return false
  }

  private logRows(sessionId: string) {
    // A suspended reader must own its statement. Avoid building a named row for one column.
    const stmt = this.db.prepare(`SELECT data FROM session_logs WHERE ${LOG_BY_PHYSICAL} ORDER BY seq ASC`)
    stmt.setReturnArrays(true)
    return stmt.iterate(sessionId)
  }

  private logPage(id: string, after: number, last: number, deadline: number) {
    // Drain or close the iterator synchronously, before any callback, yield or
    // await. Bound prefetch by text size too (plus at most one oversized row).
    const page = []
    let chars = 0
    for (const row of this.stmtLogPage.iterate(id, after, last)) {
      page.push(row)
      chars += (row[1] as string).length
      if (chars >= LOG_PAGE_CHARS || performance.now() >= deadline) break
    }
    return page
  }

  async *readSessionLog(
    sessionId: string,
    { strict, after, position }: SessionLogReadOptions = {},
  ): AsyncIterable<Record<string, unknown>> {
    if (after !== undefined && !Number.isSafeInteger(after)) throw new RangeError('Invalid session log sequence')
    // AUTOINCREMENT excludes both later appends and any replacement log,
    // even if SQLite reuses the segment dictionary's id after deletion.
    const last = this.stmtLiveLogStamp.get(sessionId)?.seq as number | undefined
    if (last === undefined) {
      if (strict) throw new Error('Missing or empty session log')
      return
    }
    let cursor = after ?? -Infinity // Include any explicit zero or negative rowids on a full read.
    while (cursor < last) {
      let deadline = performance.now() + LOG_SLICE_MS
      const page = this.logPage(sessionId, cursor, last, deadline)
      if (!page.length) {
        if (strict) throw new Error('Session log disappeared during read')
        return
      }
      for (const row of page) {
        if (performance.now() >= deadline) {
          await setImmediate()
          deadline = performance.now() + LOG_SLICE_MS
        }
        cursor = row[0] as number
        let record: Record<string, unknown>
        try { record = JSON.parse(row[1] as string) } catch (error) {
          if (strict) throw error
          continue
        }
        row[1] = '' // Release raw text before suspending on a large parsed message.
        if (strict && (!record || typeof record !== 'object' || Array.isArray(record))) throw new Error('Invalid session log record')
        position?.(cursor)
        yield record
      }
      if (cursor < last) await setImmediate()
    }
  }

  /** Archive admission is strict: never delete source rows that were silently skipped. */
  private async *readArchiveSource(id: string): AsyncIterable<Record<string, unknown>> {
    for (const row of this.logRows(id)) {
      const data = row[0] as string
      if (Buffer.byteLength(data) > 16 * 1024 * 1024 - 2) throw new RangeError('Archive record exceeds 16MiB limit')
      const record: unknown = JSON.parse(data)
      if (!record || typeof record !== 'object' || Array.isArray(record)) throw new TypeError('Invalid archive raw record')
      yield record as Record<string, unknown>
    }
  }

  private insertLogRows(sessionId: string, rows: readonly object[]): void {
    transaction(this.db, () => this.writer.append(sessionId, rows))
  }

  async appendMessages(
    sessionId: string,
    messages: StoredMessage[],
  ): Promise<void> {
    if (messages.length === 0) return
    await withRetry('appendMessages', () => this.insertLogRows(sessionId, messages))
  }

  async createSessionLog(
    sessionId: string,
    events: Record<string, unknown>[],
  ): Promise<void> {
    await withRetry('createSessionLog', () => this.insertLogRows(sessionId, events))
  }

  async appendRawEvents(
    sessionId: string,
    events: Record<string, unknown>[],
  ): Promise<void> {
    if (events.length === 0) return
    await withRetry('appendRawEvents', () => this.insertLogRows(sessionId, events))
  }

  async deleteSessionLog(sessionId: string): Promise<void> {
    await withRetry('deleteSessionLog', () => this.stmtDeleteLog.run(sessionId))
  }

  async liveLogStamp(physicalId: string): Promise<string | undefined> {
    // Rows are append-only; recreation also advances the AUTOINCREMENT key.
    const row = this.stmtLiveLogStamp.get(physicalId)
    return row ? String(row.seq) : undefined
  }

  async displayLogVersion(physicalId: string): Promise<{ stamp: string; lineage: string } | undefined> {
    const row = this.stmtDisplayVersion.get(physicalId)
    if (row?.first_seq == null) return undefined
    // data_version is connection-local and changes on other connections' writes.
    // Our own writes only append or delete the entire segment (first seq changes).
    const lineage = `${this.displayConnection}:${row.data_version}:${row.first_seq}`
    return { stamp: `${lineage}:${row.last_seq}`, lineage }
  }

  async countSessionLog(sessionId: string): Promise<number> {
    const row = this.stmtCountLog.get(sessionId) as { cnt: number } | undefined
    return row?.cnt ?? 0
  }

  async readFirstRecord(sessionId: string): Promise<Record<string, unknown> | null> {
    const row = this.stmtReadFirstLog.get(sessionId) as { data: string } | undefined
    if (!row) return null
    try {
      return JSON.parse(row.data) as Record<string, unknown>
    } catch {
      return null
    }
  }

  close(): void {
    this.fresh.close()
    this.db.close()
  }
}
