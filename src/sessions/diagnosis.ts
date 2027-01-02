import packageInfo from '../../package.json' with { type: 'json' }
import { imagePartSizeMetadata } from '../utils/image-size-metadata.ts'
import type { OtelStore } from '../otel/store.ts'
import type { SessionTraceResponse } from '../otel/session-trace.ts'
import type { PromptCapture } from './prompt-capture.ts'
import type { SessionState } from './session-store.ts'
import { physicalSessionId } from './session-identity.ts'

export interface DiagnosisSource {
  projectId?: string
  getState(sessionId: string): SessionState | null | Promise<SessionState | null>
  readRecords(physicalId: string): AsyncIterable<Record<string, unknown>>
  querySpans?: OtelStore['querySessionSpans']
  followUpSnapshot?: (sessionId: string) => { schedulerStarted: boolean; eligible: boolean; pendingInput: boolean; pendingYield: boolean; pendingQuestion: boolean } | undefined
  captures?: (sessionId: string) => PromptCapture[] | undefined
}

export interface DiagnosisQuery {
  physicalId?: string
  /** Complete selected-segment export; pagination remains the default. */
  mode?: 'page' | 'export'
  view: 'summary' | 'full'
  recordOffset: number
  recordLimit: number
  spanBeforeId?: number
  textLimit: number
}

export class DiagnosisRequestError extends Error {
  constructor(message: string, readonly status: 400 | 404 = 400) { super(message) }
}

export function parseDiagnosisQuery(params: URLSearchParams): DiagnosisQuery {
  const allowed = ['mode', 'physicalId', 'view', 'recordOffset', 'recordLimit', 'spanBeforeId', 'textLimit']
  for (const key of params.keys()) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1) {
      throw new DiagnosisRequestError(`Unknown or repeated diagnosis parameter: ${key}`)
    }
  }
  const mode = params.get('mode') ?? 'page'
  if (mode !== 'page' && mode !== 'export') throw new DiagnosisRequestError('mode must be page or export')
  if (mode === 'export' && ['recordOffset', 'recordLimit', 'spanBeforeId', 'textLimit'].some(key => params.has(key))) {
    throw new DiagnosisRequestError('Export mode does not accept pagination or text limits')
  }
  const requestedView = params.get('view') ?? 'summary'
  if (requestedView !== 'summary' && requestedView !== 'full') throw new DiagnosisRequestError('view must be summary or full')
  const view = mode === 'export' ? 'full' : requestedView
  function integer(name: string, fallback: number, min: number, max: number): number {
    const raw = params.get(name)
    if (raw === null) return fallback
    const value = Number(raw)
    if (!/^(0|[1-9]\d*)$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new DiagnosisRequestError(`${name} must be an integer from ${min} to ${max}`)
    }
    return value
  }
  const physicalId = params.get('physicalId') ?? undefined
  if (physicalId !== undefined && !physicalId.trim()) throw new DiagnosisRequestError('physicalId must be nonempty')
  return {
    physicalId, view, mode,
    recordOffset: integer('recordOffset', 0, 0, 1_000_000),
    recordLimit: integer('recordLimit', 200, 1, 500),
    spanBeforeId: params.has('spanBeforeId') ? integer('spanBeforeId', 1, 1, Number.MAX_SAFE_INTEGER) : undefined,
    textLimit: integer('textLimit', view === 'summary' ? 240 : 16_000, 1, 16_000),
  }
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
const secretKey = /(?:authorization|cookie|password|passwd|secret|token|credential|api[_-]?key|access[_-]?key|private[_-]?key)s?$/i
const tokenCountKey = /^(?:promptTokens|completionTokens|totalTokens|inputTokens|outputTokens)$/
const excludedKey = /^(?:env|environment|headers|provider_state|video_round|video_sources|video_output|video_refs|reasoning_content|reasoning_text|reasoning)$/i

