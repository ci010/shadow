import { formatSessionMessage, historyCoordinates, shortPhysicalReference } from '../../sessions/history-view.ts'
import type { ChatMessage } from '../../providers/provider.ts'
import type { SessionState } from '../../sessions/session-store.ts'
import { physicalSessionId } from '../../sessions/session-identity.ts'
import type { SessionReader } from '../../sessions/ports.ts'
import { resultCalls, unknownCoordinate } from '../../vfs/session-coordinate.ts'
import type { LearningBatch } from './ledger.ts'
import { isLearningSourceEligible } from './source-eligibility.ts'

export type EvidenceSessions = Pick<SessionReader, 'getHistory' | 'getSessionState' | 'isManagedConversation'> & {
  listHistoryStates(): Promise<SessionState[]>
}

type CallTarget = { path: string; alternate: string; lines: string[] }
type ViewHeader = { number: number; line: number; header: string }

type Observation = { path: string; args: Record<string, unknown>; text: string; rejected: boolean }
type Segment = { state: SessionState; physical: string; short: string }

/** A matching physical header proves only the view, never a call. Ignore
 * embedded lookalikes and misplaced lines without poisoning later pages. */
function matchesView(messages: ChatMessage[], physical: string, headers: ViewHeader[]) {
  const candidates = Map.groupBy(headers.filter(h => h.number <= messages.length), h => h.number)
  const last = Math.max(...candidates.keys())
  let number = 0
  for (const point of historyCoordinates(messages, physical)) {
    if (++number > last) break
    const rows = candidates.get(number)
    if (rows?.some(h => point.fullLine === h.line && h.header === formatSessionMessage(messages[number - 1], number)[0])) return true
  }
  return false
}

/** Resolve all aliases in one inventory pass. Load at most one segment at a
 * time, once per physical ID. Never infer a call from a neighboring event. */
async function rejectedCallTargets(entries: Observation[], batch: LearningBatch, sessions: EvidenceSessions,
  projectId: string, signal: AbortSignal, viewed: Map<string, ViewHeader[]>) {
  const targets = new Map<Observation, CallTarget>()
  if (!entries.length || batch.pipeline === 'soulReflector') return targets
  const wanted = new Set(entries.map(e => e.path.split('/')[1]))
  const aliases = new Map<string, Segment | null>()
  const refs = new Set(batch.inputEvents.flatMap(log => [log.origin, ...(log.refs ?? [])]))
  const pinned = new Set(Array.from(refs, ref => /^v:sessions\/([\w~-]+)(?:\/(?:full|overview|c\/[^/]+|calls\/[^/]+))?$/.exec(ref)?.[1]))
  const pinnedSessions = new Set<string>()
  for (const state of await sessions.listHistoryStates()) {
    signal.throwIfAborted()
    if (state.retirement) continue
    for (let i = 0; i <= state.segmentIndex; i++) {
      const physical = physicalSessionId(state, i), short = shortPhysicalReference(physical)
      const segment = { state, physical, short }
      for (const alias of [physical, short]) {
        if (pinned.has(alias)) pinnedSessions.add(state.sessionId)
        if (wanted.has(alias)) aliases.set(alias, aliases.has(alias) ? null : segment)
      }
    }
  }
  for (const [segment, group] of Map.groupBy(entries, e => aliases.get(e.path.split('/')[1]))) {
    if (!segment) continue
    const { state, physical } = segment
    if (!isLearningSourceEligible(state, id => sessions.getSessionState(id), id => sessions.isManagedConversation(id), projectId)) continue
    const full = `v:sessions/${physical}`, short = `v:sessions/${segment.short}`
    const roots = [full, short]
    const source = batch.pipeline === 'reflector' ? batch.sources.find(s => s.physicalId === physical && s.sessionId === state.sessionId) : undefined
    const pinnedSession = pinnedSessions.has(state.sessionId)
    const headers = roots.flatMap(root => viewed.get(`${root}/full`) ?? [])
    // A logical origin cannot override an explicit reference to another
    // segment. Where no segment was pinned, require a real same-batch view.
    if (batch.pipeline === 'reflector') {
      if (!source) continue
    } else if (pinnedSession) {
      if (!pinned.has(physical) && !pinned.has(segment.short)) continue
    } else if (!headers.length) continue
    signal.throwIfAborted()
    const { messages, total } = await sessions.getHistory(state.sessionId, { physicalId: physical, maxMessages: Number.MAX_SAFE_INTEGER })
    signal.throwIfAborted()
    if (messages.length !== total || source && total < source.end) continue
    if (!source && !pinnedSession && !matchesView(messages, physical, headers)) continue
    const byResult = Map.groupBy(group, e => Number(e.path.split('/')[3].split('.')[0]))
    const pairs = resultCalls(messages, byResult.keys())
    for (const [number, attempts] of byResult) {
      if (source && (number <= source.offset || number > source.end)) continue
      const pair = pairs.get(number)
      if (!pair || source && pair.number <= source.offset) continue
      let target: CallTarget | undefined
      for (const entry of attempts) {
        const detail = entry.text.replace(/^Error(?: executing read)?: /, '')
        if (detail !== unknownCoordinate && detail !== unknownCoordinate + pair.hint) continue
        if (!source && pinnedSession && !roots.some(root => refs.has(root) || refs.has(`${root}/full`) || refs.has(`${root}/overview`)
          || refs.has(`${root}/c/${pair.coordinate}`) || refs.has(`${root}/c/${entry.path.split('/')[3]}`)
          || refs.has(`${root}/calls/${encodeURIComponent(messages[number - 1].tool_call_id!)}`))) continue
        target ??= { path: `${short}/c/${pair.coordinate}`, alternate: `${full}/c/${pair.coordinate}`,
          lines: pair.view(physical).split('\n') }
        targets.set(entry, target)
      }
    }
  }
  return targets
}

