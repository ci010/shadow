import type { SessionManager } from '../sessions/session-manager.ts'
import type { TopicService } from '../sessions/topics.ts'
import type { SessionProfileService } from '../sessions/profile.ts'
import type { AutomationProfileService } from '../cron/profile.ts'
import { resolveAutomationSession } from '../cron/contracts.ts'
import type { VirtualFsHandler, VirtualFsListHandler } from './virtual-fs.ts'
/** Aggregate-only Project metadata. Discovery never scans event logs. */
export function createStatsHandler(sessions: SessionManager, topics: () => TopicService, profiles: SessionProfileService, automations: AutomationProfileService, indexed?: { memoryRecall(): unknown; modelRequests(): unknown }): { read: VirtualFsHandler; list: VirtualFsListHandler } {
  const authorize = (context: Parameters<VirtualFsHandler>[1]) => {
    topics().assertActor(context.projectId, context.sessionId)
    if (context.projectId !== profiles.projectId) throw new Error('Stats belong to the current Project.')
    context.signal.throwIfAborted()
  }
  const entries = async () => {
    const rows = (await sessions.listHistoryStates()).filter(row => row.projectId === profiles.projectId)
    const ids = new Set(await automations.featureIds())
    for (const row of rows) { const state = row; const automation = state && resolveAutomationSession(state); if (automation) ids.add(automation.jobId) }
    return [{ name: 'usage', content: 'Calendar usage and first streamed answer text latency.' }, { name: 'project', content: 'Current Project aggregate usage: rolling 24h and total.' }, ...rows.map(row => ({ name: `sessions/${encodeURIComponent(row.sessionId)}`, content: 'Logical conversation usage: own and including descendants, rolling 24h and total.' })), ...[...ids].map(id => ({ name: `automations/${encodeURIComponent(id)}`, content: 'Automation feature aggregate, rolling 24h.' }))]
  }
  return {
    list: async (context) => {
      authorize(context)
      const rows = await entries()
      if (indexed) rows.push({ name: 'model-requests', content: 'Logical model requests, observed attempts, latency samples and estimated streamed output speed.' })
      if (context.admin && indexed) rows.push({ name: 'memory-recall', content: 'Top successful Memory reads, split by source.' })
      return rows
    },
    read: async (path, context) => {
      authorize(context)
      if (!path) {
        const lines = [
          'On-demand aggregate statistics for the current Project. Search (`search` glob on `v:stats`) lists available session/automation metadata; read computes bounded statistics.',
          'Scope notes: counts reflect completed persisted events (UTC rolling 24h `[asOf - 24h, asOf)` and total); missing telemetry is unknown, not zero; `own` and `inclusive` overlap and must not be added.',
          '- `v:stats/usage` — Calendar usage and first streamed answer text latency.',
          '- `v:stats/project` — Current Project aggregate usage (rolling 24h and total).',
          ...(indexed ? ['- `v:stats/model-requests` — Measured logical model requests, attempts, latency and cache metrics.'] : []),
          ...(context.admin && indexed ? ['- `v:stats/memory-recall` — Top successful Memory reads, split by source (admin only).'] : []),
          '- `v:stats/sessions/<URL-encoded logical ID>` — Conversation usage summary (tokens, cache hit rate, tool calls), e.g. `v:stats/sessions/web%3Aexample`.',
          '- `v:stats/sessions/<URL-encoded logical ID>/requests` — Recent per-request model call metrics (time, model, input/cached/output tokens, cacheHitRate, durationMs).',
          '- `v:stats/automations/<URL-encoded feature ID>` — Automation feature aggregate (rolling 24h), e.g. `v:stats/automations/system%3Awork-organizer`.',
        ]
        return lines.join('\n')
      }
      if (path === 'model-requests' && indexed) return JSON.stringify(indexed.modelRequests(), null, 2)
      if (path === 'memory-recall') {
        if (!context.admin || !indexed) throw new Error('Memory recall statistics require administrator access.')
        return JSON.stringify({ limit: 100, rows: indexed.memoryRecall() }, null, 2)
      }
      if (path === 'usage') return JSON.stringify(await sessions.getProjectUsage(context.signal), null, 2)
      if (path === 'project') {
        const { limitations: _limitations, ...projectStats } = await profiles.project(context.signal)
        return JSON.stringify(projectStats, null, 2)
      }
      const reqMatch = /^sessions\/([^/]+)\/requests$/.exec(path)
      if (reqMatch) {
        let id: string
        try { id = decodeURIComponent(reqMatch[1]!) } catch { throw new Error('Invalid encoded stats ID.') }
        if (!id || /[\/\\\x00-\x1f]/.test(id) || id === '.' || id === '..') throw new Error('Invalid stats ID.')
        const requests = await sessions.getRecentRequests(id, 50, context.signal)
        if (!requests) throw new Error('Unknown current-Project statistics.')
        return JSON.stringify({ sessionId: id, limit: 50, requests }, null, 2)
      }
      const match = /^(sessions|automations)\/([^/]+)$/.exec(path)
      if (!match) throw new Error('Invalid stats path.')
      let id: string
      try { id = decodeURIComponent(match[2]!) } catch { throw new Error('Invalid encoded stats ID.') }
      if (!id || /[\/\\\x00-\x1f]/.test(id) || id === '.' || id === '..') throw new Error('Invalid stats ID.')
      const result = match[1] === 'sessions' ? await profiles.query(id, context.signal) : await automations.query(id, context.signal)
      if (!result) throw new Error('Unknown current-Project statistics.')
      const { limitations: _limitations, ...compactResult } = result
      return JSON.stringify(compactResult, null, 2)
    },
  }
}