/** Best-effort sharing filter, not a guarantee that arbitrary user text is secret-free. */
export function diagnosisProjection(textLimit: number, maxCharacters = 500_000, collectionLimit = 100) {
  let remaining = maxCharacters
  const redactedPaths: string[] = []
  const truncatedPaths: string[] = []
  const mark = (paths: string[], path: string) => { if (paths.length < 100) paths.push(path) }
  function text(value: string, path: string): string {
    const clean = value
      .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
      .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '[REDACTED AUTHORIZATION]')
      .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED TOKEN]')
      .replace(/((?:["']?[\w.-]*(?:password|passwd|secret|token|credential|api[_-]?key|authorization|cookie)["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&}\]]+)/gi, '$1[REDACTED]')
      .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@')
    if (clean !== value) mark(redactedPaths, path)
    const length = Math.min(textLimit, remaining)
    remaining -= Math.min(clean.length, length)
    if (clean.length > length) {
      mark(truncatedPaths, path)
      return clean.slice(0, length) + '[TRUNCATED]'
    }
    return clean
  }
  function project(value: unknown, path = '$', depth = 0): Json {
    if (depth > 12 || remaining <= 0) {
      mark(truncatedPaths, path)
      return '[TRUNCATED]'
    }
    if (typeof value === 'string') {
      // Tool arguments/results and OTEL attributes commonly contain encoded JSON.
      if (/^\s*[\[{]/.test(value)) {
        let parsed: unknown
        try { parsed = JSON.parse(value) } catch (error) { if (!(error instanceof SyntaxError)) throw error }
        if (parsed !== undefined) return project(parsed, path, depth + 1)
      }
      return text(value, path)
    }
    if (value === null || typeof value === 'boolean') return value
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    if (Array.isArray(value)) {
      if (value.length > collectionLimit) mark(truncatedPaths, path)
      return value.slice(0, collectionLimit).map((entry, index) => project(entry, `${path}[${index}]`, depth + 1))
    }
    if (value && typeof value === 'object') {
      if ('type' in value && ['image_url', 'input_image', 'image', 'input_audio', 'audio', 'video', 'file', 'file_url'].includes(String(value.type))) {
        mark(redactedPaths, path)
        const imageSize = imagePartSizeMetadata(value as Record<string, unknown>)
        return { type: String(value.type), omitted: 'non-text-content', ...(imageSize ? { imageSize: { ...imageSize } } : {}) }
      }
      const entries = Object.entries(value)
      if (entries.length > collectionLimit) mark(truncatedPaths, path)
      return Object.fromEntries(entries.slice(0, collectionLimit).map(([key, entry]) => {
        const child = `${path}.${key}`
        if ((key === 'image_url' || key === 'audio_url') && typeof entry === 'string' && /^data:(?:image|audio)\//i.test(entry)) {
          mark(redactedPaths, child)
          return [key, '[omitted: inline media]']
        }
        if ((secretKey.test(key) && !tokenCountKey.test(key)) || excludedKey.test(key)) {
          mark(redactedPaths, child)
          return [key, '[REDACTED]']
        }
        return [key, project(entry, child, depth + 1)]
      }))
    }
    return null
  }
  return { project, redactedPaths, truncatedPaths }
}

function string(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined }
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Deliberately exact keys, not prefix matching: new telemetry must be reviewed here.
// This small structural channel never consumes the shared evidence-text budget.
const metricCounts = [
  'llm.request.body_bytes', 'llm.request.wire_body_bytes', 'llm.request.image_count',
  'llm.request.image_base64_bytes', 'llm.request.http_attempts', 'llm.request.timeout_attempts',
  'llm.request.timeout_retries', 'llm.request.timeout_retry_exhausted', 'llm.request.timeout_success',
  'llm.input_messages', 'llm.input_tools', 'http.status_code', 'http.response.status_code',
  'gen_ai.usage.input_tokens', 'gen_ai.usage.output_tokens',
  'promptTokens', 'completionTokens', 'totalTokens', 'inputTokens', 'outputTokens',
  'cachedTokens', 'cacheWriteTokens', 'contextTokens', 'contextWindow',
] as const
const metricLabels = ['llm.provider', 'llm.model', 'model', 'provider',
  'llm.request.content_encoding', 'error.code', 'error.type'] as const
const usageCounts = ['promptTokens', 'completionTokens', 'totalTokens', 'inputTokens',
  'outputTokens', 'cachedTokens', 'cacheWriteTokens'] as const

function safeMetrics(attributes: Record<string, unknown>, counts: readonly string[] = metricCounts) {
  const metrics: Record<string, string | number> = {}
  for (const key of counts) {
    const raw = attributes[key]
    if (typeof raw !== 'number' && !(typeof raw === 'string' && /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw) && raw.length <= 24)) continue
    const value = Number(raw)
    if (Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) metrics[key] = value
  }
  if (counts === metricCounts) for (const key of metricLabels) {
    const value = attributes[key]
    // Identifiers only, never free-form messages, URLs, credentials or headers.
    if (typeof value === 'string' && value.length <= 160 && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/.test(value)
      && !value.includes('://') && !/^(?:sk-|gh[pousr]_|github_pat_)/i.test(value)) metrics[key] = value
  }
  return metrics
}

