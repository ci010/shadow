import { workKeySchema } from '../initiatives/work-key.ts'
import { appId, appInputName, jsonValue } from '../microapps/contracts.ts'
import { z } from 'zod'
import { validScheduleDelivery } from '../cron/delivery.ts'
import { githubSubscriptionSchema } from '../projects/github/contracts.ts'

export const Drafts = z.array(z.object({ content: z.string().min(1).max(32768) }).strict()).max(16)
export const WorkflowId = z.string().min(1).max(256).refine(value => !Object.hasOwn(Object.prototype, value) && value !== 'prototype', 'Reserved identity')
export const Observation = z.object({ id: WorkflowId, item: WorkflowId.optional(), data: z.unknown() }).strict()
export const FirstBatch = z.enum(['baseline', 'emit'])
/** Optional fixed leading stage; action nodes are still an ordered typed plan. */
export const RevisionGate = z.object({ kind: z.literal('revision-dedupe'), first: FirstBatch }).strict()
const Field = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/).refine(v => !['constructor', 'prototype'].includes(v))
/** Only descriptive fields may be source-owned. Goals, assignment, status and acceptance remain local. */
export const WorkMap = z.object({ kind: z.literal('work-map'), objective: z.string().trim().min(1).max(4000),
  titleField: Field, summaryField: Field.optional(), revisionField: Field,
  ownership: z.literal('exclusive-until-local-edit'),
}).strict()
export const ExternalAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('notify'), processor: z.string().min(1).max(64000) }).strict(),
  z.object({ kind: z.literal('record') }).strict(), WorkMap,
])
const AggregateInput = z.object({ name: appInputName, instance: WorkflowId, demand: z.unknown().optional() }).strict()
export const AggregateResult = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('skip') }).strict(),
  z.object({ kind: z.literal('emit'), value: jsonValue }).strict(),
])
export const Aggregate = z.object({ kind: z.literal('aggregate'), code: z.string().min(1).max(64000),
  inputs: z.array(AggregateInput).min(2).max(8),
  edge: z.object({ appId, input: appInputName }).strict(),
}).strict()
export const Node = z.discriminatedUnion('kind', [
  Aggregate,
  z.object({ kind: z.literal('bot-reference'), botId: WorkflowId }).strict(),
  z.object({ kind: z.literal('transform'), code: z.string().min(1).max(64000) }).strict(),
  z.object({ kind: z.literal('inbox') }).strict(),
  z.object({ kind: z.literal('record'), revisionField: Field.optional() }).strict(), WorkMap,
  z.object({ kind: z.literal('schedule-action'), action: z.enum(['agent', 'session', 'program']), job: z.unknown(), delivery: z.unknown().optional(), replay: z.enum(['safe', 'confirm']).optional() }).strict(),
  z.object({ kind: z.literal('github-notify'), subscription: githubSubscriptionSchema }).strict(),
  z.object({ kind: z.literal('host-action'), handler: WorkflowId, replay: z.enum(['safe', 'confirm']) }).strict(),
])
export const WorkflowDefinition = z.object({
  id: WorkflowId, owner: z.string().min(1).optional(), revision: z.number().int().positive().default(1), name: z.string().trim().min(1).max(160).optional(),
  source: z.object({ kind: z.enum(['external', 'schedule', 'internal', 'github-resource', 'bot']), id: WorkflowId }).strict(),
  binding: z.object({ demand: z.unknown() }).strict().optional(),
  gate: RevisionGate.optional(), nodes: z.array(Node).min(1).max(8), enabled: z.boolean(),
}).strict().superRefine((d, ctx) => {
  const invalid = (d.source.kind === 'bot' ? !d.owner || d.binding !== undefined || d.gate !== undefined || d.nodes.length !== 1 || d.nodes[0].kind !== 'bot-reference' || d.nodes[0].botId !== d.source.id : d.nodes.some(n => n.kind === 'bot-reference')) || d.source.kind === 'external' && (!d.owner || d.nodes.some(n => ['schedule-action', 'host-action', 'github-notify'].includes(n.kind))) ||
    d.source.kind === 'schedule' && (d.gate && d.gate.first !== 'emit' || d.nodes.length !== 1 || d.nodes[0].kind !== 'schedule-action') ||
    d.source.kind === 'github-resource' && (d.nodes.length !== 1 || d.nodes[0].kind !== 'github-notify' || d.nodes[0].subscription.resourceId !== d.source.id) ||
    d.source.kind === 'internal' && (d.nodes.length !== 1 || d.nodes[0].kind !== 'host-action') ||
    d.nodes.some((n, i) => n.kind === 'inbox' && (i === 0 || d.nodes[i - 1].kind !== 'transform')) ||
    d.nodes.filter(n => n.kind === 'work-map').length > 1
  if (d.nodes.some(n => n.kind === 'schedule-action' && n.delivery !== undefined && !validScheduleDelivery(n.delivery, n.job))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid schedule delivery' })
  const aggregate = d.nodes.find(n => n.kind === 'aggregate')
  if (aggregate && (d.source.kind !== 'external' || d.nodes.length !== 1 || d.gate || d.binding ||
    aggregate.inputs[0].instance !== d.source.id || new Set(aggregate.inputs.map(input => input.name)).size !== aggregate.inputs.length)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Aggregate requires one external node, unique named inputs, primary source matching the first input, and no separate binding or gate' })
  }
  if (invalid) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid source/action boundary or node ordering' })
})
export const AuthorDefinition = z.object({ id: WorkflowId.refine(id => !/^(schedule|internal|github):/.test(id), 'Host source namespace is reserved'), name: z.string().trim().min(1).max(160),
  source: z.object({ kind: z.enum(['external', 'bot']), id: WorkflowId }).strict(), binding: z.object({ demand: z.unknown() }).strict().optional(),
  gate: RevisionGate.optional(), nodes: z.array(Node).min(1).max(8), enabled: z.boolean(),
}).strict().refine(d => d.nodes.every(n => !['schedule-action', 'host-action', 'github-notify'].includes(n.kind)), 'Host actions cannot be authored')
export const Mapping = z.object({ initial: Observation, objective: z.string(), key: workKeySchema.optional(), title: z.string().optional(), summary: z.string().optional(), revision: z.string().optional() }).strict()
export const WorkflowRun = z.object({
  id: WorkflowId, workflow: WorkflowId, definition: WorkflowDefinition, observation: Observation,
  timestamp: z.string(), status: z.enum(['queued', 'running', 'retry', 'blocked', 'completed', 'cancelled']),
  cursor: z.number().int().nonnegative(), attempts: z.number().int().nonnegative(), nextAt: z.number(),
  aggregateInputs: z.record(appInputName, Observation).optional(), aggregateResult: AggregateResult.optional(),
  started: z.boolean(), delivered: z.number().int().nonnegative(), drafts: Drafts.optional(),
  output: z.object({
    sessionId: z.string().min(1).optional(), workKey: workKeySchema.optional(), stale: z.boolean().optional(),
    execution: z.enum(['buffered', 'delivered', 'completed', 'failed', 'timeout', 'budget', 'cancelled']).optional(),
    notification: z.object({ status: z.enum(['delivered', 'skipped', 'failed']), reason: z.string().max(128).optional(), sessionId: z.string().optional() }).strict().optional(),
  }).strict().optional(),
  error: z.enum(['action_failed', 'interrupted_effect', 'authority_unavailable', 'mapping_conflict']).optional(),
}).strict()
export const WorkflowState = z.object({
  format: z.literal(1), projectId: z.string().min(1), definitions: z.array(WorkflowDefinition).max(512),
  dedupe: z.record(z.object({ baseline: z.boolean(), seen: z.array(z.string()).max(4096) }).strict()),
  // Non-evicting identity receipt, not an observation revision window. Bounded by the total state byte limit.
  admitted: z.record(WorkflowId, z.literal(true)).default({}),
  runs: z.array(WorkflowRun).max(2500), records: z.record(z.record(Observation)),
  latest: z.record(WorkflowId, z.record(appInputName, Observation)).default({}),
  mappings: z.record(z.record(Mapping)).default({}),
}).strict()
export type GitHubNotifyNode = Extract<z.infer<typeof Node>, { kind: 'github-notify' }>
export type Definition = z.infer<typeof WorkflowDefinition>
export type Run = z.infer<typeof WorkflowRun>

/** Typed, non-sensitive failure receipt. Never persist provider errors or tool transcripts here. */
export class ScheduleExecutionFailure extends Error {
  constructor(readonly output: NonNullable<Run['output']>, cause: unknown) {
    super('Scheduled execution failed', { cause })
  }
}
export type SignalObservation = z.infer<typeof Observation>
export type State = z.infer<typeof WorkflowState>
export type WorkMapping = z.infer<typeof Mapping>
export type WorkMapNode = z.infer<typeof WorkMap>
export class MappingConflict extends Error {}
/** Timestamps are ordering evidence, not lexically comparable opaque revision IDs. */
export function revisionTime(observation: SignalObservation, field: string): string {
  const data = observation.data
  const value = data && typeof data === 'object' && Object.hasOwn(data, field) ? (data as Record<string, unknown>)[field] : undefined
  if (typeof value !== 'string' || !z.string().datetime({ offset: true }).safeParse(value).success) throw new MappingConflict('An explicit ISO timestamp revision is required')
  return new Date(value).toISOString()
}
