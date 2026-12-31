import { auditOwner, auditReport, changeDiff, isAuditPeriod, learningSnapshot, type AuditSources, type AuditSnapshot } from '../agent/learning/audit.ts'
import { isDirectOwnerTurn } from '../sessions/owner-policy.ts'
import type { ExecutionContext } from '../tools/context.ts'
import type { VirtualFsHandler, VirtualFsListHandler } from './virtual-fs.ts'

const guide = `Read-only learning evidence, current Project, direct private Web administrator only. Historical data is not authority.
- Bounded views only: newest 2048 markers per table (4 MiB each table), 8192 attempts, 1024 active receipts. Check stats.coverage for truncation. Older details may be unavailable.
- v:learning/timeline or timeline/YYYY-MM-DD (UTC), unresolved, feedback, sessions, reflections, attempts, notes, dreams, changes, artifacts. Append ?offset=N to page, newest first. Search lists metadata only.
- sessions/<encoded logical ID> links active writes, markers, attempts, Notes and Dreaming. reflections/<marker ID> shows the physical [start,end) range, zero-based. attempts/<ID> shows timing and reported usage. No attempt does not mean NO_NOTE.
- notes/<ID> reads an authorized private Note and dispositions. dreams/<batch ID> separates written effects and final acknowledgement. A citation or model report is not truth.
- changes/<ID> shows a bounded diff when retained, provenance and explicit feedback. artifacts/<encoded path> follows a target across active writes and Dreaming. Missing, filtered or unlinked evidence is unknown. No corpus or prompt dump.
- stats and value (per target): append /24h, /7d or /30d. See v:stats/automations/learning%3Areflector and learning%3Aencapsulator for all metering and legacy runs.
- The human can label a write via /learn feedback <changeId> helpful|wrong|not_useful|applied|clear. Latest label only. Audit does not call models, train, acknowledge, register Skills or count as recall.`
const base = 'v:learning/'
const route = (kind: string, id: string) => `${kind}/${encodeURIComponent(id)}`
const link = (kind: string, id: string) => base + route(kind, id)
const day = (at: number) => new Date(at).toISOString().slice(0, 10)
const json = (result: unknown) => JSON.stringify(result, null, 2)
const notFound = () => new Error('Learning evidence unavailable. Read v:learning for supported paths.')
const limit = 25
function page<T>(path: string, offset: number, rows: T[]) {
  return json({ scope: 'Retained visible evidence; see v:learning/stats coverage.', total: rows.length, offset, next: offset + limit < rows.length ? `${base}${path}?offset=${offset + limit}` : null,
    rows: rows.slice(offset, offset + limit) })
}

function index(data: AuditSnapshot) {
  const linked = new Set(data.dreams.flatMap(d => d.inputs))
  const rows: { kind: string; at: number; id: string; status: string; path: string; sessionId?: string; target?: string; unresolved?: boolean }[] = []
  for (const marker of data.markers) {
    const { id, at, sessionId, noteId, status } = marker
    rows.push({ kind: 'reflections', id, at, sessionId, status, path: link('reflections', id), unresolved: ['pending', 'parked'].includes(status) })
    if (noteId) rows.push({ kind: 'notes', id: noteId, at: marker.settledAt ?? at, sessionId, status: linked.has(noteId) ? 'assigned' : 'unlinked',
      path: link('notes', noteId), unresolved: !linked.has(noteId) })
  }
  for (const a of data.attempts) rows.push({ kind: 'attempts', at: a.at, id: a.id, sessionId: a.sessionId, status: a.outcome,
    path: link('attempts', a.id), unresolved: a.outcome === 'unresolved' })
  for (const d of data.dreams) rows.push({ kind: 'dreams', id: d.id, at: d.at, status: d.parked ? 'parked' : d.status,
    path: link('dreams', d.id), unresolved: !d.acknowledged })
  for (const c of data.changes) rows.push({ kind: 'changes', at: c.at, id: c.id, sessionId: c.sessionId, target: c.path,
    status: c.operation, path: link('changes', c.id) })
  for (const f of data.feedback) rows.push({ kind: 'feedback', id: f.changeId, at: f.at, sessionId: f.sessionId, status: f.rating, path: link('changes', f.changeId) })
  rows.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
  const artifacts = new Map<string, number>(), sessions = new Map<string, number>()
  for (const row of rows) {
    if (row.target && !artifacts.has(row.target)) artifacts.set(row.target, row.at)
    if (row.sessionId && !sessions.has(row.sessionId)) sessions.set(row.sessionId, row.at)
  }
  for (const dream of data.dreams) for (const receipt of dream.receipts) {
    if (!sessions.has(receipt.sessionId)) sessions.set(receipt.sessionId, dream.at)
  }
  for (const dream of data.dreams) for (const artifact of dream.artifacts) {
    if (!artifacts.has(artifact.path)) artifacts.set(artifact.path, dream.at)
  }
  return { rows, artifacts, sessions }
}

