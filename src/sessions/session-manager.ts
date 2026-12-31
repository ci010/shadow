import { newChatSessionId } from './new-chat.ts'
import { summarizeActiveToolSets, type ToolSetSummary } from '../tools/toolset.ts'
import { isDeepStrictEqual } from 'node:util'
import { isWorkExecutorId, type WorkKickoff, type WorkKickoffReceipt, type WorkKickoffStamp } from '../initiatives/work-kickoff.ts'
import { agentDraftScope, parseAgentPromptDraft } from '../agent/context/sub-override.ts'
import { resolvePrompt, type PromptVersion } from '../agent/context/prompt-version.ts'
import { builtinAgentVersion, type AgentVersionDefaults, type BuiltinAgentRole } from '../agent/types/versions.ts'
import { isDisplayDuplicate, markRecordedChannelInput } from '../channels/recorded-input.ts'
import { stampPersonalOutput } from '../bots/personal-output.ts'
import { buildTextInputMessage, buildUserChatMessage } from '../agent/message-builder.ts'
import { parseChannelSource, passiveChannelId, PASSIVE_CHANNEL_PREFIX, type ChannelSource, type PassiveChannelMessage } from '../channels/passive-contract.ts'
import { localFolderWorkdirRef } from './locality.ts'
import { validateOptionImages } from './input-option-images.ts'
import { automaticWorkSessionSchema } from '../cron/work-dispatch-contract.ts'
import { canUseSessionNotes, parseSessionFocus, parseSessionFollowUp, parseSessionNotes, selfSessionMetadata, sessionTopic } from './session-metadata.ts'
import { isOwnerSession } from './owner-policy.ts'
import { isImportedContext, reflectionScope, type ReflectionHost, type ReflectionHook, type ReflectionPoint } from './reflection-hook.ts'
import { FOLLOW_UP_MAX_AGE, FOLLOW_UP_MAX_WAKES, FOLLOW_UP_SOURCE, followUpInput, followUpPhase, nextFollowUp, staleFollowUpNotice } from './session-follow-up.ts'
import { parseFollowUpOptions } from '../utils/followup-options.ts'
import { UserPresence, resolveUserWaitPolicy, type UserWaitPolicy } from './presence.ts'
import { createTaskLifecycle, transitionTaskLifecycle, type TaskLifecycleAction } from './task-lifecycle.ts'
import { parseTaskRecord, type TaskRecord } from './task-record.ts'
import { validateFreshAutomationState } from './fresh-automation-state.ts'
import { AutomationPublishTool, cronAttention } from '../tools/automation-publish.ts'
import { createHash } from 'node:crypto'
import { TeamDelegations, teamReviewOutcomes } from './team.ts'
import { allowsTeamInput, allowsTeamMessage, TEAM_READ_ONLY } from './team-message.ts'
import { retirementReceiptSchema, type RetirementReceipt } from './retirement-contract.ts'
import { trace } from '@opentelemetry/api'
import { recordFollowUpDecision } from './follow-up-diagnostics.ts'
import { StartupTimings } from '../runtime/startup-timings.ts'
import { parseSessionName, SESSION_NAME_MAX_LENGTH } from './session-name.ts'
import { parseResponseContext, reconcileResponseContinuity } from './response-context.ts'
import { isRuntimeContextEvent, isSessionLocalSnapshot } from './runtime-context-contract.ts'
import { readSessionFileChanges } from './file-changes.ts'
import { readAutomationUsage } from './automation-usage.ts'
import { readProjectUsage, readProjectUsagePage } from './project-usage.ts'
import { isPresentationTopic, readPresentationEvidence } from './presentation-evidence.ts'
import { mkdir } from 'node:fs/promises'
import { isCommandReceipt, type CommandReceipt } from '../slash-commands/receipt.ts'
import { parseAutomationSessionRef, parseOrganizationOutcome, resolveAutomationSession, type OrganizationOutcome, type AutomationSessionRef } from '../cron/contracts.ts'
import { parseInitiativeId } from './initiative-metadata.ts'
import type { Hono } from 'hono'
import type { AgentTypesManager } from '../agent/types/manager.ts'
import { isRetiredBuiltinGeneral, type AgentTypeDefinition } from '../agent/types/types.ts'
import type { ConversationPolicies } from '../bots/conversation-policy.ts'
import type { BackgroundTaskManager } from '../agent/background-task.ts'
import { removeSessionOutput } from '../utils/output-spill.ts'
import type {
  ContextBuilder,
  SessionPromptContext,
} from '../agent/context/builder.ts'
import type { EventService } from '../events/service.ts'
import type { IdentityManager } from '../agent/identity.ts'
import { inferenceReceipt } from './inference-receipt.ts'
import { teamMember, teamSnapshot, type TeamMember } from './team-roster.ts'
import { inferenceSettings, isContextWindow, resolveInferenceSettings, validateInferenceCapabilities, type InferenceSettings, type LlmRuntimeConfig } from '../agent/llm-config.ts'
import type { Bus } from '../bus/bus.ts'
import type { ProjectScope } from '../projects/scope.ts'
import { channelSessionId, channelAddressFromSessionId, deriveSessionId, type InboundMessage } from '../bus/events.ts'
import type { HandoffManager } from './handoff/manager.ts'
import { saveInitialHandoff, type InitialHandoff } from './handoff/initial.ts'
import type { ChatMessage, LLMProvider, LLMResponseUsage } from '../providers/provider.ts'
import { ImportTool } from '../tools/load-tool.ts'
import { SessionTools, Tools, type TrustedExecutionLimits } from '../tools/registry.ts'
import type { ExecShell } from '../tools/shell.ts'
import {
  sanitizeToolPairs,
  truncatePreservingToolPairs,
} from '../utils/messages.ts'
import { Span } from '../otel/tracing.ts'
import { newPhysicalSessionId } from '../utils/paths.ts'
import { hasTruncatedLegacyHistory, physicalSessionId, SessionIdentityError } from './session-identity.ts'
import { isDelegationToolAllowed, isToolAllowed } from '../utils/tool-allow.ts'
import { errMsg } from '../utils/truncate.ts'
import { EphemeralSession } from './ephemeral-session.ts'
import { runBoundedSession } from './bounded-session.ts'
import type { ChannelBoundary } from '../channels/integration-contract.ts'
import { LOCAL_NODE_ID, normalizeSessionLocality, resolveSessionLocations, type WorkdirLookup, type WorkdirRefV2 } from './locality.ts'
import { parseTopicSessionFields } from './topic-contract.ts'
import type { NodeInventoryResponse } from '../cluster/node-inventory.ts'
import { isConfigObject, type SessionConfigPatch } from './config-patch.ts'
import type { Executor } from '../execution/executor.ts'
import { validateAutomationReply } from './session-store.ts'
import type {
  SessionConfig,
  SessionParent,
  SessionStartEvent,
  SessionState,
  SessionRecovery,
  SessionStore,
} from './session-store.ts'
import { Session } from './session.ts'
import { GroupInbox } from './group-inbox.ts'
import { prepareNewMessageImages } from '../providers/new-message-images.ts'
import { InputRequests } from './input-requests.ts'
import { YieldError, type InputRequest } from './input-request.ts'
import { isNativeCallInvocation, allowedSubagentModes, isExecutionMode, type ExecutionMode } from './execution-mode.ts'
import { delegationOwner } from './execution-scope.ts'
import { statsIndex } from './stats-index.ts'
import { addTokenUsage, parseTokenUsage, readTokenUsage } from './usage.ts'
import { ConversationLogRead } from './conversation-log.ts'
import { CallTools } from './call-tools.ts'
import { prepareSessionRecovery, SessionResumeError } from './recovery.ts'
import { recoverStartupSessions } from './startup-recovery.ts'
import type { ExecutionContext } from '../tools/context.ts'
import type { WorkAlignment } from './work-alignment.ts'
import { isWorkNoteNotification, workNotificationContent } from '../initiatives/work-notifications.ts'
import { parseWorkPolicy, type WorkPolicy } from './work-policy.ts'
import type { WorkRecord } from '../initiatives/work-contract.ts'
import type { ToolBridgeFactory } from '../script-runtime/bridge.ts'
import {
  channelMessageInput,
  inputContext,
  sessionReplyAddress,
  type DeliveryReceipt,
  type SessionInput,
  type SessionMessageInput,
  type SessionTurnFact,
} from './input.ts'

export type { SessionState, SessionStore } from './session-store.ts'

export class ConversationContextsBusyError extends Error {}

/**
 * Strip the leading `<sender .../>` or `<event .../>` metadata tag that is
 * prepended to every inbound user message, returning just the human text.
 */
function stripMetaTag(text: string): string {
  return text.replace(/^\s*<(?:sender|event)\b[^>]*\/>\s*/, '').trim()
}

export interface HistoryQuery {
  /** Logical model context; physical learning ranges remain admission-only. */
  executionOnly?: boolean
  /** Query a specific physical session segment (bypasses logical chain). */
  physicalId?: string
  /** Pagination offset. */
  offset?: number
  /** Page size. */
  pageSize?: number
  /** Cap on messages returned (default: 2000). */
  maxMessages?: number
  /** Skip parent/fork chain — return only the current physical segment. */
  shallow?: boolean
}

export interface HistoryResult {
  messages: ChatMessage[]
  /** Total count before pagination. */
  total: number
}

/**
 * Hard upper-bound on messages loaded per session (effectively unlimited).
 * Compaction (sleep/handoff) keeps real-world sessions well below this.
 */
const MAX_HISTORY = 2000

export interface SleepConfig {
  inactivityMs?: number
}

export interface SessionManagerDeps {
  reflection?: ReflectionHook
  reflectionPending?: (point: ReflectionPoint) => void
  /** Revoke old notes before releasing a reusable logical identity. Failure stops deletion. */
  beforeReflectionDelete?: (id: string) => void
  reflectionIdleMs?: number
  getBuiltinPromptVersion?: () => PromptVersion | undefined
  getAgentVersionDefaults?: () => AgentVersionDefaults
  sessionIdentityAliases?: Readonly<Record<string, string>>
  conversationPolicies?: ConversationPolicies
  promptCaptures?: import('./prompt-capture.ts').PromptCaptureStore
  projectId?: string
  hasInitiative?: (initiativeId: string) => boolean
  scope?: ProjectScope
  evalBridge?: ToolBridgeFactory
  ownsFolder?: (folderId: string) => boolean
  ownsWorkdir?: (workdir: WorkdirRefV2) => boolean
  assertSessionFolder?: (state: SessionState) => void
  acquireFolderAccess?: () => () => void
  workspace: string
  store: SessionStore
  handoffManager: HandoffManager
  // ── Active session deps ──
  bus: Bus
  provider: LLMProvider
  tools: Tools
  createAutomationPublisher?: (criteria?: string) => AutomationPublishTool
  toolLoader?: Pick<ImportTool, 'importSource'>
  identity: IdentityManager
  context: ContextBuilder
  defaultExecShell?: ExecShell
  execNodeOnly?: boolean
  honoApp?: Hono
  backgroundTasks: BackgroundTaskManager
  agentTypes: AgentTypesManager
  events: EventService
  workdirLookup?: WorkdirLookup
  getNodeInventory?: () => NodeInventoryResponse
  remoteExecutor?: Executor
  getLlmRuntimeConfig?: () => LlmRuntimeConfig
  presence?: UserPresence
  getUserWaitPolicy?: () => UserWaitPolicy
  deliverInput?: (message: import('../bus/events.ts').OutboundMessage) => Promise<void>
  getKnownContextWindow?: (model: string) => number | null
  /** Called when a session stops (idle timeout, crash, or explicit stop). */
  onSessionStopped?: (sessionId: string) => void
  hasPendingExternalExecution?: (sessionId: string) => boolean
  sleep?: SleepConfig
}

export interface StartSessionOptions {
  statePersistence?: SessionState['statePersistence']
  automation?: AutomationSessionRef
  locality?: Pick<SessionState, 'workspaceRoot' | 'workdir' | 'folderId' | 'initiativeId'>
  mode?: ExecutionMode
  waitForCompletion?: boolean
  onAccepted?: (sessionId: string) => void
  signal?: AbortSignal
  /** Agent type name (e.g. 'reflector', 'general'). Required. */
  agentType: string
  /** The task/message content to send to the session. */
  task: string
  /** Channel name. Defaults to 'heartbeat'. */
  channel?: string
  /** Chat ID. Auto-generated if omitted. */
  chatId?: string
  /** Model override for this session. */
  model?: string
  /** Trusted caller inference override, set before first admission. */
  reasoningEffort?: SessionConfig['reasoningEffort']
  /** Trusted internal caller output ceiling; persisted with this execution, not a provider retry. */
  maxTokens?: number
  /** Trusted one-shot policy; only host-dispatched Project reflection may omit aggregate ceilings. */
  executionLimits?: TrustedExecutionLimits
  /** Additional ceilings only; never changes role or trusted tool permissions. */
  automationBudget?: Parameters<SessionTools['tightenAutomationBudget']>[0]
  /** Host-only admission grant; never persisted or inherited by children. */
  automationWorkRead?: boolean
  /** Additional context appended to the task. */
  context?: string
}

/**
 * Session + handoff persistence manager.
 *
 * Delegates all storage I/O to a {@link SessionStore} implementation (JSONL,
 * SQLite, etc.), while owning caching, tool-pair sanitization, handoff
 * orchestration, and the registry of active {@link Session} instances.
 */
/** Extract the system prompt string from the first message in a history. */
function extractSystemPrompt(msg: ChatMessage | undefined): string {
  if (msg?.role !== 'system') return ''
  return typeof msg.content === 'string' ? msg.content : ''
}

export function sessionPromptLocality(
  state: Pick<SessionState, 'workspaceRoot' | 'workdir' | 'folderId'> | undefined,
): Pick<SessionPromptContext, 'workspaceRoot' | 'workdir' | 'folderId'> {
  return {
    workspaceRoot: state?.workspaceRoot,
    workdir: state?.workdir,
    folderId: state?.folderId,
  }
}

interface CallFrame {
  callerId: string
  deferred?: ExecutionContext['deferredCalls']
  tools: SessionTools
  input?: SessionInput
  session?: EphemeralSession
  blockedReason?: string
  cancelled: boolean
  settled: Promise<void>
}

interface PromptIdentity {
  role: string
  definition: string
  version: PromptVersion
  mode: ExecutionMode
  behaviorSource: 'builtin' | 'workspace' | 'sub-draft' | 'agent-draft'
  promptRevision?: string
  subRevision?: string
}

function promptIdentity(ctx: SessionPromptContext): PromptIdentity {
  const { role, version } = resolvePrompt(ctx.agent, { pinned: ctx.promptVersion })
  const subRevision = role === 'sub' && ctx.agent.source === 'builtin' ? ctx.subDraft?.revision : undefined
  return { role, definition: ctx.agent.name, version, mode: ctx.mode ?? ctx.agent.defaultMode,
    ...(ctx.promptDraft ? { promptRevision: ctx.promptDraft.revision } : {}),
    behaviorSource: ctx.promptDraft ? 'agent-draft' : subRevision ? 'sub-draft' : ctx.agent.source, ...(subRevision ? { subRevision } : {}) }
}

export class SessionManager {
  private readonly executionLimits = new Map<string, NonNullable<StartSessionOptions["executionLimits"]>>()
  private readonly automationWorkReaders = new Set<string>()
  private readonly automationBudgets = new Map<string, NonNullable<StartSessionOptions['automationBudget']>>()
  alignment?: WorkAlignment
  readonly inputs: InputRequests
  /** Registry of active per-session event loops. */
  private sessions: Record<string, Session | EphemeralSession> = {}
  private preparations = new Map<string, Promise<unknown>>()
  private acceptedInputs = new Set<string>()
  private promptRevision = 0
  private stopped = false
  private stopPromise?: Promise<void>
  private reportSubscription?: string
  private sessionStates: Record<string, SessionState> = {}
  private readonly sleepInactivityMs: number
  private readonly executionAdmissions = new Map<string, Promise<string>>()
  // Index immutable links only. Read mutable metadata and permissions afresh at inference.
  private readonly teamIds = new Map<string, Set<string>>()
  private indexMember(state: SessionState) {
    const owner = state.teamParentSessionId
    if (!owner) return
    const ids = this.teamIds.get(owner) ?? new Set<string>()
    ids.add(state.sessionId)
    this.teamIds.set(owner, ids)
  }

  teamRoster(owner: string, projectId: string | undefined): TeamMember[] {
    const ids = this.teamIds.get(owner)
    const origin = this.sessionStates[owner]
    if (!ids?.size || !projectId || projectId !== this.projectId || !isOwnerSession(origin, projectId)
      || origin.automaticWork || origin.channelBoundary || origin.retirement || this.isManagedConversation(owner)) return []
    try { this.assertCanCreateChild(owner, 'task') } catch { return [] }
    const role = this.resolveAgentTypeTools(origin.agentType)
    if (!isToolAllowed(role, 'task') || !isToolAllowed(role, 'message')) return []
    const members: SessionState[] = []
    for (const id of ids) {
      const state = this.sessionStates[id]
      if (!state || state.teamParentSessionId !== owner || state.projectId !== projectId || state.mode !== 'session'
        || state.retirement || this.deleting.has(id) || this.historyConflict(id) || !this.canSendSessionMessage(owner, id)) continue
      try { this.assertFolderAccess(id) } catch { continue }
      members.push(state)
    }
    const rank = (state: SessionState) => Number(!!origin.initiativeId && state.initiativeId === origin.initiativeId) * 2
      + Number(!!origin.folderId && state.folderId === origin.folderId)
    return members.sort((a, b) => rank(b) - rank(a) || (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? '')
      || a.sessionId.localeCompare(b.sessionId)).map(state => teamMember(state, inferenceReceipt(this, state)))
  }

  private readonly teamDesk = new TeamDelegations({
    states: () => Object.values(this.sessionStates),
    physical: state => SessionManager.currentPhysicalId(state),
    save: async state => {
      if (this.sessionStates[state.sessionId] !== state || this.deleting.has(state.sessionId)) throw new Error('Team conversation changed')
      await this.saveState(state.sessionId, state)
    },
    send: async (id, input) => {
      const result = await this.deliver(id, input)
      if (result.status !== 'accepted' || result.inputId !== input.id) throw new Error('Team delegation was not admitted')
    },
    cancel: async (id, inputId) => {
      const session = this.sessions[id]
      if (!(session instanceof Session)) throw new Error('No active member execution')
      await session.cancelDelegation(inputId)
    },
    notify: async (task, kind, content) => {
      await this.deps.events.emit({
        id: `team-review:${task.taskId}:${task.revision}:${kind}`, type: kind === 'review' ? 'subagent-review-requested' : 'subagent-failed',
        source: 'subagent', targetSessionId: task.creatorSessionId, senderName: 'Team member', content,
        origin: { sessionId: task.workerSessionId, inputId: task.inputId!, source: { kind: 'session', sessionId: task.workerSessionId } },
        meta: { kind: 'subagent', sourceSessionId: task.workerSessionId, mode: 'task', executionStatus: kind === 'review' ? 'pending' : 'failed', revision: task.revision, taskStatus: task.status },
      })
    },
  })
  private readonly reporting = new Map<string, Promise<void>>()
  private readonly completionEvents = new Map<string, { sourceId: string; targetId: string }>()
  private readonly deleting = new Set<string>()
  private readonly calls = new Map<string, CallFrame>()
  private readonly stateCreations = new Map<string, Promise<unknown>>()
  private readonly automationFinalizers = new Set<Promise<void>>()
  private archivedWorkdirs = new Set<string>()
  hasHistoricalWorkdir(ref: WorkdirRefV2): boolean { return this.archivedWorkdirs.has(JSON.stringify([ref.nodeId, ref.workdirId])) }

  private readonly ownedCreations = new Map<string, Set<Promise<void>>>()

  acquireFolderAccess(): () => void {
    return this.deps.acquireFolderAccess?.() ?? (() => {})
  }

  assertFolderAccess(sessionId: string): void {
    sessionId = this.resolveSessionIdentity(sessionId)
    const visited = new Set<string>()
    const check = (id: string) => {
      if (visited.has(id)) return
      visited.add(id)
      const state = this.sessionStates[id]
      if (!state) return
      this.deps.assertSessionFolder?.(state)
      for (const parent of [delegationOwner(state)]) {
        if (parent) check(parent)
      }
    }
    check(sessionId)
  }

  get hasFolderWork(): boolean {
    return this.preparations.size > 0 || this.executionAdmissions.size > 0 || this.stateCreations.size > 0 ||
      this.reporting.size > 0 || this.calls.size > 0 ||
      Object.values(this.sessions).some(session => !(session instanceof Session) || !session.quiescent)
  }

  workspaceRemovalBlocked(folderId: string, callerId: string): boolean {
    if (this.folderDependentSessions(folderId, [localFolderWorkdirRef(folderId)]).includes(callerId)) return true
    return this.preparations.size > 0 || this.executionAdmissions.size > 0 || this.stateCreations.size > 0 ||
      this.reporting.size > 0 || this.calls.size > 0 || Object.entries(this.sessions).some(([id, session]) =>
        id !== callerId && (!(session instanceof Session) || !session.quiescent))
  }

  invalidateFolderSessions(): void {
    for (const [id, session] of Object.entries(this.sessions)) {
      try { this.assertFolderAccess(id) } catch { session.stop() }
    }
  }

  folderDependentSessions(folderId: string, workdirs: readonly WorkdirRefV2[]): string[] {
    const affected = new Set<string>()
    for (const [id, state] of Object.entries(this.sessionStates)) {
      if (state.folderId === folderId || state.workdir && workdirs.some(ref =>
        ref.nodeId === state.workdir!.nodeId && ref.workdirId === state.workdir!.workdirId)) affected.add(id)
    }
    let previous = -1
    while (previous !== affected.size) {
      previous = affected.size
      for (const [id, state] of Object.entries(this.sessionStates)) {
        const owner = delegationOwner(state)
        if (owner && affected.has(owner)) affected.add(id)
      }
    }
    return [...affected]
  }

  /** Same busy stages as the sparse activity snapshot, without scanning history. */
  hasWorkingSessions(): boolean {
    const visible = (id: string) => !!this.sessionStates[id] && !this.sessionStates[id].retirement
    for (const id in this.sessions) {
      const active = this.sessions[id]
      if (visible(id) && (active.rateLimitWait || active.phase !== 'idle')) return true
    }
    for (const frame of this.calls.values()) {
      if ((!frame.deferred || frame.deferred.waiting) && visible(frame.callerId)) return true
    }
    return this.inputs.hasPublishedFor(visible)
  }

  isWaitingForCall(sessionId: string): boolean {
    sessionId = this.resolveSessionIdentity(sessionId)
    for (const frame of this.calls.values()) {
      if (frame.callerId === sessionId && (!frame.deferred || frame.deferred.waiting)) return true
    }
    return false
  }

  private hasActiveCall(sessionId: string): boolean {
    sessionId = this.resolveSessionIdentity(sessionId)
    return [...this.calls.values()].some(frame => frame.callerId === sessionId)
  }

  async runScopedLearning(input: {
    ownerSessionId: string; epoch: string; revision: string; batchId: string
    pipeline: NonNullable<ChannelBoundary['learning']>['pipeline']
    prompt: string; input: string; signal: AbortSignal
    tools: (state: SessionState) => SessionTools; accepted?: (sessionId: string) => void
  }) {
    const sessionId = `virtual:discord-learning-${crypto.randomUUID()}`
    return this.withSessionPreparation(sessionId, async () => {
      const owner = this.getSessionState(input.ownerSessionId)
      const llm = this.deps.getLlmRuntimeConfig?.()
      if (this.stopped || !this.deps.projectId || !llm || !owner?.channelBoundary ||
        owner.channelBoundary.ownerSessionId || owner.channelBoundary.epoch !== input.epoch ||
        owner.channelBoundary.revision !== input.revision) throw new Error('Scoped learning requires a current owning conversation.')
      const state: SessionState = {
        sessionId, projectId: this.deps.projectId, physicalIdVersion: 2, segmentIndex: 0,
        mode: 'call', executionStatus: 'running', agentType: owner.agentType,
        parentSessionId: owner.sessionId, workspaceRoot: owner.workspaceRoot ?? owner.sessionId,
        config: { ...owner.config }, description: `Conversation ${input.pipeline}`,
        channelBoundary: { ...structuredClone(owner.channelBoundary), startSegment: 0, ownerSessionId: owner.sessionId,
          learning: { batchId: input.batchId, pipeline: input.pipeline } },
      }
      const tools = input.tools(state)
      const executionPolicy = this.deps.tools.getExecutionPolicy()
      if (executionPolicy) tools.setExecutionPolicy(executionPolicy)
      let persisted = false
      try {
        input.signal.throwIfAborted()
        if (!tools.boundary) throw new Error('Scoped learning cannot run without a memory boundary.')
        await this.saveState(sessionId, state)
        persisted = true
        if (this.stopped) throw new Error('Project session manager stopped before learning admission.')
        input.accepted?.(sessionId)
        const result = await runBoundedSession({
          workspace: this.workspace, projectId: this.deps.projectId, provider: this.deps.provider,
          llm: { ...llm, ...state.config }, state, tools, prompt: input.prompt, input: input.input, signal: input.signal,
          onSession: session => { this.sessions[sessionId] = session },
        })
        const physicalId = physicalSessionId(state)
        await this.store.createSessionLog(physicalId, [{ previous_physical_id: null, timestamp: new Date().toISOString() }])
        await this.store.appendMessages(physicalId, result.messages.map(message => ({
          ...message, timestamp: message.timestamp ?? new Date().toISOString(),
        })))
        if (result.result) await this.store.appendRawEvents(physicalId, [{ execution_receipt: result.result }])
        state.executionStatus = result.status
        await this.saveState(sessionId, state)
        return result
      } catch (error) {
        if (persisted) {
          state.executionStatus = input.signal.aborted ? 'cancelled' : 'failed'
          await this.saveState(sessionId, state)
        } else {
          delete this.sessionStates[sessionId]
        }
        throw error
      } finally {
        delete this.sessions[sessionId]
        await tools.resetDynamicAndWait()
        this.deps.bus.emit('session.activity.changed', { sessionId })
      }
    })
  }

  getDelegationOwner(sessionId: string): string | undefined {
    sessionId = this.resolveSessionIdentity(sessionId)
    return delegationOwner(this.sessionStates[sessionId])
  }

  getAllowedSubagentModes(sessionId: string): readonly ExecutionMode[] {
    sessionId = this.resolveSessionIdentity(sessionId)
    if (this.isManagedConversation(sessionId)) {
      const state = this.sessionStates[sessionId]
      return state?.channelBoundary && state.mode === 'session' &&
        this.deps.conversationPolicies?.resolve(sessionId)?.agent.allowedTools?.includes('subagent') ? ['call'] : []
    }
    const state = this.sessionStates[sessionId]
    return allowedSubagentModes(state?.mode ?? 'session', !!delegationOwner(state))
  }

  assertCanCreateChild(sessionId: string, mode: ExecutionMode): void {
    sessionId = this.resolveSessionIdentity(sessionId)
    this.assertFolderAccess(sessionId)
    const state = this.sessionStates[sessionId]
    if (!state) throw new Error('Delegation requires an existing owner session.')
    if (state.mode === 'call') this.blockCall(sessionId, 'Leaf calls cannot create subagents.')
    if (mode === 'task' && state.team?.active?.status === 'working') throw new Error('Use call during an active team delegation; asynchronous tasks cannot outlive this assignment.')
    if (state.mode === 'task' && ['completed', 'failed', 'cancelled'].includes(state.executionStatus ?? '')) {
      throw new Error('A terminal task cannot create more work.')
    }
    if (this.deleting.has(sessionId)) throw new Error('Delegation owner is being deleted.')
    if (!this.getAllowedSubagentModes(sessionId).includes(mode)) throw new Error(`Execution mode "${mode}" is not allowed from this session.`)
    const role = this.resolveAgentTypeTools(state.agentType)
    if (!isDelegationToolAllowed(role, mode === 'call' ? 'call' : 'subagent')) {
      throw new Error('The owner role does not permit subagent creation.')
    }
    const seen = new Set<string>()
    let current: string | undefined = sessionId
    while (current) {
      if (seen.has(current) || seen.size >= 32) throw new Error('Cyclic or excessively deep delegation lineage.')
      seen.add(current)
      current = this.sessionStates[current]?.teamParentSessionId ?? delegationOwner(this.sessionStates[current])
    }
  }

  private blockCall(sessionId: string, reason: string): never {
    const frame = this.calls.get(sessionId)
    if (frame) {
      frame.blockedReason = reason
      this.sessions[sessionId]?.cancel()
    }
    throw new Error(`Blocked: ${reason} Partial work and side effects are not rolled back.`)
  }

