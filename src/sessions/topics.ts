import { CHAT_TOKEN_PATTERN } from '../shared/chat-id.ts'
import { newChatSessionId } from './new-chat.ts'
import { inferenceReceipt } from './inference-receipt.ts'
import { sessionTopic, parseSessionFocus } from './session-metadata.ts'
import { pickFolder, type FolderPickerOptions } from '../folders/picker-service.ts'
import { isLightweightTopic } from './lightweight-topic.ts'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { SessionManager } from './session-manager.ts'
import type { SessionState } from './session-store.ts'
import { localFolderWorkdirRef } from './locality.ts'
import { absoluteDirectoryPath, type FolderRegistry } from '../folders/registry.ts'
import type { InputSource } from './input.ts'
import { parseSessionName } from './session-name.ts'
import { parseWorkRoot } from './initiative-metadata.ts'
import { workBindingSchema } from './work-policy.ts'
import { selectFolder } from '../folders/identifier.ts'
import { REASONING_EFFORTS, type InferenceSettings } from '../agent/llm-config.ts'

const briefFields = {
  topic: z.string().transform(parseSessionName),
  focus: z.string().transform(parseSessionFocus).optional(),
}
const createRequest = z.object({
  ...briefFields,
  requestId: z.union([z.string().uuid(), z.string().regex(CHAT_TOKEN_PATTERN)]).transform(value => value.toLowerCase()).optional(),
  folderId: z.string().trim().min(1).max(512).optional(),
  agentType: z.string().trim().min(1).max(100).default('general'),
  model: z.string().trim().min(1).max(512).optional(),
  effort: z.enum(REASONING_EFFORTS).optional(),
  workRoot: z.string().trim().min(1).max(600).optional(),
  initialMessage: z.string().trim().min(1).max(32_000).optional(),
  work: workBindingSchema.optional(),
}).strict().transform(({ workRoot, ...request }) => {
  const initiativeId = parseWorkRoot(workRoot)
  return { ...request, ...(initiativeId === undefined ? {} : { initiativeId }) }
})
const discoveryRequest = z.object({
  query: z.string().trim().max(500).default(''),
  limit: z.number().int().min(1).max(20).default(5),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
}).strict()
const updateRequest = z.object({ sessionId: z.string().min(1).max(512), ...briefFields }).strict()

export class TopicError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409 = 400) {
    super(message)
    this.name = 'TopicError'
  }
}

export interface TopicSummary {
  sessionId: string
  conversationUrl: string
  chatId?: string
  topic: string
  focus?: string
  folderId?: string
  workRoot?: string
  createdBySessionId?: string
  teamParentSessionId?: string
  status: string
  completed: boolean
  lastActivityAt?: string
  metadataSource: 'explicit' | 'summary' | 'first_message' | 'identifier'
}

export interface TopicServiceOptions {
  projectId: string
  picker?: FolderPickerOptions
  registerRemote?: FolderRegistry['registerRemote']
  sessions: Pick<SessionManager, 'getSessionState' | 'buildSession' | 'assertFolderAccess' |
    'assertInitiativeAccess' | 'updateConversationMetadata' | 'deliver' | 'alignment' | 'validateExecutionInference'> &
    Partial<Pick<SessionManager, 'getSessionInferenceDefaults'>>
  listStates: () => Promise<SessionState[]>
  firstMessage?: (sessionId: string) => Promise<string | null>
  folders: Pick<FolderRegistry, 'register' | 'requireAvailable' | 'acquireAccess' | 'list'> & Partial<Pick<FolderRegistry, 'requireSelectionAvailable'>>
  defaultWebAgentType?: () => string
  resolveAgent: (name: string) => ({ defaultMode: string } & InferenceSettings) | undefined
  changed: (sessionId?: string) => void
}

function topicSummary(projectId: string, state: SessionState, firstMessage?: string | null): TopicSummary {
  return {
    sessionId: state.sessionId,
    conversationUrl: `/projects/${encodeURIComponent(projectId)}/chat/${encodeURIComponent(state.sessionId)}`,
    ...(state.sessionId.startsWith('web:') ? { chatId: state.sessionId.slice(4) } : {}),
    topic: sessionTopic(state) || firstMessage?.split('\n')[0]?.slice(0, 160) || state.sessionId,
    ...(state.focus ? { focus: state.focus } : {}),
    folderId: state.folderId,
    workRoot: state.initiativeId,
    createdBySessionId: state.createdBySessionId,
    teamParentSessionId: state.teamParentSessionId,
    completed: state.completed ?? false,
    status: state.completed ? 'completed' : state.recovery ? 'needs_attention' : state.executionStatus ?? 'idle',
    lastActivityAt: state.lastActivityAt,
    metadataSource: state.name || state.topic ? 'explicit' : state.generatedTitle ? 'summary' : firstMessage ? 'first_message' : 'identifier',
  }
}

