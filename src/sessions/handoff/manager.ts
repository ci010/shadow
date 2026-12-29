import type {
  ChatMessage,
  LLMProvider,
  LLMResponseUsage,
} from '../../providers/provider.ts'
import { videoHistoryText } from '../video-history-text.ts'
import { contentText, isContextSizeError } from '../../providers/provider.ts'
import { isRuntimeContextEvent } from '../runtime-context-event.ts'
import { workspacePath } from '../../utils/paths.ts'
import { dirname } from 'node:path'
import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { ReadTool } from '../../tools/read.ts'
import { SessionMemoryParser } from '../session-memory.ts'
import { Bus } from '../../bus/bus.ts'
import { SessionTools, Tools } from '../../tools/registry.ts'
import { HandoffSession } from './session.ts'
import { type HandoffCapture, HandoffSummaryTool } from './tools.ts'
import type { ExecutionContext } from '../../tools/context.ts'
import type { SessionStore } from '../session-store.ts'
import { getProjectScope, type ProjectScope } from '../../projects/scope.ts'
import type { RuntimeBoundary } from '../runtime-boundary.ts'
import type { SessionState } from '../session-store.ts'
import { MemoryStore } from '../../agent/memory.ts'
const handoffPromptTemplate = readFileSync(new URL('./HANDOFF.md', import.meta.url), 'utf8')

const MAX_HANDOFF_SUMMARY_LENGTH = 10_000
const HANDOFF_LLM_MAX_MESSAGES = 80
const HANDOFF_LOOP_MAX_TOKENS = 4000

export interface HandoffContext {
  summary: string
  currentObjective: string
  recentTranscript: string[]
}

interface HandoffOptions {
  sourceSessionKey: string
  sourceSessionId: string
  sourceMessageCount: number
  targetSessionId: string
  ts: string
  context: HandoffContext
  touchedFiles?: string[]
}

export interface CompactResult {
  targetSessionId: string
  timestamp: string
  context: HandoffContext
  prompt: string
}

export interface HandoffConfig {
  /**
   * Whether to automatically trigger handoff when token usage ratio exceeds threshold. Default true.
   */
  autoHandoff?: boolean
  /** Whether to try in-context synthesis before the legacy summarizer. */
  compactV2?: boolean | (() => boolean)
  /**
   * Ratio of prompt tokens to max tokens that triggers auto handoff when exceeded. Value between 0.5 and 0.95, default 0.75.
   */
  handoffMinThreshold?: number
  handoffMaxThreshold?: number
  /**
   * Optional model override for handoff context synthesis. Falls back to agent's default model if not set.
   */
  model?: string
}

export class HandoffManager {
  private stopped = false
  private running = new Map<Promise<CompactResult>, AbortController>()
  handoffMinThreshold: number
  handoffMaxThreshold: number
  autoHandoff: boolean

  constructor(
    private provider: LLMProvider,
    private contextWindow: number,
    private readonly config: HandoffConfig,
    private workspace: string,
    private store: SessionStore,
    private scope: ProjectScope | undefined = getProjectScope(),
  ) {
    this.autoHandoff = config.autoHandoff ?? true
    this.handoffMinThreshold = config.handoffMinThreshold ?? 0.75
    this.handoffMaxThreshold = config.handoffMaxThreshold ?? 0.95
  }

  get compactV2(): boolean {
    const value = this.config.compactV2
    return typeof value === 'function' ? value() : value ?? true
  }

  /** Read-only view of the budget and thresholds actually used by auto handoff. */
  getContextPolicy(contextWindow = this.contextWindow) {
    return { enabled: this.autoHandoff, low: this.handoffMinThreshold, high: this.handoffMaxThreshold, windowTokens: contextWindow }
  }

  async create(
    sessionId: string,
    sourceSessionId: string,
    targetSessionId: string,
    messages: ChatMessage[],
    model: string,
    boundary?: RuntimeBoundary,
    sourceState?: SessionState,
    contextWindow = this.contextWindow,
    externalSignal?: AbortSignal,
  ): Promise<CompactResult> {
    if (this.stopped) throw new Error('HandoffManager is stopped')
    const controller = new AbortController()
    const signals = [controller.signal, ...(boundary ? [boundary.signal] : []), ...(externalSignal ? [externalSignal] : [])]
    const signal = signals.length > 1 ? AbortSignal.any(signals) : controller.signal
    signal.throwIfAborted()
    const create = () => this.createWithinScope(sessionId, sourceSessionId, targetSessionId, messages, model, signal, boundary, sourceState, contextWindow)
    const pending = this.scope ? this.scope.run(create) : create()
    this.running.set(pending, controller)
    try {
      return await pending
    } finally {
      this.running.delete(pending)
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const controller of this.running.values()) controller.abort(new Error('Handoff runtime stopped'))
    await Promise.allSettled(this.running.keys())
  }