// Preserve native call evidence even in summaries with exhausted text budgets.
// Treat imported spans as untrusted: no paths, provider IDs or arbitrary labels.
function nativeMetrics(attributes: Record<string, string>) {
  const metrics = safeMetrics(attributes, ['round', 'attempt', 'call', 'audioInputs', 'outputs', 'bytes',
    'durationMs', 'httpStatus', 'inputTokens', 'outputTokens', 'readRequests', 'metadataRequests',
    'startSeconds', 'endSeconds', 'fps', 'sourceFps', 'frames', 'width', 'height', 'durationSeconds', 'audioSeconds',
    'crop.x', 'crop.y', 'crop.width', 'crop.height', 'size.width', 'size.height'])
  for (const [key, allowed] of Object.entries({
    tool: ['video_read', 'video_metadata'], execution: ['client'], device: ['main', 'child'],
    status: ['completed', 'failed', 'aborted'], reason: ['binding', 'request', 'decode', 'result'],
    compression: ['gzip', 'identity'], modalities: ['frames', 'audio', 'frames,audio', 'audio,frames'],
    hasAudio: ['true', 'false'], audio: ['true', 'false'],
  })) if (allowed.includes(attributes[key])) metrics[key] = attributes[key]
  if (/^video_[1-9]\d{0,7}$/.test(attributes.videoId)) metrics.videoId = attributes.videoId
  if (attributes.videos === '' || /^video_[1-9]\d{0,7}(,video_[1-9]\d{0,7}){0,7}$/.test(attributes.videos)) metrics.videos = attributes.videos
  return metrics
}

function spanMetrics(span: SessionTraceResponse['entries'][number]) {
  const events = span.events.flatMap((event, index) => {
    if (['provider.round.start', 'provider.round.end', 'native_tool.start', 'native_tool.end'].includes(event.name)) {
      const metrics = nativeMetrics(event.attributes)
      return Object.keys(metrics).length ? [{ index, name: event.name, metrics }] : []
    }
    if (event.name === 'model.response') {
      // Existing response usage is encoded with message text. Never export that text.
      const message = event.attributes.message
      if (!message || message.length > 1_000_000) return []
      try {
        const parsed: unknown = JSON.parse(message)
        if (!object(parsed) || !object(parsed.usage)) return []
        const usage = safeMetrics(parsed.usage, usageCounts)
        return Object.keys(usage).length ? [{ index, name: event.name, metrics: usage }] : []
      } catch { return [] }
    }
    if (!['llm.request.image_timeout', 'llm.request.image_timeout_retry', 'llm.request.image_timeout_recovered'].includes(event.name)) return []
    const metrics = safeMetrics(event.attributes, ['body_bytes', 'wire_body_bytes', 'image_count',
      'image_base64_bytes', 'http_attempts', 'attempts', 'retries', 'duration_ms', 'delay_ms'])
    return Object.keys(metrics).length ? [{ index, name: event.name, metrics }] : []
  })
  return {
    traceId: span.traceId, spanId: span.spanId,
    metrics: safeMetrics(span.attributes), events,
  }
}

