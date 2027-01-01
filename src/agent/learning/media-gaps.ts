import { z } from 'zod'
import { physicalSessionId } from '../../sessions/session-identity.ts'
import type { SessionReader } from '../../sessions/ports.ts'
import type { LearningBatch } from './ledger.ts'
import { isLearningSourceEligible } from './source-eligibility.ts'

const kinds = ['inline_image_omitted', 'tool_image_object'] as const
const items = z.array(z.object({
  physicalId: z.string().min(1).max(256), message: z.number().int().positive().safe(), kind: z.enum(kinds),
}).strict()).min(1).max(4).refine(rows => new Set(rows.map(r => JSON.stringify([r.physicalId, r.message]))).size === rows.length,
  'Report each physical message only once')
export const mediaGaps = z.object({ onlyUnresolved: z.literal(true), items }).strict()
export const mediaReview = z.object({ items, repeated: z.boolean() }).strict()
export const mediaParameter = {
  type: 'object', additionalProperties: false, required: ['onlyUnresolved', 'items'],
  description: 'Optional reflector partial/blocked only. Attest that these missing images are the ONLY unresolved scope after all other review and retention. Omit for any other work or uncertainty.',
  properties: {
    onlyUnresolved: { type: 'boolean', enum: [true] },
    items: { type: 'array', minItems: 1, maxItems: 4, items: {
      type: 'object', additionalProperties: false, required: ['physicalId', 'message', 'kind'],
      properties: { physicalId: { type: 'string', maxLength: 256 }, message: { type: 'integer', minimum: 1, description: '1-based physical #message, not line or offset' }, kind: { type: 'string', enum: [...kinds] } },
    } },
  },
}

/** Check the structured cause of the /full placeholder, never transcript strings.
 * Return only coordinates, not bytes, URLs, reconstructed history or tool arguments. */
export async function verifyMediaGaps(sessions: Pick<SessionReader, 'getHistory' | 'getSessionState' | 'isManagedConversation'>, projectId: string, batch: LearningBatch,
  report: z.infer<typeof mediaGaps>, signal: AbortSignal) {
  const mismatch = () => new Error('mediaGaps requires a matching assigned physical image message. Omit the hint for ordinary partial/blocked review.')
  const sorted = [...report.items].sort((a, b) => a.physicalId === b.physicalId ? a.message - b.message : a.physicalId < b.physicalId ? -1 : 1)
  for (const [physicalId, group] of Map.groupBy(sorted, row => row.physicalId)) {
    signal.throwIfAborted()
    const source = batch.sources.find(s => s.physicalId === physicalId)
    if (!source || group.some(g => g.message <= source.offset || g.message > source.end)) throw mismatch()
    const state = sessions.getSessionState(source.sessionId)
    if (!state || state.sessionId !== source.sessionId || source.segmentIndex > state.segmentIndex
      || !isLearningSourceEligible(state, id => sessions.getSessionState(id), id => sessions.isManagedConversation(id), projectId)
      || physicalSessionId(state, source.segmentIndex) !== physicalId) throw mismatch()
    const offset = group[0].message - 1
    const pageSize = group.at(-1)!.message - offset
    const page = await sessions.getHistory(source.sessionId, { physicalId, offset, pageSize })
    signal.throwIfAborted()
    if (page.total < source.end || page.messages.length !== pageSize) throw mismatch()
    for (const gap of group) {
      const message = page.messages[gap.message - 1 - offset]
      if (gap.kind === 'tool_image_object' ? message.role !== 'tool' || !message.tool_call_id : message.role !== 'user') throw mismatch()
      if (!Array.isArray(message.content) || !message.content.some(p => p.type === 'image_url'
        && typeof p.image_url?.url === 'string' && /^data:image\/[\w.+-]+;base64,./i.test(p.image_url.url))) throw mismatch()
    }
  }
  return sorted
}

export function mediaTargets(batch: LearningBatch) {
  if (batch.pipeline !== 'reflector' || batch.pendingCandidates?.length || batch.mediaReview?.repeated) return []
  return (batch.mediaReview?.items ?? []).flatMap(gap => {
    const source = batch.sources.find(s => s.physicalId === gap.physicalId && s.offset < gap.message && gap.message <= s.end)
    return source ? [{ ...source, offset: gap.message - 1, end: gap.message, kind: gap.kind }] : []
  })
}

/** One dispatch's outstanding half-open, zero-based line intervals. The scan
 * reports 1-based next-entry boundaries including a trailing separator which
 * is absent at EOF. Neither transcripts nor model-provided spans are evidence. */
export class MediaReadEvidence {
  private readonly missing = new Map<string, Array<[number, number]>>()
  private readonly focused: boolean
  constructor(batch: LearningBatch, rangeFor: (source: LearningBatch['sources'][number]) => {
    offset: number; end: number; fullOffset: number; fullEnd: number
  }) {
    const expect = (path: string, from: number, to: number) => {
      if (from === to) return // hidden-only overview
      if (to <= from + 1) throw new Error('Invalid media recovery line coordinates')
      const spans = this.missing.get(path) ?? []
      spans.push([from - 1, to - 2])
      this.missing.set(path, spans)
    }
    for (const source of batch.sources) {
      const range = rangeFor(source)
      expect(`v:sessions/${source.physicalId}/overview`, range.offset, range.end)
    }
    const targets = mediaTargets(batch)
    this.focused = targets.length > 0 && targets.length === batch.mediaReview?.items.length
    for (const source of targets) {
      const range = rangeFor(source)
      expect(`v:sessions/${source.physicalId}/full`, range.fullOffset, range.fullEnd)
    }
  }
  report(path: string, start: number, lineCount: number): void {
    const spans = this.missing.get(path)
    const end = start + lineCount
    if (!spans || !Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(lineCount)
      || lineCount <= 0 || !Number.isSafeInteger(end)) return
    const remaining: Array<[number, number]> = []
    for (const [a, b] of spans) {
      if (start >= b || end <= a) remaining.push([a, b])
      else {
        if (start > a) remaining.push([a, start])
        if (end < b) remaining.push([end, b])
      }
    }
    if (remaining.length) this.missing.set(path, remaining)
    else this.missing.delete(path)
  }
  coverage() {
    const paths = [...this.missing.keys()]
    return { mediaRechecked: this.focused && !paths.some(p => p.endsWith('/full')),
      overviewReviewed: !paths.some(p => p.endsWith('/overview')) }
  }
}