  private async createWithinScope(
    sessionId: string,
    sourceSessionId: string,
    targetSessionId: string,
    messages: ChatMessage[],
    model: string,
    signal: AbortSignal,
    boundary?: RuntimeBoundary,
    sourceState?: SessionState,
    contextWindow = this.contextWindow,
  ): Promise<CompactResult> {
    // Run the combined handoff+reflect loop
    const context = await this.runHandoffLoop(
      sessionId,
      messages,
      model,
      signal,
      boundary,
      sourceState,
      sourceSessionId,
      contextWindow,
    )

    const touchedFiles = await this.readTouchedFiles(sessionId, !!boundary, sourceState?.contextResetAt)
    return this.buildResult(sessionId, sourceSessionId, targetSessionId, messages.length, context, !!boundary, touchedFiles)
  }

  /** Persist an in-context receipt through the legacy continuation format. */
  async createFromContext(
    sessionId: string,
    sourceSessionId: string,
    targetSessionId: string,
    sourceMessageCount: number,
    context: HandoffContext,
    signal: AbortSignal,
    boundary?: RuntimeBoundary,
    sourceState?: SessionState,
  ): Promise<CompactResult> {
    signal.throwIfAborted()
    boundary?.assertCurrent()
    await this.rememberSummary(sessionId, context, boundary)
    const touchedFiles = await this.readTouchedFiles(sessionId, !!boundary, sourceState?.contextResetAt)
    return this.buildResult(sessionId, sourceSessionId, targetSessionId, sourceMessageCount, context, !!boundary, touchedFiles)
  }

  private async readTouchedFiles(sessionId: string, scoped: boolean, since?: string): Promise<string[]> {
    if (scoped) return []
    const workingSet = await new MemoryStore(this.workspace).readWorkingSet(sessionId, 50, since)
    if (!workingSet) return []
    return workingSet.split('\n').filter(line => line.startsWith('- '))
  }

  private buildResult(
    sessionId: string, sourceSessionId: string, targetSessionId: string, sourceMessageCount: number,
    context: HandoffContext, scoped: boolean, touchedFiles: string[] = [],
  ): CompactResult {
    const snapshot: HandoffOptions = {
      sourceSessionKey: sessionId,
      sourceSessionId,
      sourceMessageCount,
      targetSessionId,
      ts: new Date().toISOString(),
      context,
      touchedFiles,
    }

    const summary = this.buildHandoffSummary(snapshot, scoped)

    return {
      targetSessionId,
      context,
      prompt: summary,
      timestamp: snapshot.ts,
    }
  }

  shouldHandoff(
    usage: LLMResponseUsage | undefined,
    inLoop: boolean,
    extraToken = 0,
    contextWindow = this.contextWindow,
  ): boolean {
    if (!this.autoHandoff) {
      console.debug('Auto handoff disabled by config')
      return false
    }
    if (!usage?.promptTokens) {
      console.debug('Auto handoff check: prompt token count unavailable')
      return false
    }
    if (contextWindow <= 0) {
      console.debug('Auto handoff check: invalid contextWindow')
      return false
    }
    return ((usage.promptTokens + extraToken) / contextWindow) >=
      (inLoop ? this.handoffMaxThreshold : this.handoffMinThreshold)
  }

  // ── Combined handoff + reflect loop ────────────────────────────────

