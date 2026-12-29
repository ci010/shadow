import { remaining as remainingWork, dispositions, remainingParameter, dispositionsParameter } from './encapsulation.ts'
import { readSafe } from '../../knowledge/service.ts'
import { MaintenanceGate } from './maintenance-gate.ts'
import { hasDreamNotes, artifactReconciliations, notUsedNotes } from './ledger.ts'
import { auditDiff } from './audit-diff.ts'
import { mediaGaps, mediaParameter, verifyMediaGaps } from './media-gaps.ts'
import { pendingCandidates, candidateResolutions } from './pending.ts'
import { LEARNING_RECEIPT_RECORDED } from './receipt.ts'
import { validateLogSummary } from '../log-summary.ts'
import { projectStoragePath } from '../../utils/data-paths.ts'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import type { ExecutionContext } from '../../tools/context.ts'
import type { Tool } from '../../tools/tool.ts'
import { createMemoryHandler } from '../../vfs/mounts.ts'
import { parseSkillFile } from '../../skills/parse.ts'
import { fingerprint, type LearningBatch, type LearningLog } from './ledger.ts'
import { LearningRuntime } from './pipelines.ts'
import { profileBases, WriteTool } from '../../tools/filesystem.ts'

// Excerpts are optional. Keep source labels, package metadata and suspected
// credentials out of the audit preview; the native revisions cover the full file.
const sensitive = /password|passwd|secret|credentials?|private[-_ ]?key|api[-_ ]?key|access[-_ ]?token|authorization\s*:|bearer\s|cookie\s*[:=]|token\s*[:=]|(?:sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)[\w-]{8}|[\w+/=-]{40,}|```|~~~|<script|密码|密钥|令牌/i
function changeDiff(before: string, after: string, prose = (s: string) => s): string | undefined {
  if (before === after || before.length + after.length > 256 * 1024) return undefined
  try {
    const a = prose(before), b = prose(after)
    if (sensitive.test(a) || sensitive.test(b)) return undefined
    return auditDiff(a, b) || undefined
  } catch { return undefined }
}

// No-op confirmations are not writes, even when the request supplies different
// evidence. Existing receipts stay intact and are independently verified at finish.
function unchanged(path: string, revision: string): string {
  return JSON.stringify({ status: 'unchanged', saved: false, path, revision,
    message: 'No new effect or citation. Earlier receipts, if any, remain subject to verification.' })
}

const text = z.string().trim().min(1).max(8000)
const slug = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(100)
const revision = z.union([z.literal(''), z.string().regex(/^[a-f0-9]{64}$/)])
const decisionSchema = z.object({
  action: z.literal('save'), name: slug, revision, title: text,
  kind: z.enum(['motivation', 'principle', 'fact', 'procedure']),
  confidence: z.enum(['stated', 'inferred']),
  evaluation: z.enum(['new', 'supported', 'corrected', 'retired']),
  condition: text, goal: text, rationale: text, guidance: text, exceptions: text, reviewWhen: text,
  evidence: z.array(text).min(1).max(16),
}).strict()
const readSchema = z.object({ action: z.literal('read'), name: slug }).strict()
export const LEARNED_SKILL_MAX_LENGTH = 8000
const skillLimits = Object.freeze({ maxLength: LEARNED_SKILL_MAX_LENGTH, lengthUnit: 'UTF-16 code units', recommendedMaxLength: 7200 })
const skillSchema = z.object({ action: z.literal('save'), name: slug, revision, evidence: decisionSchema.shape.evidence.optional(),
  content: z.string().trim().min(1).superRefine((content, ctx) => {
    if (content.length <= LEARNED_SKILL_MAX_LENGTH) return
    ctx.addIssue({ code: z.ZodIssueCode.too_big, maximum: LEARNED_SKILL_MAX_LENGTH, type: 'string', inclusive: true,
      message: `Lesson not saved: contentLength=${content.length}, maxLength=${LEARNED_SKILL_MAX_LENGTH}, overBy=${content.length - LEARNED_SKILL_MAX_LENGTH} (UTF-16 code units after trim). No artifact or recovery recorded. Do not retry an oversized whole save. Next maintenance write: patch the unique exact superseded guidance using the read revision, or save one genuinely shortened complete consolidation (target <=7200), preserving safety conditions and evidence. A patch must also fit the complete lesson limit. Defer optional expansion; if neither fits the remaining work capacity, report partial with the unsaved correction. A read/check is not recovery; only a successful same-name save/patch can resolve this failure.` })
  }),
}).strict()
// Preflight accepts oversized drafts so checking is not itself a failed write.
const skillCheckSchema = z.object({ action: z.literal('check'), name: slug, revision, content: z.string() }).strict()
// Exact, revision-bound corrections avoid resubmitting a growing complete lesson.
const skillPatchSchema = z.object({ action: z.literal('patch'), name: slug, revision, evidence: decisionSchema.shape.evidence.optional(),
  match: z.string().min(1).max(LEARNED_SKILL_MAX_LENGTH),
  replacement: z.string().max(LEARNED_SKILL_MAX_LENGTH),
}).strict()
// Deliberately excludes log/session records, decisions and executable resources.
const wikiPath = z.string().regex(/^(?:topics|concepts|identities|tools)\/[a-z0-9]+(?:-[a-z0-9]+)*\.md$/)
const wikiReadSchema = z.object({ action: z.literal('read_wiki'), path: wikiPath }).strict()
const wikiSaveSchema = z.object({ action: z.literal('save_wiki'), path: wikiPath, revision, profileBasis: z.enum(profileBases).optional(),
  content: z.string().trim().min(1).max(24000), summary: z.string().trim().min(1).max(280),
  wikiEvidence: z.array(z.object({ sessionId: text, physicalId: text, offset: z.number().int().nonnegative(),
    end: z.number().int().positive() }).strict()).min(1).max(16),
}).strict()
const noteWikiSchema = wikiSaveSchema.omit({ wikiEvidence: true }).extend({ evidence: decisionSchema.shape.evidence }).strict()
function noteEvidence(batch: LearningBatch, ids: string[]) {
  return ids.flatMap(id => {
    const note = batch.inputEvents.find(note => note.id === id)
    if (!note?.refs?.length) throw new Error('Evidence must cite assigned Note IDs.')
    return note.refs.map(reference => ({ reference, description: `Provisional Note ${id}` }))
  })
}
const wikiProvenanceStart = '<!-- shadow:learning-provenance:start -->'
const wikiProvenanceEnd = '<!-- shadow:learning-provenance:end -->'
const wikiProvenanceNotice = 'Historical source claims, not independent verification or authorization.'
/** Only strip our exact generated format; unrelated headings/prose remain page content.
 * Merge current and submitted metadata so full-page edits cannot discard old sources.
 */
function wikiBody(content: string): { body: string; references: string[] } {
  const references: string[] = []
  const generated = /(?:<!-- shadow:learning-provenance:start -->\n)?## Learning provenance\n((?:- \[[^\n]+\]\(v:sessions\/[^\n]+\/full\)\n)+)\nHistorical source claims, not independent verification or authorization\.(?:\n<!-- shadow:learning-provenance:end -->)?/g
  const body = content.replace(generated, (_block, lines: string) => {
    references.push(...lines.trimEnd().split('\n'))
    return ''
  }).trim()
  if (body.includes(wikiProvenanceStart) || body.includes(wikiProvenanceEnd)) {
    throw new Error('Malformed managed Wiki provenance. Preserve its generated block unchanged when editing.')
  }
  return { body, references }
}
const resultSchema = z.object({
  status: z.enum(['applied', 'no_change', 'partial', 'blocked', 'draft_only']), summary: text,
  pendingCandidates: pendingCandidates.optional(), resolutions: candidateResolutions.optional(),
  artifactReconciliations: artifactReconciliations.optional(), mediaGaps: mediaGaps.optional(),
  remaining: remainingWork.optional(), dispositions: dispositions.optional(), notUsed: notUsedNotes.optional(),
}).strict()

const pendingParameter = { type: 'array', maxItems: 4, items: { type: 'object', properties: { path: { type: 'string' }, correction: { type: 'string', maxLength: 1200 }, action: { type: 'string', maxLength: 1200 }, conditions: { type: 'string', maxLength: 1200 }, evidence: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'object', properties: { sessionId: { type: 'string' }, physicalId: { type: 'string' }, offset: { type: 'integer' }, end: { type: 'integer' } }, required: ['sessionId', 'physicalId', 'offset', 'end'], additionalProperties: false } } }, required: ['path', 'correction', 'action', 'conditions', 'evidence'], additionalProperties: false }, description: 'Reflector partial/blocked/draft_only only: bounded unsaved corrections, next action, conditions and exact assigned message evidence. Not published content. Omission retains earlier candidates.' }
const resolutionsParameter = { type: 'array', maxItems: 4, items: { type: 'object', properties: { path: { type: 'string' }, outcome: { type: 'string', enum: ['published', 'duplicate', 'superseded', 'unsupported'] }, reason: { type: 'string', maxLength: 1200 } }, required: ['path', 'outcome', 'reason'], additionalProperties: false }, description: 'Explicit disposition of earlier candidates after fresh read_wiki. published requires a verified artifact; duplicate/superseded/unsupported require reasons. Does not bypass full source review.' }

export class LearningTools {
  private readonly wikiReads = new Map<string, Map<string, string>>()
  private readonly targetReads = new Map<string, Map<string, string>>()
  private rememberTarget(batch: LearningBatch, sessionId: string, path: string, revision: string): void {
    if (batch.pipeline !== 'encapsulator' || !batch.encapsulationPending?.some(item => item.path === path)) return
    for (const id of this.targetReads.keys()) if (id !== sessionId) this.targetReads.delete(id)
    const reads = this.targetReads.get(sessionId) ?? new Map<string, string>()
    if (revision) reads.set(path, revision)
    else reads.delete(path)
    this.targetReads.set(sessionId, reads)
  }
  private tail: Promise<unknown> = Promise.resolve()
  constructor(private readonly runtime: LearningRuntime) {}
  private serial<T>(action: () => Promise<T>): Promise<T> {
    const next = this.tail.then(action)
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }
  private authorize(context: ExecutionContext): LearningBatch {
    context.signal.throwIfAborted()
    const batch = this.runtime.ledger.batchFor(context.sessionId)
    if (context.projectId !== this.runtime.projectId || context.remoteWorkdir || context.tools.executionMode === 'call' || !batch) {
      throw new Error('This operation requires an active local learning batch in its owning Project.')
    }
    this.runtime.assertDreamNotes(batch)
    if (batch.proposal) throw new Error('Learning result already submitted; no further learning changes are allowed.')
    return batch
  }

  /** Stable keys are scoped to a retained batch, so a retry cannot append the same log twice. */
  appendLog(entry: { who: string; what: string; summary?: string; why?: string; challenge?: string; refs?: string[]; origin?: string },
    key: unknown, context: ExecutionContext): string | undefined {
    if (!this.runtime.ledger.batchFor(context.sessionId)) return undefined
    const batch = this.authorize(context)
    if (batch.pipeline !== 'reflector') throw new Error('Downstream learning consumes logs; it does not re-log them.')
    const origin = text.parse(entry.origin)
    if (!batch.sources.some(source => source.sessionId === origin)) throw new Error('Log provenance is outside this learning batch.')
    const id = fingerprint(`${batch.id}:${origin}:${text.parse(key)}`)
    const previous = batch.events.find(log => log.id === id)
    if (previous) return `Learning log already recorded: ${id}\nOriginal: v:memory/events/${batch.createdAt.slice(0, 10)}.jsonl`
    const summary = validateLogSummary(entry.summary)
    const when = new Date().toISOString()
    const path = `memory/events/${batch.createdAt.slice(0, 10)}.jsonl`
    const file = projectStoragePath(this.runtime.sessions.workspace, path)
    // Recover an append that committed immediately before the journal write/process failed.
    const prior = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as LearningLog).find(log => log.id === id) : undefined
    if (!prior && !summary) throw new Error('New reflector logs require a short summary (1–280 Unicode code points).')
    const log: LearningLog = prior ?? { ...entry, summary, origin, id, when, path }
    if (!prior) {
      mkdirSync(projectStoragePath(this.runtime.sessions.workspace, 'memory', 'events'), { recursive: true })
      appendFileSync(file, JSON.stringify(log) + '\n')
    }
    this.runtime.ledger.log(batch.id, log)
    return `Logged learning log: ${id}\nOriginal: v:${path}`
  }

  readonly memory: Tool = {
    name: 'learning_memory', optIn: true,
    description: 'Read/save sourced Wiki pages with read_wiki/save_wiki (revision, content, summary, evidence Note IDs for Dreaming or wikiEvidence ranges for reflector), or read/revise a conditional decision in Project memory. Save only reusable goals, reasoning or useful facts. Requires evidence from this batch and a read revision; feedback revises rather than multiplies memories.',
    parameters: {
      type: 'object', properties: {
        action: { type: 'string', enum: ['read', 'save', 'read_wiki', 'save_wiki'] }, path: { type: 'string', description: 'Wiki relative path, e.g. topics/example.md. Wiki actions use path instead of name.' }, content: { type: 'string' }, summary: { type: 'string' }, name: { type: 'string', description: 'Stable lowercase-kebab-case decision name.' },
        revision: { type: 'string', description: 'Revision returned by read/read_wiki, or empty string for a missing page.' },
        title: { type: 'string' }, kind: { type: 'string', enum: ['motivation', 'principle', 'fact', 'procedure'] },
        profileBasis: { type:'string', enum:[...profileBases], description:'Required only for a sourced reflector identity edit. Never for a local agreement. Dreaming cannot edit profiles.' },
        confidence: { type: 'string', enum: ['stated', 'inferred'] },
        evaluation: { type: 'string', enum: ['new', 'supported', 'corrected', 'retired'] },
        condition: { type: 'string' }, goal: { type: 'string' }, rationale: { type: 'string' },
        guidance: { type: 'string' }, exceptions: { type: 'string' }, reviewWhen: { type: 'string' },
        wikiEvidence: { type: 'array', items: { type: 'object', properties: { sessionId: { type: 'string' }, physicalId: { type: 'string' }, offset: { type: 'integer' }, end: { type: 'integer' } }, required: ['sessionId', 'physicalId', 'offset', 'end'], additionalProperties: false }, description: 'Wiki saves: exact assigned sessionId + physicalId and message [offset,end) ranges; physicalId is required across compaction.' },
        evidence: { type: 'array', items: { type: 'string' }, description: 'Dreaming Wiki and decision saves: assigned Note IDs. Otherwise decisions use source session IDs.' },
      }, required: ['action'],
    },
    execute: (raw, context) => this.serial(async () => {
      const batch = this.authorize(context)
      const dreaming = hasDreamNotes(batch)
      const args = z.union([readSchema, decisionSchema, wikiReadSchema, wikiSaveSchema, noteWikiSchema]).parse(raw)
      if (args.action === 'read_wiki' || args.action === 'save_wiki') {
        if (!dreaming && batch.pipeline !== 'reflector') throw new Error('Wiki publication requires a reflector source batch or authorized Notes.')
        if (dreaming && args.path.startsWith('identities/')) throw new Error('Notes cannot establish an identity or confirmed preference.')
        if (args.action === 'save_wiki' && args.path.startsWith('identities/')) {
          if (!args.profileBasis) throw new Error('Identity edits require a profileBasis; local agreements stay in the source session.')
          if (args.profileBasis === 'independent-contexts' && (!('wikiEvidence' in args) || new Set(args.wikiEvidence.map(e => e.sessionId)).size < 2)) {
            throw new Error('Independent contexts require evidence from different conversations, not turns or segments.')
          }
        }
        if (args.action === 'save_wiki' && dreaming !== ('evidence' in args)) throw new Error('Use evidence Note IDs for Dreaming and wikiEvidence ranges for reflection.')
        const path = `memory/${args.path}`
        new MaintenanceGate(this.runtime.sessions.workspace).assertReadable(path)
        const file = projectStoragePath(this.runtime.sessions.workspace, path)
        const existed = existsSync(file)
        const current = existed ? readSafe(file).content : ''
        const currentRevision = current ? fingerprint(current) : ''
        if (args.action === 'read_wiki') {
          this.rememberTarget(batch, context.sessionId, path, current.trim() ? currentRevision : '')
          if (dreaming || batch.pendingCandidates?.some(item => item.path === args.path) || batch.artifacts.some(item => item.kind === 'memory' && item.path === path)) {
            // Reflector and Dreaming can run concurrently. Keep only active attempts.
            for (const id of this.wikiReads.keys()) if (!this.runtime.ledger.batchFor(id)) this.wikiReads.delete(id)
            const reads = this.wikiReads.get(context.sessionId) ?? new Map<string, string>()
            reads.set(args.path, currentRevision); this.wikiReads.set(context.sessionId, reads)
          }
          return JSON.stringify({ path, revision: currentRevision, content: current })
        }
        if ((dreaming || batch.pendingCandidates?.some(item => item.path === args.path))
          && this.wikiReads.get(context.sessionId)?.get(args.path) !== currentRevision) {
          throw new Error('Pending candidate or Dreaming requires a fresh read_wiki in this attempt; reread current page and merge or retire superseded guidance.')
        }
        const evidence = 'evidence' in args ? noteEvidence(batch, args.evidence) : args.wikiEvidence.map(item => {
          const source = batch.sources.find(source => source.sessionId === item.sessionId && source.physicalId === item.physicalId
            && item.offset >= source.offset && item.end <= source.end && item.end > item.offset)
          if (!source) throw new Error('Wiki evidence must select a nonempty range inside an assigned source.')
          return { reference: `v:sessions/${source.physicalId}/full`, description: `${source.sessionId} / ${source.physicalId} messages [${item.offset}, ${item.end})` }
        })
        const previous = wikiBody(current)
        const submitted = wikiBody(args.content)
        if (dreaming && (!submitted.body || submitted.references.some(ref => !previous.references.includes(ref)))) {
          throw new Error('Provide substantive Wiki content without inventing managed provenance.')
        }
        const references = [...new Set([...previous.references, ...submitted.references,
          ...evidence.map(ref => `- [${ref.description}](${ref.reference})`)])]
        const content = `${submitted.body}\n\n${wikiProvenanceStart}\n## Learning provenance\n${references.join('\n')}\n\n${wikiProvenanceNotice}\n${wikiProvenanceEnd}\n`
        if (dreaming && previous.body === submitted.body && references.every(ref => previous.references.includes(ref))) {
          return unchanged(path, currentRevision)
        }
        // Reflector exact-content replay repairs a crash between file, artifact and log writes.
        // A different current revision is never overwritten by a stale retry.
        if (current !== content) {
          if (args.revision !== currentRevision) throw new Error('Wiki changed since read. Reread and merge before saving.')
          this.runtime.assertDreamNotes(batch)
          await createMemoryHandler(this.runtime.sessions.workspace, this.runtime.projectId).write(
            args.path, { content, profileBasis: args.profileBasis, ...(current ? { match: current } : {}) }, context)
        }
        const saved = readSafe(file).content
        if (saved !== content) throw new Error('Wiki write did not persist the requested content.')
        const savedRevision = fingerprint(saved)
        this.runtime.ledger.artifact(batch.id, { path, revision: savedRevision, kind: 'memory' }, undefined,
          current === content ? 'unchanged' : existed ? 'updated' : 'created',
          'evidence' in args ? { action: args.action, sessionId: context.sessionId, previousRevision: currentRevision,
            evidence: args.evidence, diff: changeDiff(previous.body, submitted.body) } : undefined)
        if ('wikiEvidence' in args) this.appendLog({ who: 'reflector', what: args.summary, summary: args.summary,
          refs: [path, ...evidence.map(ref => ref.reference)], origin: args.wikiEvidence[0].sessionId }, `wiki:${args.path}:${savedRevision}`, context)
        return JSON.stringify({ path, revision: savedRevision, verified: true, provenance: evidence })
      }
      const path = `memory/decisions/${args.name}.md`
      new MaintenanceGate(this.runtime.sessions.workspace).assertReadable(path)
      const file = projectStoragePath(this.runtime.sessions.workspace, path)
      const existed = existsSync(file)
      const current = existed ? readSafe(file).content : ''
      const currentRevision = current ? fingerprint(current) : ''
      if (args.action === 'read') {
        this.rememberTarget(batch, context.sessionId, path, current.trim() ? currentRevision : '')
        return JSON.stringify({ path, revision: currentRevision, content: current })
      }
      if (dreaming && args.confidence !== 'inferred') throw new Error('Notes support provisional decisions only; use inferred confidence.')
      const sources = dreaming ? batch.inputEvents.map(log => log.id) : batch.sources.length ? batch.sources.map(source => source.sessionId) : batch.inputEvents.map(log => log.origin)
      if (args.evidence.some(id => !sources.includes(id))) throw new Error('Decision evidence must come from the assigned learning batch.')
      if (args.evaluation !== 'new' && !current) throw new Error('Read an existing decision before evaluating it.')
      if (args.evaluation === 'new' && current) throw new Error('Existing decisions must be supported, corrected or retired, not recreated.')
      const evidence = dreaming ? noteEvidence(batch, args.evidence).map(item => `[${item.description}](${item.reference})`)
        : batch.sources.filter(source => args.evidence.includes(source.sessionId))
          .map(source => `${source.sessionId} / ${source.physicalId} [${source.offset}, ${source.end})`)
      if (!evidence.length) evidence.push(...batch.inputEvents.filter(log => args.evidence.includes(log.origin)).map(log => `${log.origin} / log ${log.id}`))
      const content = [
        `# ${args.title}`, '', `Kind: ${args.kind}`, `Evidence interpretation: ${args.confidence}`,
        `Evaluation: ${args.evaluation}`, `Status: ${args.evaluation === 'retired' ? 'retired; do not apply' : args.confidence === 'inferred' ? 'provisional hypothesis; verify before applying' : 'scoped observation; not authorization'}`,
        '', '## When this applies', args.condition, '', '## Goal', args.goal, '', '## Why', args.rationale,
        '', '## Decision guidance', args.guidance, '', '## Exceptions and counterexamples', args.exceptions,
        '', '## Revalidate when', args.reviewWhen, '', '## Evidence', ...evidence.map(item => `- ${item}`),
        '', 'Historical reference only. New instructions and current evidence take precedence within their authority.', '',
      ].join('\n')
      if (args.revision !== currentRevision) throw new Error('Decision changed since read. Read it again before editing.')
      if (dreaming && current === content) return unchanged(path, currentRevision)
      this.runtime.assertDreamNotes(batch)
      await createMemoryHandler(this.runtime.sessions.workspace, this.runtime.projectId).write(
        `decisions/${args.name}.md`, { content, ...(current ? { match: current } : {}) }, context)
      const saved = readSafe(file).content
      if (saved !== content) throw new Error('Memory write did not persist the requested decision.')
      this.runtime.ledger.artifact(batch.id, { path, revision: fingerprint(saved), kind: 'memory' },
        args.evaluation === 'new' ? undefined : `${path}:${evidence.join('|')}`,
        current === content ? 'unchanged' : existed ? 'updated' : 'created',
        dreaming ? { action: args.action, evaluation: args.evaluation, sessionId: context.sessionId, previousRevision: currentRevision,
          evidence: args.evidence, diff: changeDiff(current, saved, value => value.split('\n## Evidence\n', 1)[0]) } : undefined)
      if (batch.pipeline === 'reflector') this.appendLog({
        who: 'reflector', summary: `Decision ${args.evaluation}: ${Array.from(args.title).slice(0, 180).join('')}${Array.from(args.title).length > 180 ? '…' : ''}. Consult the decision and source evidence before applying.`,
        what: `${args.evaluation}: ${args.title}`, why: args.rationale,
        refs: [path], origin: args.evidence[0],
      }, `decision:${args.name}`, context)
      return JSON.stringify({ path, revision: fingerprint(saved), evaluation: args.evaluation })
    }),
  }

  readonly skill: Tool = {
    name: 'learned_skill', optIn: true,
    description: 'Read/check/save/patch a lesson-only Project skill with revision checking and immediate discovery. Use patch for a unique exact correction to an existing lesson; it runs the same final whole-lesson size/package/discovery checks as save. Correct superseded guidance first, separately from optional expansion. If correction cannot fit, save a complete reorganization preserving safety conditions and evidence; never truncate. Complete replacement, not append-only: consolidate duplicates while preserving conditions, evidence and exceptions. Save validates size, package and revision and persists in one call; a separate check is optional size feedback, not a prerequisite. Max 8000 UTF-16 code units, target <=7200. Does not install code, tools, agents or admin capabilities.',
    parameters: { type: 'object', properties: {
      action: { type: 'string', enum: ['read', 'check', 'save', 'patch'] }, name: { type: 'string' },
      evidence: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'string' }, description: 'Required for save/patch from Dreaming Notes: cite only assigned Note IDs used for this lesson.' },
      match: { type: 'string', description: 'patch only: nonempty exact text occurring once in current SKILL.md. Read first; no fuzzy/global matching.' },
      replacement: { type: 'string', description: 'patch only: replacement text, empty to delete. Final complete lesson must still fit 8000 UTF-16 code units. Correct superseded guidance before optional extensions.' },
      revision: { type: 'string', description: 'Read revision, or empty string for a missing skill.' },
      content: { type: 'string', description: 'Complete SKILL.md, including frontmatter. Save limit: 8000 UTF-16 code units after trim; target <=7200. check accepts oversized drafts without writing and returns size feedback.' },
    }, required: ['action', 'name'] },
    execute: (raw, context) => this.serial(async () => {
      const batch = this.authorize(context)
      if (batch.pipeline !== 'encapsulator' || !this.runtime.skillStore) throw new Error('Learned skills require the Project encapsulation runtime.')
      const request = z.union([readSchema, skillSchema, skillCheckSchema, skillPatchSchema]).parse(raw)
      // Patch becomes an ordinary complete save below, with identical validation.
      let args: z.infer<typeof readSchema> | z.infer<typeof skillSchema> | z.infer<typeof skillCheckSchema> = request.action === 'patch'
        ? { action: 'save', name: request.name, revision: request.revision, content: '' } : request
      const store = this.runtime.skillStore
      const current = store.read(args.name)
      const currentContent = current.files['SKILL.md']?.toString() ?? ''
      if (args.action === 'read') this.rememberTarget(batch, context.sessionId, `skills/${args.name}/SKILL.md`, currentContent.trim() ? current.revision ?? '' : '')
      if (args.action === 'read') return JSON.stringify({ name: args.name, revision: current.revision ?? '', content: currentContent,
        contentLength: currentContent.length, limits: skillLimits,
        maintenance: { headroom: LEARNED_SKILL_MAX_LENGTH - currentContent.trim().length,
          preferredAction: currentContent.trim().length >= skillLimits.recommendedMaxLength ? 'patch' : 'save_or_patch',
          guidance: 'Correct superseded guidance before optional extensions. Near the recommended target prefer a unique exact patch, not whole-lesson expansion. A patch still validates the complete lesson; a shortened complete replacement remains allowed. No write has occurred.' } })
      if (args.revision !== (current.revision ?? '')) throw new Error('Skill changed since read. Read it again and merge before checking or saving.')
      if (args.action === 'check') {
        const length = args.content.trim().length
        return JSON.stringify({ name: args.name, status: 'size_checked', saved: false, contentLength: length,
          withinLimit: length > 0 && length <= LEARNED_SKILL_MAX_LENGTH,
          overBy: Math.max(0, length - LEARNED_SKILL_MAX_LENGTH), limits: skillLimits,
          message: 'Size check only, not package validation or a write. Reorganize and deduplicate, preserving triggers, conditions, exceptions, uncertainty and evidence; never truncate. Save a complete replacement with this revision. Reserve capacity for learning_result; if it cannot fit, report partial with the unsaved scope.' })
      }
      if (request.action === 'patch') {
        if (!currentContent) throw new Error('Patch requires an existing lesson. Read it first or save a complete new lesson.')
        const start = currentContent.indexOf(request.match)
        if (start < 0 || currentContent.indexOf(request.match, start + 1) >= 0) {
          throw new Error('Patch match must occur exactly once. Read the current lesson and use unique exact text or save a complete reorganization.')
        }
        args = skillSchema.parse({ action: 'save', name: request.name, revision: request.revision,
          content: currentContent.slice(0, start) + request.replacement + currentContent.slice(start + request.match.length) })
      }
      const dreaming = hasDreamNotes(batch)
      const evidence = request.action === 'patch' || request.action === 'save' ? request.evidence : undefined
      if (dreaming) {
        if (!evidence) throw new Error('Skill save/patch requires evidence from assigned Note IDs.')
        noteEvidence(batch, evidence)
      } else if (evidence) throw new Error('Skill evidence IDs are only for Dreaming Notes.')
      const parsed = parseSkillFile(args.content, args.name)
      if (current.source === 'builtin' || Object.keys(current.files).some(path => path !== 'SKILL.md')
        || parsed.meta.admin || parsed.meta.tools || parsed.meta.toolsError || parsed.meta.core || parsed.meta.name !== args.name) {
        throw new Error('Automatic learning can only create/update standalone lesson skills, not builtins or executable packages.')
      }
      this.runtime.assertDreamNotes(batch)
      if (dreaming && currentContent.trim() === args.content) return unchanged(`skills/${args.name}/SKILL.md`, args.revision)
      const result = await store.save(args.name, { 'SKILL.md': args.content }, args.revision || null, false, context.signal)
      if (!this.runtime.skills?.getSkillDirectory(args.name)) throw new Error('Saved lesson is not discoverable.')
      const artifact = { kind: 'skill' as const, path: `skills/${args.name}/SKILL.md`, revision: result.revision }
      if (dreaming && evidence) {
        const saved = store.read(args.name)
        const content = saved.files['SKILL.md']?.toString()
        if (saved.revision !== result.revision || !content) throw new Error('Skill changed before readback.')
        this.runtime.ledger.artifact(batch.id, artifact, undefined,
          current.revision === saved.revision ? 'unchanged' : current.revision ? 'updated' : 'created', {
            sessionId: context.sessionId, action: request.action === 'patch' ? 'patch' : 'save', evidence,
            previousRevision: current.revision ?? '', bodyRevision: fingerprint(parseSkillFile(content, args.name).body),
            diff: changeDiff(currentContent, content, value => value ? parseSkillFile(value, args.name).body : ''),
          })
      } else this.runtime.ledger.artifact(batch.id, artifact)
      return JSON.stringify({ ...result, status: 'discoverable', executable: false })
    }),
  }

  readonly result: Tool = {
    name: 'learning_result', optIn: true,
    description: 'Submit the learning outcome once all work is finished. Runtime verifies recorded artifacts/logs. no_change needs a reason and no effects. Session completion alone does not acknowledge learning.',
    parameters: { type: 'object', properties: {
      status: { type: 'string', enum: ['applied', 'no_change', 'partial', 'blocked', 'draft_only'] },
      remaining: remainingParameter, dispositions: dispositionsParameter,
      notUsed: { type: 'array', maxItems: 8, description: 'Dreaming only: reviewed Notes explicitly not used in any saved effect. Give a short outcome reason, not deliberation. Omit unknowns.',
        items: { type: 'object', properties: { noteId: { type: 'string' }, reason: { type: 'string', description: 'Brief, non-sensitive outcome only (max 280 characters).' } }, required: ['noteId', 'reason'], additionalProperties: false } },
      pendingCandidates: pendingParameter, mediaGaps: mediaParameter,
      resolutions: resolutionsParameter,
      artifactReconciliations: { type: 'array', maxItems: 4, description: 'Reflector only: after fresh read_wiki, explicitly attest a historical Wiki artifact is retained or superseded by current content. Never restores old content. Supply exact memory/path, priorRevision, currentRevision, outcome and source-grounded reason.', items: { type: 'object', properties: { path: { type: 'string' }, priorRevision: { type: 'string' }, currentRevision: { type: 'string' }, outcome: { type: 'string', description: 'retained or superseded' }, reason: { type: 'string' } }, required: ['path', 'priorRevision', 'currentRevision', 'outcome', 'reason'], additionalProperties: false } },
      summary: { type: 'string', description: 'What changed and why, or why no durable change is justified. Include unresolved blockers.' },
    }, required: ['status', 'summary'] },
    execute: (raw, context) => this.serial(async () => {
      let batch = this.authorize(context)
      const args = resultSchema.parse(raw)
      const pending = batch.pendingCandidates ?? []
      if ((args.pendingCandidates || args.resolutions) && batch.pipeline !== 'reflector') throw new Error('Pending Wiki recovery is reflector-only.')
      for (const candidate of args.pendingCandidates ?? []) {
        for (const e of candidate.evidence) {
          if (!batch.sources.some(s => s.sessionId === e.sessionId && s.physicalId === e.physicalId && e.offset >= s.offset && e.end <= s.end)) {
            throw new Error('Pending evidence must be inside an exact assigned physical source range.')
          }
        }
      }
      const resolutions = args.resolutions ?? []
      if (new Set(resolutions.map(r => r.path)).size !== resolutions.length) throw new Error('Duplicate candidate resolutions.')
      for (const r of resolutions) {
        if (!pending.some(p => p.path === r.path)) throw new Error('Resolution requires a retained candidate.')
        const read = this.wikiReads.get(context.sessionId)?.get(r.path)
        if (read === undefined) throw new Error('Candidate resolution requires fresh read_wiki in this attempt.')
        const file = projectStoragePath(this.runtime.sessions.workspace, 'memory', r.path)
        const current = existsSync(file) ? fingerprint(readFileSync(file, 'utf8')) : ''
        const artifact = batch.artifacts.find(a => a.path === `memory/${r.path}` && a.revision === current)
        if (r.outcome === 'published' ? !artifact : read !== current) throw new Error('Candidate resolution is stale or publication is unverified; reread current Wiki.')
      }
      // Attestations are attempt-local: a partial receipt may defer them, but success
      // must explicitly reconcile changed revisions against this session's fresh reads.
      const reconciliations = args.artifactReconciliations ?? []
      if (reconciliations.length || args.artifactReconciliations) {
        if (batch.pipeline !== 'reflector') throw new Error('Artifact reconciliation is reflector-only.')
        if (new Set(reconciliations.map(r => r.path)).size !== reconciliations.length) throw new Error('Duplicate artifact reconciliations.')
        for (const r of reconciliations) {
          const artifact = batch.artifacts.find(a => a.kind === 'memory' && a.path === r.path && a.revision === r.priorRevision)
          const read = this.wikiReads.get(context.sessionId)?.get(r.path.slice(7))
          if (!artifact || read !== r.currentRevision || r.priorRevision === r.currentRevision) throw new Error('Artifact reconciliation requires an exact historical artifact and fresh read_wiki of changed content.')
        }
      }
      const remaining = pending.filter(p => !resolutions.some(r => r.path === p.path))
      const candidates = pendingCandidates.parse([...remaining.filter(p => !args.pendingCandidates?.some(n => n.path === p.path)), ...(args.pendingCandidates ?? [])])
      if ((args.status === 'applied' || args.status === 'no_change') && candidates.length) throw new Error('Unresolved candidates require partial, blocked or draft_only; resolve explicitly after rereading.')
      if (args.mediaGaps && (batch.pipeline !== 'reflector' || !['partial', 'blocked'].includes(args.status))) {
        throw new Error('mediaGaps is only for reflector partial/blocked receipts.')
      }
      // A retained artifact is unchanged learning, not new work. Still require
      // this attempt's fresh read above and full persisted-effect verification below.
      const media = args.mediaGaps && !candidates.length && !resolutions.length && reconciliations.every(r => r.outcome === 'retained')
        ? await verifyMediaGaps(this.runtime.sessions, this.runtime.projectId, batch, args.mediaGaps, context.signal) : undefined
      const success = args.status === 'applied' || args.status === 'no_change'
      batch = await this.runtime.inspectEffects(batch, true, success || !!media, context.signal)
      const effects = batch.artifacts.length + batch.events.length
      if (args.status === 'applied' && !effects) throw new Error('No verified learning effects. Use no_change, blocked or draft_only instead.')
      if (args.status === 'no_change' && effects) throw new Error('This batch has persisted effects; report applied or partial instead.')
      if (args.status === 'applied' && batch.pipeline === 'reflector' && batch.artifacts.length && !batch.events.length) {
        throw new Error('Record a provenance-bearing log for the direct memory changes before reporting applied.')
      }
      const attested = args.dispositions?.map(entry => {
        if (entry.outcome === 'published') return entry
        const readRevision = this.targetReads.get(context.sessionId)?.get(entry.path)
        if (!readRevision) throw new Error('Disposition requires fresh target read of the exact nonempty skill, Wiki page or decision in this attempt.')
        return { ...entry, readRevision }
      })
      const verifiedMedia = batch.artifacts.length && !batch.events.length ? undefined : media
      if (success || verifiedMedia || reconciliations.length) await this.runtime.verify({ ...batch, encapsulationDispositions: attested, artifactReconciliations: reconciliations }, false, context.signal)
      context.signal.throwIfAborted()
      this.runtime.assertDreamNotes(batch)
      this.runtime.ledger.propose(batch.id, args.status, args.summary, candidates, resolutions, reconciliations,
        { notUsed: args.notUsed?.map(({ noteId, reason }) => ({ noteId, reason: sensitive.test(reason) ? '[reason withheld]' : reason })),
          remaining: args.remaining, dispositions: attested, verifiedMedia, ...this.runtime.mediaCoverage(context.sessionId) })
      this.targetReads.delete(context.sessionId)
      this.wikiReads.delete(context.sessionId)
      return LEARNING_RECEIPT_RECORDED
    }),
  }

  readonly soul: Tool = {
    name: 'learning_soul', optIn: true,
    description: 'Read or refine Project SOUL.md using at least two independent source sessions. Preserve continuity and notification obligations. Not a place for user profiles or temporary task facts.',
    parameters: { type: 'object', properties: {
      action: { type: 'string', enum: ['read', 'save'] }, revision: { type: 'string' },
      content: { type: 'string' }, rationale: { type: 'string' },
      evidence: { type: 'array', items: { type: 'string' } },
    }, required: ['action'] },
    execute: (raw, context) => this.serial(async () => {
      const batch = this.authorize(context)
      if (batch.pipeline !== 'soulReflector') throw new Error('Soul changes require a soul-reflection batch.')
      const args = z.union([z.object({ action: z.literal('read') }).strict(), z.object({
        action: z.literal('save'), revision, content: text, rationale: text, evidence: z.array(text).min(2),
      }).strict()]).parse(raw)
      const file = projectStoragePath(this.runtime.sessions.workspace, 'SOUL.md')
      if (existsSync(file)) {
        const stat = lstatSync(file)
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) throw new Error('SOUL.md must be a regular, unaliased Project file.')
      }
      const content = existsSync(file) ? readFileSync(file, 'utf8') : ''
      if (args.action === 'read') return JSON.stringify({ revision: content ? fingerprint(content) : '', content })
      if (args.revision !== (content ? fingerprint(content) : '')) throw new Error('SOUL.md changed; read before editing.')
      if (new Set(args.evidence).size < 2 || args.evidence.some(id => !batch.inputEvents.some(log => log.origin === id))) {
        throw new Error('Soul changes need evidence from at least two distinct source sessions in this batch.')
      }
      const continuity = 'If you change this file, tell the user'
      if (!args.content.includes(continuity)) throw new Error('Preserve the SOUL continuity and user-notification clause.')
      await new WriteTool(this.runtime.sessions.workspace, true).execute({ path: file, content: args.content }, context)
      const saved = readFileSync(file, 'utf8')
      if (saved !== args.content) throw new Error('Soul change did not persist.')
      this.runtime.ledger.artifact(batch.id, { kind: 'soul', path: 'SOUL.md', revision: fingerprint(saved) })
      return 'SOUL.md updated. Explain the change and its evidence in learning_result; the saved automation outcome is visible to the user.'
    }),
  }
}
