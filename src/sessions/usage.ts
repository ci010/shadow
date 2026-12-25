import { AggregatedProvider, parseModelSpec } from '../providers/aggregated.ts'
import { measureLogicalRequest, requestMeter } from '../providers/request-meter.ts'
import { randomUUID } from 'node:crypto'
import type { LLMProvider, LLMResponseUsage } from '../providers/provider.ts'
import type { SessionState, SessionStore } from './session-store.ts'
import { physicalSessionId } from './session-identity.ts'

export function parseTokenUsage(value: unknown): LLMResponseUsage | null {
  if (!value || typeof value !== 'object' || !('promptTokens' in value)
    || !('completionTokens' in value) || !('totalTokens' in value)) return null
  const { promptTokens, completionTokens, totalTokens } = value
  if (typeof promptTokens !== 'number' || typeof completionTokens !== 'number' || typeof totalTokens !== 'number'
    || ![promptTokens, completionTokens, totalTokens].every(token => Number.isSafeInteger(token) && token >= 0)) return null
  const cachedTokens = "cachedTokens" in value ? value.cachedTokens : undefined
  const cacheReportedPromptTokens = "cacheReportedPromptTokens" in value ? value.cacheReportedPromptTokens : undefined
  if (cacheReportedPromptTokens !== undefined && (cachedTokens === undefined
    || typeof cacheReportedPromptTokens !== 'number' || !Number.isSafeInteger(cacheReportedPromptTokens)
    || cacheReportedPromptTokens < 0 || cacheReportedPromptTokens > promptTokens)) return null
  if (cachedTokens !== undefined && (typeof cachedTokens !== "number" || !Number.isSafeInteger(cachedTokens)
    || cachedTokens < 0 || cachedTokens > (cacheReportedPromptTokens ?? promptTokens))) return null
  const cacheWriteTokens = 'cacheWriteTokens' in value ? value.cacheWriteTokens : undefined
  if (cacheWriteTokens !== undefined && (typeof cacheWriteTokens !== 'number' || !Number.isSafeInteger(cacheWriteTokens)
    || cacheWriteTokens < 0 || cacheWriteTokens + (cachedTokens ?? 0) > promptTokens)) return null
  const costs = 'costs' in value ? value.costs : undefined
  const costIncomplete = 'costIncomplete' in value ? value.costIncomplete : undefined
  if (costIncomplete !== undefined && typeof costIncomplete !== 'boolean') return null
  if (costs !== undefined && (!Array.isArray(costs) || costs.length === 0 || costs.some(cost =>
    !cost || typeof cost !== 'object' || !Number.isFinite(cost.amount) || cost.amount < 0 ||
    !['USD', 'CNY', 'AI_CREDITS'].includes(cost.currency)) ||
    new Set(costs.map(cost => cost.currency)).size !== costs.length)) return null
  return { promptTokens, completionTokens, totalTokens,
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(costs !== undefined ? { costs: costs.map(cost => ({ amount: cost.amount, currency: cost.currency })) } : {}),
    ...(costIncomplete !== undefined ? { costIncomplete } : {}), ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(cacheReportedPromptTokens !== undefined ? { cacheReportedPromptTokens } : {}) }
}