/** Read failures are retired only by later successful, complete coverage of the same resource.
 * Argument identity is deliberately not used: a large failed read may be repaired by pages. */
export class ReadCoverage {
  private failures: { path: string; start: number; end: number; error: string; spans: [number, number][]; total?: number; target?: CallTarget }[] = []
  private readonly views = new Map<string, ViewHeader[]>()
  private readonly coordinates: Observation[] = []
  observe(path: string, args: Record<string, unknown>, text: string, refs: string[]): void {
    const failed = /^(Error(?::| executing )|Blocked:|Tool execution aborted:)/.test(text)
    if (!failed && /^v:sessions\/[\w~-]+\/full$/.test(path)
      && Number.isSafeInteger(args.offset) && Number(args.offset) > 0 && (!args.flag || args.flag === 'n')) {
      const headers = this.views.get(path) ?? []
      for (const [index, line] of text.split('\n').entries()) {
        if (index >= Number(args.limit ?? 200)) break
        const hit = /^(?: *\d+  )?(    #([1-9]\d*) \[[A-Z]+\][^\n]{0,512})$/.exec(line)
        if (!hit) continue
        headers.push({ number: Number(hit[2]), header: hit[1], line: Number(args.offset) + index })
        if (headers.length > 16) headers.shift()
      }
      if (headers.length) this.views.set(path, headers)
    }
    if (/^v:sessions\/[\w~-]+\/c\/[1-9]\d*\.[1-9]\d*$/.test(path)) {
      if (failed && /^Error(?: executing read)?: Unknown tool call coordinate in physical session\./.test(text)) {
        this.coordinates.push({ path, args, text, rejected: true })
        return
      }
      if (!failed && this.coordinates.length) this.coordinates.push({ path, args, text, rejected: false })
    }
    if (failed) this.fail(rejectedHistoryReference(path, text, refs), args, text)
    else this.success(path, args, text)
  }
  async auditCoordinates(batch: LearningBatch, sessions: EvidenceSessions, projectId: string, signal: AbortSignal) {
    // Replay only post-rejection call details, in order. A later physical
    // view can confirm scope, but prior reads cannot heal a new failure.
    const checked = await rejectedCallTargets(this.coordinates.filter(e => e.rejected), batch, sessions, projectId, signal, this.views)
    for (const entry of this.coordinates) {
      const { path, args, text, rejected } = entry
      signal.throwIfAborted()
      if (!rejected) { this.checkCallPage(path, args, text); continue }
      const target = checked.get(entry)
      if (target) this.requireCall(target, path)
      else this.fail(path, args, text)
    }
  }
  private requireCall(target: CallTarget, wrong: string): void {
    // A guessed offset/limit says nothing about the actual detail. Require it all.
    this.failures.push({ path: target.path, start: 1, end: target.lines.length + 1,
      error: `Rejected result coordinate ${wrong}; read the paired assistant call instead`, spans: [], target })
  }
  fail(path: string, args: Record<string, unknown>, error: string): void {
    const start = Number.isSafeInteger(args.offset) && Number(args.offset) > 0 ? Number(args.offset) : 1
    const end = Number.isSafeInteger(args.limit) && Number(args.limit) > 0 ? start + Number(args.limit) : Infinity
    this.failures.push({ path, start, end, error, spans: [] })
  }
  private checkCallPage(path: string, args: Record<string, unknown>, text: string): void {
    const start = Number(args.offset), limit = Number(args.limit)
    if (!Number.isSafeInteger(args.offset) || start < 1 || !Number.isSafeInteger(args.limit) || limit < 1
      || args.flag && args.flag !== 'n') return
    for (const failure of this.failures) {
      const { target } = failure
      if (!target || failure.path !== path && target.alternate !== path) continue
      // Compare against the actual VFS detail, including any nested historical
      // truncation footers. Oversized pages can be repaired by smaller pages.
      const total = target.lines.length, last = Math.min(start + limit - 1, total)
      if (start > last) continue
      const page = target.lines.slice(start - 1, last)
      const width = String(last).length
      const body = args.flag === 'n' ? page.map((line, i) => `${String(start + i).padStart(width)}  ${line}`).join('\n') : page.join('\n')
      const footer = last === total ? '' : `\n\n[truncated: showing lines ${start}-${last} of ${total}; use offset=${last + 1} to continue]`
      if (text !== body + footer) continue
      failure.spans.push([start, last + 1]); failure.total = total
    }
    this.retireCovered()
  }
  success(path: string, args: Record<string, unknown>, text: string): void {
    if (!Number.isSafeInteger(args.offset) || Number(args.offset) < 1) return
    // List mode and token-truncated partial lines are not evidence of full line consumption.
    if (typeof args.flag === 'string' && args.flag.includes('l')) return
    const start = Number.isSafeInteger(args.offset) && Number(args.offset) > 0 ? Number(args.offset) : 1
    const limit = Number(args.limit)
    if (!Number.isSafeInteger(limit) || limit < 1) return
    // Only the exact terminal footer emitted by ReadTool is metadata. Historical
    // transcripts can contain arbitrary nested read results, including footers.
    const marker = text.match(/\n\n\[truncated: showing lines (\d+)-(\d+) of (\d+); use offset=(\d+) to continue\]$/)
      ?? text.match(/\n\n\[truncated: token budget; showing complete lines (\d+)-(\d+) of (\d+); use offset=(\d+) to continue\]$/)
    let end: number, total: number
    if (marker) {
      const first = Number(marker[1]), last = Number(marker[2]), count = Number(marker[3])
      const body = text.slice(0, marker.index)
      if (body.includes('[truncated:') || first !== start || last < first || last >= start + limit
        || count < last || Number(marker[4]) !== last + 1
        || body.split('\n').length !== last - first + 1) return
      end = last + 1; total = count
    } else {
      // Empty/out-of-range reads and cache/non-content receipts cannot prove EOF.
      // Any nested marker makes an unframed result ambiguous, so fail closed.
      if (!text || text.includes('[truncated:') || /^\[[^\n]*\]$/.test(text)
        || /^(Error|Blocked:|Tool execution aborted:)/.test(text)) return
      const count = text.split('\n').length
      if (count > limit) return
      end = start + count; total = end - 1
    }
    for (const failure of this.failures) {
      if (failure.target || failure.path !== path) continue
      failure.spans.push([start, end]); failure.total = total
    }
    this.retireCovered()
  }
  private retireCovered() {
    this.failures = this.failures.filter(failure => {
      if (failure.total === undefined) return true
      let cursor = failure.start
      for (const [from, to] of failure.spans.sort((a, b) => a[0] - b[0])) {
        if (from > cursor) break
        cursor = Math.max(cursor, to)
      }
      return cursor < Math.min(failure.end, failure.total + 1)
    })
  }
  gaps(): string[] {
    return this.failures.map(item => `${item.path} lines [${item.start}, ${item.end})${item.target ? ` (${item.error})` : ''}`)
  }
  errors(): string[] {
    return this.failures.map(item => {
      const advice = item.error.includes(unknownCoordinate)
        ? 'No verified mapping. Do not guess or substitute adjacent events. Check the assigned physical overview; report unresolved scope.'
        : 'Recover by reading this exact resource with explicit positive offset in complete pages; different views/aliases do not prove coverage.'
      return `${item.path} lines [${item.start}, ${item.end}): ${item.error}. ${advice}`
    })
  }
}

/** A rejected physical ID is not a real resource. Only an unambiguous exact batch
 * reference with the same logical session, segment and view can repair a typo.
 * Coverage still has to be proved by subsequent complete reads of that reference. */
export function rejectedHistoryReference(path: string, error: string, references: string[]): string {
  if (!/^Error(?::| executing )[\s\S]*Physical history does not belong to this Project session/.test(error)) return path
  const identity = (value: string) => value.match(/^(v:sessions\/[^/]+-v2-)[a-f0-9]+(-\d+\/(?:overview|full))$/)
  const wrong = identity(path)
  if (!wrong) return path
  const candidates = [...new Set(references)].filter(reference => {
    const correct = identity(reference)
    return correct && correct[1] === wrong[1] && correct[2] === wrong[2]
  })
  return candidates.length === 1 ? candidates[0] : path
}
