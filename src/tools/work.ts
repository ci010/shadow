import { workKeySchema } from '../initiatives/work-key.ts'
import { z } from 'zod'
import type { Tool, ToolParameters } from './tool.ts'
import type { ExecutionContext } from './context.ts'
import { WORK_HELP, type WorkAlignment } from '../sessions/work-alignment.ts'
import { WorkConflict, workRecordSchema, type WorkRecord } from '../initiatives/work-contract.ts'

const request = z.object({
  action: z.enum(['context', 'list', 'tree', 'create', 'update', 'assign', 'review', 'link']),
  key: workKeySchema.optional(),
  version: z.number().int().positive().optional(),
  data: z.unknown().optional(),
}).strict()

export function workReceipt(record: WorkRecord) {
  return {
    key: record.key, version: record.sequence, goalRevision: record.revision,
    title: record.title, status: record.status,
    parentKey: record.parentKey, assignee: record.assignee,
    assignmentRevision: record.assignmentRevision,
  }
}

export class WorkTool implements Tool {
  readonly name = 'work'
  readonly supportsLayerFSWorkdir = true
  readonly supportsRemoteWorkdir = true
  readonly readonly = (args: Record<string, unknown>) => ['context', 'list', 'tree'].includes(String(args.action))
  readonly description = 'Shared coordination facts and Project goal map for durable deliverables, dependencies, blockers and responsibility. Reuse relevant Work; one-off discussion belongs in message and observation in read. Never a prerequisite for tools. create associates the current session automatically. link key associates this conversation with existing Work without changing focus or assignment. Current scope is the unique unfinished assignment. Session completion never completes Work. create needs data={title,definition:Markdown string,kind?}; use parentKey for child Work and dependencies for prerequisites. update needs key, version and only changed fields; keep planning in the session. Use Markdown for shared state or results in summary. Other update fields include artifacts, status and blockedReason. Workers update their branch; coordinators maintain goals, parentage and dependencies. Report meaningful findings once here, not again by message. Entering done/blocked can notify the manager; routine updates stay silent. Use work_note_create for shared comments. context returns current Work fields and ancestor paths; data.includeSchema=true adds help. No adopt, policy, checkpoint or per-step bookkeeping. Completion is a reported result, not user acceptance. Ask consequential questions at the affected goal with ask workKey/decisionKey.'
  readonly parameters: ToolParameters = {
    type: 'object', properties: {
      action: { type: 'string', enum: request.shape.action.options },
      key: { type: 'string', description: 'Stable work key.' },
      version: { type: 'integer', description: 'Current Work version for update, assign or review; returned by reads and writes.' },
      data: { type: 'object', description: 'Only action-specific fields. create accepts optional idempotencyKey: same creator/Project and normalized request returns existing Work; conflicting parameters reject. context data.includeSchema=true returns help.' },
    }, required: ['action'], additionalProperties: false,
  }

  // Compatibility adapter for in-process consumers, not registered in the LLM base catalog.
  constructor(private readonly alignment: WorkAlignment, private readonly policyName = 'work') {}

  async execute(args: Record<string, unknown>, context: ExecutionContext): Promise<string> {
    context.signal.throwIfAborted()
    const denied = context.tools.executionDenial(this.policyName, args)
    if (denied) return denied
    const { action, key, version, data } = request.parse(args)
    const actor = { kind: 'session' as const, sessionId: context.sessionId }
    if (action === 'context') {
      const options = z.object({ includeSchema: z.boolean().optional() }).strict().parse(data ?? {})
      const view = this.alignment.context(context.sessionId, key, false)
      return JSON.stringify({
        selected: view.selected,
        associated: this.alignment.store.workSessionKeys(context.sessionId),
        records: view.records.map(record => ({
          ...workReceipt(record), definition: record.definition, origin: record.origin,
          assignmentDelivery: this.alignment.store.assignmentDelivery(record.key, record.assignmentRevision) ?? null,
          kind: record.kind, summary: record.summary, artifacts: record.artifacts, basis: record.basis, authority: record.authority,
          contextNeedsReview: record.contextChanged,
          path: this.alignment.decisionContext(context.sessionId, record.key)?.path,
        })),
        ...(options.includeSchema ? { schema: WORK_HELP } : {}),
      })
    }
    if (action === 'list' || action === 'tree') {
      return JSON.stringify(await this.alignment.execute(actor, action, key, undefined, data, context.signal))
    }
    if (action === 'link') {
      return JSON.stringify(await this.alignment.execute(actor, action, key,
        key ? this.alignment.get(key).revision : undefined, data, context.signal))
    }
    let record: WorkRecord
    if (action === 'create') {
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new WorkConflict('Create needs a title and a Markdown definition.')
      record = workRecordSchema.parse(await this.alignment.execute(actor, 'create', undefined, undefined,
        data, context.signal))
    } else {
      if (!key || version === undefined) throw new WorkConflict('Read Work first and provide its key and version.')
      if (action === 'update') {
        record = await this.alignment.editNote(actor, key, version, data, context.signal,
          context.inputSource === 'event' && !context.recoveringToolCall && context.isCronWorkTurn?.() === true ? 'cron' : undefined)
      } else if (action === 'assign') {
        const input = z.object({ assignee: z.string().min(1).max(512).nullable() }).strict().parse(data)
        record = await this.alignment.assignNote(actor, key, version, input.assignee, context.signal)
      } else {
        const input = z.object({ conclusion: z.string().trim().min(1).max(2000) }).strict().parse(data)
        record = await this.alignment.reviewNote(actor, key, version, input.conclusion, context.signal)
      }
    }
    return JSON.stringify(workReceipt(record))
  }
}