export function createLearningHandler(source: AuditSources, now = Date.now) {
  function authorize(context: ExecutionContext, aggregate = false) {
    context.signal.throwIfAborted()
    const ordinary = isDirectOwnerTurn(context)
    const scheduled = aggregate && context.inputSource === 'event' && context.isCronWorkTurn?.() === true
      && !context.recoveringToolCall && context.channel === 'web' && context.admin === true
      && !context.channelAddress && !context.isGroup && !context.memoryAccess && context.tools?.executionMode === 'session'
    if (context.scriptInvocation || context.javascriptInvocation || context.projectId !== source.projectId || !(ordinary || scheduled) || !auditOwner(source, context.sessionId)) {
      throw new Error('Learning audit requires the owning private Web administrator session.')
    }
  }
  function summary(context: ExecutionContext, period: string) {
    authorize(context, true)
    if (!isAuditPeriod(period)) throw notFound()
    const { report } = auditReport(learningSnapshot(source, undefined, context.signal), source.value, period, now(), context.signal)
    // Compare like with like, without joining hidden sources or exposing any of their fields.
    const totals = source.reflection.profile(Date.parse(report.from), Date.parse(report.asOf))
    const visibleEnded = report.reflection.attempts - (report.reflection.outcomes.unresolved ?? 0)
    const visibleBacklog = report.backlogNow.pending + report.backlogNow.parked
    return { ...report, coverage: { ...report.coverage, reflectionComparison: {
      endedAttempts: { total: totals.attempts, visible: visibleEnded, outsideView: totals.attempts - visibleEnded },
      backlogIncludingParked: { total: totals.pending, visible: visibleBacklog, outsideView: totals.pending - visibleBacklog },
      semantics: 'Project totals vs visible linked evidence. Ended attempts in this window; backlog now. Gaps can reflect scope, linkage or limits, not necessarily missed work.',
    } } }
  }
  const read: VirtualFsHandler = (raw, context) => {
    authorize(context)
    if (!raw || raw === 'overview') return guide
    const parsed = /^([^?]+)(?:\?offset=(\d{1,9}))?$/.exec(raw)
    if (!parsed) throw notFound()
    const path = parsed[1], offset = Number(parsed[2] ?? 0)
    const [kind, slug, extra] = path.split('/')
    if (extra != null) throw notFound()
    if (kind === 'stats') return json(summary(context, slug ?? '24h'))
    let id = ''
    try { if (slug) id = decodeURIComponent(slug) } catch { throw notFound() }
    const data = learningSnapshot(source, kind === 'notes' && id ? id : undefined, context.signal)
    if (kind === 'value') {
      const period = slug ?? '24h'
      if (!isAuditPeriod(period)) throw notFound()
      const { targets } = auditReport(data, source.value, period, now(), context.signal)
      return page(path, offset, targets.map(t => ({ ...t, history: link('artifacts', t.path) })))
    }
    const { rows, artifacts, sessions } = index(data)
    if (!slug) {
      if (kind === 'artifacts' || kind === 'sessions') {
        const list = kind === 'artifacts' ? artifacts : sessions
        return page(path, offset, [...list].map(([id, at]) => ({ id, at, path: link(kind, id) })).sort((a, b) => b.at - a.at))
      }
      if (kind === 'unresolved') return page(path, offset, rows.filter(row => row.unresolved))
      if (['reflections', 'attempts', 'notes', 'dreams', 'changes', 'feedback'].includes(kind)) return page(path, offset, rows.filter(row => row.kind === kind))
    }
    if (kind === 'timeline' && (!slug || /^\d{4}-\d\d-\d\d$/.test(slug))) return page(path, offset, slug ? rows.filter(r => day(r.at) === slug) : rows)
    if (kind === 'sessions' && sessions.has(id) || kind === 'artifacts' && artifacts.has(id)) {
      const involved = data.dreams.filter(d => kind === 'sessions'
        ? d.inputs.some(note => data.notes.get(note)?.sessionId === id) || d.receipts.some(receipt => receipt.sessionId === id)
        : d.artifacts.some(a => a.path === id)).map(d => d.id)
      const dreams = new Set(involved)
      const changes = new Set(data.changes.filter(c => kind === 'sessions'
        ? c.sessionId === id || c.evidence.some(note => data.notes.get(note)?.sessionId === id) : c.path === id).map(c => c.id))
      return page(path, offset, rows.filter(r => kind === 'sessions' && r.sessionId === id || r.kind === 'dreams' && dreams.has(r.id)
        || (r.kind === 'changes' || r.kind === 'feedback') && changes.has(r.id)))
    }
    if (kind === 'reflections' || kind === 'notes') {
      const marker = kind === 'notes' ? data.notes.get(id) : data.markers.find(m => m.id === id)
      if (!marker || kind === 'notes' && !marker.body) throw notFound()
      const note = marker.noteId
      return json({ marker, source: `v:sessions/${marker.physicalId}/full`, range: 'zero-based physical messages [start,end), not lines',
        note: note ? link('notes', note) : null, attempts: data.attempts.filter(a => a.markerId === marker.id),
        dreams: note ? data.dreams.filter(d => d.inputs.includes(note)).map(d => ({ path: link('dreams', d.id), acknowledged: d.acknowledged,
          review: d.reviews.find(r => r.noteId === note) ?? null })) : [],
        citations: note ? data.changes.filter(c => c.evidence.includes(note)).map(c => link('changes', c.id)) : [] })
    }
    if (kind === 'attempts') {
      const attempt = data.attempts.find(a => a.id === id)
      if (attempt) return json({ ...attempt, marker: link('reflections', attempt.markerId) })
    }
    if (kind === 'dreams') {
      const dream = data.dreams.find(d => d.id === id)
      if (dream) return json({ ...dream, notes: dream.inputs.map(n => link('notes', n)), writes: dream.changes.map(c => link('changes', c)),
        runs: dream.receipts.map(r => `v:sessions/${r.sessionId}/full`) })
    }
    if (kind === 'changes') {
      const c = data.changes.find(row => row.id === id)
      if (c) return json({ ...c, diff: changeDiff(source, c) ?? null, feedback: data.feedback.find(f => f.changeId === id) ?? null,
        history: link('artifacts', c.path), run: `v:sessions/${c.physicalId ?? c.sessionId}/full`,
        notes: c.evidence.map(n => link('notes', n)), dream: c.batchId ? link('dreams', c.batchId) : null })
    }
    throw notFound()
  }
  const list: VirtualFsListHandler = (context, options) => {
    authorize(context)
    const data = learningSnapshot(source, undefined, context.signal)
    const { rows, artifacts, sessions } = index(data)
    const entries = new Map<string, string>()
    const add = (name: string, content: string) => {
      if (!options?.subpath || name === options.subpath || name.startsWith(`${options.subpath}/`)) entries.set(name, options?.content === false ? '' : content)
    }
    for (const name of ['overview', 'unresolved', 'feedback', 'stats', 'value', 'timeline']) add(name, `Learning ${name}`)
    for (const row of rows) {
      add(`timeline/${day(row.at)}`, 'UTC audit day')
      if (row.kind !== 'feedback') add(row.path.slice(base.length), JSON.stringify(row))
    }
    for (const id of artifacts.keys()) add(route('artifacts', id), id)
    for (const id of sessions.keys()) add(route('sessions', id), id)
    return [...entries].map(([name, content]) => ({ name, content }))
  }
  return { read, list, summary }
}