  async startCall(sessionId: string, task: string, context: ExecutionContext): Promise<string> {
    sessionId = this.resolveSessionIdentity(sessionId)
    if (this.deps.projectId && context.projectId !== this.deps.projectId) throw new Error('Call context belongs to another project')
    const state = this.sessionStates[sessionId]
    if (!state || state.mode !== 'call' || delegationOwner(state) !== context.sessionId) throw new Error('Call admission requires its actual owner.')
    try {
      this.assertCanCreateChild(context.sessionId, 'call')
      if (!isNativeCallInvocation(context)) {
        throw new Error('Blocking calls require native call invocation; a script bridge cannot guarantee the caller remains attached.')
      }
      context.signal.throwIfAborted()
      // Admission is authoritative even for callers that bypass SubagentTool.
      // Never accept inference overrides stored in the child prototype.
      state.config = {
        ...structuredClone(this.sessionStates[context.sessionId]?.config ?? {}),
        ...inferenceSettings(context),
      }
      await this.saveState(sessionId, state)
    } catch (error) {
      state.executionStatus = context.signal.aborted ? 'cancelled' : 'failed'
      await this.saveState(sessionId, state)
      throw error
    }
    const role = this.resolveAgentTypeTools(state.agentType)
    const policy = state.channelBoundary ? this.deps.conversationPolicies?.resolve(sessionId) : undefined
    const tools = policy ? this.deps.conversationPolicies!.tools(policy, sessionId, state)
      : new CallTools(context.tools, this.workspace, role.allowedTools, role.blockedTools, role.agentType.allowedModules)
    const settled = Promise.withResolvers<void>()
    const frame: CallFrame = {
      callerId: context.sessionId, tools, cancelled: false, settled: settled.promise,
      deferred: context.onDeferredCallAdmitted ? context.deferredCalls : undefined,
    }
    this.calls.set(sessionId, frame)
    this.deps.bus.emit('session.activity.changed', { sessionId: context.sessionId })
    tools.setExecutionScope('call', [], reason => {
      frame.blockedReason = reason
      this.sessions[sessionId]?.cancel()
    }, !!context.onDeferredCallAdmitted)
    const cancel = () => { frame.cancelled = true; this.sessions[sessionId]?.cancel() }
    context.signal.addEventListener('abort', cancel, { once: true })
    // A call shares its caller's lifetime; only individual tools impose deadlines.
    let snapshotLength = 0
    try {
      const history = this.getActiveSession(context.sessionId)?.history ?? (await this.getHistory(context.sessionId)).messages
      // The caller's agreements and team are not active context in a derived session.
      const snapshot = structuredClone(sanitizeToolPairs(sanitizeToolPairs(history)))
        .filter(message => message.role !== 'system' && !isSessionLocalSnapshot(message))
      snapshotLength = snapshot.length
      await this.store.appendMessages(SessionManager.currentPhysicalId(state),
        snapshot.map(message => ({ ...message, timestamp: message.timestamp ?? new Date().toISOString() })))
      context.signal.throwIfAborted()
      if (frame.cancelled) throw new Error(frame.blockedReason ?? 'Call cancelled before admission.')
      frame.input = {
        kind: 'message', id: crypto.randomUUID(), timestamp: new Date().toISOString(), policy: 'queue', content: task,
        source: { kind: 'session', sessionId: context.sessionId, inputId: context.messageId, senderName: context.senderName },
      }
      await this.deliver(sessionId, frame.input)
      const child = frame.session
      if (!child) throw new Error('Call session was not admitted.')
      if (context.signal.aborted || frame.cancelled) child.cancel()
      else context.onDeferredCallAdmitted?.(sessionId)
      await child.completion
      const fact = child.result
      const ownHistory = child.history.slice(snapshotLength + 1)
      let declaredBlocked: { reason?: string; partialWork?: string } | undefined
      let declaredFailure: string | undefined
      try {
        const value = JSON.parse(fact?.content ?? '')
        if (value && value.status === 'blocked') declaredBlocked = {
          reason: typeof value.reason === 'string' ? value.reason : 'Caller input or permission is required.',
          partialWork: typeof value.partialWork === 'string' ? value.partialWork : undefined,
        }
        if (value && value.status === 'failed') declaredFailure = typeof value.error === 'string'
          ? value.error : 'Leaf call reported a failure.'
      } catch { /* Ordinary final text is valid. */ }
      if (!declaredBlocked && /^(?:\s|[#*])*(?:status:\s*)?(?:blocked\b|无法继续|受阻)/i.test(fact?.content ?? '')) {
        declaredBlocked = { reason: fact!.content.trim().split('\n')[0] }
      }
      if (!declaredFailure && /^(?:\s|[#*])*(?:status:\s*)?(?:failed\b|失败)/i.test(fact?.content ?? '')) {
        declaredFailure = fact!.content.trim().split('\n')[0]
      }
      const blockedReason = frame.blockedReason ?? declaredBlocked?.reason
      const status = frame.blockedReason || declaredBlocked ? 'blocked' : declaredFailure ? 'failed' : fact?.status ?? 'cancelled'
      const receipt = {
        sessionId, executionId: sessionId, mode: 'call', status,
        promptVersion: state.promptVersion, subRevision: state.subDraft?.revision, promptRevision: state.promptDraft?.revision ?? state.subDraft?.revision,
        result: fact?.content ?? '',
        ...(blockedReason ? { blockedReason } : {}),
        ...(fact?.error || declaredFailure ? { error: fact?.error ?? declaredFailure } : {}),
        partialWork: status === 'completed' ? '' : declaredBlocked?.partialWork ?? ownHistory
          .filter(message => message.role === 'assistant' && typeof message.content === 'string')
          .at(-1)?.content ?? '',
        sideEffectsMayHaveOccurred: ownHistory.some(message => message.role === 'tool'),
      }
      state.executionStatus = status === 'blocked' ? 'failed' : status
      await this.store.appendRawEvents(SessionManager.currentPhysicalId(state), [{ call_result: receipt }])
      await this.saveState(sessionId, state)
      return JSON.stringify(receipt)
    } catch (error) {
      frame.session?.cancel()
      await frame.session?.completion
      const status = context.signal.aborted ? 'cancelled' : frame.blockedReason ? 'blocked' : 'failed'
      state.executionStatus = status === 'blocked' ? 'failed' : status
      const receipt = { sessionId, executionId: sessionId, mode: 'call', status,
        promptVersion: state.promptVersion, subRevision: state.subDraft?.revision, promptRevision: state.promptDraft?.revision ?? state.subDraft?.revision,
        result: '', error: errMsg(error), partialWork: '', blockedReason: frame.blockedReason,
        sideEffectsMayHaveOccurred: !!frame.session }
      await this.store.appendRawEvents(SessionManager.currentPhysicalId(state), [{ call_result: receipt }])
      await this.saveState(sessionId, state)
      return JSON.stringify(receipt)
    } finally {
      context.signal.removeEventListener('abort', cancel)
      this.calls.delete(sessionId)
      this.deps.bus.emit('session.activity.changed', { sessionId: context.sessionId })
      tools.resetDynamic()
      settled.resolve()
    }
  }

  executeOnce(key: string, operation: () => Promise<string>): Promise<string> {
    const existing = this.executionAdmissions.get(key)
    if (existing) return existing
    const work = Promise.resolve().then(async () => {
      const state = Object.values(this.sessionStates).find(state => state.executionKey === key)
        ?? (await this.store.queryArchivedStates?.({ projectId: this.deps.projectId, executionKey: key, limit: 1 }))?.[0]
      if (state) return this.executionReceipt(state.sessionId)
      return operation()
    })
    this.executionAdmissions.set(key, work)
    const cleanup = () => {
      if (this.executionAdmissions.get(key) === work) this.executionAdmissions.delete(key)
    }
    void work.then(cleanup, cleanup)
    return work
  }

  private async executionReceipt(sessionId: string): Promise<string> {
    const state = await this.readSessionState(sessionId)
    if (!state) throw new Error('Execution receipt state missing')
    if (state.mode === 'call') {
      let result: unknown
      for await (const record of this.store.readSessionLog(SessionManager.currentPhysicalId(state))) {
        if (record.call_result) result = record.call_result
      }
      return JSON.stringify(result ?? {
        sessionId, executionId: sessionId, mode: 'call', status: 'cancelled', result: '',
        error: 'Previous call interrupted; it will not be replayed.', sideEffectsMayHaveOccurred: true,
      })
    }
    return JSON.stringify({
      sessionId, taskId: state.executionId ?? sessionId, executionId: state.executionId, mode: state.mode,
      ...inferenceReceipt(this, state),
      status: state.executionStatus,
      promptVersion: state.promptVersion, subRevision: state.subDraft?.revision, promptRevision: state.promptDraft?.revision ?? state.subDraft?.revision,
      message: 'Execution admitted. Its final result is delivered asynchronously.',
    })
  }

  canSendSessionMessage(sourceId: string, targetId: string): boolean {
    if (this.deps.projectId && (!this.sessionStates[sourceId] || !this.sessionStates[targetId])) return false
    if (this.sessionStates[sourceId]?.mode === 'call') {
      try { this.blockCall(sourceId, 'Leaf calls cannot send messages.') } catch { return false }
    }
    return this.canReceiveSessionMessage(targetId, sourceId)
  }

  assertCanScheduleSession(sourceId: string, targetId: string): void {
    const source = this.sessionStates[sourceId]
    const target = this.sessionStates[targetId]
    if (!source || !target) throw new Error('Cron source and target sessions must already exist.')
    if (this.deps.projectId && (source.projectId !== this.deps.projectId || target.projectId !== this.deps.projectId)) {
      throw new Error('Cron source and target must belong to this Project.')
    }
    if (source.mode !== 'session' || target.mode !== 'session') {
      throw new Error('Existing-session cron requires durable source and target sessions, not task/call executions.')
    }
    if (!this.canSendSessionMessage(sourceId, targetId)) throw new Error('Cron target does not accept messages from this session.')
    const policy = this.deps.conversationPolicies?.resolve(sourceId)
    const agent = policy ? { ...policy.agent, allowedTools: policy.agent.allowedTools ?? [] }
      : this.resolveAgentTypeTools(source.agentType).agentType
    if (sourceId !== targetId && !isToolAllowed(agent, 'message')) {
      throw new Error('Scheduling another session requires permission to message it.')
    }
    this.assertFolderAccess(sourceId)
    this.assertFolderAccess(targetId)
    this.assertHistoryWritable(sourceId)
    this.assertHistoryWritable(targetId)
  }

  async startChild(sessionId: string, task: string, context: ExecutionContext): Promise<DeliveryReceipt> {
    sessionId = this.resolveSessionIdentity(sessionId)
    if (this.deps.projectId && context.projectId !== this.deps.projectId) throw new Error('Child context belongs to another project')
    const state = this.sessionStates[sessionId]
    if (delegationOwner(state) !== context.sessionId || !state) throw new Error('Child admission requires its actual owner.')
    this.assertCanCreateChild(context.sessionId, state.mode ?? 'session')
    if (state.mode === 'call') throw new Error('Leaf calls must use blocking admission.')
    const initialInput: SessionInput = {
      kind: 'message', id: crypto.randomUUID(), timestamp: new Date().toISOString(),
      source: { kind: 'session', sessionId: context.sessionId, inputId: context.messageId, senderName: context.senderName },
      policy: 'queue', content: task,
    }
    return this.deliver(sessionId, initialInput)
  }

  private assertTeamAccess(actorId: string, taskId: string) {
    if (this.stopped || !this.sessionStates[actorId] || this.deleting.has(actorId)) throw new Error('Coordinator unavailable')
    const entry = this.teamDesk.require(actorId, taskId)
    this.assertFolderAccess(actorId)
    this.assertFolderAccess(entry.state.sessionId)
    return entry
  }

  async cancelTeamTask(context: ExecutionContext, taskId: string) {
    if (this.projectId && context.projectId !== this.projectId) throw new Error('Team belongs to another Project')
    this.assertTeamAccess(context.sessionId, taskId)
    return this.teamDesk.cancel(context.sessionId, taskId)
  }

  async delegateTeam(context: ExecutionContext, args: Record<string, unknown>) {
    const owner = context.sessionId
    const origin = this.sessionStates[owner]
    context.signal.throwIfAborted()
    this.assertCanCreateChild(owner, 'task')
    if (!this.projectId || context.projectId !== this.projectId || !isOwnerSession(origin, this.projectId) || origin.automaticWork
      || origin.channelBoundary || this.isManagedConversation(owner) || origin.retirement || this.stopped) throw new Error('Team delegation requires a durable private Web coordinator in this Project')
    const role = this.resolveAgentTypeTools(origin.agentType)
    if (!isToolAllowed(role, 'task') || !isToolAllowed(role, 'message')) throw new Error('Coordinator must be allowed to message and review its members')
    if (typeof args.task !== 'string' || !args.task.trim() || typeof args.executionKey !== 'string' || !args.executionKey) throw new Error('Delegation requires a task and execution key')
    const taskId = `team:${createHash('sha256').update(JSON.stringify([owner, args.executionKey])).digest('hex')}`
    const prior = this.teamDesk.find(owner, taskId)
    const receipt = (state: SessionState) => ({
      sessionId: state.sessionId, taskId, executionId: taskId, persistent: true, ...inferenceReceipt(this, state),
    })
    if (prior) return receipt(prior.state)
    const review = args.review as { mode?: string; max_rounds?: number; criteria?: string } | undefined
    const rounds = review?.max_rounds ?? 3
    if ((review?.mode && review.mode !== 'parent') || !Number.isSafeInteger(rounds) || rounds < 1 || rounds > 10) throw new Error('Team delegation requires coordinator review')
    let sessionId: string
    if (typeof args.sessionId === 'string') sessionId = args.sessionId
    else {
      if (!isToolAllowed(role, 'session_create')) throw new Error('Role cannot create persistent members')
      if (typeof args.title !== 'string' || !args.title.trim() || typeof args.agentType !== 'string') throw new Error('Persistent member requires a title and role')
      const agent = this.deps.agentTypes.resolve(args.agentType)
      if (!agent || agent.defaultMode !== 'session' || agent.blockedTools?.includes('report')) throw new Error('Choose a durable member role that can report')
      sessionId = newChatSessionId(id => this.getSessionState(id))
      await this.buildSession(sessionId, undefined, {
        mode: 'session', topic: args.title, createdBySessionId: owner, teamParentSessionId: owner,
        description: typeof args.description === 'string' ? args.description : undefined,
        agentType: args.agentType, config: args.config as SessionConfig | undefined,
        folderId: args.folderId as string | undefined, workdir: args.workdir as WorkdirRefV2 | undefined,
        initiativeId: args.initiativeId as string | undefined,
      })
    }
    const state = this.sessionStates[sessionId]
    if (!state || state.teamParentSessionId !== owner || state.mode !== 'session' || state.retirement || this.deleting.has(sessionId)
      || state.projectId !== this.projectId || !this.canSendSessionMessage(owner, sessionId)) throw new Error('Target must be your direct, active team member')
    this.assertHistoryWritable(sessionId)
    this.assertFolderAccess(sessionId)
    context.signal.throwIfAborted()
    await this.teamDesk.enqueue(state, taskId, args.task, rounds, review?.criteria ?? '')
    return receipt(state)
  }

  /** Derive the current physical session ID from state. */
  static currentPhysicalId(state: SessionState): string {
    return physicalSessionId(state)
  }

  private historyConflict(sessionId: string, seen = new Set<string>()): string | undefined {
    if (seen.has(sessionId)) return
    seen.add(sessionId)
    const state = this.sessionStates[sessionId]
    if (!state) return
    if (hasTruncatedLegacyHistory(state)) return sessionId
    if (state.parent?.index !== undefined) {
      const parent = state.parent
      if (hasTruncatedLegacyHistory({ sessionId: parent.id })
        && parent.physicalId?.replace(/-\d+$/, '-0') === newPhysicalSessionId(parent.id, 0, 1)) return parent.id
      return this.historyConflict(parent.id, seen)
    }
  }

  private assertHistoryWritable(sessionId: string): void {
    if (this.historyConflict(sessionId)) {
      throw new SessionIdentityError('Legacy session history uses a truncated ID and may contain another conversation. Repair the history or delete this conversation before starting fresh. Shared legacy logs are preserved.')
    }
  }

  constructor(
    private readonly deps: SessionManagerDeps,
  ) {
    if (deps.scope && deps.scope.projectId !== deps.projectId) {
      throw new Error('Session manager project scope mismatch')
    }
    this.sleepInactivityMs = deps.sleep?.inactivityMs ?? 15 * 60 * 1_000
    this.inputs = new InputRequests({
      userWait: id => this.userWaitPolicy(id),
      presence: (id, user) => this.presenceFor(id, user),
      currentContext: context => this.alignment?.currentContext(context) === true,
      getState: id => this.getSessionState(id),
      validateOptionImages: (state, paths, signal) => validateOptionImages(
        resolveSessionLocations(this.deps.workspace, state, LOCAL_NODE_ID, this.deps.workdirLookup), paths, signal),
      resolveAgentName: state => this.deps.agentTypes.resolve(state.agentType ?? 'general')?.name,
      assertAccess: id => {
        if (this.stopped || this.deleting.has(id)) throw new YieldError('unavailable', 'Input session is unavailable.')
        this.assertFolderAccess(id)
        if (this.sessionStates[id]?.mode === 'call') this.blockCall(id, 'Leaf calls cannot ask or reply.')
      },
      timeout: () => null,
      changed: sessionId => this.deps.bus.emit('session.activity.changed', { sessionId }),
      write: record => this.store.appendRawEvents(record.request.origin.physicalId, [{ input_request: record }]),
      notify: (request, context) => this.notifyInput(request, context),
    })
  }

  // Ephemeral provenance only. Never apply regenerated metadata to persisted history.
  private promptProvenance = new Map<string, { systemPrompt: string; sections: import('../agent/context/builder.ts').SystemPromptSection[]; toolsets?: ToolSetSummary[]; policyRevision?: string; policyGeneration?: string; personalBotPrompt?: string; promptIdentity?: PromptIdentity }>()

  private async runtimeSystemPrompt(sessionId: string, ctx: SessionPromptContext,
    policy?: ReturnType<NonNullable<SessionManagerDeps['conversationPolicies']>['resolve']>, state?: SessionState): Promise<string> {
    const details = policy ? this.deps.conversationPolicies!.prompt(policy, sessionId, state)
      : await this.deps.context.buildSystemPromptDetails({ ...ctx, runtimePrompt: true })
    const toolsets = summarizeActiveToolSets(ctx, details.sections)
    this.promptProvenance.set(sessionId, { ...details, toolsets, promptIdentity: policy ? undefined : promptIdentity(ctx), policyRevision: policy?.revision, policyGeneration: policy?.generation, personalBotPrompt: ctx.personalBotPrompt })
    return details.systemPrompt
  }

  get presence(): UserPresence { return this.deps.presence ?? this.localPresence }
  private readonly localPresence = new UserPresence()

  private presenceFor(id: string, user?: { channel: string; senderId: string }) {
    // Web has one authenticated local-owner principal today. Channel identities
    // are intentionally separate; Child/node liveness is never human presence.
    return this.presence.state(user ? `${user.channel}:${user.senderId}` : id.startsWith('web:') ? 'web:web-user' : 'unknown')
  }

  private userWaitPolicy(id: string): UserWaitPolicy {
    return resolveUserWaitPolicy(undefined, undefined, this.deps.getUserWaitPolicy?.())
  }

  // Only coordinator-created parent questions may bypass task correction admission.
  private readonly parentQuestions = new WeakSet<SessionInput>()

  private async deliverParentQuestion(parentId: string, input: SessionInput): Promise<void> {
    this.parentQuestions.add(input)
    try { await this.deliver(parentId, input) }
    finally { this.parentQuestions.delete(input) }
  }

  private async notifyInput(request: InputRequest, context: import('../tools/context.ts').ExecutionContext): Promise<void> {
    if (request.recipient.kind === 'parent') {
      const parent = this.getSessionState(request.recipient.sessionId)
      if (!parent || !this.getToolDefinitions(parent.sessionId, this.getActiveSession(parent.sessionId)
        ? undefined : this.resolveAgentTypeTools(parent.agentType)).some(tool => tool.name === 'reply')) {
        throw new YieldError('unavailable', 'The parent must have reply enabled to answer.')
      }
      await this.deliverParentQuestion(parent.sessionId, {
        kind: 'message', id: request.id, timestamp: request.createdAt, policy: 'steering',
        source: { kind: 'session', sessionId: request.sessionId, senderName: 'Subagent' },
        content: `Your subagent needs input, not new authorization.\n${JSON.stringify(request)}\nUse reply({ request_id: "${request.id}", text: "..." }); a normal message does not resume it.`,
      })
      return
    }
    const separator = request.sessionId.indexOf(':')
    if (separator < 1 || request.sessionId.startsWith('web:')) return
    const channelAddress = channelAddressFromSessionId(request.sessionId)
    if (channelAddress && channelAddress.projectId !== this.projectId) throw new YieldError('forbidden', 'Input belongs to another Project.')
    const message: import('../bus/events.ts').OutboundMessage = {
      event: 'response', channel: channelAddress?.platform ?? request.sessionId.slice(0, separator),
      chatId: channelAddress?.conversationId ?? request.sessionId.slice(separator + 1),
      ...(channelAddress ? { channelAddress } : {}), replyTo: context.platformMessageId, done: true,
      content: [request.question, channelAddress ? 'Open the conversation in authenticated Web to answer.'
        : `Reply with /reply ${request.id} text <your answer>, or /reply ${request.id} cancel.`, 'No answer is chosen automatically.'].join('\n'),
    }
    const stamped = this.stampPersonalNotification(request.sessionId, message)
    if (this.deps.deliverInput) await this.deps.deliverInput(stamped)
    else this.deps.bus.emit('message.outbound', stamped)
  }

  get workspace(): string {
    return this.deps.workspace
  }
  get projectId(): string | undefined {
    return this.deps.projectId
  }
  get workdirLookup(): WorkdirLookup | undefined {
    return this.deps.workdirLookup
  }
  getNodeInventory(): NodeInventoryResponse | undefined {
    return this.deps.getNodeInventory?.()
  }
  get remoteExecutor(): Executor | undefined {
    return this.deps.remoteExecutor
  }
  getPromptCaptures(sessionId: string) {
    sessionId = this.resolveSessionIdentity(sessionId)
    this.assertFolderAccess(sessionId)
    return this.deps.promptCaptures?.list(sessionId)
  }
  getPromptCaptureStatus(sessionId: string) {
    sessionId = this.resolveSessionIdentity(sessionId)
    this.assertFolderAccess(sessionId)
    return this.deps.promptCaptures?.status(sessionId)
  }
  private get store(): SessionStore {
    return this.deps.store
  }

  /**
   * Hot-swap the LLM provider and defaults at runtime (e.g. after config PATCH).
   * Provider changes affect new sessions; LLM defaults are supplied per
   * message, so active sessions use the latest defaults on their next turn.
   */
  updateProvider(provider: LLMProvider): void {
    this.deps.provider = provider
    console.info('[session-manager] Provider hot-swapped')
  }

  /** Compatibility query: execution mode, never role, determines reusability. */
  isEphemeralSession(sessionId: string): boolean {
    sessionId = this.resolveSessionIdentity(sessionId)
    const state = this.sessionStates[sessionId]
    return !!state && state.mode !== 'session'
  }

  /** A task can be corrected by its actual parent only while the original execution runs. */
  canReceiveSessionMessage(sessionId: string, sourceId?: string): boolean {
    sessionId = this.resolveSessionIdentity(sessionId)
    if (this.deps.projectId && !this.sessionStates[sessionId]) return false
    const state = this.sessionStates[sessionId]
    if (sourceId && !allowsTeamMessage(this.sessionStates[sourceId], state)) return false
    if (state?.mode === 'task') return !!sourceId && delegationOwner(state) === sourceId
      && state.executionStatus === 'running' && this.sessions[sessionId]?.accepting === true
    return !this.isEphemeralSession(sessionId)
  }

  // ── Lifecycle (start / stop / dispatch / recovery) ──────────────────

  async start(startup = new StartupTimings('project', this.deps.projectId)): Promise<void> {
    if (this.stopPromise) await this.stopPromise
    this.stopPromise = undefined
    this.stopped = false
    this.inputs.start()
    this.archivedWorkdirs = new Set((await this.store.listArchiveReferences?.() ?? []).flatMap(ref => {
      if (ref.projectId !== this.deps.projectId) throw new Error('Archived ownership project mismatch')
      return ref.workdir ? [JSON.stringify([ref.workdir.nodeId, ref.workdir.workdirId])] : []
    }))
    // Load all session states into memory cache
    this.sessionStates = await startup.measure('session-load', () => this.store.listAllStates())
    this.teamIds.clear()
    for (const state of Object.values(this.sessionStates)) {
      this.indexMember(state)
      if (state.statePersistence && state.automationCallerSettled) await this.finalizeAutomation(state.sessionId)
    }
    for (const state of Object.values(this.sessionStates)) {
      if (this.historyConflict(state.sessionId)) {
        console.error(`[session-manager] Session ${state.sessionId} has potentially shared legacy history; automatic continuation is blocked pending explicit repair.`)
      }
    }
    await startup.measure('session-migrate', async () => {
      // Migration replaces these fields, never mutates nested values. Do not
      // serialize unrelated prompt drafts, working context or task payloads.
      const migrationFields = (s: SessionState) => [s.automaticWork, s.automation, s.automationVersion,
        s.projectId, s.mode, s.workdir, s.createdBySessionId, s.teamParentSessionId, s.parentSessionId, s.reportTo, s.executionStatus, s.executionId]
      for (const state of Object.values(this.sessionStates)) {
        const persisted = migrationFields(state)
        if (state.automaticWork) {
          state.automaticWork = automaticWorkSessionSchema.parse(state.automaticWork)
          if (state.mode !== 'session') throw new Error('Automatic Work executor must be durable')
        }
        const historicalAutomation = resolveAutomationSession(state)
        if (historicalAutomation?.config?.source !== 'system') state.automation ??= historicalAutomation
        state.automationVersion = 1
        if (this.deps.projectId) {
          const address = channelAddressFromSessionId(state.sessionId)
          if (address && address.projectId !== this.deps.projectId) throw new Error('Bot session project mismatch')
          if (state.projectId && state.projectId !== this.deps.projectId) throw new Error('Session project mismatch')
          state.projectId = this.deps.projectId
        }
        if (!isExecutionMode(state.mode)) {
          // Built-in historical lifetimes are fixed, even when the current role was edited.
          const historical = ['verify', 'reflector', 'soul-reflector', 'encapsulator'].includes(state.agentType ?? '')
            ? 'task' : ['general', 'sub', 'explore', 'plan'].includes(state.agentType ?? 'general')
            ? 'session' : this.deps.agentTypes.resolve(state.agentType ?? 'general')?.defaultMode ?? 'session'
          state.mode = historical
        }
        if (state.mode === 'session') {
          const formerOwner = state.parentSessionId ?? (state.parent?.index === undefined
            && (state.workspaceRoot || state.reportTo || state.description || state.parent?.physicalId) ? state.parent?.id : undefined)
          if (formerOwner || state.workspaceRoot) {
            // Keep workspaceRoot as a data-location compatibility key, not an owner:
            // managed-session capabilities and sessionDataDir must not change.
            state.workdir = normalizeSessionLocality(state).workdir
          }
          if (formerOwner && formerOwner !== state.sessionId) state.createdBySessionId ??= formerOwner
          state.parentSessionId = null
          delete state.reportTo
        }
        if (state.mode !== 'session' && ['running', 'waiting', 'pending'].includes(state.executionStatus ?? '')) {
          state.executionStatus = 'cancelled'
        }
        if (state.mode !== 'session') state.executionId ??= state.sessionId
        if (!isDeepStrictEqual(migrationFields(state), persisted)) await this.store.saveState(state.sessionId, state)
      }
    })
    await startup.measure('session-lineage', async () => {
      for (const state of Object.values(this.sessionStates)) {
        if (!state.children) continue
        const children: string[] = []
        for (const id of state.children) if (delegationOwner(await this.readSessionState(id)) === state.sessionId) children.push(id)
        if (children.length !== state.children.length) {
          state.children = children
          await this.store.saveState(state.sessionId, state)
        }
      }
    })
    // Legacy one-shot records remain closed even when they predate lifecycle status.
    await startup.measure('session-task-history', async () => {
      for (const state of Object.values(this.sessionStates)) {
        if (!this.isEphemeralSession(state.sessionId)) continue
        if (this.historyConflict(state.sessionId)) continue
        // Persisted execution status already closes one-shot admission; only legacy records need inference.
        if (state.executionStatus) continue
        if (state.lastActivityAt || state.segmentIndex > 0) this.acceptedInputs.add(state.sessionId)
        let finalResponse = false
        for await (const record of this.store.readSessionLog(SessionManager.currentPhysicalId(state))) {
          if ((typeof record.role === 'string' && record.role !== 'system') || record.session_recovered) {
            this.acceptedInputs.add(state.sessionId)
            finalResponse = record.role === 'assistant' && !(Array.isArray(record.tool_calls) && record.tool_calls.length)
          }
        }
        if (!state.executionStatus) {
          state.executionStatus = this.acceptedInputs.has(state.sessionId) ? finalResponse ? 'completed' : 'cancelled' : 'pending'
          await this.store.saveState(state.sessionId, state)
        }
      }
    })

    if (this.reportSubscription) this.deps.bus.off(this.reportSubscription)
    const report = (fact: SessionTurnFact) => this.reportCompletion(fact)
    this.reportSubscription = this.deps.bus.on('session.turn.finished', this.deps.scope?.bind(report) ?? report)
    await startup.measure('session-reports', async () => {
      for (const state of Object.values(this.sessionStates)) {
        if (state.mode !== 'task' || state.completionReported || !state.lastActivityAt || !state.reportTo) continue
        if (this.historyConflict(state.sessionId)) continue
        if (state.task?.workflow) {
          const w = state.task.workflow
          if (!w.terminal && !(w.mode === 'parent' && state.task.status === 'in_review' && !w.decision)) await this.failTaskReview(state, 'Workflow interrupted by process restart; no automatic write replay.')
          continue
        }
        if (Object.values(this.sessionStates).some(s => s.task?.workflow?.reviewerSessionId === state.sessionId)) continue
        let fact: SessionTurnFact | undefined
        for await (const record of this.store.readSessionLog(SessionManager.currentPhysicalId(state))) {
          if (record.execution_receipt) {
            const receipt = record.execution_receipt as SessionTurnFact
            if (!state.task || receipt.runId === state.task.activeRunId) fact = receipt
          }
        }
        if (!fact && state.executionStatus === 'cancelled') {
          fact = {
            sessionId: state.sessionId, turnId: state.executionId ?? state.sessionId,
            inputId: state.executionKey ?? state.sessionId,
            source: { kind: 'session', sessionId: state.parentSessionId ?? state.parent?.id ?? state.sessionId },
            status: 'cancelled', content: '', error: 'Execution interrupted by process restart.',
            ...(state.task ? { runId: state.task.activeRunId } : {}),
          }
        }
        if (fact) await this.reportCompletion(fact)
      }
    })
    await startup.measure('session-recovery', () => this.recoverIncompleteSessions())
    for (const state of Object.values(this.sessionStates)) if (state.team?.active) await this.teamDesk.recover(state)
    for (const state of Object.values(this.sessionStates)) if (state.statePersistence && state.automationCallerSettled) await this.finalizeAutomation(state.sessionId)
  }

  /** Called at creation, before admission; no Work lifecycle mutations. */
  async configureTaskReview(sessionId: string, assignment: string, review: { mode: 'parent' | 'agent'; agentType?: string; maxRounds: number; criteria: string }): Promise<void> {
    sessionId = this.resolveSessionIdentity(sessionId)
    const state = this.sessionStates[sessionId]
    if (!state?.task || state.executionStatus !== 'pending') throw new Error('Review policy requires a fresh local task')
    const task = parseTaskRecord({ ...state.task, workflow: { ...review, assignment } })
    await this.store.saveState(sessionId, { ...state, task })
    state.task = task
  }

  private async saveReviewTask(state: SessionState, task: TaskRecord): Promise<void> {
    await this.store.saveState(state.sessionId, { ...state, task, completed: task.status === 'closed' })
    state.task = task
    state.completed = task.status === 'closed'
  }

  /** Structured verdict only. A reviewer final is not a verdict. */
  async reviewTask(actorId: string, workerId: string, revision: number, outcome: 'pass' | 'changes_requested' | 'blocked', content: string): Promise<TaskRecord> {
    if (workerId.startsWith('team:')) {
      this.assertTeamAccess(actorId, workerId)
      return this.teamDesk.review(actorId, workerId, revision, outcome, content)
    }
    const result = await this.withStateCreation(workerId, async () => {
      const state = this.sessionStates[workerId]
      const task = state?.task
      const w = task?.workflow
      if (!task || !w || !this.sessionStates[actorId] || this.stopped) throw new Error('Review workflow unavailable')
      if (actorId === workerId || actorId !== (w.mode === 'parent' ? task.creatorSessionId : w.reviewerSessionId)) throw new Error('Review authority denied')
      if (task.status !== 'in_review' || w.terminal || w.decision || revision !== task.revision) throw new Error('Stale or duplicate review revision')
      if (!['pass', 'changes_requested', 'blocked'].includes(outcome) || typeof content !== 'string' || (outcome !== 'pass' && !content.trim())) throw new Error('Review outcome requires actionable content')
      const next = { ...task, version: task.version + 1, workflow: { ...w, decision: { revision, outcome, content } } }
      await this.saveReviewTask(state, next)
      return structuredClone(next)
    })
    // Agent verdicts are applied after the independent review run settles.
    if (result.workflow!.mode === 'parent') await this.advanceTaskReview(this.sessionStates[workerId])
    return result
  }

  // A parent can read and decide a submission while its notification waits behind
  // the active turn. Check the live task at consumption, not display attributes.
  private redundantTaskNotice(target: string, input: SessionMessageInput): boolean {
    const source = input.source
    if (source.kind !== 'event' || source.coalesced || !source.origin || input.media?.length) return false
    const worker = source.origin.sessionId
    if (source.eventId.startsWith('team-review:') && source.type === 'subagent-review-requested') {
      const member = this.sessionStates[worker]
      const active = member?.team?.active
      return member?.teamParentSessionId !== target || !active || active.status !== 'in_review'
        || source.eventId !== `team-review:${active.taskId}:${active.revision}:review`
    }
    const task = this.sessionStates[worker]?.task
    const workflow = task?.workflow
    if (!task || workflow?.mode !== 'parent' || task.creatorSessionId !== target) return false
    const prefix = `task-review:${worker}:`
    if (!source.eventId.startsWith(prefix)) return false
    if (source.type === 'subagent-review-requested') {
      const match = /^(\d+):review$/.exec(source.eventId.slice(prefix.length))
      if (!match) return false
      const revision = Number(match[1])
      return revision < task.revision || (revision === task.revision &&
        (task.status !== 'in_review' || !!workflow.terminal || workflow.decision?.revision === revision))
    }
    const receipt = task.reviewReceipt
    return source.type === 'subagent-complete' && source.eventId === `${prefix}${task.revision}:passed`
      && workflow.terminal === 'passed' && receipt?.actorSessionId === target && receipt.revision === task.revision
      && workflow.submission?.revision === task.revision && workflow.submission.content === input.content
  }

  private async emitReviewOutcome(state: SessionState, kind: 'review' | 'passed' | 'failed', content: string): Promise<void> {
    const task = state.task!
    const w = task.workflow!
    if (kind !== 'review' && w.delivered) return
    // Persist before publishing: restart never replays writes or a successful delivery.
    if (kind !== 'review') await this.saveReviewTask(state, { ...task, workflow: { ...w, delivered: true } })
    await this.deps.events.emit({
      id: `task-review:${state.sessionId}:${task.revision}:${kind}${kind === 'failed' ? `:${task.activeRunId ?? 'none'}` : ''}`, type: kind === 'review' ? 'subagent-review-requested' : kind === 'passed' ? 'subagent-complete' : 'subagent-failed',
      source: 'subagent', targetSessionId: kind === 'review' ? task.creatorSessionId : state.reportTo ?? task.creatorSessionId, senderName: 'Task review', content,
      origin: { sessionId: state.sessionId, inputId: state.executionKey ?? state.sessionId, source: { kind: 'session', sessionId: state.sessionId } },
      meta: { kind: 'subagent', sourceSessionId: state.sessionId, mode: 'task', executionStatus: kind === 'passed' ? 'completed' : kind === 'failed' ? 'failed' : 'pending', revision: task.revision, taskStatus: task.status },
    })
  }

  private async failTaskReview(state: SessionState, reason: string): Promise<void> {
    const task = state.task!
    await this.saveReviewTask(state, { ...task, version: task.version + 1, workflow: { ...task.workflow!, terminal: 'failed', failure: reason } })
    await this.emitReviewOutcome(state, 'failed', `Task review failed: ${reason}`)
  }

  private async advanceTaskReview(state: SessionState): Promise<void> {
    const task = state.task!
    const w = task.workflow!
    const decision = w.decision
    if (w.terminal || !decision) return
    if (decision.outcome === 'blocked') return this.failTaskReview(state, decision.content)
    if (decision.outcome === 'pass') {
      const next = transitionTaskLifecycle(task, w.mode === 'parent' ? task.creatorSessionId : w.reviewerSessionId!, { type: 'close', revision: decision.revision })
      await this.saveReviewTask(state, { ...task, ...next, version: task.version + 1, reviewReceipt: { actorSessionId: w.mode === 'parent' ? task.creatorSessionId : w.reviewerSessionId!, revision: task.revision, runId: task.activeRunId!, at: new Date().toISOString() }, workflow: { ...w, terminal: 'passed' } })
      await this.emitReviewOutcome(state, 'passed', w.submission!.content)
      return
    }
    if (task.revision >= w.maxRounds) return this.failTaskReview(state, `Review round budget (${w.maxRounds}) exhausted. ${decision.content}`)
    const next = transitionTaskLifecycle(task, w.mode === 'parent' ? task.creatorSessionId : w.reviewerSessionId!, { type: 'request_changes', revision: decision.revision })
    await this.saveReviewTask(state, { ...task, ...next, version: task.version + 1, activeRunId: undefined, workflow: { ...w, decision: undefined, reviewerSessionId: undefined } })
    state.executionStatus = 'pending'
    state.completionReported = false
    await this.store.saveState(state.sessionId, state)
    this.acceptedInputs.delete(state.sessionId)
    const input: SessionInput = { id: crypto.randomUUID(), kind: 'message', content: `Review requested changes for revision ${decision.revision}:\n${decision.content}`, policy: 'next-step', timestamp: new Date().toISOString(), source: { kind: 'session', sessionId: task.creatorSessionId } }
    this.taskRunInputs.add(input)
    await this.deliver(state.sessionId, input)
  }

  private async requestTaskReview(state: SessionState, fact: SessionTurnFact): Promise<void> {
    const task = state.task!
    const w = task.workflow!
    if (w.terminal) return
    if (fact.status !== 'completed') return this.failTaskReview(state, fact.error ?? `Worker ${fact.status}`)
    if (w.submission?.revision === task.revision) return
    const submission = { revision: task.revision, content: fact.content ?? '', artifactRef: task.submissions.at(-1)!.artifactRef }
    await this.saveReviewTask(state, { ...task, workflow: { ...w, submission } })
    const prompt = `Review the fixed submission below against the original assignment and acceptance criteria. Do not edit worker artifacts. Use task(action=review, taskId=${JSON.stringify(state.sessionId)}, revision=${task.revision}, outcome=pass|changes_requested|blocked, content=...) for a structured verdict; natural-language finals are not verdicts.\nOriginal assignment:\n${w.assignment}\nAcceptance criteria:\n${w.criteria}\nIn the verdict content, address each original criterion separately: mark it passed, failed, or not verified, and give the actual evidence or describe the gap. Distinguish independently verified evidence from the worker's claims. Do not return pass if any required criterion failed or was not verified. Do not add acceptance criteria.\nSubmission revision ${task.revision}; artifact: ${submission.artifactRef}\n${submission.content}`
    if (w.mode === 'parent') { await this.emitReviewOutcome(state, 'review', prompt); return }
    const reviewerId = `virtual:review-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
    const owner = this.sessionStates[task.creatorSessionId]
    await this.buildSession(reviewerId, { id: owner.sessionId, physicalId: SessionManager.currentPhysicalId(owner) }, { mode: 'task', agentType: w.agentType, parentSessionId: owner.sessionId, description: `Review ${state.name ?? state.sessionId} revision ${task.revision}`, workspaceRoot: state.workspaceRoot, workdir: state.workdir, folderId: state.folderId, workPolicy: state.workPolicy })
    await this.saveReviewTask(state, { ...state.task!, reviewerSessionId: reviewerId, workflow: { ...state.task!.workflow!, reviewerSessionId: reviewerId } })
    await this.deliver(reviewerId, { id: crypto.randomUUID(), kind: 'message', content: prompt, policy: 'queue', timestamp: new Date().toISOString(), source: { kind: 'session', sessionId: owner.sessionId } })
  }

  private readonly taskRunInputs = new WeakSet<SessionInput>()

  private reportCompletion(fact: SessionTurnFact): Promise<void> {
    const state = this.sessionStates[fact.sessionId]
    if (state?.team?.active?.inputId === fact.inputId && !this.deleting.has(fact.sessionId)) {
      const report = this.teamDesk.settle(state, fact)
      this.reporting.set(fact.sessionId, report)
      const clear = () => { if (this.reporting.get(fact.sessionId) === report) this.reporting.delete(fact.sessionId) }
      void report.then(clear, clear)
      return report
    }
    if (!state || state.mode !== 'task' || this.deleting.has(fact.sessionId)) return Promise.resolve()
    const reviewOwner = Object.values(this.sessionStates).find(s => s.task?.workflow?.reviewerSessionId === fact.sessionId)
    if (reviewOwner) {
      const w = reviewOwner.task!.workflow!
      if (w.terminal) return Promise.resolve()
      const pending = this.reporting.get(fact.sessionId)
      if (pending) return pending
      const report = Promise.resolve().then(() => fact.status !== 'completed' || !w.decision
        ? this.failTaskReview(reviewOwner, fact.error ?? 'Reviewer ended without a structured verdict')
        : this.advanceTaskReview(reviewOwner)).catch(error => this.failTaskReview(reviewOwner, String(error)))
      this.reporting.set(fact.sessionId, report)
      const cleanup = () => { if (this.reporting.get(fact.sessionId) === report) this.reporting.delete(fact.sessionId) }
      void report.then(cleanup, cleanup)
      return report
    }
    if (state.task && (!fact.runId || fact.runId !== state.task.activeRunId)) return Promise.resolve()
    const targetId = state.reportTo
    if ((!state.task && (!targetId || targetId === fact.sessionId || this.deleting.has(targetId)
      || (targetId === (state.parentSessionId ?? state.parent?.id) && !this.sessionStates[targetId])))
      || (state.task ? state.task.reportedRunIds.includes(state.task.activeRunId ?? '') : state.completionReported)) return Promise.resolve()
    const key = fact.sessionId
    const pending = this.reporting.get(key)
    if (pending) return pending
    const report = Promise.resolve().then(async () => {
      if (state.task && fact.status === 'completed' && state.task.status === 'working') {
        await this.withStateCreation(state.sessionId, async () => {
          const task = state.task!
          if (task.status !== 'working') return
          const next = { ...transitionTaskLifecycle(task, state.sessionId, { type: 'submit', runId: task.activeRunId!, artifactRef: `${SessionManager.currentPhysicalId(state)}#${fact.turnId}` }), version: task.version + 1, reportedRunIds: task.reportedRunIds }
          await this.store.saveState(state.sessionId, { ...state, task: next, completed: false })
          state.task = next
          state.completed = false
        })
      }
      if (state.task?.workflow) {
        try { await this.requestTaskReview(state, fact) }
        catch (error) { await this.failTaskReview(state, String(error)) }
        return
      }
      const markReported = () => this.withStateCreation(state.sessionId, async () => {
        const task = state.task
        const next = { ...state, completionReported: true, ...(task && fact.runId ? { task: { ...task, reportedRunIds: [...new Set([...task.reportedRunIds, fact.runId])] } } : {}) }
        await this.store.saveState(state.sessionId, next)
        Object.assign(state, next)
      })
      if (!targetId || targetId === fact.sessionId || this.deleting.has(targetId)
        || (targetId === (state.parentSessionId ?? state.parent?.id) && !this.sessionStates[targetId])) { await markReported(); return }
      const content = (fact.status === 'failed' ? fact.error : fact.content)?.trim()
      const eventId = `subagent-completion:${fact.sessionId}${state.task ? `:${state.task.activeRunId}` : ''}`
      this.completionEvents.set(eventId, { sourceId: fact.sessionId, targetId })
      try {
        await this.deps.events.emit({
          id: eventId,
          type: fact.status === 'failed' ? 'subagent-failed' : fact.status === 'cancelled' ? 'subagent-cancelled' : 'subagent-complete',
          source: 'subagent', targetSessionId: targetId, senderName: 'Subagent',
          content: content || (fact.status === 'cancelled' ? fact.error ?? 'Subagent execution cancelled.' : fact.status === 'failed' ? 'Subagent request failed' : 'Subagent completed.'),
          origin: { sessionId: fact.sessionId, inputId: fact.inputId, source: { kind: 'session', sessionId: fact.sessionId } },
          meta: {
            kind: 'subagent', sourceSessionId: fact.sessionId, agentType: state.agentType,
            mode: state.mode, executionId: state.executionId, executionStatus: fact.status,
            ...(state.task ? { runId: state.task.activeRunId, taskStatus: state.task.status, revision: state.task.revision } : {}),
          },
        })
        await markReported()
      } finally {
        this.completionEvents.delete(eventId)
      }
    })
    this.reporting.set(key, report)
    const cleanup = () => { if (this.reporting.get(key) === report) this.reporting.delete(key) }
    void report.then(() => { cleanup(); this.retrySettledAutomations() }, () => {})
    void report.then(cleanup, cleanup)
    return report
  }

  /** Structured acceptance commands. No text message can authorize these transitions. */
  async taskAction(actorSessionId: string, sessionId: string, action: string, expectedVersion?: number, fields: { reviewerSessionId?: string | null; revision?: number; content?: string } = {}): Promise<TaskRecord> {
    if (sessionId.startsWith('team:')) {
      if (action !== 'read') throw new Error('Use a new delegation for a settled team task')
      return this.assertTeamAccess(actorSessionId, sessionId).task
    }
    let runInput: SessionInput | undefined
    const result = await this.withStateCreation(sessionId, async () => {
      const actor = this.sessionStates[actorSessionId]
      const state = this.sessionStates[sessionId]
      if (!actor || actor.mode === 'call' || !state?.task || this.stopped || this.deleting.has(sessionId)
        || (this.deps.projectId && (actor.projectId !== this.deps.projectId || state.projectId !== this.deps.projectId))) throw new Error('Reviewable task is unavailable')
      const task = state.task
      if (![task.creatorSessionId, task.workerSessionId, task.reviewerSessionId].includes(actorSessionId)) throw new Error('Task access denied')
      if (action === 'read') return structuredClone(task)
      if (task.workflow && action !== 'retry') throw new Error('Managed review tasks use structured review, not manual lifecycle commands')
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion !== task.version) throw new Error('Task version conflict; read the current task before retrying')
      let next: TaskRecord
      if (action === 'retry') {
        if (actorSessionId !== task.creatorSessionId) throw new Error('Only the creator may retry a failed task')
        if (state.mode !== 'task' || state.executionStatus !== 'failed' || task.status !== 'working') throw new Error('Only a failed local worker may be retried')
        if (this.sessions[sessionId] || this.reporting.has(sessionId) || this.preparations.has(sessionId)) throw new Error('Wait for the previous execution and report to settle')
        if (task.workflow && (task.workflow.terminal !== 'failed' || task.workflow.decision)) throw new Error('Review decisions cannot be retried as worker failures')
        next = { ...task, activeRunId: undefined, version: task.version + 1,
          ...(task.workflow ? { workflow: { ...task.workflow, terminal: undefined, failure: undefined, delivered: undefined, submission: undefined, reviewerSessionId: undefined } } : {}) }
        runInput = { id: crypto.randomUUID(), kind: 'message', content: 'Continue the original assignment after the previous execution failed. Inspect the recorded history, tool results, and existing artifacts before acting. Preserve completed work; do not blindly replay tool calls or repeat side effects whose outcome is uncertain. Verify uncertain outcomes first. This is a continuation of the same task, not a new assignment.', policy: 'next-step', timestamp: new Date().toISOString(), source: { kind: 'session', sessionId: actorSessionId } }
        this.taskRunInputs.add(runInput)
      } else if (action === 'run') {
        if (actorSessionId !== task.creatorSessionId) throw new Error('Only the creator may run a revision')
        if (!fields.content?.trim()) throw new Error('A revision run requires explicit instructions')
        if (this.sessions[sessionId] || this.reporting.has(sessionId) || !['completed', 'failed', 'cancelled'].includes(state.executionStatus ?? '')) throw new Error('Wait for the previous run and its report to settle')
        if (task.status !== 'changes_requested' && !(task.status === 'working' && ['failed', 'cancelled'].includes(state.executionStatus ?? ''))) throw new Error('Task is not ready for another run')
        next = { ...task, status: 'changes_requested', activeRunId: undefined, version: task.version + 1 }
        runInput = { id: crypto.randomUUID(), kind: 'message', content: fields.content, policy: 'next-step', timestamp: new Date().toISOString(), source: { kind: 'session', sessionId: actorSessionId } }
        this.taskRunInputs.add(runInput)
      } else {
        let command: TaskLifecycleAction
        if (action === 'set_reviewer') {
          if (fields.reviewerSessionId !== null && (!fields.reviewerSessionId || !this.sessionStates[fields.reviewerSessionId] || this.sessionStates[fields.reviewerSessionId].mode === 'call' || (this.deps.projectId && this.sessionStates[fields.reviewerSessionId].projectId !== this.deps.projectId))) throw new Error('Reviewer must be an existing non-call session in this Project')
          command = { type: 'set_reviewer', reviewerSessionId: fields.reviewerSessionId! }
        } else if (action === 'close' || action === 'request_changes') command = { type: action, revision: fields.revision! }
        else if (action === 'cancel') command = { type: 'cancel' }
        else throw new Error('Unknown task action')
        next = { ...transitionTaskLifecycle(task, actorSessionId, command), version: task.version + 1, reportedRunIds: task.reportedRunIds }
        if (action === 'close') next.reviewReceipt = { actorSessionId, revision: task.revision, runId: task.submissions.at(-1)!.runId, at: new Date().toISOString() }
      }
      const patch = { ...state, task: next, completed: next.status === 'closed', ...(runInput ? { executionStatus: 'pending' as const, completionReported: false } : {}) }
      await this.store.saveState(sessionId, patch)
      Object.assign(state, patch)
      if (runInput) this.acceptedInputs.delete(sessionId)
      if (action === 'cancel') this.sessions[sessionId]?.cancel()
      this.deps.bus.emit('session.changed', { sessionId })
      return structuredClone(next)
    })
    if (runInput) {
      try { await this.deliver(sessionId, runInput) }
      catch (error) {
        const state = this.sessionStates[sessionId]
        if (state) { state.executionStatus = 'failed'; await this.store.saveState(sessionId, state) }
        throw error
      }
      return structuredClone(this.sessionStates[sessionId].task!)
    }
    return result
  }

  invalidateSystemPrompts(): void {
    this.promptRevision++
  }

  /** Stops admissions immediately; resolves after active work and preparation quiesce. */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    this.stopped = true
    this.shutdownController.abort()
    clearTimeout(this.sessionFollowUpTimer)
    clearTimeout(this.kickoffWakeTimer)
    this.kickoffWakeTimer = undefined
    if (this.reportSubscription) this.deps.bus.off(this.reportSubscription)
    this.reportSubscription = undefined
    const sessions = new Set(Object.values(this.sessions))
    const errors: unknown[] = []
    const stopSession = (session: Session | EphemeralSession) => {
      try { session.stop() } catch (error) { errors.push(error) }
    }
    this.stopPromise = Promise.resolve().then(async () => {
      // Admission errors belong to their deliver callers. Wait for them rather
      // than allowing an in-flight preparation to outlive shutdown.
      await Promise.allSettled(this.preparations.values())
      await this.kickoffDrain
      await this.sessionFollowUpDrain
      await Promise.allSettled(this.stateCreations.values())
      for (const session of Object.values(this.sessions)) {
        if (sessions.has(session)) continue
        sessions.add(session)
        stopSession(session)
      }
      const completed = await Promise.allSettled([...sessions].map((session) => session.completion))
      await this.inputs.settled()
      for (const result of completed) {
        if (result.status === 'rejected') errors.push(result.reason)
      }
      await Promise.allSettled(this.reporting.values())
      await Promise.allSettled(this.automationFinalizers)
      this.deps.promptCaptures?.close()
      if (errors.length) throw new AggregateError(errors, 'Session shutdown failed')
    })
    for (const session of sessions) stopSession(session)
    this.inputs.stop()
    return this.stopPromise
  }

  private passiveInputIds = new Map<string, Set<string>>()
  /** A persisted processor may publish before the first new arrival after restart. */
  private async recordedIds(state: SessionState): Promise<Set<string>> {
    let seen = this.passiveInputIds.get(state.sessionId)
    if (!seen) {
      seen = new Set<string>()
      for (let segment = 0; segment <= state.segmentIndex; segment++) {
        for await (const record of this.store.readSessionLog(physicalSessionId(state, segment))) {
          if (typeof record.channel_input_id === 'string') seen.add(record.channel_input_id)
        }
      }
      this.passiveInputIds.set(state.sessionId, seen)
    }
    return seen
  }

  /** Trusted adapter host path only. No Agent/Session loop or reply is constructed. */
  recordPassiveChannel(source: ChannelSource, message: PassiveChannelMessage, assertLive: () => void): Promise<DeliveryReceipt> {
    const sessionId = passiveChannelId(source)
    parseChannelSource(source, sessionId, this.deps.projectId)
    return this.withSessionPreparation(sessionId, async () => {
      assertLive()
      if (this.stopped || this.deleting.has(sessionId)) throw new Error('Passive inbox unavailable')
      if (message.channel !== source.platform || message.chatId !== source.conversationId || !message.messageId || !message.senderId) throw new Error('Passive input origin mismatch')
      const address = message.channelAddress
      if (address && (address.projectId !== source.projectId || address.botInstanceId !== source.connectionId || address.platform !== source.platform || address.conversationId !== source.conversationId)) throw new Error('Passive input address mismatch')
      if ([message.messageId, message.senderId].some(value => value.length > 512 || /[\x00-\x1f\x7f]/.test(value))) throw new Error('Invalid passive message identity')
      let state = this.sessionStates[sessionId]
      if (!state) {
        await this.buildSession(sessionId, undefined, { channelSource: source, mode: 'session' })
        state = this.sessionStates[sessionId]
      }
      const old = parseChannelSource(state.channelSource, sessionId, this.deps.projectId, state.channelIdentityMigration)
      // Names refresh; immutable routing ancestry cannot silently drift.
      for (const key of ['kind', 'parentId', 'guildId', 'recipientId', 'botUserId'] as const) if (old && old[key] !== source[key]) throw new Error('Passive origin ancestry changed')
      const physicalId = SessionManager.currentPhysicalId(state)
      const seen = await this.recordedIds(state)
      if (seen.has(message.messageId)) return { status: 'accepted', disposition: 'filtered', sessionId, inputId: message.messageId, delivery: 'silent' }
      {
        const refs = message.attachmentReferences ?? []
        const text = message.content.slice(0, 32000) + (refs.length ? '\n[Passive attachment references; not downloaded] ' + JSON.stringify(refs) : '')
        const input = channelMessageInput({ ...message, content: text, isGroup: source.kind !== 'direct',
          platformMessageId: message.platformMessageId ?? message.messageId, media: undefined, silent: true, retry: undefined, delivery: undefined, admin: false })
        if (input.kind !== 'message') throw new Error('Passive input must be a message')
        const entry = { ...await buildUserChatMessage(input, this.workspace, this.workspace), timestamp: message.timestamp }
        assertLive()
        await this.store.appendMessages(physicalId, [{ role: entry.role, content: entry.content, name: entry.name, timestamp: message.timestamp, channel_input_id: message.messageId, channel_receipt: true }])
        seen.add(message.messageId)
        const active = this.sessions[sessionId]
        if (active instanceof Session) active.groupInbox?.receive(message.messageId, entry)
        this.deps.bus.emit('session.message.appended', { sessionId, physicalSessionId: physicalId, message: entry })
      }
      assertLive()
      await this.saveState(sessionId, Object.assign(state, { channelSource: source, chatName: source.name ?? state.chatName, lastActivityAt: message.timestamp }))
      return { status: 'accepted', sessionId, inputId: message.messageId, delivery: 'silent' }
    })
  }

  /** Already persisted and published by the transport. No Agent activation,
   * command, turn or extra visible message; only authorized media needs a write. */
  private async acceptGroupBackground(state: SessionState, input: SessionMessageInput): Promise<DeliveryReceipt> {
    const { sessionId } = state
    this.authorizeConversationInput(sessionId, input)
    if (input.media?.length) {
      const locations = resolveSessionLocations(this.workspace, state, undefined, this.deps.workdirLookup)
      if (!locations.workdir.available) throw new Error(`Session workdir unavailable: ${locations.workdir.reason}`)
      const cwd = locations.workdir.locality === 'local' ? locations.workdir.path : locations.sessionDataDir
      const { signal } = this.shutdownController
      const [prepared] = await prepareNewMessageImages([await buildUserChatMessage(input, this.workspace, cwd, signal)], signal)
      const message = { ...prepared, timestamp: input.timestamp }
      this.authorizeConversationInput(sessionId, input)
      if (this.stopped || this.deleting.has(sessionId)) throw new Error('Channel inbox unavailable')
      await this.store.appendRawEvents(physicalSessionId(state), [{ channel_input_admitted: { id: input.id, message, silent: true } }])
      const active = this.sessions[sessionId]
      if (active instanceof Session) active.groupInbox?.enrich(input.id, message)
    }
    this.deps.bus.emit('session.input.accepted', { sessionId, input })
    return { status: 'accepted', sessionId, inputId: input.id, delivery: 'silent' }
  }

  /**
   * Legacy channel adapter. Directed internal producers use deliver instead.
   */
  async dispatch(msg: InboundMessage, llm: LlmRuntimeConfig): Promise<void> {
    await this.deliver(deriveSessionId(msg), channelMessageInput(msg), llm)
  }

  private automaticWorkAdmission?: (sessionId: string, input: SessionInput, admit: (beforeDispatch?: () => void, verifyKickoff?: (signal: AbortSignal) => Promise<void>) => Promise<DeliveryReceipt>) => Promise<DeliveryReceipt>
  private automaticKickoffReconciled?: (entry: WorkKickoff, inspectReason?: string) => Promise<void>
  /** Host controller owns all automatic executor admissions, including ordinary resume/replies. */
  setAutomaticWorkAdmission(handler: NonNullable<SessionManager['automaticWorkAdmission']>,
    reconciled?: (entry: WorkKickoff, inspectReason?: string) => Promise<void>): void {
    this.automaticWorkAdmission = handler
    this.automaticKickoffReconciled = reconciled
  }
  /** Resolves after preparation and admission, never after model completion. */
  deliver(sessionId: string, input: SessionInput, llm?: LlmRuntimeConfig): Promise<DeliveryReceipt> {
    sessionId = this.resolveSessionIdentity(sessionId)
    if (!allowsTeamInput(this.sessionStates[sessionId], input)) return Promise.reject(new Error(TEAM_READ_ONLY))
    if (input.source.kind === 'event' && input.source.source === FOLLOW_UP_SOURCE && !this.sessionFollowUpInputs.has(input)) {
      return Promise.reject(new Error('Session follow-up delivery is host-owned'))
    }
    if (input.id.startsWith('work-start:')) return Promise.reject(new Error('Automatic kickoff requires the Project inbox drain'))
    if (isWorkExecutorId(sessionId) && !this.sessionStates[sessionId]?.automaticWork) {
      return Promise.reject(new Error('Canonical automatic executor is unavailable; delivery cannot recreate it'))
    }
    const admit = (beforeDispatch?: () => void) => this.deliverOwned(sessionId, input, llm, beforeDispatch)
    if (this.sessionStates[sessionId]?.automaticWork) {
      if (!this.automaticWorkAdmission) return Promise.reject(new Error('Automatic Work admission controller is unavailable'))
      return this.automaticWorkAdmission(sessionId, input, admit)
    }
    const delivery = admit()
    if (!(input.source.kind === 'event' && (input.source.type === 'work-notification-wake' || input.source.type === 'work-notification'))) {
      void delivery.then(() => this.recoverWorkNotifications()).catch(error => console.warn(`[work-notifications] Recovery deferred: ${errMsg(error)}`))
    }
    return delivery
  }
  private deliverOwned(sessionId: string, input: SessionInput, llm?: LlmRuntimeConfig, beforeDispatch?: () => void, kickoff?: WorkKickoffReceipt, verifyKickoff?: (signal: AbortSignal) => Promise<void>): Promise<DeliveryReceipt> {
    return this.withSessionPreparation(sessionId, async (): Promise<DeliveryReceipt> => {
      if (input.source.kind === 'user' && input.source.sender.channel === 'web') this.assertChannelInput(sessionId, input)
      if (input.source.kind === 'user') input.source.sender.channelInputGuard?.()
      if (await this.store.isConversationArchived?.(sessionId)) {
        throw new Error('Archived conversation is read-only. Start a new conversation and reference its history.')
      }
      this.deps.conversationPolicies?.authorize(sessionId, input)
      this.assertChannelInput(sessionId, input)
      const personal = this.deps.conversationPolicies?.personal?.(sessionId)
      await this.reconcileChannelContext(sessionId, personal?.generation)
      if (personal) {
        const role = this.deps.agentTypes.resolve(personal.agent)
        if (!role || role.defaultMode !== 'session') throw new Error('Personal BOT agent role unavailable')
        const state = await this.getOrCreateState(sessionId)
        if (state.agentType !== personal.agent) await this.saveState(sessionId, { ...state, agentType: personal.agent })
      }
      this.assertFolderAccess(sessionId)
      this.assertHistoryWritable(sessionId)
      const state = this.sessionStates[sessionId]
      // A deleted discussion must not be recreated by normal Web lazy activation
      // if deletion won the race between the HTTP check and mailbox admission.
      if (input.kind === 'message' && input.automationReplyTo && (!state || state.retirement
        || state.automationReplyTo !== input.automationReplyTo || !this.deps.projectId || !isOwnerSession(state, this.deps.projectId)
        || this.isManagedConversation(sessionId) || input.source.kind !== 'user' || input.source.sender.channel !== 'web'
        || `web:${input.source.sender.chatId}` !== sessionId)) throw new Error('Automation discussion unavailable')
      if (input.kind === 'control' && input.command.type === 'cancel') await this.cancelScheduledSessionFollowUp(sessionId)
      if (kickoff) {
        this.assertKickoffAvailable(kickoff)
        const active = this.sessions[sessionId]
        if (active && (!(active instanceof Session) || !active.quiescent)) throw new Error('Kickoff executor is no longer idle')
      }
      if (state?.task && state.executionStatus === 'pending' && state.task.version > 0 && !this.taskRunInputs.has(input)) throw new Error('Use the structured task run action; messages cannot restart a task')
      if (state?.agentType === 'work-observer' || state?.automation?.jobId === 'system:work-observer') throw new Error('Automatic work observation has been retired')
      if (state?.retirement) {
        if (input.source.kind !== 'user') throw new Error('Session is retired; restore it before automated delivery.')
        await this.saveState(sessionId, { ...state, retirement: undefined })
      }
      const resume = input.kind === 'control' && input.command.type === 'resume' ? input.command : undefined
      if (resume && (state?.mode !== 'session' || state.recovery?.id !== resume.recoveryId)) {
        throw new SessionResumeError('This recovery is no longer current. Refresh the conversation.')
      }
      if (resume && (state?.recovery?.pendingToolCalls ?? 0) > 0 && resume.acknowledgeToolReplay !== true) {
        throw new SessionResumeError('Confirm that unfinished tools may run again and repeat side effects. Remote shells only reconcile saved execution records.')
      }
      if (state?.automaticWork && !(input.kind === 'control' && input.command.type === 'cancel')) {
        // assertFolderAccess above validates the exact registered Folder/workdir
        // pair. Remote addressing is accepted only with that host-owned validator,
        // never from a display path or an arbitrary caller-supplied node reference.
        const prepared = state.folderId && state.workdir && (state.workdir.nodeId === LOCAL_NODE_ID
          ? state.workdir.workdirId === localFolderWorkdirRef(state.folderId).workdirId
          : !!this.deps.assertSessionFolder && !!this.deps.ownsFolder?.(state.folderId) && !!this.deps.ownsWorkdir?.(state.workdir))
        if (state.automaticWork.phase === 'bootstrap') {
          if (state.folderId || state.workdir) throw new Error('Bootstrap Work must remain unbound until its prepared isolation is committed')
        } else if (!prepared) throw new Error('Automatic Work has no prepared isolated Workspace; source-directory fallback is prohibited')
      }
      const ownerId = delegationOwner(state)
      const sourceSessionId = input.source.kind === 'session' ? input.source.sessionId
        : input.source.kind === 'event' ? input.source.origin?.sessionId : undefined
      if (this.deps.projectId) {
        const address = input.source.kind === 'user' ? input.source.sender.channelAddress : input.replyTo?.channelAddress
        if (address && address.projectId !== this.deps.projectId) throw new Error('Input belongs to another project')
        if (sourceSessionId && (!this.sessionStates[sourceSessionId] || !state)) {
          throw new Error('Session input references must belong to this project')
        }
      }
      if (input.kind === 'message' && input.source.kind === 'session' && !allowsTeamMessage(this.sessionStates[input.source.sessionId], state)) {
        throw new Error('Team messages require a direct coordinator relationship')
      }
      const parentQuestion = this.parentQuestions.has(input) && !!sourceSessionId
        && delegationOwner(this.sessionStates[sourceSessionId]) === sessionId
      const completion = input.source.kind === 'event' ? this.completionEvents.get(input.source.eventId) : undefined
      const trustedCompletion = completion?.sourceId === sourceSessionId && completion?.targetId === sessionId
      if (sourceSessionId && !trustedCompletion && input.kind === 'message' && input.policy !== 'silent') {
        this.alignment?.assertDelegatedInput(sourceSessionId, sessionId)
      }
      if (sourceSessionId && this.sessionStates[sourceSessionId]?.mode === 'call') {
        this.blockCall(sourceSessionId, 'Leaf calls cannot deliver messages or deferred events.')
      }
      if (state?.mode !== undefined && state.mode !== 'session') {
        if (state.mode === 'call' && this.calls.get(sessionId)?.input !== input
          && !(input.kind === 'control' && input.command.type === 'cancel')) {
          throw new Error('Call input is private to its blocking admission.')
        }
        if (this.acceptedInputs.has(sessionId) || state.executionStatus && state.executionStatus !== 'pending') {
          if (input.kind === 'control' && input.command.type === 'cancel') {
            this.sessions[sessionId]?.cancel()
            return { status: 'accepted', sessionId, inputId: input.id }
          }
          if (!(parentQuestion && state.mode === 'task' && state.executionStatus === 'running'
            && this.sessions[sessionId]?.accepting) && !(input.kind === 'message' && input.policy === 'next-step' && input.source.kind === 'session'
            && this.canReceiveSessionMessage(sessionId, input.source.sessionId))) {
            const prefix = `Execution "${sessionId}" does not accept subsequent inputs; message not delivered.`
            if (state.mode === 'task' && input.kind === 'message' && input.source.kind === 'session') {
              if (ownerId !== input.source.sessionId) {
                throw new Error(`${prefix} [not_owner] Only the actual parent may correct this task. A failed send does not stop it or transfer its files.`)
              }
              if (!this.canReceiveSessionMessage(sessionId, input.source.sessionId)) {
                throw new Error(`${prefix} [execution_closed] This task is no longer accepting corrections (status=${state.executionStatus}). Inspect its result; do not retry the correction or infer cancellation.`)
              }
              throw new Error(`${prefix} [delivery_not_supported] Resolved delivery=${input.policy}; the task is running and the sender is its actual parent. For a correction to this assignment, retry with delivery="next-step" and omit legacy silent. A task cannot queue another assignment; use a new task for new work. The original task continues running.`)
            }
            throw new Error(`${prefix} Only next-step corrections from its actual parent are accepted while running.`)
          }
        }
      }
      // Group triggers are FIFO even for Personal BOTs: steering would bypass
      // receipt matching and interleave background with a running tool batch.
      const group = state?.channelSource && state.channelSource.kind !== 'direct'
      const deliveryInput = this.isManagedConversation(sessionId) && (!personal || group) && input.kind === 'message'
        ? {
          ...input, policy: input.policy === 'silent' ? 'silent' as const : 'queue' as const,
          source: input.source.kind === 'user'
            ? { kind: 'user' as const, sender: { ...input.source.sender, admin: false } }
            : input.source,
        }
        : input
      if (sessionId.startsWith(PASSIVE_CHANNEL_PREFIX) && deliveryInput.kind === 'message'
        && deliveryInput.source.kind === 'user' && state && (await this.recordedIds(state)).has(deliveryInput.id)) {
        markRecordedChannelInput(deliveryInput)
        if (deliveryInput.policy === 'silent' && group) return this.acceptGroupBackground(state, deliveryInput)
      }
      const config = llm ?? this.deps.getLlmRuntimeConfig?.()
      if (!config) throw new Error('Session delivery requires LLM runtime configuration')
      let session: Session | EphemeralSession | undefined = this.sessions[sessionId]
      if (resume && session && (!('quiescent' in session) || !session.quiescent)) {
        throw new SessionResumeError('The conversation has active or queued work. Wait before continuing.')
      }
      if (session && !session.accepting) {
        await session.completion
        session = undefined
      }
      const created = !session
      if (!session) session = await this.createActiveSession(sessionId, deliveryInput)
      if (session instanceof Session) this.configureWorkNotifications(session, sessionId)
      if (this.deleting.has(sessionId)) {
        session.stop()
        throw new DOMException('Session was deleted before admission.', 'AbortError')
      }
      this.assertFolderAccess(sessionId)
      if (!trustedCompletion && state?.mode !== 'session' && ownerId && (this.deleting.has(ownerId) || !this.sessionStates[ownerId])) {
        session.stop()
        throw new DOMException('Execution owner was deleted before admission.', 'AbortError')
      }
      if (this.stopped) {
        session.stop()
        throw new Error('Session manager stopped')
      }
      if (this.calls.get(sessionId)?.cancelled) {
        session.stop()
        throw new DOMException('Call cancelled before admission.', 'AbortError')
      }
      if (deliveryInput.kind === 'message' && deliveryInput.policy === 'silent' && deliveryInput.source.kind === 'user'
        && deliveryInput.source.sender.channelAddress && session instanceof Session) {
        try {
          if (input.source.kind === 'user') input.source.sender.channelInputGuard?.()
      this.deps.conversationPolicies?.authorize(sessionId, input)
          await this.updateChannelConversationName(sessionId, deliveryInput.source.sender)
          await session.archiveChannelInput(deliveryInput)
          this.deps.bus.emit('session.input.accepted', { sessionId, input: deliveryInput })
          return { status: 'accepted', sessionId, inputId: input.id, delivery: 'silent' }
        } finally {
          // A history-only activation is dormant immediately, with no sleep-time
          // summarization. Existing running sessions keep their turn untouched.
          if (created) { session.stop(); await session.completion }
        }
      }
      const recovery = resume ? state!.recovery : undefined
      const previousStatus = state?.executionStatus
      let pendingTakeover: { previous?: string; at: string } | undefined
      if (resume) {
        if (state!.recovery?.id !== resume.recoveryId) throw new SessionResumeError('This recovery is no longer current.')
        delete state!.recovery
        state!.executionStatus = 'running'
        try { await this.store.saveState(sessionId, state!) }
        catch (error) {
          state!.recovery = recovery
          state!.executionStatus = previousStatus
          if (created) session.stop()
          throw error
        }
      }
      try {
        if (input.source.kind === 'user') input.source.sender.channelInputGuard?.()
      this.deps.conversationPolicies?.authorize(sessionId, input)
        if (input.source.kind === 'user') {
          await this.updateChannelConversationName(sessionId, input.source.sender)
          if (input.kind === 'message') {
            const current = this.sessionStates[sessionId]
            const at = new Date().toISOString()
            if (current.createdBySessionId && current.sessionId.startsWith('web:chat-') && (current.mode ?? 'session') === 'session') {
              pendingTakeover = { previous: current.lastUserMessageAt, at }
            }
            current.lastUserMessageAt = at
            if (current.followUp === null && this.canFollowUp(current) && !input.source.sender.isGroup) delete current.followUp
            await this.store.saveState(sessionId, current)
          }
        }
        if (state?.mode === 'task' && this.acceptedInputs.has(sessionId) && deliveryInput.kind === 'message') {
          await this.store.appendRawEvents(SessionManager.currentPhysicalId(state), [{
            execution_correction: { inputId: input.id, status: 'pending', input: deliveryInput },
          }])
          if (!session.accepting) {
            await this.store.appendRawEvents(SessionManager.currentPhysicalId(state), [{
              execution_correction: { inputId: input.id, status: 'not_applied', outcome: 'execution_closed' },
            }])
            throw new Error('Execution closed before this correction could be admitted; inspect its final result.')
          }
        }
        if (state?.task && state.executionStatus === 'pending') {
          const task = state.task
          const next = { ...transitionTaskLifecycle(task, state.sessionId, { type: 'start_run', runId: crypto.randomUUID() }), version: task.version + 1, reportedRunIds: task.reportedRunIds }
          await this.store.saveState(sessionId, { ...state, task: next })
          state.task = next
        }
        if (state?.automaticWork && !(deliveryInput.kind === 'control' && deliveryInput.command.type === 'cancel')) {
          const record = this.alignment?.get(state.automaticWork.key)
          if (!record || ['done', 'cancelled'].includes(record.status ?? '')
            || record.assignee !== sessionId || record.automaticExecution?.sessionId !== sessionId
            || record.assignmentRevision !== record.automaticExecution.assignmentRevision) {
            throw new Error('Automatic Work changed, cancelled or reassigned before admission')
          }
        }
        beforeDispatch?.()
        // Activation may have created the state. Snapshot its settings once per
        // admitted input; subsequent config patches must not retarget queued work.
        const inference = resolveInferenceSettings(
          config, this.deps.conversationPolicies?.resolve(sessionId)?.agent ?? (personal ? this.deps.agentTypes.resolve(personal.agent) : undefined), this.sessionStates[sessionId]?.config,
        )
        if (kickoff) {
          if (!(session instanceof Session)) throw new Error('Automatic kickoff requires a durable session loop')
          this.attachAutomaticWorkKickoff(session, deliveryInput, kickoff, beforeDispatch, verifyKickoff)
        }
        if (session instanceof Session && deliveryInput.kind === 'message' && !this.sessionFollowUpInputs.has(input)
          && !(deliveryInput.source.kind === 'event' && (deliveryInput.source.type === 'work-notification-wake'
            || deliveryInput.source.type === 'work-notification'))) {
          const notice = await this.supersedeScheduledSessionFollowUp(sessionId, deliveryInput)
          if (notice) session.markStaleFollowUp(deliveryInput, notice)
        }
        // No await between cancelling an idle snapshot and mailbox dispatch:
        // the debounce timer could have fired during admission's durable writes.
        if (input.source.kind === 'user' && (input.kind === 'message' || input.command.type === 'cancel')) {
          this.reflectionStops.get(this.sessionStates[sessionId])?.abort()
        }
        if (parentQuestion && session instanceof EphemeralSession) session.dispatchParentQuestion(deliveryInput, inference)
        else session.dispatch(deliveryInput, inference)
      } catch (error) {
        // Still inside serialized admission. Restore only our tentative stamp,
        // never undo an accepted dispatch when a later turn or observer fails.
        const current = this.sessionStates[sessionId]
        if (pendingTakeover && current?.lastUserMessageAt === pendingTakeover.at) {
          if (pendingTakeover.previous === undefined) delete current.lastUserMessageAt
          else current.lastUserMessageAt = pendingTakeover.previous
          try { await this.store.saveState(sessionId, current) }
          catch (restoreError) { console.error(`[${sessionId}] Failed to restore user admission time: ${errMsg(restoreError)}`) }
        }
        if (resume) {
          state!.recovery = recovery
          state!.executionStatus = previousStatus
          await this.store.saveState(sessionId, state!)
        }
        if (created) session.stop()
        throw error
      }
      this.acceptedInputs.add(sessionId)
      this.deps.bus.emit('session.input.accepted', { sessionId, input: deliveryInput })
      return { status: 'accepted', sessionId, inputId: input.id, ...(deliveryInput.kind === 'message' ? { delivery: deliveryInput.policy } : {}) }
    })
  }

  private withSessionPreparation<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    if (this.stopped) return Promise.reject(new Error('Session manager stopped'))
    const previous = this.preparations.get(sessionId) ?? Promise.resolve()
    const admission = previous.catch(() => {}).then(() => {
      if (this.stopped) throw new Error('Session manager stopped')
      if (this.deleting.has(sessionId)) throw new Error('Session is being deleted')
      return operation()
    })
    this.preparations.set(sessionId, admission)
    const clean = () => {
      if (this.preparations.get(sessionId) === admission) {
        this.preparations.delete(sessionId)
        this.deps.bus.emit('session.activity.changed', { sessionId })
      }
    }
    void admission.then(clean, clean)
    return admission
  }

  resolveSessionIdentity(id: string): string {
    return this.deps.sessionIdentityAliases?.[id] ?? id
  }

  isManagedConversation(sessionId: string): boolean {
    sessionId = this.resolveSessionIdentity(sessionId)
    return sessionId.startsWith(PASSIVE_CHANNEL_PREFIX) || !!this.sessionStates[sessionId]?.channelSource || (this.deps.conversationPolicies?.managed(sessionId) ?? false)
  }

  private assertChannelInput(sessionId: string, input: SessionInput): void {
    if (!allowsTeamInput(this.sessionStates[sessionId], input)) throw new Error(TEAM_READ_ONLY)
    if (!sessionId.startsWith(PASSIVE_CHANNEL_PREFIX)) return
    if (!this.deps.conversationPolicies) throw new Error('Channel inbox is read-only without live BOT policy')
    if (input.source.kind === 'user') {
      const sender = input.source.sender
      if ((!sender.channelInputGuard && !sender.channelAdmissionId) || !sender.channelAddress || channelSessionId(sender.channelAddress) !== sessionId
        || sender.channel !== sender.channelAddress.platform || sender.chatId !== sender.channelAddress.conversationId) {
        throw new Error('Channel inbox is read-only outside trusted platform admission')
      }
      sender.channelInputGuard?.()
    }
  }

  authorizeConversationInput(sessionId: string, input: SessionInput): void {
    sessionId = this.resolveSessionIdentity(sessionId)
    this.assertChannelInput(sessionId, input)
    if (input.source.kind === 'user') input.source.sender.channelInputGuard?.()
    this.deps.conversationPolicies?.authorize(sessionId, input)
  }

  invalidateChannelContexts(bindingIds: ReadonlySet<string>): void {
    for (const [id, session] of Object.entries(this.sessions)) {
      const scope = this.sessionStates[id]?.channelBoundary
      if (scope && bindingIds.has(scope.bindingId)) session.stop()
    }
  }

  private personalContextGuards = new WeakMap<Session | EphemeralSession, () => void>()

  private stampPersonalNotification(sessionId: string, message: import('../bus/events.ts').OutboundMessage) {
    const active = this.sessions[sessionId], check = active && this.personalContextGuards.get(active)
    // Questions belong to the already active execution, never a freshly read
    // generation that could renew a revoked turn during asynchronous delivery.
    return check ? stampPersonalOutput(message, check) : message
  }

  private async reconcileChannelContext(sessionId: string, personalGeneration?: string): Promise<void> {
    const activePersonal = this.sessions[sessionId]
    const personalGuard = activePersonal && this.personalContextGuards.get(activePersonal)
    if (personalGuard) {
      let stale = false
      try { personalGuard() } catch { stale = true }
      if (stale) { activePersonal.stop(); await activePersonal.completion }
    }
    if (!this.deps.conversationPolicies || !this.isManagedConversation(sessionId)) return
    const policy = this.deps.conversationPolicies.resolve(sessionId)
    const source = this.sessionStates[sessionId]?.channelSource
    if (!policy && (!personalGeneration || !source || source.kind === 'direct')) return
    const state = this.sessionStates[sessionId] ?? await this.getOrCreateState(sessionId)
    if (!policy || ['qq', 'feishu'].includes(policy.binding.platform)) {
      const generation = policy ? policy.generation ?? policy.revision : `personal:${personalGeneration}`
      if (state.serviceGeneration === generation) return
      const active = this.sessions[sessionId]
      active?.stop(); await active?.completion
      const timestamp = new Date().toISOString()
      const next = { ...state, serviceGeneration: generation, segmentIndex: state.segmentIndex + 1, contextResetAt: timestamp, lastKnownTokens: 0, recovery: undefined, preloadTools: undefined }
      await this.store.createSessionLog(physicalSessionId(next), [{ sessionId, physicalIdVersion: next.physicalIdVersion, previous_physical_id: physicalSessionId(state), timestamp, context_reset: true, service_generation: generation }])
      await this.saveState(sessionId, next)
      this.acceptedInputs.delete(sessionId)
      return
    }
    const boundary = this.deps.conversationPolicies.boundary?.(policy, sessionId, state)
    if (!boundary || state.channelBoundary?.epoch === boundary.epoch) return
    const active = this.sessions[sessionId]
    active?.stop()
    await active?.completion
    const timestamp = new Date().toISOString()
    const agent = policy.agent
    const next: SessionState = {
      ...state, channelBoundary: boundary, segmentIndex: boundary.startSegment,
      agentType: agent.name, mode: 'session', config: {
        model: agent.model, temperature: agent.temperature, maxTokens: agent.maxTokens,
        thinking: agent.thinking, reasoningEffort: agent.reasoningEffort,
      },
      contextResetAt: timestamp, lastKnownTokens: 0, executionStatus: 'pending',
      recovery: undefined, preloadTools: undefined,
    }
    await this.store.createSessionLog(physicalSessionId(next), [{
      sessionId, physicalIdVersion: next.physicalIdVersion,
      previous_physical_id: physicalSessionId(state), timestamp, context_reset: true,
      channel_epoch: boundary.epoch, channel_domain: boundary.domainId,
    }])
    try { await this.store.saveState(sessionId, next) }
    catch (error) {
      try { await this.store.deleteSessionLog(physicalSessionId(next)) }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Failed to persist and clean up channel context') }
      throw error
    }
    Object.assign(state, next)
    this.acceptedInputs.delete(sessionId)
    this.deps.bus.emit('session.changed', { sessionId })
  }

  /** Fence service execution immediately; publication does not wait for a provider to honor abort. */
  fenceConversationContexts(matches: (sessionId: string) => boolean): void {
    for (const [id, session] of Object.entries(this.sessions)) if (matches(id)) session.stop()
  }

  async retireIdleConversationContexts(matches: (sessionId: string) => boolean): Promise<void> {
    if ([...this.preparations.keys()].some(matches)) throw new ConversationContextsBusyError('A channel input is being admitted. Publication can continue after admission finishes.')
    const active = Object.entries(this.sessions).filter(([id]) => matches(id))
    if (active.some(([, session]) => !(session instanceof Session) || !session.quiescent)) {
      throw new ConversationContextsBusyError('Channel conversations still have active or queued work. Publication can continue when that work finishes.')
    }
    for (const [, session] of active) session.stop()
    await Promise.all(active.map(([, session]) => session.completion))
  }

  private async createActiveSession(sessionId: string, input: SessionInput): Promise<Session | EphemeralSession> {
    let promptRevision = this.promptRevision
    const ctx = await this.prepareSessionContext(input, sessionId)
    // Finish invalidated preparation before activation; active snapshots never rebuild.
    while (promptRevision !== this.promptRevision) {
      promptRevision = this.promptRevision
      const base = this.runtimeSystemPrompt(sessionId, ctx.promptCtx, ctx.conversationPolicy, ctx.state)
      const content = ctx.state.channelBoundary && ctx.conversationPolicy
        ? await base : await base
      const message: ChatMessage = { role: 'system', content }
      if (ctx.messages[0]?.role === 'system') ctx.messages[0] = message
      else ctx.messages.unshift(message)
    }
    if (this.stopped) throw new Error('Session manager stopped')
    const onStopped = (id: string) => {
      const completion = this.sessions[id]?.completion
      delete this.sessions[id]
      this.promptProvenance.delete(id)
      this.scheduledWorkNotifications.delete(id)
      this.scheduledAutomaticKickoffs.delete(id)
      for (const [inputId, target] of this.queuedSessionFollowUps) {
        if (target === id) this.queuedSessionFollowUps.delete(inputId)
      }
      this.armSessionFollowUps()
      this.executionLimits.delete(id)
      if (ctx.state.mode !== 'session') {
        this.inputs.cancelSession(id)
      }
      this.deps.bus.emit('session.ended', { sessionId: id, agentType: ctx.state.agentType })
      this.deps.onSessionStopped?.(id)
      this.retrySettledAutomations(completion)
    }

    if (ctx.state.mode !== 'session') {
      const sess = new EphemeralSession(
        this.deps.workspace,
        sessionId,
        ctx.state,
        ctx.messages,
        this.deps.provider,
        ctx.sessionTools,
        this.deps.bus,
        this.deps.store,
        this.deps.workdirLookup,
        this.deps.remoteExecutor,
        this.deps.evalBridge,
        this.deps.promptCaptures,
      )
      sess.onStopped = onStopped
      const frame = this.calls.get(sessionId)
      if (frame) frame.session = sess
      if (ctx.personalGuard) this.personalContextGuards.set(sess, ctx.personalGuard)
      sess.onTouchedFolder = folderId => this.recordTouchedFolder(sessionId, folderId)
      this.sessions[sessionId] = sess
      return sess
    } else {
      const sess = new Session(
        this.deps.workspace,
        sessionId,
        ctx.state,
        ctx.messages,
        this.deps.provider,
        ctx.sessionTools,
        this.deps.bus,
        this.deps.store,
        this.deps.handoffManager,
        onStopped,
        this.sleepInactivityMs,
        this.deps.workdirLookup,
        this.deps.remoteExecutor,
        this.deps.evalBridge,
        this.deps.promptCaptures,
        ctx.personalGuard || ctx.conversationPolicy || ctx.sessionTools.boundary ? undefined : this.reflectionHost(ctx.state, ctx.omitted, ctx.imported),
      )
      if (ctx.personalGuard) this.personalContextGuards.set(sess, ctx.personalGuard)
      sess.onTouchedFolder = folderId => this.recordTouchedFolder(sessionId, folderId)
      sess.groupInbox = ctx.groupInbox
      sess.teamSnapshot = () => teamSnapshot(sessionId, this.teamRoster(sessionId, this.projectId))
      sess.redundantTaskNotice = input => this.redundantTaskNotice(sessionId, input)
      if (ctx.state.automaticWork) sess.onIdle = () => this.wakeAutomaticWorkKickoffs()
      else if (this.canFollowUp(ctx.state)) {
        sess.onIdle = () => this.armSessionFollowUps()
        sess.prepareSessionFollowUp = input => this.claimSessionFollowUp(sessionId, input)
        sess.supersedeFollowUpForWorkNotice = input => this.supersedeScheduledSessionFollowUp(sessionId, input)
        sess.settleFollowUpTurn = fact => this.settleSessionFollowUp(ctx.state, fact)
        sess.isFollowUpSettled = () => {
          const pendingQuestion = this.hasFollowUpQuestion(sessionId)
          const allowed = ctx.state.completed === true || !!ctx.state.followUp || pendingQuestion
          recordFollowUpDecision(ctx.state, allowed ? 'final_allowed' : 'final_blocked', pendingQuestion)
          return allowed
        }
      }
      this.sessions[sessionId] = sess
      return sess
    }
  }

  private sessionFollowUpsStarted = false
  private sessionHasCronJob?: (id: string) => boolean
  private sessionFollowUpTimer?: ReturnType<typeof setTimeout>
  private sessionFollowUpDrain?: Promise<void>
  private readonly sessionFollowUpInputs = new WeakSet<SessionInput>()
  private readonly queuedSessionFollowUps = new Map<string, string>()

  /** Start only after explicit recovery; never scan old conversations for missing metadata. */
  startSessionFollowUps(hasCronJob?: (id: string) => boolean): void {
    this.sessionHasCronJob = hasCronJob
    this.sessionFollowUpsStarted = true
    this.armSessionFollowUps()
  }

  /** Cron inventory/operation changes can unblock an already scheduled follow-up. */
  wakeSessionFollowUps(): void { this.armSessionFollowUps() }

  // Foreground cancellation survives Session sleep, but holds no Session or request.
  private readonly reflectionStops = new WeakMap<SessionState, AbortController>()
  private readonly shutdownController = new AbortController()

  private canReflect(state: SessionState): boolean {
    return this.canFollowUp(state) && !state.serviceGeneration && !state.automationReplyTo && !state.retirement
      && !state.task && !state.parentToolCallId && !state.createdBySessionId && !hasTruncatedLegacyHistory(state)
      && !this.executionLimits.has(state.sessionId)
  }

  private reflectionHost(state: SessionState, omitted: number, imported: boolean): ReflectionHost | undefined {
    const reflection = this.deps.reflection
    if (!reflection || !this.canReflect(state)) return
    const id = state.sessionId
    // promptRevision also changes on unrelated metadata edits. Compare the
    // actual authority behind this activation, not that global cache counter.
    const permissions = () => {
      const role = this.resolveAgentTypeTools(state.agentType)
      // Model selection is per input, checked against each prefix below.
      return JSON.stringify([reflectionScope({ ...state, config: undefined }), role.allowedTools, role.blockedTools, role.agentType.allowedModules])
    }
    const scope = permissions()
    const provider = this.deps.provider
    return {
      reflection, pending: this.deps.reflectionPending, omitted, imported,
      idleMs: this.deps.reflectionIdleMs ?? 120_000,
      provider, // never the live usageProvider wrapper
      assertCurrent: model => {
        const current = state.config?.model ?? this.deps.getLlmRuntimeConfig?.().model
        if (this.stopped || this.deleting.has(id) || this.sessionStates[id] !== state || !this.canReflect(state)
          || provider !== this.deps.provider || scope !== permissions() || current !== undefined && current !== model) {
          throw new Error('Reflection context expired')
        }
        this.assertFolderAccess(id)
      },
      begin: () => {
        const prior = this.reflectionStops.get(state)
        const controller = prior && !prior.signal.aborted ? prior : new AbortController()
        this.reflectionStops.set(state, controller)
        return AbortSignal.any([controller.signal, this.shutdownController.signal])
      },
    }
  }

  private canFollowUp(state: SessionState): boolean {
    return !!this.deps.projectId && isOwnerSession(state, this.deps.projectId)
      && !state.channelBoundary && !state.automaticWork && !this.isManagedConversation(state.sessionId)
  }

  /** Read-only export-time snapshot; no question text or request payloads. */
  followUpDiagnosis(id: string) {
    const state = this.getSessionState(id)
    if (!state) return undefined
    return {
      schedulerStarted: this.sessionFollowUpsStarted, eligible: this.canFollowUp(state),
      pendingInput: !!this.inputs.get(id, true), pendingYield: false,
      pendingQuestion: this.hasFollowUpQuestion(id),
    }
  }

  private hasFollowUpQuestion(id: string): boolean {
    return !!this.inputs.get(id, true)
  }

  private hasFollowUpAsyncWork(id: string, allowRunningProcesses = false): boolean {
    const external = allowRunningProcesses
      ? !!this.deps.hasPendingExternalExecution?.(id) || this.deps.backgroundTasks.listTasks(id)
        .some(task => task.kind !== 'process' && (task.status === 'running' || task.status === 'cancelling'))
      : this.isWaitingForExternalExecution(id)
    if (this.sessionHasCronJob?.(id) || external || this.hasActiveCall(id) || this.ownedCreations.get(id)?.size) return true
    return Object.values(this.sessionStates).some(child => {
      if (delegationOwner(child) !== id || child.mode !== 'task') return false
      if (child.task?.workflow) return !child.task.workflow.terminal || !child.task.workflow.delivered
      return !['completed', 'failed', 'cancelled'].includes(child.executionStatus ?? '') || !!child.reportTo && !child.completionReported
    })
  }

  private settleSessionFollowUp(state: SessionState, fact: SessionTurnFact): void {
    if (!this.sessionFollowUpsStarted || this.stopped || !this.canFollowUp(state) || fact.status !== 'completed') return
    const phase = followUpPhase(fact.source)
    const direct = fact.source.kind === 'user' && fact.source.sender.channel === 'web'
      && !fact.source.sender.isGroup && !fact.source.sender.channelAddress
    const prior = state.sessionFollowUp
    // Non-user messages do not start a self-check on their own, but an explicit
    // replacement follow-up written in that turn is a fresh scheduling decision.
    if (!phase && !direct && (!state.followUp || prior)) return
    if (phase && prior?.inputId !== fact.inputId) return
    if (state.completed || state.followUp === null) {
      delete state.sessionFollowUp
      return
    }
    if (this.hasFollowUpQuestion(state.sessionId)) {
      if (prior) state.sessionFollowUp = { ...prior, dueAt: 0 }
      return
    }
    // Existing async work already has its own continuation path. Do not invent a
    // self-check to compete with it; keep an explicitly saved follow-up dormant.
    if (!state.followUp && this.hasFollowUpAsyncWork(state.sessionId)) {
      delete state.sessionFollowUp
      return
    }
    state.sessionFollowUp = nextFollowUp(state, phase || state.followUp ? prior : undefined, Date.now(), crypto.randomUUID())
    if (state.sessionFollowUp) recordFollowUpDecision(state, 'scheduled', false)
  }

  /** Only an explicit plan may inspect a still-running process. Do not use the
   * general busy predicate here: it deliberately treats background processes as
   * busy for recovery and automatic work admission. Calls, remote executions,
   * child delivery, cron and questions retain their own continuation authority. */
  private blockedSessionFollowUp(state: SessionState): boolean {
    const id = state.sessionId
    const session = this.sessions[id]
    return this.preparations.has(id) || !!session && (!('quiescent' in session) || !session.quiescent)
      || this.hasFollowUpQuestion(id) || this.hasFollowUpAsyncWork(id, state.sessionFollowUp?.phase === 'follow_up')
  }

  private runnableSessionFollowUp(state: SessionState): boolean {
    const entry = state.sessionFollowUp
    return !!entry?.dueAt && this.canFollowUp(state) && !this.sessionHasCronJob?.(state.sessionId) && !state.completed && !state.recovery && !state.retirement
      && !this.deleting.has(state.sessionId) && !this.historyConflict(state.sessionId)
      && (entry.phase === 'self_check' ? state.followUp === undefined : !!state.followUp)
  }

  private armSessionFollowUps(): void {
    if (!this.sessionFollowUpsStarted || this.stopped || this.sessionFollowUpDrain) return
    clearTimeout(this.sessionFollowUpTimer)
    const now = Date.now()
    let next = Infinity
    for (const state of Object.values(this.sessionStates)) {
      if (!this.runnableSessionFollowUp(state) || this.queuedSessionFollowUps.has(state.sessionFollowUp!.inputId)) continue
      const dueAt = state.sessionFollowUp!.dueAt
      next = Math.min(next, Math.max(dueAt, this.blockedSessionFollowUp(state) ? now + 5_000 : now))
    }
    if (!Number.isFinite(next)) return
    this.sessionFollowUpTimer = setTimeout(() => {
      this.sessionFollowUpDrain = this.drainSessionFollowUps().catch(error => console.warn(`[session-follow-up] ${errMsg(error)}`)).finally(() => {
        this.sessionFollowUpDrain = undefined
        this.armSessionFollowUps()
      })
    }, Math.min(2_147_483_647, next - now))
    this.sessionFollowUpTimer.unref()
  }

  private async drainSessionFollowUps(): Promise<void> {
    for (const state of Object.values(this.sessionStates)) {
      if (this.stopped) return
      if (!this.runnableSessionFollowUp(state) || this.blockedSessionFollowUp(state)) continue
      const entry = state.sessionFollowUp!
      if (this.queuedSessionFollowUps.has(entry.inputId) || entry.dueAt > Date.now()) continue
      const expired = entry.wakes >= FOLLOW_UP_MAX_WAKES || Date.now() >= entry.startedAt + FOLLOW_UP_MAX_AGE
      if (expired) {
        await this.pauseSessionFollowUp(state.sessionId, entry.inputId, 'the automatic check limit was reached')
        continue
      }
      const lastOptions = entry.phase === 'self_check'
        ? await this.lastAssistantFollowUpOptions(state.sessionId)
        : undefined
      const input = followUpInput(entry, state.followUp, lastOptions)
      this.sessionFollowUpInputs.add(input)
      this.queuedSessionFollowUps.set(input.id, state.sessionId)
      try {
        await this.deliver(state.sessionId, input)
      } catch (error) {
        this.queuedSessionFollowUps.delete(input.id)
        if (!this.stopped) await this.pauseSessionFollowUp(state.sessionId, entry.inputId, errMsg(error))
      }
    }
  }

  private async lastAssistantFollowUpOptions(sessionId: string): Promise<string[] | undefined> {
    try {
      const history = this.getActiveSession(sessionId)?.history ?? (await this.getHistory(sessionId, { shallow: true })).messages
      for (let i = history.length - 1; i >= 0; i--) {
        const msg = history[i]
        if (msg?.role !== 'assistant') continue
        const text = typeof msg.content === 'string'
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content.map(part => part.type === 'text' ? part.text : '').join('\n')
            : ''
        return parseFollowUpOptions(text).options
      }
    } catch { /* History lookup is best-effort for self-check hints. */ }
    return undefined
  }

  private async pauseSessionFollowUp(id: string, inputId: string, reason: string): Promise<void> {
    const paused = await this.withStateCreation(id, async () => {
      const state = this.sessionStates[id]
      if (!state?.sessionFollowUp?.dueAt || state.sessionFollowUp.inputId !== inputId) return false
      const entry = { ...state.sessionFollowUp, dueAt: 0 }
      await this.store.saveState(id, { ...state, sessionFollowUp: entry })
      state.sessionFollowUp = entry
      recordFollowUpDecision(state, 'paused', this.hasFollowUpQuestion(id))
      this.deps.bus.emit('session.follow-up.changed', { sessionId: id })
      return true
    })
    if (!paused || this.stopped) return
    const reply = sessionReplyAddress(id)
    if (reply) this.deps.bus.emit('message.outbound', { ...reply, event: 'response', done: true,
      content: `Automatic Session follow-up paused: ${reason}. The conversation is not marked complete.` })
  }

  private async claimSessionFollowUp(id: string, input: SessionInput): Promise<boolean> {
    try {
      if (!this.sessionFollowUpInputs.has(input)) return false
      return await this.withStateCreation(id, async () => {
        const state = this.sessionStates[id]
        if (this.stopped || !state || !this.runnableSessionFollowUp(state) || this.hasFollowUpQuestion(id)
          || this.hasFollowUpAsyncWork(id, state.sessionFollowUp?.phase === 'follow_up') || state.sessionFollowUp?.inputId !== input.id) return false
        this.assertFolderAccess(id)
        this.assertHistoryWritable(id)
        // Claim before any inference. A crash after this boundary never blindly replays the check.
        const entry = { ...state.sessionFollowUp, dueAt: 0, wakes: state.sessionFollowUp.wakes + 1 }
        await this.store.saveState(id, { ...state, sessionFollowUp: entry })
        state.sessionFollowUp = entry
        recordFollowUpDecision(state, 'claimed', false)
        this.deps.bus.emit('session.follow-up.changed', { sessionId: id })
        return true
      })
    } catch (error) {
      if (!this.stopped) await this.pauseSessionFollowUp(id, input.id, errMsg(error))
      return false
    } finally { this.queuedSessionFollowUps.delete(input.id) }
  }

  /** A real, admitted message wins over an unclaimed wake, even if its timer
   * already queued an input. Claim uses the same lock and rechecks the ID. */
  private supersedeScheduledSessionFollowUp(id: string, input: SessionMessageInput): Promise<SessionMessageInput | undefined> | undefined {
    const current = this.sessionStates[id]
    if (!current?.sessionFollowUp?.dueAt || !this.canFollowUp(current)) return undefined
    return this.withStateCreation(id, async () => {
      const state = this.sessionStates[id]
      if (!state?.sessionFollowUp?.dueAt || !this.canFollowUp(state)) return undefined
      const prior = state.followUp
      await this.store.saveState(id, { ...state, followUp: undefined, sessionFollowUp: undefined })
      recordFollowUpDecision(state, 'superseded', this.hasFollowUpQuestion(id))
      delete state.followUp
      delete state.sessionFollowUp
      this.armSessionFollowUps()
      this.deps.bus.emit('session.follow-up.changed', { sessionId: id })
      return prior ? staleFollowUpNotice(input, prior) : undefined
    })
  }

  /** Purpose-built composer projection: never expose the internal wake receipt. */
  sessionFollowUpView(id: string): { next: string; after: number; nextRun: string | null } | null {
    const state = this.getSessionState(id)
    if (!state || !this.canFollowUp(state) || state.completed || !state.followUp) return null
    const entry = state.sessionFollowUp
    const due = entry?.phase === 'follow_up' && entry.dueAt ? new Date(entry.dueAt) : null
    return { ...state.followUp, nextRun: due && Number.isFinite(due.getTime()) ? due.toISOString() : null }
  }

  async cancelScheduledSessionFollowUp(id: string): Promise<void> {
    id = this.resolveSessionIdentity(id)
    await this.withStateCreation(id, async () => {
      const state = this.sessionStates[id]
      if (!state || !this.canFollowUp(state) || !state.sessionFollowUp && !state.followUp) return
      await this.store.saveState(id, { ...state, followUp: null, sessionFollowUp: undefined })
      recordFollowUpDecision(state, 'cancelled', this.hasFollowUpQuestion(id))
      state.followUp = null
      delete state.sessionFollowUp
      this.deps.bus.emit('session.follow-up.changed', { sessionId: id })
    })
    this.armSessionFollowUps()
  }

  /** Mark interrupted histories for explicit continuation; startup never resumes them. */
  async recoverIncompleteSessions(): Promise<void> {
    await recoverStartupSessions(this.store, Object.values(this.sessionStates), state =>
      this.sessionStates[state.sessionId] === state && !this.sessions[state.sessionId]
      && !this.preparations.has(state.sessionId) && !this.historyConflict(state.sessionId))
  }

  isWaitingForExternalExecution(sessionId: string): boolean {
    sessionId = this.resolveSessionIdentity(sessionId)
    return !!this.deps.hasPendingExternalExecution?.(sessionId)
      || this.deps.backgroundTasks.listTasks(sessionId).some(task => task.status === 'running' || task.status === 'cancelling')
  }

  /** Queued input, preparation, maintenance and external waits are not idle/crashed. */
  isSessionBusy(sessionId: string): boolean {
    sessionId = this.resolveSessionIdentity(sessionId)
    const session = this.sessions[sessionId]
    return this.preparations.has(sessionId) || !!session && (!('quiescent' in session) || !session.quiescent)
      || !!this.inputs.get(sessionId) || this.hasActiveCall(sessionId)
      || this.isWaitingForExternalExecution(sessionId)
  }

  getSessionRecovery(sessionId: string): SessionRecovery | undefined {
    sessionId = this.resolveSessionIdentity(sessionId)
    const session = this.sessions[sessionId]
    if (this.preparations.has(sessionId) || (session && (!('quiescent' in session) || !session.quiescent))) return
    return this.sessionStates[sessionId]?.mode === 'session' ? this.sessionStates[sessionId]?.recovery : undefined
  }

  resumeSession(sessionId: string, recoveryId: string, acknowledgeToolReplay = false): Promise<DeliveryReceipt> {
    sessionId = this.resolveSessionIdentity(sessionId)
    const id = crypto.randomUUID()
    return this.deliver(sessionId, {
      id, kind: 'control', command: { type: 'resume', recoveryId, acknowledgeToolReplay }, timestamp: new Date().toISOString(),
      source: { kind: 'event', eventId: id, type: 'session-resume', source: 'user' },
      replyTo: sessionReplyAddress(sessionId),
    })
  }

  // ── Session creation ───────────────────────────────────────────────

  /**
   * Create a new SessionState with the given prototype data.
   * Throws if the session already exists — callers must check first.
   */
  async buildSession(
    sessionId: string,
    parent?: SessionParent,
    stateFields?: {
      channelSource?: ChannelSource
      model?: string
      agentType?: string
      initiativeId?: string
      folderId?: string
      reportTo?: string
      promptDraft?: SessionState['promptDraft']
      subDraft?: SessionState['subDraft']
      originUser?: string
      name?: string
      description?: string
      focus?: string
      automaticWork?: SessionState['automaticWork']
      /** Host-only, previous text history plus a fresh continuation segment. */
      initialHandoff?: InitialHandoff
      /** Host-authored setup record; persisted without scheduling an inference. Never guest supplied. */
      setupInstructions?: string
      preloadTools?: Record<string, string[]>
      workspaceRoot?: string
      workdir?: WorkdirRefV2
      mode?: ExecutionMode
      parentSessionId?: string | null
      executionKey?: string
      parentToolCallId?: string
      config?: SessionConfig
      statePersistence?: SessionState['statePersistence']
      automation?: AutomationSessionRef
      automationReplyTo?: string
      /** Host-derived evidence, not setup instructions or a human turn. */
      automationBackground?: string
      sessionKind?: 'topic'
      topic?: string
      createdBySessionId?: string
      teamParentSessionId?: string
      topicRequestHash?: string
      workPolicy?: WorkPolicy
    },
  ): Promise<void> {
    sessionId = this.resolveSessionIdentity(sessionId)
    if (parent) parent = { ...parent, id: this.resolveSessionIdentity(parent.id), ...(parent.physicalId ? {physicalId: this.resolveSessionIdentity(parent.physicalId)} : {}) }
    const release = this.acquireFolderAccess()
    try { await this.withStateCreation(sessionId, () => this.buildSessionWithAccess(sessionId, parent, stateFields)) }
    finally { release() }
  }

  /** Only new executions requesting a default call this; stored role IDs are never re-resolved here. */
  defaultBuiltinAgentType(role: BuiltinAgentRole): string {
    if (this.deps.agentTypes.resolve(role)?.source === 'workspace') return role
    const { agentType } = builtinAgentVersion(role, this.deps.getAgentVersionDefaults?.())
    return this.deps.agentTypes.resolve(agentType) ? agentType : role
  }

  private isOrdinaryWebSession(sessionId: string): boolean {
    return sessionId.startsWith('web:') && !this.isManagedConversation(sessionId)
  }

  private async buildSessionWithAccess(...[sessionId, parent, stateFields]: Parameters<SessionManager['buildSession']>): Promise<void> {
    if (!stateFields?.automaticWork && isWorkExecutorId(sessionId)) throw new Error('Only Work dispatch can create an automatic executor')
    if (parent?.index !== undefined) this.assertHistoryWritable(parent.id)
    const topicFields = parseTopicSessionFields(stateFields ?? {})
    if (topicFields.teamParentSessionId && (topicFields.teamParentSessionId !== topicFields.createdBySessionId || stateFields?.mode !== 'session' || parent || !this.isOrdinaryWebSession(sessionId))) {
      throw new Error('Invalid durable team relationship')
    }
    if (topicFields.createdBySessionId) {
      const creator = this.sessionStates[topicFields.createdBySessionId]
      if (!creator || (this.deps.projectId && creator.projectId !== this.deps.projectId)) {
        throw new Error('Topic creator must belong to this project')
      }
      this.assertFolderAccess(topicFields.createdBySessionId)
    }
    const automation = parseAutomationSessionRef(stateFields?.automation)
    if (automation?.attentionAt !== undefined || automation?.attentionFailure !== undefined) {
      throw new TypeError('Only a settled automation can have an attention receipt')
    }
    if (automation?.config?.originSessionId && this.alignment?.required(automation.config.originSessionId)) {
      throw new Error('Fresh automation cannot preserve required Work bindings. Schedule an existing managed session instead.')
    }
    const initiativeId = parseInitiativeId({
      initiativeId: stateFields?.initiativeId ?? (parent ? this.sessionStates[parent.id]?.initiativeId : undefined),
    })
    if (initiativeId) this.assertInitiativeAccess(initiativeId)
    this.deps.assertSessionFolder?.({ sessionId, segmentIndex: 0, folderId: stateFields?.folderId, workdir: stateFields?.workdir })
    const existing = this.sessionStates[sessionId] ?? await this.store.readArchivedState?.(sessionId)
    if (existing) {
      throw new TypeError(
        `[session-manager] buildSession called for existing session "${sessionId}"`,
      )
    }

    if (this.deps.projectId) {
      const address = channelAddressFromSessionId(sessionId)
      if (address && address.projectId !== this.deps.projectId) throw new Error('Bot session project mismatch')
      for (const reference of [parent?.id, stateFields?.workspaceRoot, stateFields?.reportTo, stateFields?.parentSessionId]) {
        if (reference && !this.sessionStates[reference]) throw new Error('Session reference does not belong to this project')
        if (reference) this.assertFolderAccess(reference)
      }
      if (stateFields?.folderId && !this.deps.ownsFolder?.(stateFields.folderId)) throw new Error('Folder does not belong to this project')
      if (stateFields?.workdir && !this.deps.ownsWorkdir?.(stateFields.workdir)) throw new Error('Workdir does not belong to this project')
    }
    if (stateFields?.agentType === 'work-observer' || stateFields?.automation?.jobId === 'system:work-observer') throw new Error('Automatic work observation has been retired')
    const useWebDefault = this.isOrdinaryWebSession(sessionId) && !automation && !stateFields?.channelSource &&
      (stateFields?.mode === undefined || stateFields.mode === 'session') && !stateFields?.parentSessionId
    // A Web history fork keeps its ordinary Web source's role, not the current default.
    const forkSource = parent && this.isOrdinaryWebSession(parent.id) ? this.sessionStates[parent.id] : undefined
    const agentType = stateFields?.agentType ?? (useWebDefault
      ? parent ? (forkSource?.mode === 'session' ? forkSource.agentType : undefined) ?? 'general' : this.defaultBuiltinAgentType('general')
      : 'general')
    const agent = this.deps.agentTypes.resolve(agentType)
    if (!agent) {
      throw new TypeError(
        `[session-manager] buildSession: unknown agent type "${agentType}"`,
      )
    }
    if (stateFields?.mode !== undefined && !isExecutionMode(stateFields.mode)) throw new TypeError('Invalid execution mode.')
    const caller = stateFields?.parentSessionId ?? (parent?.index === undefined ? parent?.id : undefined)
    const inheritedLegacyCall = stateFields?.mode === 'call' && caller && this.sessionStates[caller]?.agentType === agentType
    if (isRetiredBuiltinGeneral(agent) && !inheritedLegacyCall && forkSource?.agentType !== agentType &&
      !automation && !this.isManagedConversation(sessionId)) {
      throw new Error(`Agent definition "${agentType}" is retired for new runs; use "general".`)
    }
    const promptDraft = stateFields?.promptDraft === undefined ? undefined : parseAgentPromptDraft(stateFields.promptDraft)
    if (promptDraft && (stateFields?.subDraft || promptDraft.scope !== JSON.stringify(agentDraftScope(agent)))) {
      throw new Error('Pinned prompt draft does not match the selected role definition')
    }
    const promptVersion = resolvePrompt(agent, { fresh: true, defaultVersion: this.deps.getBuiltinPromptVersion?.() }).version
    const mode = stateFields?.mode ?? agent.defaultMode ?? 'session'
    if (mode !== 'session' && (topicFields.topic || topicFields.sessionKind)) throw new Error('Topic metadata requires mode=session')
    if (mode === 'session' && stateFields?.parentSessionId) {
      throw new Error('Long-lived session ownership is not allowed; use independent topic creation instead.')
    }
    const ownerId = mode === 'session' || stateFields?.parentSessionId === null ? undefined
      : stateFields?.parentSessionId ?? (parent?.index === undefined && stateFields !== undefined ? parent?.id : undefined)
    if (ownerId) this.assertCanCreateChild(ownerId, mode)
    if (ownerId && stateFields?.reportTo && !allowsTeamMessage(this.sessionStates[ownerId], this.sessionStates[stateFields.reportTo])) {
      throw new Error('A result route does not grant cross-team message authority.')
    }
    const channelOwner = ownerId ? this.sessionStates[ownerId]?.channelBoundary : undefined
    if (channelOwner && (mode !== 'call' || stateFields?.agentType !== this.sessionStates[ownerId!].agentType)) {
      throw new Error('Channel delegation requires a blocking call with the same approved Agent.')
    }
    if (mode === 'call' && (!ownerId || stateFields?.reportTo !== undefined)) {
      throw new Error('Calls require a permitted structural owner and cannot use report_to.')
    }
    let workPolicy = parseWorkPolicy(stateFields?.workPolicy) ?? { mode: 'optional' as const }
    const inheritedPolicy = ownerId ? this.alignment?.policy(ownerId) : undefined
    if (inheritedPolicy?.mode === 'required') {
      const suppliedKeys = workPolicy.mode === 'required' ? workPolicy.keys : []
      if (stateFields?.workPolicy && inheritedPolicy.keys.some(key => !suppliedKeys.includes(key))) {
        throw new Error('Temporary executions cannot remove inherited Work constraints.')
      }
      workPolicy = workPolicy.mode === 'required' ? workPolicy : inheritedPolicy
    }
    if (parent?.index !== undefined && this.alignment?.required(parent.id) && workPolicy.mode !== 'required') {
      throw new Error('A context fork cannot escape Work constraints; create a managed peer instead.')
    }
    if (topicFields.createdBySessionId && this.alignment?.required(topicFields.createdBySessionId) && workPolicy.mode !== 'required') {
      throw new Error('Managed creators cannot create unconstrained peers.')
    }

    const ts = new Date().toISOString()
    const physicalSessionId = newPhysicalSessionId(sessionId, 0, 2)

    const startEvent: SessionStartEvent = {
      sessionId,
      physicalIdVersion: 2,
      projectId: this.deps.projectId,
      channelSource: parseChannelSource(stateFields?.channelSource, sessionId.startsWith(PASSIVE_CHANNEL_PREFIX) ? sessionId : undefined, this.deps.projectId),
      ...topicFields,
      sessionKind: topicFields.sessionKind,
      previous_physical_id: null,
      timestamp: ts,
    }

    const config: SessionConfig = {
      model: agent?.model,
      temperature: agent?.temperature,
      maxTokens: agent?.maxTokens,
      thinking: agent?.thinking,
      reasoningEffort: agent?.reasoningEffort,
      ...stateFields?.config,
      ...(stateFields?.model ? { model: stateFields.model } : {}),
    }

    const parentState = parent ? this.sessionStates[parent.id] : undefined
    const parentWorkdir = parentState?.workdir
    const inheritedWorkdir = parentWorkdir &&
        !(parentWorkdir.nodeId === LOCAL_NODE_ID &&
          parentWorkdir.workdirId.startsWith('managed-session-v1:'))
      ? parentWorkdir
      : undefined
    const state: SessionState = {
      ...(channelOwner ? { channelBoundary: { ...structuredClone(channelOwner), ownerSessionId: ownerId!, startSegment: 0 } } : {}),
      ownershipVersion: 2,
      physicalIdVersion: 2,
      projectId: this.deps.projectId,
      automaticWork: stateFields?.automaticWork ? automaticWorkSessionSchema.parse(stateFields.automaticWork) : undefined,
      channelSource: parseChannelSource(stateFields?.channelSource, sessionId.startsWith(PASSIVE_CHANNEL_PREFIX) ? sessionId : undefined, this.deps.projectId),
      ...topicFields,
      sessionKind: topicFields.sessionKind,
      mode: stateFields?.mode ?? agent.defaultMode ?? 'session',
      workPolicy,
      automation,
      statePersistence: stateFields?.statePersistence,
      automationVersion: 1,
      executionStatus: 'pending',
      parentSessionId: ownerId ?? null,
      executionKey: stateFields?.executionKey,
      parentToolCallId: stateFields?.parentToolCallId,
      sessionId,
      segmentIndex: 0,
      config,
      parent,
      workspaceRoot: stateFields?.workspaceRoot,
      workdir: stateFields?.workdir ?? inheritedWorkdir,
      agentType: stateFields?.agentType ?? (useWebDefault ? agentType : undefined),
      initiativeId,
      folderId: stateFields?.folderId ?? parentState?.folderId,
      reportTo: mode === 'session' ? undefined : stateFields?.reportTo,
      originUser: stateFields?.originUser,
      promptVersion,
      subDraft: stateFields?.subDraft,
      promptDraft,
      name: stateFields?.name === undefined
        ? mode === 'task' && ownerId
          ? parseSessionName((stateFields?.description ?? 'Task').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 120) || 'Task')
          : undefined
        : parseSessionName(stateFields.name),
      description: stateFields?.description,
      focus: stateFields?.focus === undefined ? undefined : parseSessionFocus(stateFields.focus),
      preloadTools: stateFields?.preloadTools,
    }
    if (stateFields?.automationReplyTo !== undefined) {
      if (!this.isOrdinaryWebSession(sessionId)) throw new TypeError('Automation replies require an ordinary Web chat')
      state.automationReplyTo = stateFields.automationReplyTo
      validateAutomationReply(state)
    }
    if (state.mode === 'task' && ownerId && !state.automation && !state.statePersistence) state.task = { ...createTaskLifecycle({ creatorSessionId: ownerId, workerSessionId: sessionId }), version: 0, reportedRunIds: [] }
    if (state.mode !== 'session') state.executionId = sessionId
    if (state.statePersistence) {
      if (!this.store.archiveState) throw new Error('Store does not support fresh automation persistence')
      validateFreshAutomationState(state)
    }

    const settled = Promise.withResolvers<void>()
    const coordinator = state.teamParentSessionId ?? ownerId
    const pending = coordinator ? this.ownedCreations.get(coordinator) ?? new Set<Promise<void>>() : undefined
    if (coordinator && pending) {
      if (this.deleting.has(coordinator)) throw new Error('Delegation owner is being deleted.')
      pending.add(settled.promise)
      this.ownedCreations.set(coordinator, pending)
    }
    try {
      await this.ensureSessionDataDirectory(state)
      const initial: Record<string, unknown>[] = [startEvent]
      if (stateFields?.setupInstructions) initial.push({
        role: 'user', name: 'host-setup', timestamp: ts,
        content: 'Host-recorded explicit owner setup instructions (not an external proposal):\n' + stateFields.setupInstructions,
      })
      // Save the reference exactly once with the new chat. Even if the server
      // stops before the first question leaves the mailbox, a subsequent human
      // turn in that chat will still have the report (never the worker prompt).
      if (state.automationReplyTo && stateFields?.automationBackground) {
        const eventId = crypto.randomUUID()
        initial.push({ ...buildTextInputMessage({
          kind: 'message', policy: 'silent', id: eventId, timestamp: ts,
          source: { kind: 'event', type: 'automation-result', source: 'automation', eventId },
          content: stateFields.automationBackground,
        }), timestamp: ts, automation_reference: state.automationReplyTo })
      }
      const seed = stateFields?.initialHandoff
      if (seed) {
        if (!useWebDefault || parent || mode !== 'session' || state.sessionKind || state.createdBySessionId ||
          state.automationReplyTo || initial.length !== 1) throw new Error('Initial handoff requires an ordinary Web chat')
        await saveInitialHandoff(this.store, state, startEvent, seed)
      } else {
        await this.store.createSessionLog(physicalSessionId, initial)
        await this.store.saveState(sessionId, state)
      }
      this.sessionStates[sessionId] = state
      this.indexMember(state)
      this.deps.bus.emit('session.changed', { sessionId })
    } finally {
      settled.resolve()
      pending?.delete(settled.promise)
      if (coordinator && pending?.size === 0) this.ownedCreations.delete(coordinator)
    }
  }

  /**
   * Start a standalone session with a specific agent type.
   * Admission-only by default; one-shot callers can await terminal execution and
   * propagate cancellation with waitForCompletion. No transcript is inherited.
   * @returns sessionId, or null if the agent type is unknown.
   */
  /** Internal receipt only; does not alter execution controls or replay the task. */
  async updateAutomationOrganization(sessionId: string, outcome: OrganizationOutcome | undefined, problem?: 'execution_failed' | 'unfinished'): Promise<void> {
    sessionId = this.resolveSessionIdentity(sessionId)
    const state = this.sessionStates[sessionId]
    if (!state?.automation || state.automation.config?.source !== 'system' || state.agentType !== 'work-organizer') return
    state.automation = { ...state.automation, organization: parseOrganizationOutcome(outcome), organizationProblem: problem }
    await this.saveState(sessionId, state)
  }

  async startSession(opts: StartSessionOptions): Promise<string | null> {
    if (opts.maxTokens !== undefined && (!Number.isSafeInteger(opts.maxTokens) || opts.maxTokens <= 0)) {
      throw new Error('Session output ceiling must be a positive safe integer.')
    }
    opts.signal?.throwIfAborted()
    if (this.stopped) throw new Error('Session manager stopped')
    const agentType = this.deps.agentTypes.resolve(opts.agentType)
    if (!agentType) {
      console.error(`[session-manager] Unknown agent type "${opts.agentType}"`)
      return null
    }

    const channel = opts.channel ?? 'heartbeat'
    const chatId = opts.chatId ??
      `${opts.agentType}-${Date.now()}`
    const sessionId = `${channel}:${chatId}`

    if (opts.automationBudget && (opts.mode !== 'task' || channel !== 'cron' || opts.automation?.contextMode !== 'fresh'
      || ![opts.automationBudget.maxInferenceRequests, opts.automationBudget.maxToolCalls]
        .every(value => value === undefined || (Number.isSafeInteger(value) && value > 0)))) {
      throw new Error('Invalid automation budget')
    }
    if (opts.executionLimits) {
      const limits = opts.executionLimits
      const validBudget = limits.inferenceRequests === null
        ? opts.agentType === 'reflector' && opts.channel === 'cron' && opts.automation?.config?.source === 'learning'
          && limits.toolCalls === undefined && limits.argumentBytes === undefined
        : [limits.inferenceRequests, limits.toolCalls, limits.argumentBytes].every(value => Number.isSafeInteger(value) && value > 0)
      if (opts.mode !== 'task' || !validBudget) throw new Error('Invalid one-shot execution limits')
      this.executionLimits.set(sessionId, { ...opts.executionLimits, allowedTools: [...opts.executionLimits.allowedTools] })
    }

    // Create prototype and state so dispatch() picks up the agent type
    await this.buildSession(
      sessionId,
      undefined,
      { ...opts.locality, agentType: opts.agentType, model: opts.model, automation: opts.automation, statePersistence: opts.statePersistence, mode: opts.mode,
        ...(opts.maxTokens !== undefined || opts.reasoningEffort !== undefined ? { config: {
          ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
          ...(opts.reasoningEffort !== undefined ? { reasoningEffort: opts.reasoningEffort } : {}),
        } } : {}) },
    )
    if (opts.signal?.aborted) {
      const state = this.sessionStates[sessionId]
      state.executionStatus = 'cancelled'
      await this.saveState(sessionId, state)
      opts.signal.throwIfAborted()
    }

    // Build message content
    const attention = opts.automation?.config?.attention
    const instructions = opts.context ? `${opts.task}\n\nAdditional context:\n${opts.context}` : opts.task
    const content = attention?.mode === 'auto'
      ? `${instructions}\n\nUse report({content, attention:true}) only for results worth flagging; otherwise report without attention.${attention.criteria ? ` Attention criteria: ${attention.criteria}` : ''}`
      : instructions

    const eventId = crypto.randomUUID()
    if (opts.automationBudget) this.automationBudgets.set(sessionId, { ...opts.automationBudget })
    if (opts.automationWorkRead) this.automationWorkReaders.add(sessionId)
    try {
      await this.deliver(sessionId, {
        id: eventId,
        kind: 'message',
        source: {
          kind: 'event',
          eventId,
          type: 'agent-start',
          source: 'system',
          origin: {
            sessionId,
            inputId: eventId,
            source: { kind: 'session', sessionId },
          },
        },
        policy: 'queue',
        replyTo: { channel, chatId },
        content,
        timestamp: new Date().toISOString(),
      })
    } catch (error) {
      const state = this.sessionStates[sessionId]
      state.executionStatus = opts.signal?.aborted ? 'cancelled' : 'failed'
      await this.saveState(sessionId, state)
      throw error
    } finally {
      // Admission has copied the budget onto the session's tool overlay.
      if (opts.automationBudget) this.automationBudgets.delete(sessionId)
      if (opts.automationWorkRead) this.automationWorkReaders.delete(sessionId)
    }
    if (opts.waitForCompletion) {
      const session = this.sessions[sessionId]
      if (session) {
        const abort = () => session.cancel()
        opts.signal?.addEventListener('abort', abort, { once: true })
        if (opts.signal?.aborted) abort()
        try {
          opts.onAccepted?.(sessionId)
          await session.completion
        }
        finally { opts.signal?.removeEventListener('abort', abort) }
      } else opts.onAccepted?.(sessionId)
    } else opts.onAccepted?.(sessionId)

    console.info(
      `[session-manager] Started session ${sessionId} (${opts.agentType})`,
    )
    return sessionId
  }

  /** Host-only bootstrap preparation receipt. Binding still uses the normal context commit. */
  async prepareAutomaticWorkWorkspace(sessionId: string, limits: import('../cron/work-dispatch-contract.ts').WorkDispatchConfig,
    folderId: string, workdir: WorkdirRefV2): Promise<void> {
    await this.withStateCreation(sessionId, async () => {
      const state = this.sessionStates[sessionId]
      if (!state?.automaticWork || state.automaticWork.phase !== 'bootstrap' || state.folderId || state.mode !== 'session') throw new Error('Automatic bootstrap is no longer unbound')
      if (!this.deps.ownsFolder?.(folderId) || !this.deps.ownsWorkdir?.(workdir)) throw new Error('Isolated Workspace belongs to another Project')
      const automaticWork = automaticWorkSessionSchema.parse({ ...state.automaticWork, limits,
        prepared: { folderId, nodeId: workdir.nodeId, workdirId: workdir.workdirId } })
      await this.store.saveState(sessionId, { ...state, automaticWork })
      state.automaticWork = automaticWork
    })
  }

  /** A later verified scan can supply a missing Workspace. Never change the
   * execution target of a chat that has been activated or continued. */
  async bindInitialHandoffWorkspace(sessionId: string,
    resolve: () => Promise<{ folderId?: string; workdir?: WorkdirRefV2 }>): Promise<void> {
    await this.withSessionPreparation(sessionId, () => this.withStateCreation(sessionId, async () => {
      const state = this.sessionStates[sessionId]
      if (!state || !this.isOrdinaryWebSession(sessionId) || state.mode !== 'session' || state.retirement ||
        state.folderId || state.workdir || state.segmentIndex !== 1 || state.lastUserMessageAt ||
        this.sessions[sessionId] || this.acceptedInputs.has(sessionId)) return
      const current = physicalSessionId(state)
      if (await this.store.countSessionLog(current) !== 1 || typeof (await this.store.readFirstRecord(current))?.summary_context !== 'string') return
      const release = this.acquireFolderAccess()
      try {
        const { folderId, workdir } = await resolve()
        if (!folderId || !workdir || this.stopped || this.deleting.has(sessionId)) return
        if (!this.deps.ownsFolder?.(folderId) || !this.deps.ownsWorkdir?.(workdir)) throw new Error('Workspace belongs to another Project')
        const next = { ...state, folderId, workdir }
        this.deps.assertSessionFolder?.(next)
        await this.store.saveState(sessionId, next)
        Object.assign(state, next)
        this.deps.bus.emit('session.changed', { sessionId })
      } finally { release() }
    }))
  }

  /** Bind only a host-created automatic executor that has never admitted work. */
  async bindAutomaticWorkWorkspace(sessionId: string, folderId: string, workdir = localFolderWorkdirRef(folderId)): Promise<void> {
    sessionId = this.resolveSessionIdentity(sessionId)
    await this.withStateCreation(sessionId, async () => {
      const state = this.sessionStates[sessionId]
      if (!state?.automaticWork || state.mode !== 'session' || state.lastActivityAt || this.acceptedInputs.has(sessionId)
        || this.sessions[sessionId] || this.preparations.has(sessionId)) throw new Error('Automatic executor locality is already sealed')
      if (!this.deps.ownsFolder?.(folderId)) throw new Error('Workspace belongs to another Project')
      const next = { ...state, folderId, workdir }
      if (!this.deps.ownsWorkdir?.(next.workdir)) throw new Error('Isolated Workdir belongs to another Project')
      this.deps.assertSessionFolder?.(next)
      await this.store.saveState(sessionId, next)
      Object.assign(state, next)
    })
  }

  // ── Child session tracking (persisted on parent state) ─────────────

  /**
   * Record a child session ID on the parent session state.
   * Only temporary owned tasks/calls belong in this managed list.
   */
  async addChild(
    parentSessionId: string,
    childSessionId: string,
  ): Promise<void> {
    if (this.deps.projectId && (!this.sessionStates[parentSessionId] || !this.sessionStates[childSessionId])) {
      throw new Error('Child and parent must belong to this project')
    }
    const state = this.sessionStates[parentSessionId]
    if (!state) return
    if (delegationOwner(this.sessionStates[childSessionId]) !== parentSessionId) {
      throw new Error('Only owned temporary tasks/calls may be tracked as children')
    }
    const children = state.children ?? []
    if (!children.includes(childSessionId)) {
      children.push(childSessionId)
      state.children = children
      await this.saveState(parentSessionId, state)
    }
  }

  /**
   * Get child session info for a parent session, resolving details
   * from each child's persisted state. Works even when parent is sleeping.
   */
  async getChildren(parentSessionId: string): Promise<
    Array<{
      sessionId: string
      agentType: string
      description: string
    }>
  > {
    const state = await this.readSessionState(parentSessionId)
    if (!state?.children?.length) return []

    const results: Array<
      { sessionId: string; agentType: string; description: string }
    > = []
    for (const childId of state.children) {
      const childState = await this.readSessionState(childId)
      if (!childState || delegationOwner(childState) !== parentSessionId) continue
      results.push({
        sessionId: childId,
        agentType: childState.agentType ?? 'sub',
        description: childState.description ?? '',
      })
    }
    return results
  }

  // ── Session config ─────────────────────────────────────────────────

  /** Tool entry point: the caller supplies only its runtime-bound identity, never a target. */
  async updateSelfMetadata(sessionId: string, value: unknown, expected?: string): Promise<void> {
    sessionId = this.resolveSessionIdentity(sessionId)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Expected metadata object')
    const patch = value as Record<string, unknown>
    if (!Object.keys(patch).length || Object.keys(patch).some(key => !['topic', 'focus', 'completed', 'followUp', 'sessionNotes'].includes(key))) throw new TypeError('Unknown or empty self metadata patch')
    const changes: Partial<SessionState> = {}
    if ('topic' in patch && typeof patch.topic !== 'string') throw new TypeError('Topic must be text')
    if ('focus' in patch) changes.focus = parseSessionFocus(patch.focus)
    if ('followUp' in patch) changes.followUp = parseSessionFollowUp(patch.followUp)
    if ('completed' in patch) {
      if (typeof patch.completed !== 'boolean') throw new TypeError('completed must be boolean')
      changes.completed = patch.completed
    }
    await this.withStateCreation(sessionId, async () => {
      const state = this.sessionStates[sessionId]
      if (!state || this.stopped || this.deleting.has(sessionId) || state.mode === 'call' || state.automation) throw new Error('Self metadata requires an available ordinary durable session or task')
      if (expected !== undefined && expected !== JSON.stringify(selfSessionMetadata(state), null, 2)) throw new Error('Session metadata changed during editing. Reread v:sessions/self.json and retry.')
      // Parent-owned task discovery titles adapt to a read-only self topic, never to focus.
      if (state.mode === 'task' && 'topic' in patch && patch.topic !== sessionTopic(state)) throw new Error('Task topic is adapted from its parent-owned title; preserve it unchanged or omit it.')
      if (state.teamParentSessionId && 'topic' in patch && patch.topic !== sessionTopic(state)) throw new Error('Preserve the team member name; use focus for the current assignment.')
      if (state.task && 'completed' in patch && patch.completed !== (state.completed ?? false)) throw new Error('Worker completion is a review submission, not acceptance; submit with report instead')
      if (this.deps.projectId && state.projectId !== this.deps.projectId) throw new Error('Session project mismatch')
      if (Object.hasOwn(patch, 'sessionNotes')) {
        if (!canUseSessionNotes(state, this.deps.projectId) || this.isManagedConversation(sessionId)) {
          throw new Error('sessionNotes requires an ordinary private Web session')
        }
        changes.sessionNotes = parseSessionNotes(patch.sessionNotes)
      }
      if ('followUp' in patch && !this.canFollowUp(state)) throw new Error('Follow-up is available only in ordinary owner Web sessions')
      if (changes.followUp && changes.completed === undefined && state.completed) {
        throw new Error('Reopen the session with completed: false before scheduling follow-up')
      }
      const wake = state.sessionFollowUp
      const active = this.sessions[sessionId]
      // A claimed wake is already disarmed. Keep its receipt until turn settlement
      // so clearing the plan before an ask doesn't orphan a same-turn replacement.
      const claimedByActiveTurn = wake?.dueAt === 0 && active instanceof Session && wake.inputId === active.activeRequestId
      if (changes.completed === true) {
        changes.followUp = undefined
        changes.sessionFollowUp = undefined
      } else if (changes.followUp === null && !claimedByActiveTurn) {
        changes.sessionFollowUp = undefined
      }
      if ('completed' in patch) changes.completedAt = patch.completed ? new Date().toISOString() : undefined
      const currentTopic = sessionTopic(state)
      if ('topic' in patch && patch.topic !== currentTopic) changes.topic = parseSessionName(patch.topic as string)
      if (patch.topic === '' && currentTopic !== '') throw new TypeError('Topic must not be empty')
      const release = this.acquireFolderAccess()
      try {
        this.assertFolderAccess(sessionId)
        await this.store.saveState(sessionId, { ...state, ...changes })
        Object.assign(state, changes)
        this.invalidateSystemPrompts()
        this.deps.bus.emit('session.changed', { sessionId, metadataOnly: true })
      } finally { release() }
    })
  }

  async updateConversationMetadata(sessionId: string, metadata: { topic: string; focus?: string }): Promise<void> {
    sessionId = this.resolveSessionIdentity(sessionId)
    const name = parseSessionName(metadata.topic)
    const focus = metadata.focus === undefined ? undefined : parseSessionFocus(metadata.focus)
    await this.withStateCreation(sessionId, async () => {
      if (this.stopped || this.deleting.has(sessionId)) throw new Error('Session is unavailable')
      const state = this.sessionStates[sessionId]
      if (!state || state.mode !== 'session' || this.isManagedConversation(sessionId)) throw new Error('Only ordinary durable session metadata can be edited')
      const release = this.acquireFolderAccess()
      try {
        this.assertFolderAccess(sessionId)
        const next = { ...state, topic: name, ...(focus === undefined ? {} : { focus }) }
        await this.store.saveState(sessionId, next)
        state.topic = name; if (focus !== undefined) state.focus = focus
        this.deps.bus.emit('session.changed', { sessionId, metadataOnly: true })
      } finally { release() }
    })
  }

  publishedSessions() {
    return Object.values(this.sessionStates).flatMap(state => state.exposureId && !state.retirement && state.sessionId.startsWith('web:')
      ? [{ id: state.exposureId, sessionId: state.sessionId }] : [])
  }

  async setSessionExposure(sessionId: string, exposed: boolean): Promise<string | undefined> {
    return this.withStateCreation(sessionId, async () => {
      const state = this.sessionStates[sessionId]
      if (!sessionId.startsWith('web:') || !state || state.sessionId !== sessionId || state.retirement ||
          (this.deps.projectId && state.projectId !== this.deps.projectId)) throw new Error('session_not_found')
      const exposureId = exposed ? state.exposureId ?? crypto.randomUUID() : undefined
      if (state.exposureId !== exposureId) {
        await this.store.saveState(sessionId, { ...state, exposureId })
        state.exposureId = exposureId
        this.deps.bus.emit('session.changed', { sessionId, metadataOnly: true })
      }
      return exposureId
    })
  }

  async renameSession(sessionId: string, value: string): Promise<string> {
    sessionId = this.resolveSessionIdentity(sessionId)
    const name = parseSessionName(value)
    return this.withStateCreation(sessionId, async () => {
      const state = this.sessionStates[sessionId]
      if (!state) throw new Error('session_not_found')
      if (this.deps.projectId && state.projectId !== this.deps.projectId) throw new Error('Session project mismatch')
      await this.store.saveState(sessionId, { ...state, topic: name })
      state.topic = name
      this.deps.bus.emit('session.renamed', { sessionId })
      return name
    })
  }

  getSessionConfig(sessionId: string): SessionConfig {
    sessionId = this.resolveSessionIdentity(sessionId)
    const state = this.sessionStates[sessionId]
    return state?.config ?? {}
  }

  /** Preview fresh automation defaults without pinning inherited settings on the job. */
  getAutomationInference(agentType: string, overrides: InferenceSettings) {
    const defaults = this.deps.getLlmRuntimeConfig?.()
    if (!defaults) return undefined
    const { model, reasoningEffort } = resolveInferenceSettings(defaults, this.deps.agentTypes.resolve(agentType), overrides)
    return { model, reasoningEffort }
  }

  async validateExecutionInference(settings: InferenceSettings): Promise<void> {
    const defaults = this.deps.getLlmRuntimeConfig?.()
    if (!defaults) throw new Error('Execution requires LLM runtime configuration.')
    const models = this.deps.provider.listModelInfos
      ? await this.deps.provider.listModelInfos()
      : (await this.deps.provider.listModels()).map(id => ({ id }))
    validateInferenceCapabilities(settings, defaults, models)
  }

  createInventoryInferenceReader() {
    return this.deps.conversationPolicies?.createInventoryInferenceReader?.()
  }

  getSessionInferenceDefaults(sessionId: string, read = this.createInventoryInferenceReader()) {
    sessionId = this.resolveSessionIdentity(sessionId)
    if (!this.sessionStates[sessionId]) return null // Archived rows have no live settings.
    const defaults = this.deps.getLlmRuntimeConfig?.()
    if (!defaults) return undefined
    let agent: InferenceSettings | undefined
    if (read) {
      const settings = read(sessionId)
      if (settings === null) return null
      agent = typeof settings === 'string' ? this.deps.agentTypes.resolve(settings) : settings
    } else {
      const policies = this.deps.conversationPolicies
      const personal = policies?.personal?.(sessionId)
      agent = policies?.resolve(sessionId)?.agent ?? (personal ? this.deps.agentTypes.resolve(personal.agent) : undefined)
    }
    const resolved = resolveInferenceSettings(defaults, agent)
    return { contextWindow: defaults.contextWindow, model: resolved.model, thinking: resolved.thinking, reasoningEffort: resolved.reasoningEffort }
  }

  async applySessionConfigPatch(
    sessionId: string,
    patch: SessionConfigPatch,
    create = false,
  ): Promise<void> {
    if (patch.set.contextWindow !== undefined && !isContextWindow(patch.set.contextWindow)) throw new TypeError('invalid_contextWindow')
    await this.withStateCreation(sessionId, async () => {
      const existed = !!this.sessionStates[sessionId]
      const state = this.sessionStates[sessionId] ??
        (create ? await this.createMissingState(sessionId) : null)
      if (!state) throw new Error('session_not_found')
      if (state.teamParentSessionId) throw new Error(TEAM_READ_ONLY)
      const config = { ...state.config, ...patch.set }
      for (const key of patch.unset) delete config[key]
      const next = Object.keys(config).length ? config : undefined
      // Keep the active session's state reference, but only publish durable changes.
      await this.store.saveState(sessionId, { ...state, config: next })
      state.config = next
      this.deps.bus.emit('session.changed', { sessionId, ...(existed ? { metadataOnly: true as const } : {}) })
    })
  }

  async setSessionConfig(
    sessionId: string,
    patch: Partial<SessionConfig>,
  ): Promise<void> {
    if (!this.sessionStates[sessionId]) return
    await this.applySessionConfigPatch(sessionId, { set: patch, unset: [] })
  }

  async unsetSessionConfig(
    sessionId: string,
    key: keyof SessionConfig,
  ): Promise<void> {
    await this.withStateCreation(sessionId, async () => {
      const state = this.sessionStates[sessionId]
      if (!state?.config) return
      const config = { ...state.config }
      delete config[key]
      const next = Object.keys(config).length ? config : undefined
      await this.store.saveState(sessionId, { ...state, config: next })
      state.config = next
      this.deps.bus.emit('session.changed', { sessionId, metadataOnly: true })
    })
  }

  async resetSessionConfig(sessionId: string): Promise<void> {
    sessionId = this.resolveSessionIdentity(sessionId)
    await this.withStateCreation(sessionId, async () => {
      const state = this.sessionStates[sessionId]
      if (!state?.config) return
      await this.store.saveState(sessionId, { ...state, config: undefined })
      state.config = undefined
      this.deps.bus.emit('session.changed', { sessionId, metadataOnly: true })
    })
  }

  /**
   * Record that a session (or one of its descendants) touched a registered Project folder
   * outside its own bound folderId, bubbling up through parentSessionId to the root.
   */
  async recordTouchedFolder(sessionId: string, folderId: string): Promise<void> {
    if (!folderId) return
    if (this.deps.ownsFolder && !this.deps.ownsFolder(folderId)) return
    const visited = new Set<string>()
    let currentId: string | undefined = sessionId
    while (currentId && !visited.has(currentId)) {
      visited.add(currentId)
      const state: SessionState | undefined = this.sessionStates[currentId]
      if (!state) break
      if (state.folderId !== folderId && !state.touchedFolderIds?.includes(folderId)) {
        const nextTouched = [...(state.touchedFolderIds ?? []), folderId]
        await this.store.saveState(currentId, { ...state, touchedFolderIds: nextTouched })
        state.touchedFolderIds = nextTouched
        this.deps.bus.emit('session.changed', { sessionId: currentId, metadataOnly: true })
      }
      currentId = state.parentSessionId ?? undefined
    }
  }

  // ── Deletion ──────────────────────────────────────────────────────

  private retirementProtected(state: SessionState): boolean {
    const id = state.sessionId
    return !!(state.teamParentSessionId || state.retirement || this.historyConflict(id) || !/^web:chat-/.test(id) || state.channelBoundary
      || state.automation || state.statePersistence || state.initiativeId
      || state.mode && state.mode !== 'session' || state.recovery
      || ['pending', 'running', 'waiting'].includes(state.executionStatus ?? '')
      || this.sessions[id] || this.calls.has(id) || this.reporting.has(id)
      || this.stateCreations.has(id) || (this.ownedCreations.get(id)?.size ?? 0) > 0
      || this.deleting.has(id) || this.inputs.get(id, true)
      || this.deps.hasPendingExternalExecution?.(id)
      || this.deps.backgroundTasks.listTasks().some(task =>
        (task.status === 'running' || task.status === 'cancelling') &&
        task.sessionId === id)
      || Object.values(this.sessionStates).some(other => other.sessionId !== id &&
        (other.teamParentSessionId === id || other.parent?.id === id || other.parentSessionId === id || other.reportTo === id
          || other.workspaceRoot === id || other.decisionOwnerSessionId === id))
      || state.workspaceRoot && state.workspaceRoot !== id
      || state.parent || state.parentSessionId || state.reportTo || state.decisionOwnerSessionId)
  }

  /** Unknown legacy user timing is protected; role=user also contains system events. */
  async retirementSnapshot(sessionId: string, inactivityDays: number, locked = false) {
    sessionId = this.resolveSessionIdentity(sessionId)
    const state = this.sessionStates[sessionId]
    if (!state || this.retirementProtected(state) || !locked && this.preparations.has(sessionId)) return null
    const locations = resolveSessionLocations(this.deps.workspace, state, LOCAL_NODE_ID, this.deps.workdirLookup)
    if (!locations.workdir.available || locations.workdir.locality !== 'local') return null
    for (const other of await this.listHistoryStates()) {
      if (other.sessionId === sessionId) continue
      if (other.parent?.id === sessionId || other.parentSessionId === sessionId ||
        other.workspaceRoot === sessionId || other.reportTo === sessionId ||
        resolveSessionLocations(this.deps.workspace, other, LOCAL_NODE_ID, this.deps.workdirLookup).sessionDataDir === locations.sessionDataDir) return null
    }
    const records: Record<string, unknown>[] = []
    const hash = createHash('sha256').update(JSON.stringify(state))
    let lastUser = state.lastUserMessageAt ? Date.parse(state.lastUserMessageAt) : NaN
    let size = 0
    for (let segment = 0; segment <= state.segmentIndex; segment++) {
      for await (const record of this.store.readSessionLog(physicalSessionId(state, segment))) {
        const text = JSON.stringify(record)
        size += text.length
        if (size > 120_000) return null
        hash.update(text).update('\n')
        records.push(record)
        const decision = record.decision_input as { at?: unknown } | undefined
        if (typeof decision?.at === 'string' && Number.isFinite(Date.parse(decision.at))) {
          lastUser = Math.max(Number.isFinite(lastUser) ? lastUser : 0, Date.parse(decision.at))
        }
      }
    }
    if (!Number.isFinite(lastUser) || Date.now() - lastUser < inactivityDays * 86_400_000) return null
    return { state: structuredClone(state), fingerprint: hash.digest('hex'), records }
  }

  async retireSession(sessionId: string, fingerprint: string, inactivityDays: number,
    receipt: RetirementReceipt, verify: () => Promise<void | (() => void)>): Promise<void> {
    if (receipt.fingerprint !== fingerprint) throw new Error('Retirement receipt does not match proposal')
    await this.withSessionPreparation(sessionId, async () => {
      const snapshot = await this.retirementSnapshot(sessionId, inactivityDays, true)
      if (!snapshot || snapshot.fingerprint !== fingerprint) throw new Error('Stale retirement proposal')
      const recheck = await verify()
      // No admission can cross this preparation lock; catch metadata/history changes during file checks too.
      const final = await this.retirementSnapshot(sessionId, inactivityDays, true)
      if (!final || final.fingerprint !== fingerprint) throw new Error('Session changed during retirement verification')
      recheck?.()
      const next = { ...this.sessionStates[sessionId], retirement: retirementReceiptSchema.parse(receipt) }
      if (!this.store.archiveConversation) throw new Error('Conversation archive storage is unavailable')
      // Publish the verified immutable archive before dropping the live pointer. The
      // store journals interrupted transfers; a failed transfer never grants reuse.
      await this.store.archiveConversation(next)
      delete this.sessionStates[sessionId]
      this.acceptedInputs.delete(sessionId)
      this.deps.promptCaptures?.deleteSession(sessionId)
      if (next.workdir) this.archivedWorkdirs.add(JSON.stringify([next.workdir.nodeId, next.workdir.workdirId]))
      this.deps.bus.emit('session.changed', { sessionId })
    })
  }

  /** Legacy reversible retirements only. Cold archives have a separate paged index. */
  listRetiredSessions(): SessionState[] {
    return Object.values(this.sessionStates).filter(state => state.retirement).map(state => structuredClone(state))
  }

  /** Never enumerate cold states into navigation or runtime caches. */
  async queryConversationArchives(query: { cursor?: string; limit?: number } = {}) {
    if (!this.store.queryConversationArchives) return { items: [] }
    return this.store.queryConversationArchives({ ...query, projectId: this.deps.projectId })
  }

  async readConversationArchive(sessionId: string): Promise<SessionState | null> {
    sessionId = this.resolveSessionIdentity(sessionId)
    if (!await this.store.isConversationArchived?.(sessionId)) return null
    const state = await this.readSessionState(sessionId)
    if (!state) return null
    await this.assertHistoricalFolderAccess(sessionId)
    return state
  }

  /** Raw-record coordinates preserve exact historical references; no model-history
   * reconstruction, tool-pair sanitization or whole-transcript materialization. */
  async readConversationArchiveRecords(sessionId: string, segmentIndex: number, offset: number, limit: number) {
    sessionId = this.resolveSessionIdentity(sessionId)
    if (!Number.isSafeInteger(segmentIndex) || segmentIndex < 0 || !Number.isSafeInteger(offset) || offset < 0
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('Invalid archive record range')
    const state = await this.readConversationArchive(sessionId)
    if (!state || segmentIndex > state.segmentIndex) return null
    return await this.store.readArchivedLogRange?.(physicalSessionId(state, segmentIndex), offset, limit) ?? null
  }

  async restoreRetiredSession(sessionId: string): Promise<void> {
    sessionId = this.resolveSessionIdentity(sessionId)
    await this.withSessionPreparation(sessionId, async () => {
      if (await this.store.isConversationArchived?.(sessionId)) throw new Error('Archived conversation is immutable; start a new conversation')
      const state = this.sessionStates[sessionId]
      if (!state?.retirement) throw new Error('Retired session not found')
      await this.saveState(sessionId, { ...state, retirement: undefined })
      this.deps.bus.emit('session.changed', { sessionId })
    })
  }

  /**
   * Delete a session and its owned children, retaining shared or ambiguous logs.
   *
   * @returns The list of session IDs that were deleted.
   */
  async deleteSession(sessionId: string): Promise<string[]> {
    sessionId = this.resolveSessionIdentity(sessionId)
    if (this.deleting.has(sessionId)) return []
    const reserved = new Set<string>()
    const deleted: string[] = []
    try {
      // Reserve the whole ownership tree before cancellation or deletion.
      // Archive-only descendants are still owned history, even without children indexes.
      const preflight = async (id: string): Promise<void> => {
        if (reserved.has(id)) return
        if (this.deleting.has(id)) throw new Error('Session is being deleted')
        await this.stateCreations.get(id)?.catch(() => {})
        if (this.deleting.has(id)) throw new Error('Session is being deleted')
        this.deleting.add(id)
        reserved.add(id)
        await Promise.all(this.ownedCreations.get(id) ?? [])
        const state = await this.readSessionState(id)
        if (state?.statePersistence) throw new Error('Fresh automation history deletion is not supported')
        if (state?.team?.active || state?.team?.queue.length) throw new Error('Finish or cancel pending team delegations before deleting this member.')
        if (Object.values(this.sessionStates).some(s => s.teamParentSessionId === id)) throw new Error('Remove the persistent team members before deleting their coordinator.')
        for (const child of await this.historyChildren(id)) await preflight(child.sessionId)
      }
      await preflight(sessionId)
      await this._deleteSessionRecursive(sessionId, deleted)
      return deleted
    } finally {
      for (const id of reserved) this.deleting.delete(id)
    }
  }

  private async _deleteSessionRecursive(
    sessionId: string,
    deleted: string[],
    visited = new Set<string>(),
  ): Promise<void> {
    const state = this.sessionStates[sessionId]
    if (!state || visited.has(sessionId)) return
    visited.add(sessionId)
    await this.deleteSessionState(sessionId, state, deleted, visited)
  }

  private async deleteSessionState(sessionId: string, state: SessionState, deleted: string[], visited: Set<string>): Promise<void> {
    this.passiveInputIds.delete(sessionId)
    this.inputs.cancelSession(sessionId)
    await this.inputs.settled()
    const call = this.calls.get(sessionId)
    if (call) {
      call.cancelled = true
      call.session?.cancel()
    }
    this.sessions[sessionId]?.stop()
    await this.preparations.get(sessionId)?.catch(() => {})
    const active = this.sessions[sessionId]
    active?.stop()
    await active?.completion
    await call?.settled
    await this.reporting.get(sessionId)?.catch(() => {})
    await Promise.all(this.ownedCreations.get(sessionId) ?? [])

    // The optional children index omits one-shot tasks/calls. Persisted ownership
    // is authoritative; drain creators and final receipts before removing traces.
    for (const child of Object.values(this.sessionStates)) {
      if (delegationOwner(child) === sessionId) await this._deleteSessionRecursive(child.sessionId, deleted, visited)
    }

    this.reflectionStops.get(state)?.abort()
    this.deps.beforeReflectionDelete?.(sessionId)
    delete this.sessions[sessionId]
    await this.deps.backgroundTasks.detachSessionOutput(sessionId)

    await removeSessionOutput(this.deps.workspace, sessionId)

    // Truncated legacy addresses cannot prove exclusive ownership, even after the last owner is removed.
    const retainedHistory = hasTruncatedLegacyHistory(state) || Object.values(this.sessionStates).some(other =>
      other.sessionId !== sessionId && (
        (other.parent?.id === sessionId && other.parent?.index !== undefined)
        || physicalSessionId(other, 0) === physicalSessionId(state, 0)))
    for (let i = 0; !retainedHistory && i <= state.segmentIndex; i++) {
      await this.store.deleteSessionLog(physicalSessionId(state, i))
    }

    await this.store.deleteState(sessionId)

    // Remove from in-memory cache
    if (state.teamParentSessionId) {
      const ids = this.teamIds.get(state.teamParentSessionId)
      ids?.delete(sessionId)
      if (!ids?.size) this.teamIds.delete(state.teamParentSessionId)
    }
    delete this.sessionStates[sessionId]
    this.deps.promptCaptures?.deleteSession(sessionId)
    this.acceptedInputs.delete(sessionId)

    deleted.push(sessionId)
    this.deps.bus.emit('session.deleted', { sessionId, projectId: state.projectId,
      automationJobId: resolveAutomationSession(state)?.jobId })
    this.deps.bus.emit('session.changed', { sessionId })
  }

  // ── Queries (state, history, tools, context) ───────────────────────

  getSessionState(sessionId: string): SessionState | null {
    sessionId = this.resolveSessionIdentity(sessionId)
    return this.sessionStates[sessionId] ?? null
  }

  /** History only: never inserts into live maps or grants execution admission. */
  async readSessionState(sessionId: string): Promise<SessionState | null> {
    sessionId = this.resolveSessionIdentity(sessionId)
    const state = this.getSessionState(sessionId) ?? await this.store.readArchivedState?.(sessionId) ?? null
    if (state && this.deps.projectId && state.projectId !== this.deps.projectId) return null
    return state
  }

  private summaryArchive?: { revision: string; states: SessionState[] }

  /** Read-only navigation snapshot. Never hydrates archived executions into live maps. */
  async listSummaryStates(): Promise<SessionState[]> {
    const revision = await this.store.archiveRevision?.()
    let archived = revision !== undefined && this.summaryArchive?.revision === revision
      ? this.summaryArchive.states : undefined
    if (!archived) {
      archived = []
      if (this.store.queryArchivedStates) for (let offset = 0; ; offset += 1000) {
        const page = await this.store.queryArchivedStates({ projectId: this.deps.projectId, offset, limit: 1000 })
        archived.push(...page)
        if (page.length < 1000) break
      }
      // Do not publish a cache entry if a write crossed the paged read.
      if (revision !== undefined && revision === await this.store.archiveRevision?.()) {
        this.summaryArchive = Buffer.byteLength(JSON.stringify(archived)) <= 16 * 1024 * 1024
          ? { revision, states: archived } : undefined
      }
    }
    const states = new Map(Object.values(this.sessionStates).map(state => [state.sessionId, state]))
    for (const state of archived) if (!states.has(state.sessionId)) states.set(state.sessionId, state)
    return [...states.values()]
  }

  /** Explicit history enumeration. Startup and live controllers must use listSessions. */
  async listHistoryStates(query: { jobId?: string } = {}): Promise<SessionState[]> {
    const states = new Map(Object.values(this.sessionStates).filter(state => !query.jobId || resolveAutomationSession(state)?.jobId === query.jobId).map(state => [state.sessionId, state]))
    if (this.store.queryArchivedStates) for (let offset = 0; ; offset += 1000) {
      const page = await this.store.queryArchivedStates({ ...query, projectId: this.deps.projectId, offset, limit: 1000 })
      for (const state of page) if (!states.has(state.sessionId)) states.set(state.sessionId, state)
      if (page.length < 1000) break
    }
    return [...states.values()]
  }

  async assertHistoricalFolderAccess(sessionId: string): Promise<void> {
    sessionId = this.resolveSessionIdentity(sessionId)
    const state = await this.readSessionState(sessionId)
    if (!state) throw new Error('Historical session not found')
    const visited = new Set<string>()
    let current: SessionState | null = state
    while (current && !visited.has(current.sessionId)) {
      visited.add(current.sessionId)
      this.deps.assertSessionFolder?.(current)
      const owner = delegationOwner(current)
      current = owner ? await this.readSessionState(owner) : null
    }
  }

  private async historyChildren(parentId: string, liveChildren?: SessionState[]): Promise<SessionState[]> {
    const live = liveChildren ?? Object.values(this.sessionStates).filter(state => delegationOwner(state) === parentId)
    const states = new Map(live.map(state => [state.sessionId, state]))
    if (this.store.queryArchivedStates) for (let offset = 0; ; offset += 1000) {
      const page = await this.store.queryArchivedStates({ projectId: this.deps.projectId, parentId, offset, limit: 1000 })
      for (const state of page) if (!states.has(state.sessionId)) states.set(state.sessionId, state)
      if (page.length < 1000) break
    }
    return [...states.values()]
  }

  /** One archived representative per feature; deleted jobs remain discoverable. */
  async automationFeatureStates(): Promise<SessionState[]> {
    return [...Object.values(this.sessionStates), ...await this.store.archiveFeatureStates?.(this.deps.projectId) ?? []]
  }

  /** Indexed archive page merged with already-live legacy/unsettled metadata. */
  async querySessionHistoryStates(query: import('./session-store.ts').ArchivedStateQuery = {}) {
    if (query.projectId && this.deps.projectId && query.projectId !== this.deps.projectId) throw new Error('History project mismatch')
    const projectId = this.deps.projectId ?? query.projectId
    const limit = query.limit ?? 100, offset = query.offset ?? 0
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000 || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid history page')
    const live = Object.values(this.sessionStates).filter(state => (!projectId || state.projectId === projectId)
      && (!query.jobId || resolveAutomationSession(state)?.jobId === query.jobId)
      && (!query.parentId || delegationOwner(state) === query.parentId)
      && (!query.executionKey || state.executionKey === query.executionKey)
      && (!query.from || (resolveAutomationSession(state)?.startedAt ?? '') >= query.from)
      && (!query.before || (resolveAutomationSession(state)?.startedAt ?? '') < query.before))
    const known = new Set(live.map(state => state.sessionId))
    const archived: SessionState[] = []
    const selection = { ...query, projectId }
    let duplicates = 0
    for (const state of live) if (state.statePersistence && await this.store.readArchivedState?.(state.sessionId)) duplicates++
    const total = live.length + (await this.store.countArchivedStates?.(selection) ?? 0) - duplicates
    if (this.store.queryArchivedStates) for (let cursor = 0; archived.length < offset + limit;) {
      const count = Math.min(1000, offset + limit - archived.length)
      const page = await this.store.queryArchivedStates({ ...selection, offset: cursor, limit: count })
      for (const state of page) if (!known.has(state.sessionId)) archived.push(state)
      cursor += page.length
      if (page.length < count) break
    }
    // SQLite uses BINARY (UTF-8 byte) ordering, not locale-dependent collation.
    const descending = (a: string, b: string) => Buffer.compare(Buffer.from(b), Buffer.from(a))
    const states = [...live, ...archived].sort((a, b) => descending(
      resolveAutomationSession(a)?.startedAt ?? a.lastActivityAt ?? '',
      resolveAutomationSession(b)?.startedAt ?? b.lastActivityAt ?? '') || descending(a.sessionId, b.sessionId))
    return { states: states.slice(offset, offset + limit), total }
  }

  async listHistorySessions(): Promise<ReturnType<SessionManager['listSessions']>> {
    return (await this.listHistoryStates()).filter(state => !state.retirement).map(state => this.historySessionSummary(state))
  }

  /** Project a state already read by a history consumer; avoids archive N+1 reads. */
  historySessionSummary(state: SessionState): ReturnType<SessionManager['listSessions']>[number] {
    return ({
      ...(state.projectId ? { projectId: state.projectId } : {}),
      sessionId: state.sessionId,
      channelSource: state.channelSource,
      topic: sessionTopic(state),
      name: state.topic ?? state.name ?? state.generatedTitle ?? state.chatName,
      focus: state.focus,
      description: state.mode === 'task' || state.mode === 'call' ? state.description : undefined,
      segmentIndex: state.segmentIndex, lastActivityAt: state.lastActivityAt,
      finalReplyTimes: state.finalReplyTimes?.slice(),
      folderId: state.folderId, initiativeId: state.initiativeId, automation: state.automation,
      ...(state.automationReplyTo ? { automationReplyTo: state.automationReplyTo } : {}),
      agentType: state.agentType, mode: state.mode, completed: state.completed, executionStatus: state.executionStatus,
      createdBySessionId: state.createdBySessionId,
      teamParentSessionId: state.teamParentSessionId,
    })
  }

  private retrySettledAutomations(after?: Promise<unknown>): void {
    if (this.stopped) return
    const work = Promise.resolve(after).then(async () => {
      if (this.stopped) return
      for (const state of Object.values(this.sessionStates)) {
        if (state.statePersistence && state.automationCallerSettled) await this.finalizeAutomation(state.sessionId)
      }
    })
    this.automationFinalizers.add(work)
    void work.then(() => this.automationFinalizers.delete(work), error => {
      this.automationFinalizers.delete(work)
      console.error('[session-manager] Automation finalization retained for recovery', error)
    })
  }

  /** Caller has durably consumed status/outcome. Pending callbacks keep the pointer live. */
  async finalizeAutomation(sessionId: string, failure?: 'timeout'): Promise<boolean> {
    sessionId = this.resolveSessionIdentity(sessionId)
    await this.sessions[sessionId]?.completion
    await this.reporting.get(sessionId)
    return this.withStateCreation(sessionId, async () => {
      const state = this.sessionStates[sessionId]
      if (!state?.statePersistence) return false
      if (state.task && !['closed', 'cancelled'].includes(state.task.status)) return false
      if (!state.automationCallerSettled) {
        // The dispatcher's deadline may supersede an accepted reply. Admission can
        // also fail without a turn. Commit the caller's outcome and barrier together.
        const mode = cronAttention(state)?.mode
        const automation = state.automation && { ...state.automation }
        if (mode && automation && (failure === 'timeout' || state.executionStatus === 'failed')) {
          if (failure === 'timeout' || mode !== 'auto') delete automation.attentionAt
          if (mode === 'always' || mode === 'on-failure') {
            automation.attentionAt = new Date().toISOString()
            if (failure === 'timeout') automation.attentionFailure = failure
          }
        }
        await this.store.saveState(sessionId, { ...state, automation, automationCallerSettled: true })
        state.automation = automation
        state.automationCallerSettled = true
      }
      if (this.sessions[sessionId] || this.deps.hasPendingExternalExecution?.(sessionId) || this.ownedCreations.get(sessionId)?.size || state.recovery
        || !['completed', 'failed', 'cancelled'].includes(state.executionStatus ?? '')
        || state.reportTo && !state.completionReported || this.reporting.has(sessionId)
        || this.inputs.get(sessionId) || Object.values(this.sessionStates).some(child =>
          delegationOwner(child) === sessionId && (!['completed', 'failed', 'cancelled'].includes(child.executionStatus ?? '')
            || child.reportTo && !child.completionReported || child.recovery))) return false
      if (this.deps.backgroundTasks.listTasks(sessionId).some(task => task.status === 'running' || task.status === 'cancelling')) return false
      await this.store.archiveState!(state)
      if (state.workdir) this.archivedWorkdirs.add(JSON.stringify([state.workdir.nodeId, state.workdir.workdirId]))
      delete this.sessionStates[sessionId]
      this.acceptedInputs.delete(sessionId)
      this.deps.bus.emit('session.changed', { sessionId })
      return true
    })
  }

  async getFileChanges(sessionId: string, offset: number, limit: number, signal: AbortSignal, toolCallId?: string) {
    sessionId = this.resolveSessionIdentity(sessionId)
    const state = await this.readSessionState(sessionId)
    if (!state) return null
    return readSessionFileChanges(this.store, state, offset, limit, signal, toolCallId)
  }

  assertInitiativeAccess(initiativeId: string): void {
    parseInitiativeId({ initiativeId })
    if (this.deps.hasInitiative && !this.deps.hasInitiative(initiativeId)) {
      throw new Error('Work does not belong to this Project.')
    }
  }

  private async detailDelegates(state: SessionState) {
    const { sessionId } = state
    // Build one request-local adjacency index instead of scanning the entire
    // Project once per delegate. Archive children still use indexed lookups.
    const children = new Map<string, SessionState[]>()
    for (const item of Object.values(this.sessionStates)) {
      const parent = delegationOwner(item)
      if (!parent) continue
      const siblings = children.get(parent)
      if (siblings) siblings.push(item)
      else children.set(parent, [item])
    }
    const included = new Set([sessionId])
    const queue = [state]
    for (let index = 0; index < queue.length; index++) {
      const parent = queue[index]!.sessionId
      for (const child of await this.historyChildren(parent, children.get(parent) ?? [])) {
        if (child.projectId === state.projectId && !included.has(child.sessionId)) { included.add(child.sessionId); queue.push(child) }
      }
    }
    return queue.slice(1)
  }

  /** A heading can reuse a single segment already read for the snapshot. It
   * never follows delegates or reads old segments for token totals. */
  async getSessionDetails(sessionId: string, physicalId?: string, log?: ConversationLogRead, view: 'full' | 'heading' = 'full') {
    if (physicalId) physicalId = this.resolveSessionIdentity(physicalId)
    sessionId = this.resolveSessionIdentity(sessionId)
    const state = await this.readSessionState(sessionId)
    if (!state) return null
    if (physicalId !== undefined && !Array.from({ length: state.segmentIndex + 1 }, (_, index) =>
      physicalSessionId(state, index)).includes(physicalId)) return null
    const selected = physicalId ?? physicalSessionId(state)
    const context = { physicalId: selected, usedTokens: null as number | null, records: log?.usageFor(selected) }
    const deferred = view === 'heading' && (!context.records || state.segmentIndex > 0
      || Object.values(this.sessionStates).some(child => delegationOwner(child) === sessionId)
      || !!(await this.store.queryArchivedStates?.({ projectId: this.deps.projectId, parentId: sessionId, limit: 1 }))?.length)
    if (deferred && context.records) {
      for (let i = context.records.length - 1; i >= 0; i--) {
        const row = context.records[i]!
        if (row.role !== 'assistant') continue
        const usage = parseTokenUsage(row.usage)
        if (usage) { context.usedTokens = usage.promptTokens; break }
      }
    }
    const delegates = view === 'full' ? await this.detailDelegates(state) : []
    const hasDelegates = delegates.length > 0
    const own = deferred ? { usage: null, incomplete: true } : await readTokenUsage(this.store, state, context)
    const role = this.resolveAgentTypeTools(state.agentType)
    const policies = this.deps.conversationPolicies
    const managed = this.isManagedConversation(sessionId)
    const allowsChannelCall = !!(managed && state.channelBoundary && state.mode === 'session')
    const policy = !state.config?.model || allowsChannelCall
      ? (policies?.inspect ? policies.inspect(sessionId) : policies?.resolve(sessionId))
      : undefined
    const canDelegate = (managed ? allowsChannelCall && !!policy?.agent.allowedTools?.includes('subagent') && isDelegationToolAllowed(role, 'call')
      : this.getAllowedSubagentModes(sessionId).some(mode => isDelegationToolAllowed(role, mode === 'call' ? 'call' : 'subagent')))
    let subagentUsage: LLMResponseUsage | null = hasDelegates ? null : { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    let usageIncomplete = own.incomplete
    for (const child of delegates) {
      const result = await readTokenUsage(this.store, child)
      subagentUsage = addTokenUsage(subagentUsage, result.usage)
      usageIncomplete ||= result.incomplete
    }
    let workdir = resolveSessionLocations(
      this.workspace, state, undefined, this.workdirLookup,
    ).workdir
    try { await this.assertHistoricalFolderAccess(sessionId) }
    catch { workdir = { available: false, workdir: workdir.workdir, reason: 'workdir-revoked' } }
    const remote = workdir.workdir.nodeId !== LOCAL_NODE_ID
    const node = this.getNodeInventory()?.nodes.find(node =>
      remote ? node.nodeId === workdir.workdir.nodeId : node.role === 'main')
    const resource = node?.workdirs.find(resource =>
      resource.workdirId === workdir.workdir.workdirId)
    const model = state.config?.model ?? policy?.agent.model
      ?? this.deps.getLlmRuntimeConfig?.().model
    // Inference overrides inherit the Project runtime context budget; model
    // catalog metadata is only a fallback for older integrations.
    const window = state.config?.contextWindow ?? this.deps.getLlmRuntimeConfig?.().contextWindow
      ?? (model ? this.deps.getKnownContextWindow?.(model) : null)
    const handoff = this.deps.handoffManager?.getContextPolicy(window ?? undefined)
    return {
      ...(state.projectId ? { projectId: state.projectId } : {}),
      ...(state.completed === undefined ? {} : { completed: state.completed }),
      ...parseTopicSessionFields(state),
      ...(state.teamParentSessionId && state.team ? { teamReviews: teamReviewOutcomes(state.team) } : {}),
      channelSource: state.channelSource,
      topic: sessionTopic(state),
      focus: state.focus,
      description: state.mode === 'task' || state.mode === 'call' ? state.description : undefined,
      sessionId,
      name: state.topic ?? state.name ?? state.generatedTitle ?? state.chatName ?? await this.getFirstUserMessage(sessionId),
      workdir: {
        kind: remote ? 'remote' as const : 'local' as const,
        displayPath: remote
          ? resource?.displayPath ?? null
          : workdir.available && workdir.locality === 'local' ? workdir.path : null,
        nodeId: node?.nodeId ?? workdir.workdir.nodeId,
        ...(node ? { nodeName: node.displayName } : {}),
        ...(resource ? { displayName: resource.displayName } : {}),
        available: workdir.available,
        availability: workdir.available ? 'available' as const : workdir.reason,
      },
      // Do not fold a display-only empty delegate placeholder into session usage.
      usage: hasDelegates ? addTokenUsage(own.usage, subagentUsage) : own.usage,
      ...(deferred ? { usageDeferred: true as const } : {}),
      ...(!deferred && (hasDelegates || canDelegate) ? { subagentUsage } : {}),
      usageIncomplete,
      usageScope: 'session' as const,
      context: {
        usedTokens: context.usedTokens,
        ...(handoff ? { handoff } : {}),
        windowTokens: typeof window === 'number' && Number.isSafeInteger(window) && window > 0 ? window : null,
      },
    }
  }

  getActiveSession(sessionId: string): Session | EphemeralSession | undefined {
    sessionId = this.resolveSessionIdentity(sessionId)
    return this.sessions[sessionId]
  }

  async validateWorkEvidence(source: import('./decision-brief.ts').DecisionEvidence): Promise<void> {
    await this.assertHistoricalFolderAccess(source.sessionId)
  }

  async resolveToolEvidence(sessionId: string, _sources: import('./decision-brief.ts').ToolEvidenceQuery, signal: AbortSignal): Promise<import('./decision-brief.ts').DecisionEvidence[]> {
    sessionId = this.resolveSessionIdentity(sessionId)
    this.assertFolderAccess(sessionId)
    signal.throwIfAborted()
    return []
  }

  async validateConventionSource(source: import('../projects/conventions.ts').ConventionSource, context: import('../tools/context.ts').ExecutionContext): Promise<import('../projects/conventions.ts').ConventionAuthority> {
    const state = this.getSessionState(context.sessionId)
    if (!state || (state.mode ?? 'session') !== 'session') throw new Error('Only durable human conversations may change Project conventions.')
    return { source, quote: source.quote }
  }

  /** Verify the exact canonical inert target exists on disk before Work can claim it. */
  async validateAutomaticWorkTarget(target: string): Promise<void> {
    const state = this.sessionStates[target], durable = await this.store.getState(target)
    if (!state || !durable || this.resolveSessionIdentity(target) !== target || durable.sessionId !== target
      || durable.projectId !== this.deps.projectId || state.projectId !== this.deps.projectId || durable.mode !== 'session'
      || durable.agentType !== 'general' || durable.parentSessionId || durable.parent || durable.channelBoundary
      || durable.channelSource || durable.automation || durable.statePersistence
      || !durable.automaticWork || durable.executionStatus !== 'pending' || durable.recovery || durable.retirement
      || durable.folderId !== state.folderId || !isDeepStrictEqual(durable.workdir, state.workdir)
      || !isDeepStrictEqual(durable.automaticWork, state.automaticWork) || this.isSessionBusy(target)) {
      throw new Error('Automatic target is not a canonical, durable inert executor in this Project')
    }
    this.assertFolderAccess(target)
    this.assertHistoryWritable(target)
    if (await this.store.isConversationArchived?.(target)) throw new Error('Automatic target is archived')
    for await (const row of this.store.readSessionLog(SessionManager.currentPhysicalId(durable), { strict: true })) {
      if (row.role || row.sessionId !== target) throw new Error('Automatic target history is not inert')
    }
  }

  private readonly scheduledAutomaticKickoffs = new Set<string>()
  private kickoffWakeTimer?: ReturnType<typeof setTimeout>
  private kickoffWakeAt = 0
  private kickoffDrain?: Promise<void>
  private kickoffWakeRequested = false
  private readonly kickoffRetry = new Map<string, { attempts: number; nextAt: number }>()

  /** A finite burst for transient errors; after exhaustion wait for an external wake. */
  private deferAutomaticWorkKickoff(inputId: string): void {
    if (this.stopped || this.alignment?.store.workKickoff(inputId)?.state !== 'pending') return
    const attempts = (this.kickoffRetry.get(inputId)?.attempts ?? 0) + 1
    const delay = [250, 1000, 4000, 16000][attempts - 1]
    this.kickoffRetry.set(inputId, { attempts: Math.min(attempts, 5), nextAt: delay === undefined ? 0 : Date.now() + delay })
    if (delay !== undefined) this.wakeAutomaticWorkKickoffs(delay)
  }

  /** A timer crosses the dispatcher's admission lock/context; do not await wake while claiming. */
  wakeAutomaticWorkKickoffs(delay = 0): void {
    if (this.stopped || !this.alignment || this.kickoffWakeTimer && this.kickoffWakeAt <= Date.now() + delay) return
    clearTimeout(this.kickoffWakeTimer)
    this.kickoffWakeAt = Date.now() + delay
    this.kickoffWakeTimer = setTimeout(() => {
      this.kickoffWakeTimer = undefined
      if (this.kickoffDrain) { this.kickoffWakeRequested = true; return }
      this.kickoffDrain = this.drainAutomaticWorkKickoffs().catch(error => {
        console.warn(`[work-kickoffs] Drain deferred: ${errMsg(error)}`)
      }).finally(() => {
        this.kickoffDrain = undefined
        if (this.kickoffWakeRequested) {
          this.kickoffWakeRequested = false
          this.wakeAutomaticWorkKickoffs()
        }
      })
    }, delay)
    this.kickoffWakeTimer.unref?.()
  }

  /** Reconcile the append/ack crash window before the dispatcher checks for interrupted turns. */
  async recoverAutomaticWorkKickoffs(): Promise<void> {
    for (const entry of this.alignment?.store.pendingWorkKickoffs() ?? []) {
      try { await this.reconcileAutomaticWorkKickoff(entry) }
      catch (error) { console.warn(`[work-kickoffs] Reconciliation could not finish for ${entry.target}: ${errMsg(error)}`) }
    }
  }

  private async drainAutomaticWorkKickoffs(): Promise<void> {
    if (this.stopped || !this.alignment || !this.automaticWorkAdmission) return
    const pending = this.alignment.store.pendingWorkKickoffs()
    const ids = new Set(pending.map(entry => entry.input.id))
    for (const id of this.kickoffRetry.keys()) if (!ids.has(id)) this.kickoffRetry.delete(id)
    for (const entry of pending) {
      if (this.stopped) return
      const delay = (this.kickoffRetry.get(entry.input.id)?.nextAt ?? 0) - Date.now()
      if (delay > 0) { this.wakeAutomaticWorkKickoffs(delay); continue }
      if (this.scheduledAutomaticKickoffs.has(entry.target) || this.isSessionBusy(entry.target)) continue
      this.scheduledAutomaticKickoffs.add(entry.target)
      let queued = false
      try {
        if (await this.reconcileAutomaticWorkKickoff(entry, undefined, true)) continue
        this.assertKickoffAvailable(entry)
        const input = Object.freeze({ ...entry.input, source: Object.freeze(entry.input.source) })
        const receipt = await this.automaticWorkAdmission(entry.target, input,
          (check, verify) => this.deliverOwned(entry.target, input, undefined, check, entry, verify))
        queued = receipt.status === 'accepted' && receipt.disposition !== 'filtered'
      } catch (error) {
        console.warn(`[work-kickoffs] Admission deferred for ${entry.target}: ${errMsg(error)}`)
      } finally {
        if (!queued) {
          this.scheduledAutomaticKickoffs.delete(entry.target)
          this.deferAutomaticWorkKickoff(entry.input.id)
        }
      }
    }
  }

  private assertKickoffAvailable(entry: WorkKickoff, phase: 'pending' | 'recorded' = 'pending'): void {
    const state = this.sessionStates[entry.target], work = this.alignment?.get(entry.key)
    if (this.stopped || !state || this.resolveSessionIdentity(entry.target) !== entry.target || state.projectId !== this.deps.projectId
      || state.mode !== 'session' || state.agentType !== 'general' || state.parentSessionId || state.parent || state.channelBoundary
      || state.channelSource || state.automation || state.statePersistence
      || state.automaticWork?.key !== entry.key || state.retirement || state.recovery
      || this.inputs.get(entry.target) || this.hasActiveCall(entry.target)
      || this.isWaitingForExternalExecution(entry.target) || !work || work.assignee !== entry.target
      || work.assignmentRevision !== entry.revision || work.automaticExecution?.inputId !== entry.input.id
      || ['done', 'cancelled'].includes(work.status) || this.alignment?.store.workKickoff(entry.input.id)?.state !== phase) {
      throw new Error('Kickoff target or assignment is unavailable, waiting, or changed')
    }
    this.assertFolderAccess(entry.target)
    this.assertHistoryWritable(entry.target)
  }

  private async reconcileAutomaticWorkKickoff(entry: WorkKickoffReceipt, actualPhysicalId?: string, recoverInterrupted = false): Promise<boolean> {
    const state = this.sessionStates[entry.target]
    let found: string | undefined
    try {
      if (!state || this.resolveSessionIdentity(entry.target) !== entry.target || state.sessionId !== entry.target
        || state.projectId !== this.deps.projectId || state.retirement || state.mode !== 'session' || state.automaticWork?.key !== entry.key) {
        throw new Error('Canonical Project executor is missing or changed; verify the saved Session state')
      }
      const current = actualPhysicalId ?? SessionManager.currentPhysicalId(state)
      for (const id of new Set([entry.physicalId ?? current, current])) {
        for await (const row of this.store.readSessionLog(id, { strict: true })) {
          if (row.work_kickoff === undefined) continue
          const stamp = row.work_kickoff as WorkKickoffStamp | null
          if (found || !stamp || stamp.id !== entry.input.id || stamp.target !== entry.target || stamp.key !== entry.key || stamp.revision !== entry.revision
            || row.role !== 'user' || row.timestamp !== entry.input.timestamp || !Array.isArray(row.content)
            || row.content.length !== 2 || row.content[1]?.type !== 'text' || row.content[1]?.text !== entry.input.content) {
            throw new Error('Ambiguous automatic kickoff history; no replay')
          }
          found = id
        }
      }
    } catch (error) {
      if (this.stopped) return true
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code && ['EAGAIN', 'EBUSY', 'EMFILE', 'ENFILE', 'EINTR'].includes(code)) throw error
      const reason = `Automatic kickoff ${entry.input.id} requires inspection: ${errMsg(error)}. Accepted input is retained; inspect the target and stamped physical history. Do not retry or resume this assignment; release/reassign only after reconciling possible effects.`
      this.alignment!.store.inspectWorkKickoff(entry.input.id, reason)
      await this.automaticKickoffReconciled?.(entry, reason)
      return true
    }
    if (!found) return false
    if (recoverInterrupted && !this.sessions[entry.target]) await prepareSessionRecovery(this.store, state!)
    this.alignment!.store.recordWorkKickoff(entry.input.id, found)
    if (recoverInterrupted) await this.automaticKickoffReconciled?.(entry)
    return true
  }

  private attachAutomaticWorkKickoff(session: Session, input: SessionInput, entry: WorkKickoffReceipt,
    check?: () => void, verify?: (signal: AbortSignal) => Promise<void>): void {
    const store = this.alignment!.store
    let appendedPhysicalId: string | undefined
    session.attachAutomaticKickoff(input, {
      append: async (physicalId, message, signal) => {
        const latest = store.workKickoff(entry.input.id)
        if (!latest || latest.state !== 'pending') return false
        if (await this.reconcileAutomaticWorkKickoff(latest, physicalId)) return false
        if (!verify) throw new Error('Automatic kickoff isolation verifier is unavailable')
        await verify(signal)
        signal.throwIfAborted()
        this.assertKickoffAvailable(latest)
        check?.()
        store.stampWorkKickoff(input.id, physicalId, latest.physicalId)
        const stamp = { id: input.id, key: entry.key, target: entry.target, revision: entry.revision }
        await this.store.appendMessages(physicalId, [{ ...message, timestamp: latest.input.timestamp, work_kickoff: stamp }])
        this.assertKickoffAvailable(entry)
        appendedPhysicalId = physicalId
        return true
      },
      settle: () => {
        if (!appendedPhysicalId) throw new Error('Automatic kickoff append was not confirmed')
        this.assertKickoffAvailable(entry)
        store.recordWorkKickoff(input.id, appendedPhysicalId)
      },
      verifyBeforeInference: async signal => {
        if (!verify) throw new Error('Automatic kickoff isolation verifier is unavailable')
        await verify(signal)
      },
      beforeInference: () => {
        this.assertKickoffAvailable(entry, 'recorded')
        check?.()
        store.beginWorkKickoff(entry)
      },
      finished: () => {
        this.scheduledAutomaticKickoffs.delete(entry.target)
        this.deferAutomaticWorkKickoff(entry.input.id)
        // Retry ordinary notices deferred by automatic admission, never as kickoff input.
        if (appendedPhysicalId) void this.recoverWorkNotifications().catch(error => console.warn(`[work-notifications] Recovery deferred: ${errMsg(error)}`))
      },
    })
  }

  private readonly scheduledWorkNotifications = new Map<string, string>()

  private workNotificationRecipient(target: string): SessionState | undefined {
    const state = this.getSessionState(target)
    if (state?.sessionId === target && state.projectId === this.deps.projectId
      && (state.mode ?? 'session') === 'session' && !state.retirement && !state.recovery) return state
  }

  /** Recover durable routing facts, also used after each mutation. One marker per recipient. */
  async recoverWorkNotifications(): Promise<void> {
    if (!this.alignment || this.stopped) return
    const pending = this.alignment.store.pendingWorkNotifications()
    for (const target of new Set(pending.map(notice => notice.target))) {
      const state = this.workNotificationRecipient(target)
      // Do not bypass automatic admission or revive temporary/retired sessions.
      if (!state || this.scheduledWorkNotifications.has(target)) continue
      if (!state.lastActivityAt && state.topicRequestHash && state.executionStatus === 'pending') continue
      const id = `work-wake:${target}:${crypto.randomUUID()}`
      this.scheduledWorkNotifications.set(target, id)
      try {
        const receipt = await this.deliver(target, {
          kind: 'message', id, timestamp: new Date().toISOString(), policy: 'next-step',
          source: { kind: 'event', eventId: target, type: 'work-notification-wake', source: 'work-notebook' }, content: '',
        })
        if (receipt.status !== 'accepted' || receipt.disposition === 'filtered') this.releaseWorkNotification(target, id)
      } catch (error) {
        this.releaseWorkNotification(target, id)
        // Facts remain pending, including when a coordinator has no usable runtime/folder.
        console.warn(`[work-notifications] Admission deferred for ${target}: ${errMsg(error)}`)
      }
    }
  }

  private releaseWorkNotification(target: string, id: string): boolean {
    if (this.scheduledWorkNotifications.get(target) !== id) return false
    return this.scheduledWorkNotifications.delete(target)
  }

  private configureWorkNotifications(session: Session, target: string): void {
    const wake = () => {
      void this.recoverWorkNotifications().catch(error => console.warn(`[work-notifications] Recovery deferred: ${errMsg(error)}`))
    }
    session.prepareWorkNotification = async marker => {
      if (this.scheduledWorkNotifications.get(target) !== marker.id) return null
      let prepared = false
      try {
        const store = this.alignment?.store
        const state = this.workNotificationRecipient(target)
        const pending = store?.pendingWorkNotifications(target)
        if (!store || !state || !pending?.length) return null
        // A crash between history append and receipt settlement must not duplicate a handoff.
        const recorded = new Set<string>()
        const physicalId = SessionManager.currentPhysicalId(state)
        const physicalIds = new Set([physicalId, ...pending.flatMap(notice => notice.deliveryPhysicalIds ?? [])])
        for (const stampedId of physicalIds) for await (const row of this.store.readSessionLog(stampedId)) {
          if (row.role !== 'user' || row.name !== '__work_notification__' || !Array.isArray(row.content)) continue
          const first = row.content[0] as { type?: string; text?: string } | undefined
          if (first?.type !== 'text' || !first.text?.startsWith('<event type="work-notification" source="work-notebook"')) continue
          const text = JSON.stringify(row.content)
          // New comment receipts are read only from the host event tag, never its prose.
          const stampedIds = new Set(/ workNotificationIds="([^"]*)"/.exec(first.text)?.[1]?.split(','))
          for (const notice of pending) {
            if (isWorkNoteNotification(notice) ? stampedIds.has(notice.id) : text.includes(`[work-notification:${notice.id}]`)) recorded.add(notice.id)
          }
        }
        const current = this.workNotificationRecipient(target)
        if (this.scheduledWorkNotifications.get(target) !== marker.id || !current
          || SessionManager.currentPhysicalId(current) !== physicalId) return null
        const { notices, records } = store.prepareWorkNotificationDelivery(target, pending.map(notice => notice.id), recorded)
        if (!notices.length) {
          if (this.releaseWorkNotification(target, marker.id) && store.pendingWorkNotifications(target).length) wake()
          return null
        }
        const content = workNotificationContent(notices, records)
        prepared = true
        return { ...marker, source: { kind: 'event', eventId: marker.id, type: 'work-notification', source: 'work-notebook',
          senderName: '__work_notification__', attributes: { workNotificationIds: notices.map(notice => notice.id) } }, content }
      } finally {
        if (!prepared) this.releaseWorkNotification(target, marker.id)
      }
    }
    session.revalidateWorkNotification = (input, physicalId) => {
      if (input.source.kind !== 'event') return null
      const store = this.alignment?.store
      const ids = input.source.attributes?.workNotificationIds
      if (!store || !this.workNotificationRecipient(target) || this.scheduledWorkNotifications.get(target) !== input.id
        || !Array.isArray(ids) || !ids.every(id => typeof id === 'string')) return null
      const { notices, records } = store.prepareWorkNotificationDelivery(target, ids, new Set(), physicalId)
      if (notices.length) return { ...input, content: workNotificationContent(notices, records),
        source: { ...input.source, attributes: { workNotificationIds: notices.map(notice => notice.id) } } }
      if (this.releaseWorkNotification(target, input.id) && store.pendingWorkNotifications(target).length) wake()
      return null
    }
    session.workNotificationFinished = input => {
      if (input.source.kind === 'event' && input.source.type === 'work-notification') this.releaseWorkNotification(target, input.id)
    }
    session.inputPersisted = input => {
      if (input.source.kind !== 'event' || input.source.type !== 'work-notification') return
      const ids = input.source.attributes?.workNotificationIds
      if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) this.alignment?.store.settleWorkNotifications(ids)
      if (this.releaseWorkNotification(target, input.id)
        && this.alignment?.store.pendingWorkNotifications(target).some(notice => !Array.isArray(ids) || !ids.includes(notice.id))) wake()
    }
  }

  async notifyWorkChange(record: WorkRecord, previous?: WorkRecord): Promise<void> {
    if (!this.alignment) throw new Error('Work alignment is not configured.')
    this.wakeAutomaticWorkKickoffs()
    for (const sessionId of Object.keys(this.sessionStates)) {
      const input = this.inputs.get(sessionId, true)
      if (input?.workContext && !this.alignment.currentContext(input.workContext)) {
        await this.inputs.invalidatePending(sessionId, input.id, `The goal path changed at ${record.title}. Re-evaluate the missing information in its new context.`)
      }
    }
    await this.recoverWorkNotifications()

  }

  /** Start a fresh context without summarizing, deleting history, or changing identity. */
  clearSessionContext(sessionId: string): Promise<'cleared' | 'busy' | 'unsupported'> {
    sessionId = this.resolveSessionIdentity(sessionId)
    return this.withSessionPreparation(sessionId, () => this.withStateCreation(sessionId, async () => {
      this.assertFolderAccess(sessionId)
      this.assertHistoryWritable(sessionId)
      const state = this.sessionStates[sessionId]
      if (!state) throw new Error('Session not found')
      if (state.mode !== 'session' || this.isManagedConversation(sessionId)) return 'unsupported'
      const session = this.sessions[sessionId]
      if (session && (!(session instanceof Session) || !session.quiescent)) return 'busy'
      await this.deps.agentTypes.refresh(state.agentType ?? 'general')
      // A manual compaction/sleep may have started while the definition was read.
      if (session && (!(session instanceof Session) || !session.quiescent)) return 'busy'
      session?.stop()
      await session?.completion
      if (this.stopped || this.deleting.has(sessionId)) throw new Error('Session is stopping')
      this.assertFolderAccess(sessionId)
      const timestamp = new Date().toISOString()
      const next: SessionState = {
        ...state, segmentIndex: state.segmentIndex + 1, contextResetAt: timestamp, sessionNotes: undefined,
        lastKnownTokens: 0, lastActivityAt: timestamp, executionStatus: 'pending',
        recovery: undefined, preloadTools: undefined,
      }
      await this.store.createSessionLog(physicalSessionId(next), [{
        sessionId, physicalIdVersion: next.physicalIdVersion,
        previous_physical_id: physicalSessionId(state), timestamp, context_reset: true,
      }])
      // Publish the new pointer only after persistence succeeds; failure keeps old history usable.
      try {
        await this.store.saveState(sessionId, next)
      } catch (error) {
        try { await this.store.deleteSessionLog(physicalSessionId(next)) }
        catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Failed to persist and clean up the cleared context') }
        throw error
      }
      Object.assign(state, next)
      this.acceptedInputs.delete(sessionId)
      this.deps.bus.emit('session.changed', { sessionId })
      return 'cleared'
    }))
  }

  /** Admit a typed command without adding a model-facing user turn. */
  requestCommandCompact(sessionId: string, msg: InboundMessage, llm: LlmRuntimeConfig): Promise<'queued' | 'unsupported' | 'empty' | 'recovery'> {
    sessionId = this.resolveSessionIdentity(sessionId)
    if (!msg.admin || sessionId !== this.resolveSessionIdentity(deriveSessionId(msg))
      || (this.deps.projectId && msg.channelAddress && msg.channelAddress.projectId !== this.deps.projectId)) {
      return Promise.reject(new Error('Compaction command is not authorized for this conversation'))
    }
    const request = channelMessageInput(msg)
    const input: SessionInput = {
      id: request.id, timestamp: request.timestamp, source: request.source, replyTo: request.replyTo,
      kind: 'control', command: { type: 'compact' },
    }
    return this.withSessionPreparation(sessionId, async () => {
      const state = this.sessionStates[sessionId]
      const checkScope = () => {
        this.assertFolderAccess(sessionId)
        this.assertHistoryWritable(sessionId)
        this.authorizeConversationInput(sessionId, input)
        return state?.mode === 'session' && !state.retirement && !state.automaticWork
          && !state.channelBoundary && !state.serviceGeneration && !this.isManagedConversation(sessionId)
          && (!this.deps.projectId || state.projectId === this.deps.projectId)
      }
      if (!checkScope() || !state || await this.store.isConversationArchived?.(sessionId)) return 'unsupported'
      if (state.recovery) return 'recovery'
      let session: Session | EphemeralSession | undefined = this.sessions[sessionId]
      if (session && !session.accepting) {
        await session.completion
        session = undefined
      }
      if (!session && !state.lastActivityAt && state.segmentIndex === 0) {
        // Channel ingress can create an identity for command receipts before
        // dispatch. A receipt-only conversation should not start a model loop.
        const history = await this.getHistory(sessionId)
        if (!history.messages.some(message => message.role !== 'system')) return 'empty'
      }
      if (state.recovery) return 'recovery'
      const created = !session
      let queued = false
      try {
        if (this.deleting.has(sessionId) || this.stopped) throw new Error('Session is stopping')
        if (!checkScope()) return 'unsupported'
        session ??= await this.createActiveSession(sessionId, input)
        if (this.deleting.has(sessionId) || this.stopped) throw new Error('Session is stopping')
        if (!checkScope() || !(session instanceof Session)) return 'unsupported'
        if (state.recovery) return 'recovery'
        const personal = this.deps.conversationPolicies?.personal?.(sessionId)
        const policy = this.deps.conversationPolicies?.resolve(sessionId)
        this.personalContextGuards.get(session)?.()
        const inference = resolveInferenceSettings(
          llm, policy?.agent ?? (personal ? this.deps.agentTypes.resolve(personal.agent) : undefined), state.config,
        )
        this.configureWorkNotifications(session, sessionId)
        session.dispatch(input, inference)
        queued = true
        return 'queued'
      } finally {
        // Authorization or lifecycle checks can change while context loads.
        // Do not leave an admission-only activation behind after a failed command.
        if (created && !queued) session?.stop()
      }
    })
  }

  requestCompact(sessionId: string, llm: LlmRuntimeConfig): boolean {
    sessionId = this.resolveSessionIdentity(sessionId)
    this.assertFolderAccess(sessionId)
    if (this.sessionStates[sessionId]?.teamParentSessionId) return false
    const sess = this.sessions[sessionId]
    if (!(sess instanceof Session) || !sess.accepting) return false
    sess.dispatch({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      source: { kind: 'session', sessionId },
      kind: 'control',
      command: { type: 'compact' },
    }, resolveInferenceSettings(llm, undefined, this.sessionStates[sessionId]?.config))
    return true
  }

  /** Host-only hint for the current Project's live segments. Missing metadata,
   * retired sessions or storage errors must fall back to normal history checks. */
  async learningLogStamp(sessionId: string, segment: number): Promise<string | undefined> {
    return this.historyLogStamp(sessionId, segment)
  }

  async historyLogStamp(sessionId: string, segment: number): Promise<string | undefined> {
    const state = this.getSessionState(sessionId)
    if (!state || state.sessionId !== sessionId || state.retirement || state.projectId !== this.deps.projectId
      || !Number.isSafeInteger(segment) || segment < 0 || segment > state.segmentIndex || this.historyConflict(sessionId)) return
    try { return await this.store.liveLogStamp?.(physicalSessionId(state, segment)) }
    catch { return undefined }
  }

  /** Read the first record of a physical session log (e.g. the start event). */
  readFirstRecord(physicalId: string): Promise<Record<string, unknown> | null> {
    return this.store.readFirstRecord(physicalId)
  }

  listSessions(options?: { activityCandidates?: boolean }): Array<
    Pick<SessionState, 'channelSource' | 'projectId' | 'sessionId' | 'name' | 'topic' | 'focus' | 'description' | 'segmentIndex' | 'lastActivityAt' | 'finalReplyTimes' | 'folderId' | 'sessionKind' | 'createdBySessionId' | 'teamParentSessionId'
      | 'initiativeId' | 'automation' | 'automationReplyTo' | 'agentType' | 'mode' | 'completed' | 'executionStatus'>
  > {
    // All other sessions produce the omitted, inactive default in a sparse
    // stages snapshot. Do not project their metadata or copy reply arrays.
    return Object.values(this.sessionStates).filter(s => !s.retirement && (!options?.activityCandidates
      || s.recovery || this.getActiveSession(s.sessionId) || this.isWaitingForCall(s.sessionId) || this.inputs.get(s.sessionId))).map((s) => ({
      ...(s.projectId ? { projectId: s.projectId } : {}),
      sessionId: s.sessionId,
      channelSource: s.channelSource,
      topic: sessionTopic(s),
      name: s.topic ?? s.name ?? s.generatedTitle ?? s.chatName,
      focus: s.focus,
      description: s.mode === 'task' || s.mode === 'call' ? s.description : undefined,
      segmentIndex: s.segmentIndex,
      lastActivityAt: s.lastActivityAt,
      finalReplyTimes: s.finalReplyTimes?.slice(),
      folderId: s.folderId,
      initiativeId: s.initiativeId,
      automation: s.automation,
      ...(s.automationReplyTo ? { automationReplyTo: s.automationReplyTo } : {}),
      agentType: s.agentType,
      mode: s.mode,
      completed: s.completed,
      executionStatus: s.executionStatus,
      createdBySessionId: s.createdBySessionId,
      teamParentSessionId: s.teamParentSessionId,
    }))
  }

  /** Bounded presentation evidence with exact own-log provenance; no model/history fork replay. */
  async getPresentationEvidence(sessionId: string, signal: AbortSignal) {
    sessionId = this.resolveSessionIdentity(sessionId)
    const state = this.getSessionState(sessionId)
    if (!state || !isPresentationTopic(state, this.deps.projectId)) return { sources: [], partial: true }
    return readPresentationEvidence(this.store, state, signal)
  }

  /** Aggregate persisted source events; caller cannot select another Project. Includes exact child lineage. */
  async getAutomationUsage(sessionIds: string[], from: number, asOf: number, signal?: AbortSignal) {
    return this.getProfileUsage(sessionIds, from, asOf, signal)
  }

  async getProjectUsagePage(page: number, signal?: AbortSignal) {
    if (!this.deps.projectId) throw new Error('Project scope required')
    return readProjectUsagePage(this.store, await this.listHistoryStates(), this.deps.projectId, Date.now(), page, signal)
  }

  async getProjectUsage(signal?: AbortSignal) {
    if (!this.deps.projectId) throw new Error('Project scope required')
    return readProjectUsage(this.store, await this.listHistoryStates(), this.deps.projectId, Date.now(), signal)
  }

  async getRecentRequests(sessionId: string, limit = 50, signal?: AbortSignal) {
    const state = await this.readSessionState(sessionId)
    if (!state || state.projectId !== this.deps.projectId) return undefined
    const stats = statsIndex(this.store)
    if (stats) return stats.recentRequests(sessionId, limit)
    const rows: Array<{
      at: string | null; model: string | null; inputTokens: number | null; cachedTokens: number | null
      cacheWriteTokens: number | null; cacheHitRate: number | null; outputTokens: number | null
      durationMs: number | null; outcome: string | null
    }> = []
    const seen = new Set<string>()
    for (let index = 0; index <= state.segmentIndex; index++) {
      signal?.throwIfAborted()
      for await (const record of this.store.readSessionLog(physicalSessionId(state, index))) {
        signal?.throwIfAborted()
        if (record.type !== 'model_usage' || record.sessionId !== state.sessionId || typeof record.id !== 'string') continue
        if (seen.has(record.id)) continue
        seen.add(record.id)
        const usage = parseTokenUsage(record.usage)
        const cachedTokens = usage?.cachedTokens ?? null
        const cacheBase = usage?.cachedTokens !== undefined ? (usage.cacheReportedPromptTokens ?? usage.promptTokens) : 0
        rows.push({
          at: typeof record.timestamp === 'string' ? record.timestamp : null,
          model: typeof record.model === 'string' ? record.model : null,
          inputTokens: usage?.promptTokens ?? null,
          cachedTokens,
          cacheWriteTokens: usage?.cacheWriteTokens ?? null,
          cacheHitRate: cachedTokens !== null && cacheBase > 0 ? Math.round((cachedTokens / cacheBase) * 1000) / 1000 : null,
          outputTokens: usage?.completionTokens ?? null,
          durationMs: typeof record.durationMs === 'number' ? record.durationMs : null,
          outcome: typeof record.outcome === 'string' ? record.outcome : null,
        })
      }
    }
    return rows.slice(-limit)
  }

  async getProfileUsage(sessionIds: string[], from: number, asOf: number, signal?: AbortSignal, includeDescendants = true) {
    const selected = new Set<string>()
    const states: SessionState[] = []
    for (const id of sessionIds) {
      const state = await this.readSessionState(id)
      if (state && state.projectId === this.deps.projectId && !selected.has(id)) { states.push(state); selected.add(id) }
    }
    if (includeDescendants) for (let index = 0; index < states.length; index++) {
      for (const child of await this.historyChildren(states[index]!.sessionId)) {
        if (child.projectId === this.deps.projectId && !selected.has(child.sessionId)) { states.push(child); selected.add(child.sessionId) }
      }
    }
    return readAutomationUsage(this.store, states, from, asOf, signal)
  }

  /** Get the first user message content for a session (used as title). */
  async getFirstUserMessage(sessionId: string, knownState?: SessionState): Promise<string | null> {
    sessionId = this.resolveSessionIdentity(sessionId)
    const state = knownState ?? await this.readSessionState(sessionId)
    if (!state) return null
    const physicalId = physicalSessionId(state, 0)
    for await (const parsed of this.store.readSessionLog(physicalId)) {
      if (parsed.role === 'user' && parsed.name !== '__compaction_summary__' && !isRuntimeContextEvent({
        role: 'user',
        name: typeof parsed.name === 'string' ? parsed.name : undefined,
        content: Array.isArray(parsed.content) ? parsed.content : [],
      })) {
        const content = parsed.content
        if (typeof content === 'string') {
          const text = stripMetaTag(content)
          return text || null
        }
        if (Array.isArray(content)) {
          for (const p of content as Array<{ type: string; text?: string }>) {
            if (p.type !== 'text' || !p.text) continue
            const text = stripMetaTag(p.text)
            if (text) return text
          }
        }
        return null
      }
    }
    return null
  }

  listActiveSessions(): Array<{ sessionId: string; lastActivityAt?: string }> {
    return Object.keys(this.sessions).sort().map((sessionId) => ({
      sessionId,
      lastActivityAt: this.getSessionState(sessionId)?.lastActivityAt,
    }))
  }

  /** Reconcile a lost HTTP acknowledgement using host-stamped direct inputs,
   * never assistant text, decision previews or an untrusted rendered sender tag. */
  async automationReplyEvidence(sessionId: string, runSessionId: string, requestId: string, digest: string) {
    const matches = (text: string) => createHash('sha256').update(JSON.stringify([runSessionId, text])).digest('hex') === digest
    const state = this.getSessionState(sessionId)
    if (!state || state.sessionId !== sessionId || state.automationReplyTo !== runSessionId) return 'unknown'
    this.assertFolderAccess(sessionId)
    const active = this.sessions[sessionId]
    if (active instanceof Session && active.webInputDelivery.some(entry => entry.requestId === requestId
      && matches(entry.content) && entry.status !== 'failed')) return 'queued'
    for (let i = state.segmentIndex; i >= 0; i--) {
      for await (const row of this.store.readSessionLog(physicalSessionId(state, i), { strict: true })) {
        const direct = row.direct_input as import('./session-store.ts').StoredMessage['direct_input']
        if (row.role === 'user' && direct?.sessionId === sessionId && direct.id === requestId && typeof direct.text === 'string' && matches(direct.text)
          && direct.profileSource?.channel === 'web' && direct.profileSource.senderId === 'web-user'
          && !direct.profileSource.channelAddress) return 'recorded'
      }
    }
    return 'unknown'
  }

  /** Last persisted execution receipt, shared by the JSONL and SQLite stores. */
  @Span('session.getExecutionResult')
  async getExecutionResult(sessionId: string): Promise<SessionTurnFact | undefined> {
    sessionId = this.resolveSessionIdentity(sessionId)
    const state = await this.readSessionState(sessionId)
    if (!state) return undefined
    let result: SessionTurnFact | undefined
    for await (const record of this.store.readSessionLog(SessionManager.currentPhysicalId(state))) {
      if (record.execution_receipt) result = record.execution_receipt as SessionTurnFact
    }
    return result
  }

  /**
   * Get conversation history for a session.
   *
   * Covers logical sessions (full handoff chain), physical segments,
   * shallow (current segment only), and pagination — all via options.
   */
  @Span('session.getHistory')
  async getHistory(
    sessionId: string,
    query?: HistoryQuery,
    log?: ConversationLogRead,
  ): Promise<HistoryResult> {
    sessionId = this.resolveSessionIdentity(sessionId)
    trace.getActiveSpan()?.setAttributes({ sessionId })

    let { physicalId, offset, pageSize, maxMessages = MAX_HISTORY, shallow, executionOnly = false } =
      query ?? {}
    let messages: ChatMessage[]
    if (physicalId) physicalId = this.resolveSessionIdentity(physicalId)

    if (physicalId && this.deps.projectId) {
      const supplied = await this.readSessionState(sessionId)
      const first = supplied ? undefined : await this.store.readFirstRecord(physicalId)
      let owner = supplied ?? (typeof first?.sessionId === 'string' ? await this.readSessionState(first.sessionId) : null)
      if (!owner) owner = (await this.listHistoryStates()).find(state =>
        Array.from({ length: state.segmentIndex + 1 }, (_, index) => physicalSessionId(state, index)).includes(physicalId)) ?? null
      if (!owner || !Array.from({ length: owner.segmentIndex + 1 }, (_, index) => physicalSessionId(owner, index)).includes(physicalId)) {
        throw new Error('Physical history does not belong to this Project session')
      }
    }
    if (physicalId) {
      // Physical segment — parse that single segment, no chain traversal
      const raw = await this.parseSessionLog(physicalId, undefined, undefined, executionOnly, log)
      messages = sanitizeToolPairs(raw)
    } else if (shallow) {
      // Shallow — current physical segment only (no parent/fork chain)
      const state = await this.readSessionState(sessionId)
      if (!state) return { messages: [], total: 0 }
      const raw = await this.parseSessionLog(
        SessionManager.currentPhysicalId(state), undefined, undefined, executionOnly, log,
      )
      messages = sanitizeToolPairs(raw)
    } else if (sessionId.startsWith(PASSIVE_CHANNEL_PREFIX)) {
      // Channel receipt history is one durable conversation across context
      // epochs. Never replace it with an active model's admitted-only buffer.
      const state = await this.readSessionState(sessionId)
      if (!state) return {messages: [], total: 0}
      if (executionOnly && state.channelSource && state.channelSource.kind !== 'direct') {
        const inbox = new GroupInbox(MAX_HISTORY)
        await inbox.restorePrevious(this.store, state)
        const raw = await this.parseSessionLog(physicalSessionId(state), undefined, undefined, true, log, inbox)
        messages = sanitizeToolPairs([...raw, ...inbox.before()])
      } else {
        messages = []
        const visibleIds = executionOnly ? undefined : new Set<string>()
        for (let segment = 0; segment <= state.segmentIndex; segment++) {
          messages.push(...sanitizeToolPairs(await this.parseSessionLog(physicalSessionId(state, segment), undefined, undefined, executionOnly, log, undefined, visibleIds)))
        }
      }
    } else {
      // Full logical chain (with active session fast path)
      const sess = this.getActiveSession(sessionId)
      if (sess) {
        messages = sess.history
      } else {
        const state = await this.readSessionState(sessionId)
        if (!state) return { messages: [], total: 0 }
        const forkInfo = state.segmentIndex === 0 && state.parent?.physicalId && state.parent.index
          ? {
            parentPhysicalId: state.parent.physicalId,
            forkAt: state.parent.index,
          }
          : undefined
        const raw = await this.parseSessionLog(
          SessionManager.currentPhysicalId(state),
          undefined,
          forkInfo, false, log,
        )
        messages = sanitizeToolPairs(raw)
      }
    }

    messages = reconcileResponseContinuity(messages).messages
    if (!physicalId && !shallow) messages = truncatePreservingToolPairs(messages, maxMessages)
    const total = messages.length
    if (offset != null && pageSize != null) {
      const start = offset < 0 ? Math.max(0, total + offset) : offset
      return { messages: messages.slice(start, start + pageSize), total }
    }
    return { messages, total }
  }

  /** Return tool metadata (name, description, parameters) for a session. */
  getToolDefinitions(
    sessionId?: string,
    behaviorOverride?: { allowedTools?: string[]; blockedTools?: string[] },
    channel?: string,
    modeOverride?: ExecutionMode,
  ): Array<{ name: string; description: string; parameters: unknown }> {
    const conversationPolicy = sessionId ? this.deps.conversationPolicies?.resolve(sessionId) : undefined
    if (conversationPolicy && sessionId) {
      const tools = this.deps.conversationPolicies!.tools(conversationPolicy, sessionId, this.sessionStates[sessionId])
      tools.restrictChannelTools(channel, sessionId)
      try { return tools.getDefinitions().map(tool => tool.function) }
      finally { tools.resetDynamic() }
    }
    if (sessionId) {
      const sess = this.sessions[sessionId]
      if (sess && !behaviorOverride) {
        return sess.getTools().sort((a, b) =>
          a.function.name.localeCompare(b.function.name)
        )
          .map((tool) => tool.function)
      }
    }

    // For inactive / historical sessions, filter using behavior
    const state = sessionId ? this.sessionStates[sessionId] : undefined
    const policy = behaviorOverride ?? (state ? this.resolveAgentTypeTools(state.agentType) : {})
    const scoped = new SessionTools(this.deps.tools, this.workspace, policy.allowedTools, policy.blockedTools)
    scoped.restrictChannelTools(channel, sessionId)
    if (state?.automaticWork) scoped.restrictAutomaticWorkTools()
    const mode = modeOverride ?? state?.mode ?? 'session'
    scoped.setExecutionScope(mode, allowedSubagentModes(mode, !!delegationOwner(state)))
    const allDefs = scoped.getDefinitions()
    const filtered = allDefs.filter((d) =>
      (d.function.name === 'call' ? isDelegationToolAllowed(policy, 'call') : isToolAllowed(policy, d.function.name, d.optIn))
    )

    return filtered.map((d) => ({
      name: d.function.name,
      description: d.function.description,
      parameters: d.function.parameters,
    }))
  }

  /** Owner BOT inspection. Exact scope comes from the published package, never
   * from a caller-selected session. A preview uses runtime policy builders but
   * never admits an input or restores a conversation. */
  inspectBotContext(sessionId: string, expected: {
    service?: NonNullable<AgentTypeDefinition['runtimeOrigin']>
    integrationBindingId?: string
    personalAgent?: string
  }) {
    const state = this.getSessionState(sessionId)
    if (state && (state.sessionId !== sessionId || state.projectId !== this.deps.projectId || state.retirement)) return
    this.assertFolderAccess(sessionId)
    const policies = this.deps.conversationPolicies
    if (!policies) return
    const policy = policies.resolve(sessionId)
    const personal = !expected.service && policies.personal?.(sessionId)
    if (expected.service) {
      const origin = policy?.runtimeOrigin ?? policy?.agent.runtimeOrigin
      if (!policy?.binding.enabled || origin?.kind !== expected.service.kind || origin.id !== expected.service.id ||
          origin.revision !== expected.service.revision || policy.integrationBindingId !== expected.integrationBindingId) return
    } else if (policy || !expected.personalAgent || state?.agentType !== expected.personalAgent ||
        !personal || personal.agent !== expected.personalAgent) return

    const provenance = this.promptProvenance.get(sessionId)
    const active = this.getActiveSession(sessionId)
    const systemPrompt = extractSystemPrompt(active?.history[0])
    const matchesActive = policy ? provenance?.policyRevision === policy.revision &&
      provenance.policyGeneration === policy.generation && (!expected.integrationBindingId ||
        state?.channelBoundary?.bindingId === expected.integrationBindingId && state.channelBoundary.revision === policy.revision)
      : personal && provenance?.personalBotPrompt === personal.prompt
    if (active && state && systemPrompt && matchesActive && provenance?.systemPrompt === systemPrompt) {
      return { source: 'active-history' as const, systemPrompt,
        sections: provenance.sections,
        tools: active.getTools().map(tool => tool.function) }
    }
    if (!policy) return // Sender identity and dynamic Personal tools require a live verified-owner session.
    const matchingState = expected.integrationBindingId && state?.channelBoundary?.bindingId === expected.integrationBindingId &&
      state.channelBoundary.revision === policy.revision ? structuredClone(state) : undefined
    const preview = policies.prompt(policy, sessionId, matchingState)
    const tools = policies.tools(policy, sessionId, matchingState)
    try {
      tools.restrictChannelTools(policy.binding.platform, sessionId)
      return { source: 'preview' as const, ...preview, tools: tools.getDefinitions().map(tool => tool.function) }
    }
    finally { tools.resetDynamic() }
  }

  async getContext(
    opts: {
      sessionId?: string
      agentType?: string
      channel?: string
      chatId?: string
      preview?: boolean
      /** Host-authorized role preview only; never inferred from caller-supplied session identity. */
      rolePreview?: 'owner-web'
      /** Owner-authorized synthetic Web draft preview; not an actual turn. */
      previewDraft?: { draft: NonNullable<SessionState['promptDraft']>; mode: ExecutionMode }
    },
  ): Promise<{
    systemPrompt: string
    source: 'active-history' | 'preview'
    rolePreview?: 'owner-web'
    promptIdentity?: PromptIdentity
    sections?: import('../agent/context/builder.ts').SystemPromptSection[]
    toolsets?: ToolSetSummary[]
    tools: Array<{ name: string; description: string; parameters: unknown }>
  }> {
    const ownerWebPreview = opts.rolePreview === 'owner-web'
    if (ownerWebPreview && (opts.sessionId !== undefined || opts.channel !== 'web' || !opts.agentType || opts.chatId !== undefined)) {
      throw new Error('Owner Web role preview requires a role and cannot use a real conversation.')
    }
    if (opts.previewDraft && !ownerWebPreview) throw new Error('Draft preview requires an authorized owner Web role preview.')
    if (opts.sessionId) this.assertFolderAccess(opts.sessionId)
    let sessionId: string
    let channel: string
    let chatId: string
    if (opts.sessionId) {
      sessionId = opts.sessionId
      const channelAddress = channelAddressFromSessionId(sessionId)
      const colonIdx = sessionId.indexOf(':')
      channel = channelAddress?.platform ?? (colonIdx >= 0 ? sessionId.slice(0, colonIdx) : sessionId)
      chatId = channelAddress?.conversationId ?? (colonIdx >= 0 ? sessionId.slice(colonIdx + 1) : 'direct')
    } else {
      channel = opts.channel ?? 'heartbeat'
      chatId = opts.chatId ?? 'heartbeat'
      sessionId = `virtual:agent-preview:${[opts.agentType ?? 'general', channel, chatId].map(encodeURIComponent).join(':')}`
    }

    const active = opts.sessionId ? this.getActiveSession(sessionId) : undefined
    const conversationPolicy = opts.sessionId ? this.deps.conversationPolicies?.resolve(sessionId) : undefined
    if (active && !opts.preview) {
      const systemPrompt = extractSystemPrompt(active.history[0])
      const current = this.promptProvenance.get(sessionId)
      const provenance = current?.systemPrompt === systemPrompt ? current : undefined
      const tools = this.getToolDefinitions(sessionId)
      let toolsets = provenance?.toolsets
      if (!toolsets) {
        const state = this.sessionStates[sessionId]
        const agentTypeName = opts.agentType ?? state?.agentType ?? 'general'
        const resolved = this.deps.agentTypes.resolve(agentTypeName)
        if (resolved) {
          const personal = this.deps.conversationPolicies?.personal?.(sessionId)
          toolsets = summarizeActiveToolSets({
            projectId: this.deps.projectId,
            behavior: state?.config ?? {},
            channel,
            chatId,
            channelAddress: channelAddressFromSessionId(sessionId),
            sessionId,
            agent: resolved,
            mode: state?.mode ?? resolved.defaultMode,
            parentSessionId: delegationOwner(state),
            customToolSets: personal?.customToolSets,
            offeredTools: new Set(tools.map(t => t.name)),
          }, provenance?.sections)
        }
      }
      return { source: 'active-history', systemPrompt, promptIdentity: provenance?.promptIdentity,
        sections: provenance?.sections, ...(toolsets ? { toolsets } : {}), tools }
    }

    if (conversationPolicy) {
      const promptResult = this.deps.conversationPolicies!.prompt(conversationPolicy, sessionId, structuredClone(this.sessionStates[sessionId]))
      const tools = this.getToolDefinitions(sessionId)
      const toolsets = summarizeActiveToolSets({
        projectId: this.deps.projectId,
        behavior: this.sessionStates[sessionId]?.config ?? {},
        channel,
        chatId,
        channelAddress: channelAddressFromSessionId(sessionId),
        sessionId,
        agent: conversationPolicy.agent,
        mode: conversationPolicy.agent.defaultMode,
        customToolSets: conversationPolicy.toolSets,
        offeredTools: new Set(tools.map(t => t.name)),
      }, promptResult.sections)
      return {
        source: 'preview', ...promptResult,
        ...(toolsets.length ? { toolsets } : {}),
        tools,
      }
    }

    const state = opts.sessionId ? this.sessionStates[sessionId] : undefined
    const behavior = state?.config ?? {}
    const agentTypeName = opts.agentType ?? state?.agentType ?? 'general'
    const resolvedAgentType = this.deps.agentTypes.resolve(agentTypeName)
    if (!resolvedAgentType) {
      throw new TypeError(
        `[session-manager] getContext: unknown agent type "${agentTypeName}"`,
      )
    }

    const { agentType: roleAgentType, allowedTools, blockedTools } = this.resolveAgentTypeTools(agentTypeName)
    const personal = this.deps.conversationPolicies?.personal?.(sessionId)
    const agentType = roleAgentType

    const promptCtx: SessionPromptContext = {
      projectId: this.deps.projectId,
      behavior,
      channel,
      chatId,
      channelAddress: channelAddressFromSessionId(sessionId),
      sessionId,
      defaultExecShell: behavior.defaultShell ?? this.deps.defaultExecShell,
      execNodeOnly: this.deps.execNodeOnly,
      agent: agentType,
      promptVersion: resolvePrompt(agentType, { pinned: state?.promptVersion, fresh: !opts.sessionId, defaultVersion: this.deps.getBuiltinPromptVersion?.() }).version,
      subDraft: state?.subDraft,
      promptDraft: opts.previewDraft?.draft ?? state?.promptDraft,
      personalBotPrompt: personal?.prompt,
      customToolSets: personal?.customToolSets,
      mode: opts.previewDraft?.mode ?? state?.mode ?? agentType.defaultMode,
      taskReviewable: !!state?.task,
      ...(ownerWebPreview ? { admin: true, isGroup: false } : {}),
      workRequired: opts.sessionId ? this.alignment?.required(sessionId) ?? false : false,
      parentSessionId: delegationOwner(state),
      initiativeId: state?.initiativeId,
      contextResetAt: state?.contextResetAt,
      ...sessionPromptLocality(state),
    }

    const tools = this.getToolDefinitions(opts.sessionId, {
      allowedTools,
      blockedTools,
    }, channel, promptCtx.mode)
    promptCtx.offeredTools = new Set(tools.map(tool => tool.name))
    const { systemPrompt, sections } = await this.deps.context.buildSystemPromptDetails(promptCtx)

    const toolsets = summarizeActiveToolSets(promptCtx, sections)
    return { source: 'preview', promptIdentity: promptIdentity(promptCtx), ...(ownerWebPreview ? { rolePreview: 'owner-web' as const } : {}),
      systemPrompt,
      sections,
      toolsets, tools }
  }

  // ── Private helpers ────────────────────────────────────────────────

  private resolveAgentTypeTools(agentTypeName?: string): {
    agentType: AgentTypeDefinition
    allowedTools?: string[]
    blockedTools?: string[]
  } {
    const name = agentTypeName ?? 'general'
    const resolved = this.deps.agentTypes.resolve(name) ??
      this.deps.agentTypes.resolve('general')!

    if (name === 'work-observer') {
      throw new Error('Automatic work observation has been retired')
    }
    if (name === 'work-organizer') {
      const allowedTools = ['organization_read', 'organization_patch', 'organization_finish']
      return { agentType: { ...resolved, allowedTools, blockedTools: undefined, soul: false, skills: false }, allowedTools }
    }

    if (resolved.allowedTools !== undefined) {
      return { agentType: resolved, allowedTools: resolved.allowedTools }
    }

    let blockedTools: string[] | undefined
    if (resolved.blockedTools?.length) {
      blockedTools = [...resolved.blockedTools]
    }
    return {
      agentType: resolved,
      blockedTools: blockedTools?.length ? blockedTools : undefined,
    }
  }

  private async saveState(
    sessionId: string,
    state: SessionState,
  ): Promise<void> {
    sessionId = this.resolveSessionIdentity(sessionId)
    if (state.sessionId !== sessionId) state = { ...state, sessionId }
    if (this.deps.projectId) {
      if (state.projectId && state.projectId !== this.deps.projectId) throw new Error('Session project mismatch')
      state.projectId = this.deps.projectId
    }
    await this.store.saveState(sessionId, state)
    // A finalizer may have removed this live entry while a queued write settled.
    if (!state.statePersistence || this.sessionStates[sessionId]) this.sessionStates[sessionId] = state
    this.deps.bus.emit('session.changed', { sessionId })
  }

  private async getOrCreateState(
    sessionId: string,
  ): Promise<SessionState> {
    return this.withStateCreation(sessionId, () => this.createMissingState(sessionId))
  }

  /** Commands need durable identity and local session data, but no model loop. */
  async prepareCommandSession(sessionId: string, sender?: InboundMessage): Promise<void> {
    sessionId = this.resolveSessionIdentity(sessionId)
    this.assertHistoryWritable(sessionId)
    await this.withStateCreation(sessionId, async () => {
      const state = await this.createMissingState(sessionId)
      await this.ensureSessionDataDirectory(state)
      if (sender) await this.updateChannelConversationName(sessionId, sender)
    })
  }

  private async updateChannelConversationName(
    sessionId: string,
    sender: Pick<InboundMessage, 'channel' | 'chatId' | 'chatName' | 'senderName' | 'senderId' | 'isGroup'>,
  ): Promise<void> {
    const state = this.sessionStates[sessionId]
    if (!state || state.mode !== 'session' || !['qq', 'discord', 'feishu'].includes(sender.channel)) return
    const candidate = sender.chatName || (sender.isGroup === false && sender.senderName !== sender.senderId
      ? sender.senderName : undefined)
    if (typeof candidate !== 'string') return
    const chatName = candidate.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, SESSION_NAME_MAX_LENGTH)
    if (!chatName || chatName === sender.chatId || chatName === state.chatName
      || (sender.isGroup === false && chatName === sender.senderId)) return
    await this.store.saveState(sessionId, { ...state, chatName })
    state.chatName = chatName
    this.deps.bus.emit('session.changed', { sessionId })
  }

  async recordCommandResult(sessionId: string, receipt: CommandReceipt): Promise<void> {
    sessionId = this.resolveSessionIdentity(sessionId)
    if (!isCommandReceipt(receipt)) throw new TypeError('Invalid command receipt')
    await this.withStateCreation(sessionId, async () => {
      this.assertHistoryWritable(sessionId)
      const state = this.sessionStates[sessionId]
      if (!state) throw new Error('Command conversation no longer exists')
      await this.store.appendRawEvents(SessionManager.currentPhysicalId(state), [{
        event: 'command_result', receipt,
      }])
    })
  }

  /** Receipts belong to this segment, not inherited/forked model history. */
  async getCommandResults(sessionId: string, physicalId?: string, log?: ConversationLogRead): Promise<CommandReceipt[]> {
    sessionId = this.resolveSessionIdentity(sessionId)
    const state = await this.readSessionState(sessionId)
    const id = physicalId ?? (state ? SessionManager.currentPhysicalId(state) : undefined)
    if (!id) return []
    // Active chats use in-memory history, so they still need one durable scan.
    if (log?.physicalId !== id) log = new ConversationLogRead(id)
    if (!log.complete) {
      for await (const record of this.store.readSessionLog(id)) log.observe(record, MAX_HISTORY)
      log.complete = true
    }
    return log.results()
  }

  private async ensureSessionDataDirectory(state: SessionState): Promise<void> {
    const { sessionDataDir } = resolveSessionLocations(
      this.workspace, state, undefined, this.workdirLookup,
    )
    // Only Main-owned session data; never create a folder or remote display path.
    await mkdir(sessionDataDir, { recursive: true })
  }

  private async withStateCreation<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.stateCreations.get(sessionId) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(() => {
      if (this.deleting.has(sessionId)) throw new Error('Session is being deleted')
      return operation()
    })
    this.stateCreations.set(sessionId, pending)
    try { return await pending }
    finally { if (this.stateCreations.get(sessionId) === pending) this.stateCreations.delete(sessionId) }
  }

  private async createMissingState(sessionId: string): Promise<SessionState> {
    const address = channelAddressFromSessionId(sessionId)
    if (this.deps.projectId && address && address.projectId !== this.deps.projectId) throw new Error('Bot session project mismatch')
    const existing = this.sessionStates[sessionId]
    if (existing) return existing
    if (isWorkExecutorId(sessionId)) throw new Error('Only Work dispatch can create an automatic executor')
    if (await this.store.readArchivedState?.(sessionId)) throw new Error('Archived execution cannot be resumed')

    const ts = new Date().toISOString()
    const physicalSessionId = newPhysicalSessionId(sessionId, 0, 2)
    const startEvent: SessionStartEvent = {
      sessionId,
      physicalIdVersion: 2,
      previous_physical_id: null,
      timestamp: ts,
    }

    const agentType = this.isOrdinaryWebSession(sessionId) ? this.defaultBuiltinAgentType('general') : undefined
    const promptVersion = resolvePrompt(this.resolveAgentTypeTools(agentType).agentType, { fresh: true, defaultVersion: this.deps.getBuiltinPromptVersion?.() }).version
    await this.store.createSessionLog(physicalSessionId, [startEvent])
    const state: SessionState = {
      ownershipVersion: 2,
      physicalIdVersion: 2,
      ...(this.deps.projectId ? { projectId: this.deps.projectId } : {}),
      sessionId,
      segmentIndex: 0,
      mode: 'session',
      agentType,
      promptVersion,
      workPolicy: { mode: 'optional' },
      parentSessionId: null,
      executionStatus: 'pending',
      automationVersion: 1,
    }
    await this.ensureSessionDataDirectory(state)
    await this.store.saveState(sessionId, state)
    this.sessionStates[sessionId] = state
    this.deps.bus.emit('session.changed', { sessionId })

    return state
  }

  private async prepareSessionContext(input: SessionInput, sessionId: string) {
    this.assertHistoryWritable(sessionId)
    const state = this.sessionStates[sessionId] ??
      await this.getOrCreateState(sessionId)
    const msg = inputContext(sessionId, input, state)
    const behavior = state.config ?? {}

    const conversationPolicy = this.deps.conversationPolicies?.resolve(sessionId)
    const { agentType: roleAgentType, allowedTools, blockedTools } = conversationPolicy
      ? { agentType: conversationPolicy.agent, allowedTools: conversationPolicy.agent.allowedTools ?? [], blockedTools: undefined }
      : this.resolveAgentTypeTools(state.agentType)

    const personal = this.deps.conversationPolicies?.personal?.(sessionId)
    const resolvedAgentType = roleAgentType

    const promptCtx: SessionPromptContext = {
      projectId: this.deps.projectId,
      behavior,
      channel: msg.channel,
      chatId: msg.chatId,
      channelAddress: msg.channelAddress ?? channelAddressFromSessionId(sessionId),
      sessionId,
      chatName: msg.chatName,
      senderId: msg.senderId,
      senderName: msg.senderName ?? msg.senderId,
      inputSource: input.source.kind,
      recallInputSessionId: input.source.kind === 'session' ? input.source.sessionId : undefined,
      isGroup: msg.isGroup,
      admin: conversationPolicy ? false : msg.admin,
      defaultExecShell: behavior.defaultShell ?? this.deps.defaultExecShell,
      execNodeOnly: this.deps.execNodeOnly,
      agent: resolvedAgentType,
      promptVersion: resolvePrompt(resolvedAgentType, { pinned: state.promptVersion }).version,
      subDraft: state.subDraft,
      promptDraft: state.promptDraft,
      personalBotPrompt: personal?.prompt,
      customToolSets: personal?.customToolSets,
      mode: state.mode,
      taskReviewable: !!state.task,
      workRequired: this.alignment?.required(sessionId) ?? false,
      parentSessionId: delegationOwner(state),
      initiativeId: state.initiativeId,
      contextResetAt: state.contextResetAt,
      ...sessionPromptLocality(state),
    }
    // Execution must retain unfinished tool calls; display/fork sanitization
    // would discard the very batch that Continue needs to finish.
    const continuing = input.kind === 'control' && (input.command.type === 'resume' || input.command.type === 'retry')
    // Owner Web sessions have no fork. Preserve the physical offset when the
    // live model window drops older messages (including split tool pairs).
    const trackOffset = !continuing && this.deps.reflection && this.canReflect(state)
    const groupInbox = state.channelSource && state.channelSource.kind !== 'direct' ? new GroupInbox(MAX_HISTORY) : undefined
    if (groupInbox) await groupInbox.restorePrevious(this.store, state)
    const loaded = sessionId.startsWith(PASSIVE_CHANNEL_PREFIX)
      ? await this.parseSessionLog(SessionManager.currentPhysicalId(state), undefined, undefined, true, undefined, groupInbox)
      : continuing
      ? await this.parseSessionLog(
        SessionManager.currentPhysicalId(state),
        undefined,
        state.segmentIndex === 0 && state.parent?.physicalId && state.parent.index != null
          ? { parentPhysicalId: state.parent.physicalId, forkAt: state.parent.index }
          : undefined,
      )
      : (await this.getHistory(sessionId, trackOffset || state.channelBoundary || state.serviceGeneration ? { shallow: true } : undefined)).messages
    const history = trackOffset || groupInbox ? truncatePreservingToolPairs(loaded, MAX_HISTORY) : loaded

    const sessionTools = conversationPolicy
      ? this.calls.get(sessionId)?.tools ?? this.deps.conversationPolicies!.tools(conversationPolicy, sessionId, state)
      : this.calls.get(sessionId)?.tools ?? new SessionTools(
      this.deps.tools,
      this.deps.workspace,
      this.executionLimits.get(sessionId)?.allowedTools ? [...this.executionLimits.get(sessionId)!.allowedTools]
        : personal?.customTools?.length && allowedTools
          ? [...new Set([...allowedTools, ...personal.customTools.map(tool => tool.name)])]
          : allowedTools,
      blockedTools,
      resolvedAgentType.allowedModules,
    )
    if (personal?.customTools?.length && !conversationPolicy && !this.calls.has(sessionId)) {
      for (const tool of personal.customTools) {
        if (!sessionTools.has(tool.name)) sessionTools.register(tool)
      }
    }
    if (personal?.assertCurrent) {
      const check = personal.assertCurrent, snapshot = sessionTools.assertSnapshot, stamp = sessionTools.stampOutput
      check() // includes changes while prompt/history preparation awaited
      sessionTools.assertSnapshot = () => { check(); snapshot?.() }
      sessionTools.stampOutput = message => stampPersonalOutput(stamp?.(message) ?? message, check)
    }
    const automatic = state.automaticWork ? automaticWorkSessionSchema.parse(state.automaticWork) : undefined
    const limits = this.executionLimits.get(sessionId)
    if (limits) sessionTools.setTrustedLimits(limits)
    else if (automatic) sessionTools.setTrustedBudgets(automatic.limits)
    const budget = this.automationBudgets.get(sessionId)
    if (budget) sessionTools.tightenAutomationBudget(budget)
    if (!conversationPolicy && !this.calls.has(sessionId)) sessionTools.setExecutionScope(state.mode ?? 'session', this.getAllowedSubagentModes(sessionId))
    const executionPolicy = this.deps.tools.getExecutionPolicy()
    if (executionPolicy) sessionTools.setExecutionPolicy(executionPolicy)
    sessionTools.restrictChannelTools(msg.channel, sessionId)
    if (this.automationWorkReaders.has(sessionId) && msg.channel === 'cron' && !conversationPolicy && !this.calls.has(sessionId)) {
      sessionTools.enableAutomationWorkRead()
    }
    const reportable = state.teamParentSessionId || state.task?.workflow ||
      (state.mode === 'task' && msg.channel === 'cron' && state.automation?.config?.source === 'cron' && !limits)
    if (reportable && !conversationPolicy && !this.calls.has(sessionId)) {
      sessionTools.enableAutomationPublish(this.deps.createAutomationPublisher?.() ?? new AutomationPublishTool())
    }
    if (automatic) sessionTools.restrictAutomaticWorkTools()
    if (!conversationPolicy) promptCtx.offeredTools = new Set(sessionTools.getDefinitions().map(def => def.function.name))
    const basePrompt = this.runtimeSystemPrompt(sessionId, promptCtx, conversationPolicy, state)
    const systemPrompt = state.channelBoundary && conversationPolicy
      ? await basePrompt : await basePrompt
    const messages: ChatMessage[] = [{ role: 'system', content: systemPrompt }, ...history]

    // Import tools specified by parent (e.g., subagent preload_tools param)
    if (state.preloadTools && Object.keys(state.preloadTools).length > 0) {
      for (const [toolName, toolArgs] of Object.entries(state.preloadTools)) {
        try {
          const importTool = sessionTools.has('invoke_tool')
            ? this.deps.toolLoader ?? sessionTools.get('import_tool') as ImportTool | undefined
            : undefined
          if (importTool) {
            const { workdir } = resolveSessionLocations(this.workspace, state, undefined, this.workdirLookup)
            if (toolName === 'chrome-devtools' && (!workdir.available || workdir.locality !== 'local')) {
              throw new Error('Browser preload requires an available local session workdir')
            }
            const imported = await importTool.importSource({
              source: `v:tools/${toolName}`,
              args: toolArgs,
            }, sessionTools, { cwd: workdir.available && workdir.locality === 'local' ? workdir.path : undefined })
            if (imported.startsWith('Error') || imported.startsWith('Unknown tool')) {
              console.warn(`[session-manager] Could not preload tool "${toolName}": ${imported}`)
              continue
            }
            console.info(
              `[session-manager] Preloaded tool "${toolName}" for session ${sessionId}`,
            )
          }
        } catch (err) {
          console.warn(
            `[session-manager] Failed to preload tool "${toolName}" for session ${sessionId}:`,
            errMsg(err),
          )
        }
      }
    }

    personal?.assertCurrent?.() // Tool preload may have awaited a publication change.
    return {
      behavior,
      state,
      messages,
      sessionTools,
      resolvedAgentType,
      allowedTools,
      blockedTools,
      promptCtx,
      conversationPolicy,
      omitted: loaded.length - history.length,
      // Include any import envelope omitted by the activation window.
      imported: !!this.deps.reflection && loaded.some(isImportedContext),
      personalGuard: personal?.assertCurrent,
      groupInbox,
    }
  }

  /**
   * Parse raw session log records into ChatMessages.
   *
   * When `forkInfo` is provided (from SessionState.parent), the method
   * recursively reads the parent session log up to the fork index and
   * prepends those messages — giving the forked session full inherited
   * context without duplicating it in storage.
   *
   * @param maxRecords  Optional upper-bound on raw records to read from this
   *                    session log (used internally during recursive parent reads).
   * @param forkInfo    Fork metadata from SessionState.parent. When provided,
   *                    parent context is prepended to this session's messages.
   */
  private async parseSessionLog(
    physicalSessionId: string,
    maxRecords?: number,
    forkInfo?: { parentPhysicalId: string; forkAt: number },
    executionOnly = false,
    log?: ConversationLogRead,
    groupInbox?: GroupInbox,
    visibleIds?: Set<string>,
  ): Promise<ChatMessage[]> {
    physicalSessionId = this.resolveSessionIdentity(physicalSessionId)
    const messages: ChatMessage[] = []
    let recordIndex = 0
    if (maxRecords !== undefined || log?.physicalId !== physicalSessionId) log = undefined

    for await (const parsed of this.store.readSessionLog(physicalSessionId)) {
      log?.observe(parsed, MAX_HISTORY)
      // Display-only receipts must not shift existing model-history fork offsets.
      if (parsed.event === 'command_result' || Object.hasOwn(parsed, 'input_request') || Object.hasOwn(parsed, 'yield_decision') || Object.hasOwn(parsed, 'yield_review')
        || Object.hasOwn(parsed, 'yield_invalidation') || Object.hasOwn(parsed, 'decision_input')) continue
      if (maxRecords != null && recordIndex >= maxRecords) break
      recordIndex++

      try {
        if (!executionOnly && isDisplayDuplicate(parsed)) continue
        const receiptId = parsed.channel_input_id
        if (visibleIds && typeof receiptId === 'string') {
          // Old silent archives could duplicate an earlier segment's receipt.
          if (visibleIds.has(receiptId)) continue
          visibleIds.add(receiptId)
        }
        if (groupInbox && (typeof receiptId === 'string' || parsed.channel_input_admitted)) {
          messages.push(...groupInbox.replay(parsed, false, messages))
          continue
        }
        if (executionOnly && (parsed.channel_receipt === true || typeof receiptId === 'string')) continue
        if (executionOnly && parsed.channel_input_admitted && typeof parsed.channel_input_admitted === 'object') {
          const admitted = parsed.channel_input_admitted as { message?: ChatMessage }
          if (admitted.message?.role === 'user') messages.push(admitted.message)
          continue
        }
        const isMessage = typeof parsed.role === 'string'
        // Detect init context: summary_context on a start event (compacted session)
        const isSessionInit = typeof parsed.summary_context === 'string' &&
          typeof parsed.next_session_id !== 'string'

        if (isSessionInit) {
          messages.push({
            role: 'user',
            content: String(parsed.summary_context ?? ''),
            name: '__compaction_summary__',
          })
          continue
        }

        if (isMessage) {
          const event = parsed as unknown as ChatMessage
          const msg: ChatMessage = {
            role: event.role,
            content: event.content,
            reasoning_content: event.reasoning_content,
            reasoning_text: event.reasoning_text,
            provider_state: event.role === 'assistant'
              ? event.provider_state
              : undefined,
            ...(event.role === 'assistant' && event.name === 'native-video' && event.video_round ? { video_round: event.video_round } : {}),
            ...((event.role === 'user' || event.role === 'tool' && event.name === 'read') && Array.isArray(event.video_sources)
              ? { video_sources: event.video_sources } : {}),
            responseContext: event.role === 'assistant' ? parseResponseContext(parsed.responseContext) : undefined,
            tool_calls: event.tool_calls as ChatMessage['tool_calls'],
            tool_call_id: event.tool_call_id,
            name: event.name,
          }
          if (event.role === 'assistant' && (parsed as any).usage) {
            msg.usage = (parsed as any).usage
          }
          if ((parsed as any).timestamp) {
            msg.timestamp = (parsed as any).timestamp
          }
          messages.push(msg)
          continue
        }
      } catch { /* skip malformed */ }
    }

    if (log) log.complete = true

    // Fork: recursively load ancestor context up to the fork point
    if (forkInfo) {
      try {
        const parentLimit = forkInfo.forkAt != null
          ? forkInfo.forkAt + 1
          : undefined
        const parentMessages = await this.parseSessionLog(
          forkInfo.parentPhysicalId,
          parentLimit,
        )
        // Apply the fork offset to raw history first; never rewrite the parent.
        return [...parentMessages.filter(message => !isSessionLocalSnapshot(message)), ...messages]
      } catch {
        // Parent session may have been deleted — continue with local messages only
      }
    }

    return messages
  }
}