  private async runHandoffLoop(
    sessionId: string,
    messages: ChatMessage[],
    model: string,
    signal: AbortSignal,
    boundary?: RuntimeBoundary,
    sourceState?: SessionState,
    sourcePhysicalId?: string,
    contextWindow = this.contextWindow,
  ): Promise<HandoffContext> {
    const fallback = this.synthesizeContext(messages)
    const transcript = this.buildTranscript(messages)
    if (!transcript) return fallback

    const workspace = this.workspace

    // Handoff no longer curates the full session-memory state — Modified Files,
    // events, keywords and conventions are maintained live elsewhere (see
    // MEM.md). It only produces the continuation Summary.
    const capture: HandoffCapture = {
      context: null,
      memoryState: SessionMemoryParser.parse(''),
      memoryUpdated: false,
    }

    // Build tools registry with handoff-specific tools only
    const tools = new Tools(workspace)
    tools.register(new HandoffSummaryTool(capture, fallback))
    if (!boundary) tools.register(new ReadTool(workspace))
    const sessionTools = new SessionTools(tools, workspace)
    if (boundary) sessionTools.boundary = { ...boundary, stamp: message => message, close: () => {}, finish: () => {} }

    // Build initial messages
    const userContent = this.buildHandoffUserContent(transcript)
    const loopMessages: ChatMessage[] = [
      { role: 'system', content: handoffPromptTemplate },
      { role: 'user', content: userContent },
    ]

    const physicalId = sessionId + '-handoff'
    const executionContext: ExecutionContext = {
      memoryAccess: boundary?.memoryAccess,
      ...(this.scope ? { projectId: this.scope.projectId } : {}),
      channel: 'handoff',
      senderId: 'handoff',
      chatId: sessionId,
      messageId: crypto.randomUUID(),
      sessionId: sessionId,
      physicalSessionId: physicalId,
      admin: !boundary,
      tools: sessionTools,
      signal,
    }

    console.info(
      `[handoff] Starting combined handoff loop for session: ${sessionId}`,
    )

    const internalState: SessionState = boundary && sourceState?.channelBoundary ? {
      sessionId: `virtual:channel-handoff-${crypto.randomUUID()}`, physicalIdVersion: 2, segmentIndex: 0,
      projectId: sourceState.projectId, mode: 'call', parentSessionId: sessionId,
      channelBoundary: { ...structuredClone(sourceState.channelBoundary), ownerSessionId: sessionId, startSegment: 0 },
    } : { sessionId, segmentIndex: 0, ...(this.scope ? { projectId: this.scope.projectId } : {}) }
    const session = new HandoffSession(
      workspace,
      internalState.sessionId,
      internalState,
      loopMessages,
      this.provider,
      sessionTools,
      new Bus(),
      this.store,
    )
    if (sourcePhysicalId) session.usageOwner = { sessionId, physicalId: sourcePhysicalId }
    try {
      await session.run(executionContext, {
        model,
        temperature: 0,
        contextWindow,
        maxTokens: HANDOFF_LOOP_MAX_TOKENS,
      })
    } catch (error) {
      signal.throwIfAborted()
      if (!isContextSizeError(error)) throw error
      // Do not recursively summarize an oversized summary request.
      capture.context = null
      console.warn('[handoff] Summary request exceeds context size, using local fallback')
    }
    signal.throwIfAborted()

    if (!capture.context) {
      console.warn(
        '[handoff] handoff_summary tool was not called, using local fallback',
      )
    }

    // The session-memory md IS the continuation Summary (MEM.md): current
    // focus + progress, produced only by compact.
    const context = capture.context ?? fallback
    await this.rememberSummary(sessionId, context, boundary)
    return context
  }

  private async rememberSummary(sessionId: string, context: HandoffContext, boundary?: RuntimeBoundary): Promise<void> {
    const md = renderContinuationSummary(context)
    if (boundary) {
      boundary.rememberSummary(md)
      return
    }
    const absoluteMemoryPath = workspacePath(this.workspace, sessionMemoryRelativePath(sessionId))
    await mkdir(dirname(absoluteMemoryPath), { recursive: true })
    await writeFile(absoluteMemoryPath, md)
    console.info(`[handoff] Session summary written: ${absoluteMemoryPath}`)
  }

  // ── Helpers ─────────────────────────────────────────────────────────

  private buildHandoffUserContent(transcript: string): string {
    return ['## Transcript', '', transcript].join('\n')
  }

