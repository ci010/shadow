import { computed, ref, watch } from 'vue'
import { z } from 'zod'
import { attentionSchema } from '../../src/projects/attention.ts'
import { projectBase } from './api-url.ts'
import { createSnapshot, type ProjectLiveState } from './project-live-state.ts'
import { projectJson } from './projects.ts'
import { affectsSessionResource } from './session-invalidation.ts'
import { attentionChatRow, automationShortcuts, isAttentionChat } from './sidebar-attention.ts'
import { activeSubagentsByOwner } from './subagent-executions.ts'
import { sessionListMetadata } from './session-list-metadata.ts'
import type { SidebarSession } from './folders-sidebar.ts'
import type { createCatalogResources } from './stores/catalog.ts'
import type { ProjectionPool } from './live-projection.ts'

/** Share the navigation lease, never request the Work board or conversation histories. */
export function readAttention(owner: ProjectLiveState, base: string, projectId: string,
  catalog: ReturnType<typeof createCatalogResources>, pool: ProjectionPool, request = fetch) {
  const scope = projectBase(base, projectId)
  // Same project-scoped, reference-counted projections as FoldersSidebar.
  const folders = catalog.folders(scope, projectId, pool)
  const nodes = catalog.nodes(scope, projectId, pool)
  function metadata(session: SidebarSession, now: number) {
    return sessionListMetadata(session, folders.state.value.value ?? [], nodes.state.value.value?.nodes ?? [], now)
  }
  const snapshot = createSnapshot(async signal => attentionSchema.parse(
    await projectJson(scope, '/api/work/attention', { signal }, request)), 250)
  const removed = ref(false)
  let active = false
  const lease = owner.acquireProject(base, projectId, {
    event: event => {
      if (active && affectsSessionResource(event.payload, undefined, 'work')) snapshot.invalidate()
    },
    reset: reason => {
      if (reason === 'project-removed') removed.value = true
      else if (reason === 'project-restored') removed.value = false
      else if (active && reason !== 'subscription') snapshot.reset()
    },
  })
  const rows = computed(() => removed.value || lease.sessions.state.error ? [] : lease.sessions.state.value ?? [])
  const automations = computed(() => automationShortcuts(rows.value, projectId))
  const chats = computed(() => new Map(rows.value
    .filter(row => isAttentionChat(row, projectId))
    .map(row => [row.sessionId, attentionChatRow(row)])))
  const waiting = computed(() => {
    const activity = lease.activity.state
    if (activity.error || lease.sessions.state.error) return []
    const stages = activity.value?.stages
    return [...chats.value.values()].filter(row => stages?.[row.sessionId] === 'waiting' && !row.waitingForCall)
  })
  const beforeRefresh = ref(0)
  const stop = watch(() => chats.value.size > 0, available => {
    active = available
    beforeRefresh.value = snapshot.state.revision
    if (available) snapshot.reset()
    else snapshot.pause()
  }, { immediate: true, flush: 'sync' })
  const input = computed(() => ({ projectId, eligible: new Set(chats.value.keys()),
    directions: snapshot.state.error || snapshot.state.revision <= beforeRefresh.value ? [] : snapshot.state.value?.directions ?? [] }))
  const stages = computed<Record<string, string>>(() => lease.activity.state.value?.stages ?? {})
  const executions = computed(() => activeSubagentsByOwner(lease.sessions.state.value ?? [], stages.value))
  return { input, chats, automations, waiting, stages, executions, metadata,
    dispose() { stop(); snapshot.dispose(); lease.release(); folders.release(); nodes.release() } }
}

const preference = z.object({
  pinned: z.boolean().optional(), hidden: z.boolean().optional(), title: z.string().max(160).optional(),
  // Only an explicit group pin takes a snapshot. Never cache the evidence or purpose.
  saved: z.object({ name: z.string().max(160), ids: z.array(z.string().min(1).max(600)).max(2400) }).optional(),
})
export type AttentionPreference = z.infer<typeof preference>
export function attentionPreferences(raw: string | null): Map<string, AttentionPreference> {
  if (raw) try { return new Map(z.array(z.tuple([z.string(), preference])).parse(JSON.parse(raw))) } catch { /* Invalid client cache. */ }
  return new Map()
}