export class TopicService {
  private requests = new Map<string, Promise<TopicSummary & {
    initialMessageStatus: 'not_requested' | 'accepted' | 'not_replayed'
  }>>()

  constructor(private readonly options: TopicServiceOptions) {}

  assertActor(projectId: string | undefined, sessionId: string, mutation = false): SessionState {
    if (projectId !== this.options.projectId) throw new TopicError('Session access requires the owning Project.', 403)
    const state = this.options.sessions.getSessionState(sessionId)
    if (!state) throw new TopicError('The acting session does not belong to this Project.', 403)
    this.options.sessions.assertFolderAccess(sessionId)
    if (mutation && state.mode && state.mode !== 'session') {
      throw new TopicError('Temporary tasks/calls cannot create or manage durable sessions or register folders.', 403)
    }
    return state
  }

  async search(request: unknown = {}) {
    const { query, limit, offset } = discoveryRequest.parse(request)
    const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean)
    const entries = (await this.summaries())
      .filter(topic => {
        const text = [topic.sessionId, topic.topic, topic.focus,
          topic.folderId, topic.workRoot].join('\n').toLocaleLowerCase()
        return terms.every(term => text.includes(term))
      })
    const sessions = entries.slice(offset, offset + limit)
    const hasMore = offset + sessions.length < entries.length
    return { sessions, totalMatches: entries.length, hasMore, nextOffset: hasMore ? offset + sessions.length : null }
  }

  async summaries(): Promise<TopicSummary[]> {
    const states = (await this.options.listStates())
      .filter(isLightweightTopic)
    const summaries: TopicSummary[] = []
    for (const state of states) {
      const firstMessage = !sessionTopic(state) ? await this.options.firstMessage?.(state.sessionId) : undefined
      summaries.push(topicSummary(this.options.projectId, state, firstMessage))
    }
    return summaries
      .sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? '') || a.sessionId.localeCompare(b.sessionId))
  }

  async create(request: unknown, createdBySessionId?: string, signal?: AbortSignal, setupInstructions?: string) {
    const parsed = createRequest.parse(request)
    if (createdBySessionId) this.assertActor(this.options.projectId, createdBySessionId, true)
    const useDefault = !createdBySessionId && !Object.hasOwn(request as object, 'agentType')
    const explicitAgent = useDefault ? undefined : this.options.resolveAgent(parsed.agentType)
    if (!useDefault && !explicitAgent) throw new TopicError(`Unknown agent type "${parsed.agentType}".`)
    const sessionId = parsed.requestId ? `web:chat-${parsed.requestId}`
      : newChatSessionId(id => this.requests.has(id) || this.options.sessions.getSessionState(id))
    const requestId = sessionId.slice('web:chat-'.length)
    const topicRequestHash = createHash('sha256').update(JSON.stringify({ ...parsed, requestId, createdBySessionId, setupInstructions })).digest('hex')
    const inFlight = this.requests.get(sessionId)
    if (inFlight) {
      await inFlight
      return this.existing(sessionId, topicRequestHash, parsed.initialMessage !== undefined)
    }
    const promise = (async () => {
      signal?.throwIfAborted()
      const release = this.options.folders.acquireAccess()
      try {
        if (this.options.sessions.getSessionState(sessionId)) {
          return this.existing(sessionId, topicRequestHash, parsed.initialMessage !== undefined)
        }
        const agentType = useDefault
          ? this.options.defaultWebAgentType?.() ?? parsed.agentType : parsed.agentType
        const agent = explicitAgent ?? this.options.resolveAgent(agentType)
        if (!agent) throw new TopicError(`Unknown agent type "${agentType}".`)
        const inference: InferenceSettings = {
          ...(parsed.model === undefined ? {} : { model: parsed.model }),
          ...(parsed.effort === undefined ? {} : { reasoningEffort: parsed.effort }),
        }
        if (parsed.model !== undefined || parsed.effort !== undefined) {
          await this.options.sessions.validateExecutionInference({
            ...(agent.model ? { model: agent.model } : {}),
            ...(agent.reasoningEffort ? { reasoningEffort: agent.reasoningEffort } : {}),
            ...inference,
          })
          signal?.throwIfAborted()
        }
        if (parsed.initiativeId) this.options.sessions.assertInitiativeAccess(parsed.initiativeId)
        // Hash the submitted selector, not its current resolution. Check persisted retries
        // first so a rename, collision or reassignment cannot redirect an existing request.
        let folderId: string | undefined
        if (parsed.folderId) {
          try { folderId = selectFolder(this.options.folders.list(), parsed.folderId).id }
          catch (error) { throw new TopicError(error instanceof Error ? error.message : String(error)) }
        }
        const folder = folderId ? await (this.options.folders.requireSelectionAvailable?.(folderId, signal) ?? this.options.folders.requireAvailable(folderId, signal)) : undefined
        signal?.throwIfAborted()
        const alignment = this.options.sessions.alignment
        if (parsed.work && (!createdBySessionId || !alignment)) throw new TopicError('Managed creation requires a Project session controller and Work service.')
        const workPolicy = createdBySessionId && alignment
          ? alignment.prepareDelegation(createdBySessionId, parsed.work, 'session') : { mode: 'optional' as const }
        const { topic, focus } = parsed
        await this.options.sessions.buildSession(sessionId, undefined, {
          topic,
          topicRequestHash, createdBySessionId, mode: 'session', parentSessionId: null,
          agentType, initiativeId: parsed.initiativeId,
          folderId: folder?.id,
          workdir: folder ? folder.kind === 'remote' || folder.kind === 'layerfs' ? folder.workdir : localFolderWorkdirRef(folder.id) : undefined,
          focus, setupInstructions,
          ...(Object.keys(inference).length ? { config: inference } : {}),
          workPolicy,
        })
        if (parsed.work) await alignment!.bindDelegation(sessionId, createdBySessionId!, parsed.work, signal)
        this.options.changed(sessionId)
        if (parsed.initialMessage) {
          const inputId = randomUUID()
          const source: InputSource = createdBySessionId
            ? { kind: 'session', sessionId: createdBySessionId }
            : { kind: 'user', sender: { channel: 'web', chatId: sessionId.slice(4), senderId: 'web-user', messageId: inputId } }
          try {
            signal?.throwIfAborted()
            const input = {
              id: inputId, kind: 'message' as const, timestamp: new Date().toISOString(), source,
              policy: 'queue' as const, content: parsed.initialMessage,
            }
            if (parsed.work) {
              const assignmentRevision = alignment!.get(parsed.work.key).assignmentRevision
              await alignment!.deliverAssignment(createdBySessionId!, sessionId, { key: parsed.work.key, assignmentRevision }, input, (target, message) => this.options.sessions.deliver(target, message))
            } else await this.options.sessions.deliver(sessionId, input)
          } catch (error) {
            throw new TopicError(`Session ${sessionId} was created, but its initial message was not confirmed accepted: ${error instanceof Error ? error.message : String(error)}. Inspect the session before sending it again.`, 409)
          }
        }
        return this.creationReceipt(this.requireState(sessionId), parsed.initialMessage ? 'accepted' : 'not_requested')
      } finally { release() }
    })()
    this.requests.set(sessionId, promise)
    try { return await promise }
    finally { this.requests.delete(sessionId) }
  }

  async update(request: unknown, actorSessionId?: string) {
    const { sessionId, ...topic } = updateRequest.parse(request)
    const state = this.options.sessions.getSessionState(sessionId)
    if (!state) throw new TopicError('Session not found in this Project.', 404)
    if (actorSessionId) {
      this.assertActor(this.options.projectId, actorSessionId, true)
      if (actorSessionId !== sessionId) {
        throw new TopicError('Only this session can change its metadata.', 403)
      }
    }
    if (state.automation || (state.mode ?? 'session') !== 'session') {
      throw new TopicError('Only ordinary durable session metadata can be updated.')
    }
    await this.options.sessions.updateConversationMetadata(sessionId, topic)
    this.options.changed(sessionId)
    return topicSummary(this.options.projectId, this.requireState(sessionId))
  }

  async registerFolder(path: unknown, signal?: AbortSignal, description?: string, nodeId?: unknown) {
    const folder = nodeId === undefined
      ? await this.options.folders.register(absoluteDirectoryPath(path), signal, description)
      : (await pickFolder({ picker: this.options.picker, registry: { register: this.options.folders.register.bind(this.options.folders), registerRemote: (ref, signal) => {
        if (!this.options.registerRemote) throw new TopicError('Remote folder registration is unavailable.', 409)
        return this.options.registerRemote(ref, signal)
      } } }, 'select', { nodeId, path }, signal ?? new AbortController().signal, description)).folder
    this.options.changed()
    return { folder }
  }

  private requireState(sessionId: string) {
    const state = this.options.sessions.getSessionState(sessionId)
    if (!state) throw new TopicError('Session no longer exists.', 404)
    return state
  }

  private creationReceipt(state: SessionState, initialMessageStatus: 'accepted' | 'not_requested' | 'not_replayed') {
    return {
      ...topicSummary(this.options.projectId, state),
      ...inferenceReceipt(this.options.sessions, state),
      initialMessageStatus,
    }
  }

  private existing(sessionId: string, hash: string, hasInitialMessage: boolean) {
    const state = this.options.sessions.getSessionState(sessionId)
    if (!state || state.topicRequestHash !== hash) throw new TopicError('requestId is already used by another session creation request.', 409)
    this.options.sessions.assertFolderAccess(sessionId)
    return this.creationReceipt(state, hasInitialMessage ? 'not_replayed' : 'not_requested')
  }
}