export function addTokenUsage(first: LLMResponseUsage | null, second: LLMResponseUsage | null): LLMResponseUsage | null {
  if (!second) return first
  if (!first) return { ...second }
  const promptTokens = first.promptTokens + second.promptTokens
  const hasCacheReport = first.cachedTokens !== undefined || second.cachedTokens !== undefined
  const reportedPromptTokens = (first.cachedTokens === undefined ? 0 : first.cacheReportedPromptTokens ?? first.promptTokens)
    + (second.cachedTokens === undefined ? 0 : second.cacheReportedPromptTokens ?? second.promptTokens)
  const costs = new Map<NonNullable<LLMResponseUsage['costs']>[number]['currency'], number>()
  for (const cost of [...first.costs ?? [], ...second.costs ?? []]) {
    costs.set(cost.currency, (costs.get(cost.currency) ?? 0) + cost.amount)
  }
  const hasCost = costs.size > 0
  const missingCost = (usage: LLMResponseUsage) => !usage.costs && usage.totalTokens > 0
  const result: LLMResponseUsage = {
    ...(first.cacheWriteTokens !== undefined && second.cacheWriteTokens !== undefined
      ? { cacheWriteTokens: first.cacheWriteTokens + second.cacheWriteTokens } : {}),
    ...(hasCost ? { costs: [...costs].map(([currency, amount]) => ({ currency, amount })) } : {}),
    ...(first.costIncomplete || second.costIncomplete || (hasCost && (missingCost(first) || missingCost(second)))
      ? { costIncomplete: true } : {}),
    promptTokens,
    completionTokens: first.completionTokens + second.completionTokens,
    totalTokens: first.totalTokens + second.totalTokens,
    ...(hasCacheReport ? {
      cachedTokens: (first.cachedTokens ?? 0) + (second.cachedTokens ?? 0),
      ...(reportedPromptTokens < promptTokens ? { cacheReportedPromptTokens: reportedPromptTokens } : {}),
    } : {}),
  }
  if (!parseTokenUsage(result)) throw new Error('Session token totals exceed the supported range.')
  return result
}

export function usageProvider(
  provider: LLMProvider, store: SessionStore, owner: () => { sessionId: string; physicalId: string },
): LLMProvider {
  return {
    name: provider.name,
    listModels: () => provider.listModels(),
    ...(provider.listModelInfos ? { listModelInfos: () => provider.listModelInfos!() } : {}),
    async chat(...args) {
      const destination = owner()
      const model = args[2]?.model
      const providerId = provider instanceof AggregatedProvider
        ? (model ? parseModelSpec(provider.qualifiedModelId(model)).provider : undefined)
        : provider.name
      const meter = requestMeter()
      let last: (typeof meter.attempts)[number] | undefined
      const record = (usage: LLMResponseUsage | null, outcome: 'success' | 'failure' | 'cancelled', toolOnly = false) => store.appendRawEvents(destination.physicalId, [{
        type: 'model_usage', id: randomUUID(), sessionId: destination.sessionId,
        timestamp: new Date().toISOString(), model, provider: providerId, usage, outcome, durationMs: performance.now() - meter.started,
        firstDispatchMs: meter.firstDispatchMs, queueMs: meter.queueMs, attempts: meter.attempts.length ? meter.attempts : undefined,
        textObservation: toolOnly ? 'tool_only' : last?.firstTextMs !== undefined ? 'stream_text'
          : last?.mode === 'stream' ? 'stream_no_text' : last?.mode === 'nonstream' ? 'nonstream' : 'unknown',
        firstTextMs: outcome === 'success' && !toolOnly ? last?.firstTextMs : undefined,
      }])
      let response
      try { response = await measureLogicalRequest(meter, () => provider.chat(...args)) }
      catch (cause) {
        last = meter.attempts.at(-1)
        await record(null, args[2]?.signal?.aborted || last?.outcome === 'cancelled' ? 'cancelled' : 'failure')
        throw cause
      }
      const usage = parseTokenUsage(response.usage)
      last = meter.attempts.at(-1)
      // One logical request may include several billed video rounds. Throughput
      // must pair the last attempt's clock with only its own output tokens.
      const finalUsage = response.contextUsage ?? (meter.attempts.filter(a => a.outcome === 'success').length === 1 ? usage : null)
      if (last?.outcome === 'success' && finalUsage && parseTokenUsage(finalUsage)) last.outputTokens = finalUsage.completionTokens
      await record(usage, response.usage !== undefined && !usage ? 'failure' : 'success', !response.content?.trim() && response.toolCalls.length > 0)
      if (response.usage !== undefined && !usage) throw new Error('The model returned invalid token usage.')
      return response
    },
  }
}

/** The global StatsIndex covers modern billed calls, not the legacy response
 * IDs, mixed epochs or last context snapshots needed by the details popover.
 * Reuse only usage evidence from unchanged physical logs. Keep it scoped to
 * this store, non-durable, byte bounded, and detached from response objects.
 * Deduplication still runs in segment order across the entire logical session. */
const segmentCaches = new WeakMap<SessionStore, Map<string, { stamp: string; json: string; bytes: number }>>()
const segmentBytes = new WeakMap<SessionStore, number>()
const MAX_USAGE_CACHE_BYTES = 8 * 1024 * 1024

