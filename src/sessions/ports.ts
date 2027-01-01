import type { AutomationBudget, TrustedExecutionLimits } from '../agent/context/execution-budget.ts'
import type { AutomationSessionRef } from '../cron/contracts.ts'
import type { ExecutionMode } from './execution-mode.ts'
import type { LlmRuntimeConfig } from '../agent/llm-config.ts'
import type { ChatMessage } from '../providers/provider.ts'
import type { RateLimitWait } from '../providers/retry.ts'
import type { ConversationLogRead } from './conversation-log.ts'
import type { FileChangesPage } from './file-change-contract.ts'
import type { DeliveryReceipt, SessionInput, SessionTurnFact } from './input.ts'
import type { InputRequest } from './input-request.ts'
import type { SessionConfig, SessionRecovery, SessionState } from './session-store.ts'

/** In-process contracts. Consumers select only their operations; no live session
 * instance, persistence handle or concrete manager is required by these types. */
export interface SessionDelivery {
  /** Acceptance is mailbox admission, not turn completion. */
  deliver(sessionId: string, input: SessionInput, llm?: LlmRuntimeConfig): Promise<DeliveryReceipt>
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
  automationBudget?: AutomationBudget
  /** Host-only admission grant; never persisted or inherited by children. */
  automationWorkRead?: boolean
  /** Additional context appended to the task. */
  context?: string
}

/** Host-only dispatch. Existing-session admission and fresh-run archival remain separate operations. */
export interface ScheduledSessions extends Pick<SessionReader, 'getSessionState'> {
  readonly projectId?: string
  assertCanScheduleSession(sourceId: string, targetId: string): void
  startSession(options: StartSessionOptions): Promise<string | null>
  finalizeAutomation(sessionId: string, failure?: 'timeout'): Promise<boolean>
}

export interface SessionResults {
  getExecutionResult(sessionId: string): Promise<SessionTurnFact | undefined>
}

export interface HistoryQuery {
  /** Logical model context; physical learning ranges remain admission-only. */
  executionOnly?: boolean
  /** A physical segment bypasses the logical chain. */
  physicalId?: string
  offset?: number
  pageSize?: number
  /** Defaults to 2000. */
  maxMessages?: number
  /** Current segment only, without the parent/fork chain. */
  shallow?: boolean
}

export interface HistoryResult {
  messages: ChatMessage[]
  /** Count before pagination. */
  total: number
}

export interface SessionReader {
  /** Live lookup; never promotes a cold archive into the runtime. */
  getSessionState(sessionId: string): SessionState | null
  assertFolderAccess(sessionId: string): void
  getDelegationOwner(sessionId: string): string | undefined
  isManagedConversation(sessionId: string): boolean
  /** Historical access does not grant execution or live cancellation. */
  readSessionState(sessionId: string): Promise<SessionState | null>
  assertHistoricalFolderAccess(sessionId: string): Promise<void>
  getHistory(sessionId: string, query?: HistoryQuery, log?: ConversationLogRead): Promise<HistoryResult>
  historyLogStamp(sessionId: string, segment: number): Promise<string | undefined>
  getFileChanges(sessionId: string, offset: number, limit: number, signal: AbortSignal, toolCallId?: string): Promise<FileChangesPage | null>
}

/** Activity observers can inspect a pending question, not answer or cancel it. */
export interface SessionActivity {
  getActiveSession(sessionId: string): {
    readonly phase: 'idle' | 'llm' | 'tool'
    readonly rateLimitWait?: RateLimitWait
    readonly activeRequestId?: string
  } | undefined
  readonly inputs: { get(sessionId: string): InputRequest | null }
  isWaitingForCall(sessionId: string): boolean
  getSessionRecovery(sessionId: string): SessionRecovery | undefined
}

/** Publication can stop a service immediately, but must wait for an idle personal inbox. */
export interface ConversationContextControl {
  fenceConversationContexts(matches: (sessionId: string) => boolean): void
  retireIdleConversationContexts(matches: (sessionId: string) => boolean): Promise<void>
}

export class ConversationContextsBusyError extends Error {}