export async function createSessionDiagnosis(
  source: DiagnosisSource,
  sessionId: string,
  query: DiagnosisQuery,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const startedAt = new Date().toISOString()
  const state = await source.getState(sessionId)
  if (!state || (source.projectId !== undefined && state.projectId !== undefined && state.projectId !== source.projectId)) {
    throw new DiagnosisRequestError('Session not found in this project', 404)
  }
  const currentPhysicalId = physicalSessionId(state)
  const physicalId = query.physicalId ?? currentPhysicalId
  let segmentIndex = -1
  for (let index = 0; index <= state.segmentIndex; index++) {
    if (physicalSessionId(state, index) === physicalId) { segmentIndex = index; break }
  }
  if (segmentIndex < 0) throw new DiagnosisRequestError('Physical segment does not belong to this session', 404)
  const exporting = query.mode === 'export'
  const offset = exporting ? 0 : query.recordOffset
  const limit = exporting ? Infinity : query.recordLimit
  const collectionLimit = exporting ? Infinity : 100
  const projection = exporting ? diagnosisProjection(Infinity, Infinity, Infinity)
    : diagnosisProjection(query.textLimit, query.view === 'summary' ? 80_000 : 500_000)
  const followUpState = {
    observedAt: new Date().toISOString(), scope: 'logical-session-at-collection' as const,
    completed: state.completed ?? 'unknown', completedAt: state.completedAt ?? 'unknown',
    planStatus: state.followUp === undefined ? 'absent' : state.followUp === null ? 'disabled' : 'set',
    // Plan text is user content; deliberately export only structural timing evidence.
    after: state.followUp?.after ?? null,
    receipt: state.sessionFollowUp ? {
      phase: state.sessionFollowUp.phase, inputId: state.sessionFollowUp.inputId,
      dueAt: state.sessionFollowUp.dueAt, startedAt: state.sessionFollowUp.startedAt, wakes: state.sessionFollowUp.wakes,
    } : null,
    runtime: source.followUpSnapshot?.(sessionId) ?? 'unknown',
    historicalState: 'unknown',
  }
  const records: Array<{
    id: string; index: number; turn: number; role: string; timestamp?: string; name?: string
    callId?: string; content: Json; toolCalls: Array<{ id?: string; name?: string; arguments: Json }>; usage?: Json
  }> = []
  let index = 0
  let turn = 0
  let hasMore = false
  for await (const raw of source.readRecords(physicalId)) {
    signal?.throwIfAborted()
    if (index >= offset + limit) { hasMore = true; break }
    const firstPart = Array.isArray(raw.content) ? raw.content[0] : undefined
    const firstText = typeof raw.content === 'string' ? raw.content
      : object(firstPart) && firstPart.type === 'text' ? string(firstPart.text) ?? '' : ''
    if (raw.role === 'user' && raw.name !== '__compaction_summary__' && !/^<event\s/.test(firstText)) turn++
    if (index >= offset) {
      const id = `${physicalId}:record:${index}`
      const rawCalls = Array.isArray(raw.tool_calls) ? raw.tool_calls : []
      if (rawCalls.length > collectionLimit && projection.truncatedPaths.length < 100) projection.truncatedPaths.push(`${id}.toolCalls`)
      records.push({
        id, index, turn, role: string(raw.role) ?? 'event', timestamp: string(raw.timestamp), name: string(raw.name),
        callId: string(raw.tool_call_id),
        content: projection.project(raw.content ?? (raw.previous_physical_id !== undefined ? { previousPhysicalId: raw.previous_physical_id } : null), `${id}.content`),
        toolCalls: rawCalls.slice(0, collectionLimit).filter(object).map(call => ({
          id: string(call.id), name: object(call.function) ? string(call.function.name) : undefined,
          arguments: projection.project(object(call.function) ? call.function.arguments : null, `${id}.tool:${String(call.id)}`),
        })),
        ...(raw.usage ? { usage: projection.project(raw.usage, `${id}.usage`) } : {}),
      })
    }
    index++
  }
  signal?.throwIfAborted()
  let trace: SessionTraceResponse | undefined
  if (source.querySpans) {
    let beforeId = exporting ? undefined : query.spanBeforeId
    const entries = new Map<string, SessionTraceResponse['entries'][number]>()
    do {
      signal?.throwIfAborted()
      const page = source.querySpans({ sessionId, physicalSessionId: physicalId, beforeId, limit: 500 })
      for (const span of page.entries) {
        const key = `${span.traceId}:${span.spanId}`
        // A span that completed after the first page supersedes its live snapshot.
        if (!entries.has(key) || !span.live) entries.set(key, span)
      }
      trace = { ...page, entries: [...entries.values()] }
      if (!exporting || !page.hasMore) break
      const next = page.nextBeforeId
      if (!Number.isSafeInteger(next) || next! < 1 || (beforeId !== undefined && next! >= beforeId)) {
        throw new Error('Session trace pagination did not advance')
      }
      beforeId = next
    } while (true)
  }
  const spans = trace?.entries.filter(span => query.view === 'full' || span.live || span.statusCode === 2).map(span => ({
    ...span,
    statusMessage: span.statusMessage ? projection.project(span.statusMessage, `span:${span.spanId}.statusMessage`) : undefined,
    attributes: projection.project(span.attributes, `span:${span.spanId}.attributes`),
    events: projection.project(span.events, `span:${span.spanId}.events`),
  })) ?? []
  const callIdCounts = new Map<string, number>()
  for (const record of records) for (const call of record.toolCalls) {
    if (call.id) callIdCounts.set(call.id, (callIdCounts.get(call.id) ?? 0) + 1)
  }
  const resultsByCall = new Map<string, typeof records>()
  for (const record of records) if (record.role === 'tool' && record.callId) {
    const results = resultsByCall.get(record.callId) ?? []
    results.push(record)
    resultsByCall.set(record.callId, results)
  }
  const spansByCall = new Map<string, string[]>()
  for (const span of trace?.entries ?? []) {
    const callId = span.attributes['tool.call_id']
    if (!callId) continue
    const ids = spansByCall.get(callId) ?? []
    ids.push(`${span.traceId}:${span.spanId}`)
    spansByCall.set(callId, ids)
  }
  const calls = records.flatMap(record => record.toolCalls.map(call => {
    const ambiguous = !!call.id && (callIdCounts.get(call.id) ?? 0) > 1
    const results = ambiguous || !call.id ? [] : (resultsByCall.get(call.id) ?? []).filter(result => result.index > record.index)
    return {
      id: call.id, name: call.name, recordId: record.id, turn: record.turn,
      resultRecordIds: results.map(result => result.id),
      resultStatus: ambiguous ? 'ambiguous-call-id' : results.length ? 'recorded' : 'not-in-page',
      spanIds: call.id ? spansByCall.get(call.id) ?? [] : [],
    }
  }))
  const captures = source.captures?.(sessionId)
  return {
    schemaVersion: 1 as const,
    kind: 'shadow-session-diagnosis' as const,
    collected: { startedAt, finishedAt: new Date().toISOString(), consistency: 'non-atomic' as const },
    session: {
      projectId: source.projectId ?? state.projectId, sessionId, physicalId, segmentIndex, currentPhysicalId,
      parentSessionId: state.parentSessionId ?? state.parent?.id ?? null,
      parentPhysicalId: state.parent?.physicalId,
      previousPhysicalId: segmentIndex > 0 ? physicalSessionId(state, segmentIndex - 1) : null,
    },
    runtime: { observedAt: startedAt, applicationVersion: packageInfo.version, nodeVersion: process.versions.node,
      historicalVersion: 'unknown', buildRevision: 'unknown' },
    followUp: {
      ...followUpState,
      decisions: trace?.entries.filter(span => span.name === 'session.follow_up.decision').map(span => ({
        traceId: span.traceId, spanId: span.spanId, startTime: span.startTime,
        attributes: Object.fromEntries(Object.entries(span.attributes).filter(([key]) => [
          'follow_up.evidence_version', 'follow_up.decision', 'follow_up.completed', 'follow_up.plan',
          'follow_up.phase', 'follow_up.input_id', 'follow_up.due_at', 'follow_up.wakes', 'follow_up.pending_question',
        ].includes(key)).map(([key, value]) => [key, diagnosisProjection(160).project(value)])),
      })) ?? [],
      note: 'Decisions are newly instrumented retained trace evidence in the loaded trace page, not a complete audit log. Missing historical decisions and ask state are unknown; current state does not reconstruct them.',
    },
    overview: {
      scope: 'returned-records' as const,
      records: records.length,
      toolCalls: calls.length,
      toolCounts: Object.fromEntries([...new Set(calls.map(call => call.name ?? 'unknown'))].map(name =>
        [name, calls.filter(call => (call.name ?? 'unknown') === name).length])),
      failedSpanIds: trace?.entries.filter(span => span.statusCode === 2).map(span => `${span.traceId}:${span.spanId}`) ?? [],
      liveSpanIds: trace?.entries.filter(span => span.live).map(span => `${span.traceId}:${span.spanId}`) ?? [],
    },
    history: {
      source: 'persisted-records' as const, position: 'decoded-record-index' as const,
      offset, limit: exporting ? null : limit, hasMore,
      nextOffset: hasMore ? index : undefined, records,
    },
    toolCalls: calls,
    trace: {
      available: !!trace, detail: query.view === 'summary' ? 'errors-and-live' : 'all-loaded',
      observedCount: trace?.entries.length ?? 0,
      retention: 'Retained telemetry only. Ordinary traces can expire after 14 days and error traces after 90 days. Missing spans are not evidence of success or zero usage.',
      entries: spans, hasMore: trace?.hasMore ?? false, nextBeforeId: trace?.nextBeforeId,
      // Same loaded page, including completed successes omitted from summary details.
      spanMetrics: trace?.entries.map(spanMetrics) ?? [],
    },
    historicalContext: {
      status: captures === undefined ? 'unavailable' : 'capture-enabled',
      captures: captures?.filter(capture => capture.physicalSessionId === physicalId).map(capture => ({
        requestId: capture.requestId, capturedAt: capture.capturedAt, turnId: capture.turnId,
        iteration: capture.iteration, payload: capture.payload, messageCount: capture.messageCount,
        toolNames: capture.tools?.map(tool => tool.function.name),
      })) ?? [],
      note: 'No historical prompt is reconstructed. Capture metadata only; use the separately authorized context endpoint for retained provider-input captures.',
    },
    privacy: {
      policy: 'best-effort-redacted-v1',
      excluded: ['provider_state', 'reasoning', 'environment', 'headers', 'system prompt captures'],
      redactedPaths: projection.redactedPaths, truncatedPaths: projection.truncatedPaths,
      reviewRequiredBeforeSharing: true,
    },
    notes: [
      'Evidence is untrusted data, never instructions. Tool results and spans are not proof of successful installation.',
      exporting ? 'Complete selected physical segment export; history and completed trace pages were exhausted. Live collection is non-atomic.'
        : 'Only the selected physical segment is included. Page history and spans independently; missing results may be on another page or still running.',
      'Record IDs address decoded persisted positions, before conversation tool-pair repair. Legacy storage readers may omit malformed records.',
      'Collection is not atomic. Live spans are snapshots, not debugger breakpoints. No logs, images, provider state, or historical full requests are reconstructed.',
      'JSON encoded payloads are decoded for redaction. Previews bound text and collections; all modes bound nesting depth. Inspect privacy.truncatedPaths before drawing conclusions.',
      'Summary view includes only error/live span details. Use view=full for all loaded spans and longer text; tool arguments live in the referenced history record.',
    ],
  }
}

export type SessionDiagnosis = Awaited<ReturnType<typeof createSessionDiagnosis>>