  private synthesizeContext(messages: ChatMessage[]): HandoffContext {
    const nonSystem = messages.filter((m) => m.role !== 'system')

    const recentTranscript = nonSystem
      .slice(-24)
      .map((m) => {
        const content = contentText(videoHistoryText(m)).trim()
        if (!content) return ''

        if (m.role === 'tool') {
          const label = m.name ? `tool:${m.name}` : 'tool'
          const firstLine = content.split(/\r?\n/).find((l) =>
            l.trim().length > 0
          ) ?? content
          return `[${label}] ${firstLine.slice(0, 80)}${
            content.length > 80 ? ' …' : ''
          }`
        }

        return `[${m.role}] ${content.slice(0, 160)}`
      })
      .filter((line) => line.length > 0)

    const currentObjective = [...nonSystem].reverse()
      .find((m) =>
        m.role === 'user' && !isRuntimeContextEvent(m) && contentText(m.content).trim().length > 0
      )
      ?.content
    const currentObjectiveText = (contentText(currentObjective).trim() ||
      'Continue the current task with existing constraints.')
      .slice(0, 240)

    return {
      summary: '',
      currentObjective: currentObjectiveText,
      recentTranscript,
    }
  }

  private buildTranscript(messages: ChatMessage[]): string {
    const recent = messages
      .filter((m) => m.role !== 'system')
      .slice(-HANDOFF_LLM_MAX_MESSAGES)
      .map((m) => {
        const content = contentText(videoHistoryText(m)).trim()
        if (!content) return ''
        if (m.role === 'tool') {
          const label = m.name ? `tool:${m.name}` : 'tool'
          return `[${label}] ${content.slice(0, 600)}`
        }
        return `[${m.role}] ${content.slice(0, 600)}`
      })
      .filter((line) => line.length > 0)

    return recent.join('\n')
  }

  private buildHandoffSummary(snapshot: HandoffOptions, scoped = false): string {
    const lines = [
      '# Previous Conversation Summary',
      scoped
        ? '- Earlier details are retained only in this authorized context. Use read("v:memory") for its scoped records; no other session-history paths are available.'
        : `- Previous session (${snapshot.sourceMessageCount} messages) can be accessed via: read("v:sessions/${snapshot.sourceSessionId}")`,
      `- Current Session: ${snapshot.targetSessionId}`,
      '',
      ...(snapshot.context.summary
        ? [
          '## Summary',
          this.normalizeEmbeddedMarkdown(snapshot.context.summary, 3),
          '',
        ]
        : []),
      ...(snapshot.context.recentTranscript.length > 0
        ? [
          '## Recent Transcript Excerpt',
          ...snapshot.context.recentTranscript.map((s) => `- ${s}`),
          '',
        ]
        : []),
      '## Current Objective',
      snapshot.context.currentObjective,
      '',
      ...(!scoped && snapshot.touchedFiles?.length
        ? [
          '## Touched Files',
          ...snapshot.touchedFiles,
          '- Inspect full history via `v:sessions/self/files` and `v:sessions/self/edits`.',
          '',
        ]
        : []),
      '## Continuation Instruction',
      '- Persistent context (themes, files, decisions, progress) is in your Session Memory — refer to it.',
      '- Preserve still-applicable conversation instructions and their source; distinguish them from stable personal preferences, Project conventions and current Work. The current session-notes snapshot supersedes older summaries of local agreements. Do not carry a previous task restriction onto unrelated work or treat remembered approval as new permission.',
      '- Continue execution from the most recent unfinished work item.',
    ]

    const full = lines.join('\n')
    if (full.length <= MAX_HANDOFF_SUMMARY_LENGTH) return full
    return full.slice(0, MAX_HANDOFF_SUMMARY_LENGTH) +
      '\n...[handoff summary truncated]'
  }

  private normalizeEmbeddedMarkdown(
    content: string,
    minHeadingLevel: number,
  ): string {
    const normalized = content
      .split(/\r?\n/)
      .map((line) => {
        const match = line.match(/^(#{1,6})(\s+.*)$/)
        if (!match) return line

        const [, hashes, rest] = match
        const headingLevel = hashes.length
        const nextLevel = Math.min(6, Math.max(headingLevel, minHeadingLevel))
        return `${'#'.repeat(nextLevel)}${rest}`
      })
      .join('\n')
      .trim()

    return normalized
  }
}

function sessionMemoryRelativePath(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')
  return `memory/sessions/${safe}.md`
}

/**
 * Render the continuation Summary written by compact — the session-memory md
 * (MEM.md: current focus + progress, nothing else).
 */
export function renderContinuationSummary(
  ctx: HandoffContext,
  at: string = new Date().toISOString(),
): string {
  return [
    '# Session Summary',
    `_Updated: ${at}_`,
    '',
    '## Current Focus',
    ctx.currentObjective || '(none)',
    '',
    '## Progress',
    ctx.summary || '(none)',
    '',
  ].join('\n')
}