async function usageStamp(store: SessionStore, id: string) {
  try { return await store.liveLogStamp?.(id) } catch { return undefined }
}

async function* usageRecords(store: SessionStore, id: string): AsyncGenerator<Record<string, unknown>> {
  const before = await usageStamp(store, id)
  if (before === undefined) { yield* store.readSessionLog(id); return }
  let cache = segmentCaches.get(store)
  if (!cache) { cache = new Map(); segmentCaches.set(store, cache) }
  const cached = cache.get(id)
  if (cached?.stamp === before) {
    cache.delete(id); cache.set(id, cached)
    yield* JSON.parse(cached.json)
    return
  }
  // Keep only identifiers and validated token/cost fields. A large segment
  // can still be streamed without building an unbounded cache candidate.
  const parts: string[] = []
  let bytes = Buffer.byteLength(id) + Buffer.byteLength(before) + 2
  const limit = 512 * 1024
  for await (const row of store.readSessionLog(id)) {
    if (row.type !== 'model_usage' && row.role !== 'assistant') continue
    if (bytes <= limit) {
      const context = row.responseContext
      const responseId = context && typeof context === 'object' && 'responseId' in context && typeof context.responseId === 'string'
        ? context.responseId : undefined
      const text = JSON.stringify({ type: row.type === 'model_usage' ? row.type : undefined,
        role: row.role === 'assistant' ? row.role : undefined, id: typeof row.id === 'string' ? row.id : undefined,
        sessionId: typeof row.sessionId === 'string' ? row.sessionId : undefined,
        usage: parseTokenUsage(row.usage), responseContext: responseId ? { responseId } : undefined })
      bytes += Buffer.byteLength(text) + 1
      if (bytes <= limit) parts.push(text)
    }
    yield row
  }
  if (bytes > limit || before !== await usageStamp(store, id)) return
  let total = (segmentBytes.get(store) ?? 0) - (cache.get(id)?.bytes ?? 0) + bytes
  cache.delete(id)
  cache.set(id, { stamp: before, json: `[${parts.join(',')}]`, bytes })
  while (cache.size > 2048 || total > MAX_USAGE_CACHE_BYTES) {
    const oldest = cache.keys().next().value!
    total -= cache.get(oldest)!.bytes
    cache.delete(oldest)
  }
  segmentBytes.set(store, total)
}

export async function readTokenUsage(store: SessionStore, state: SessionState, context?: {
  physicalId: string
  records?: Record<string, unknown>[]
  usedTokens: number | null
}) {
  let usage: LLMResponseUsage | null = null
  let legacy: LLMResponseUsage | null = null
  let incomplete = false
  let tracked = false
  const seen = new Set<string>()
  for (let index = 0; index <= state.segmentIndex; index++) {
    const id = physicalSessionId(state, index)
    const selected = context?.physicalId === id ? context : undefined
    for await (const record of selected?.records ?? usageRecords(store, id)) {
      if (selected && record.role === 'assistant') {
        const value = parseTokenUsage(record.usage)
        if (value) selected.usedTokens = value.promptTokens
      }
      if (record.type === 'model_usage' && record.sessionId === state.sessionId) {
        tracked = true
        if (typeof record.id !== 'string' || seen.has(record.id)) continue
        seen.add(record.id)
        const value = parseTokenUsage(record.usage)
        if (!value) incomplete = true
        usage = addTokenUsage(usage, value)
      } else if (!tracked && record.role === 'assistant') {
        const value = parseTokenUsage(record.usage)
        const context = record.responseContext
        const responseId = context && typeof context === 'object' && 'responseId' in context
          && typeof context.responseId === 'string' ? context.responseId : undefined
        if (value && responseId) {
          if (!seen.has(responseId)) { seen.add(responseId); usage = addTokenUsage(usage, value) }
          continue
        }
        // Historical assistant messages reused context usage and cannot identify
        // distinct calls. Retain one known call, never sum repeated snapshots.
        if (value) { legacy = value; incomplete = true }
      }
    }
  }
  const total = addTokenUsage(legacy, usage)
  if (total?.costs && incomplete) total.costIncomplete = true
  return { usage: total, incomplete }
}
