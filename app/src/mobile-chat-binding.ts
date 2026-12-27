import { computed, ref, shallowReactive, shallowRef, watch, type InjectionKey, type Ref } from 'vue'
import { resolveComposeTarget, type ComposeTarget } from './compose-first.ts'
import type { ProjectRecord } from './projects.ts'
import type { MobileOffline } from './mobile-offline.ts'
import type { ProjectLiveState } from './project-live-state.ts'
import { sortSidebarChats, type SidebarSession } from './folders-sidebar.ts'
import { messageAttachments } from './message-attachments.ts'

export const mobileDirectoryKey: InjectionKey<ReturnType<typeof bindMobileDirectory>> = Symbol('mobile-directory')

// Never reconcile against UI placeholders or retained last-good data on errors.
export function bindMobileCatalog(cache: MobileOffline, state: ReturnType<ProjectLiveState['acquireCatalog']>['state']) {
  return watch([cache.ready, () => state.status, () => state.loading, () => state.error, () => state.value],
    ([ready, status, loading, error, rows]) => {
      if (ready && status === 'ready' && !loading && !error && rows) cache.reconcileProjects(rows.map(row => row.id))
    }, { immediate: true })
}

// Share ProjectGroup's leases. Navigation prunes historical automation branches,
// but includes the full ordinary direct-chat inventory, not just top N.
export function bindMobileDirectory(cache: MobileOffline, live: ProjectLiveState, base: () => string,
  projects: () => string[]) {
  const directory = shallowReactive(new Map<string, Map<string, string>>())
  const denied = new Map<string, Set<string>>()
  function forget(project: string, id: string) {
    if (!denied.has(project)) denied.set(project, new Set())
    denied.get(project)!.add(id)
    const rows = directory.get(project)
    if (rows?.has(id)) {
      const next = new Map(rows)
      next.delete(id)
      directory.set(project, next)
    }
    if (cache.ready.value) cache.forgetChat(project, id)
  }
  watch([base, () => JSON.stringify(projects())], ([host, ids], _, cleanup) => {
    const stops: Array<() => void> = []
    for (const project of JSON.parse(ids) as string[]) {
      const lease = live.acquireProject(host, project)
      const state = lease.sessions.state
      const stop = watch([cache.ready, () => state.status, () => state.value], ([ready, status, sessions]) => {
        if (status === 'forbidden') {
          directory.delete(project)
          if (ready) cache.forgetProject(project)
          return
        }
        if (!sessions || status === 'error') { directory.delete(project); return }
        if (status !== 'ready') return
        const rows = mobileRows(project, sessions, denied.get(project))
        directory.set(project, new Map(rows.map(row => [row.id, row.title])))
        if (ready) cache.rememberList(project, rows)
      }, { immediate: true })
      stops.push(() => { stop(); lease.release(); directory.delete(project) })
    }
    cleanup(() => stops.forEach(stop => stop()))
  }, { immediate: true })
  return { forget, has: (project: string) => directory.has(project),
    title: (project: string, id: string) => directory.get(project)?.get(id) }
}

export function mobileRows(project: string, sessions: SidebarSession[], denied?: Set<string>) {
  return sortSidebarChats(sessions.filter(row => row.isDirectChat && row.sessionId.startsWith('web:chat-')
    && (!row.projectId || row.projectId === project) && !row.automation && !row.channelSource
    && row.mode !== 'task' && row.mode !== 'call' && !denied?.has(row.sessionId)), new Map(), 'time')
    .map(row => ({ id: row.sessionId, title: row.title || row.label || row.sessionId }))
}

type HistoryRow = { role: string; content: string; delivery?: unknown; liveView?: unknown; event?: string;
  requestId?: string; sessionSource?: unknown; isSystemEvent?: boolean; isSummary?: boolean; isError?: boolean; commandReceipt?: unknown }

/** Only call with collapsed persisted history, not the optimistic or streaming timeline. */
export function mobileLines(history: readonly HistoryRow[], pending: ReadonlySet<string> | undefined) {
  const lines: { role: 'assistant' | 'user'; text: string }[] = []
  for (let i = history.length - 1; i >= 0 && lines.length < 40; i--) {
    const row = history[i]
    if ((row.role !== 'assistant' && row.role !== 'user') || !row.content || row.event || row.isSummary
      || row.delivery || row.liveView || row.sessionSource || row.isSystemEvent || row.isError || row.commandReceipt) continue
    if (row.requestId && (!pending || pending.has(row.requestId))) continue
    const text = (row.role === 'user' ? messageAttachments(row.content).text : row.content).trim()
    if (text && !/data:[^\s,]*;base64,/i.test(text)) lines.push({ role: row.role, text })
  }
  return lines.reverse()
}

export function mobileScratchKey(owner: string, folder?: string, node?: string, workdir?: string) {
  // The reusable blank tab can change folder. Only duplicate/isolated tabs
  // need the allocator's UUID suffix; the ordinary slot survives a restart.
  const slot = owner.match(/\]:([\da-f-]{36})$/i)?.[1]
  return `draft:${JSON.stringify(['chat', folder, node, workdir, slot])}`
}

/** Native text never goes through localStorage. Retain the submitted copy
 * until admission, without clearing a subsequent edit on late admission. */
export function useMobileDraft(cache: MobileOffline, project: () => string, key: () => string, readable: () => boolean) {
  const text = ref('')
  const error = ref('')
  const enabled = computed(() => cache.ready.value && readable())
  let edited = false
  let dirty = false
  let restoring = false
  let submitting = false
  let promotion: { id: string; previous: string; project: string; value: string } | undefined
  function display(value: string) {
    restoring = true
    try { text.value = value } finally { restoring = false }
  }
  watch([project, key, enabled], ([p, k, ready], [previous, priorKey]) => {
    const changing = p !== previous || k !== priorKey
    if (changing && (promotion?.id !== k || promotion.project !== p)) {
      promotion = undefined
      dirty = edited = submitting = false
      display('')
    }
    if (!ready) {
      if (!dirty && !readable()) display('')
      return
    }
    if (dirty) save(p, k, text.value)
    else if (!submitting || edited) display(cache.draft(p, k))
  }, { immediate: true, flush: 'sync' })
  function save(p: string, k: string, value: string) {
    cache.rememberDraft(p, k, value)
    // A failed first send or typing while preparation was in flight may
    // promote unsent text. Retire its scratch copy only after the new key exists.
    if (promotion && cache.draft(p, k) === value) {
      if (cache.draft(p, promotion.previous) === promotion.value) cache.rememberDraft(p, promotion.previous, '')
      promotion = undefined
    }
    // No longer an edit made before unlock; restoring after a permission
    // change must consult the current authorized copy, never republish this one.
    dirty = cache.draft(p, k) !== value
  }
  watch(text, value => {
    if (restoring) return
    dirty = edited = true
    if (enabled.value) save(project(), key(), value)
  }, { flush: 'sync' })
  function clearSubmitting() {
    const p = project(), k = key(), sent = text.value
    submitting = true
    dirty = edited = false
    display('')
    return () => {
      const current = project() === p && key() === k
      if (current || promotion?.previous === k) submitting = false
      if (cache.ready.value && sent && cache.draft(p, k) === sent && !(current && edited)) {
        cache.rememberDraft(p, k, '')
        if (current && text.value === sent) display('')
        if (promotion?.previous === k && !dirty) promotion = undefined
      }
    }
  }
  return { text, error, clearSubmitting,
    promote(id: string, sent: string) {
      dirty = edited || !!text.value
      promotion = { id, project: project(), previous: key(), value: dirty ? text.value : sent }
    },
    restoreUnsent(_target: string, sent: string) {
      submitting = false
      if (!text.value && !edited) text.value = sent
    },
  }
}

/** ComposeFirst emits a destination update and submit synchronously when a
 * project is chosen in the send picker. The destination is a request argument,
 * not a switch to another draft. Only a successful transfer clears the source. */
export function bindMobileCompose(cache: MobileOffline, target: Ref<ComposeTarget | undefined>,
  projects: Ref<ProjectRecord[]>, selected: Readonly<Ref<string>>, busy: Ref<boolean>, files: Ref<File[]>,
  readable: (project: string) => boolean) {
  const scope = shallowRef({ project: '', key: '' })
  const draft = useMobileDraft(cache, () => scope.value.project, () => scope.value.key,
    () => !!scope.value.project && readable(scope.value.project))
  let source: ComposeTarget | undefined
  // Files and drafts without an authorized owner stay in this view only.
  const pending = new Map<string, { project: string; files: File[]; text?: string }>()
  watch([target, projects, selected, busy], () => {
    if (busy.value) return
    const allowed = (id: string) => !id || projects.value.some(p => p.id === id)
    for (const [slot, item] of pending) if (!allowed(item.project)) pending.delete(slot)
    // Navigation during preparation may change selected even if the handoff
    // fails. Never re-home an unaddressed message to that unrelated project.
    const previous = scope.value
    if (!source && !target.value && previous.key && (draft.text.value || files.value.length)
      && allowed(previous.project)) return
    source = target.value
    const destination = resolveComposeTarget(projects.value, source)
    const project = destination?.projectId || (!source && projects.value.find(p => p.id === selected.value)?.id) || ''
    const remote = destination?.folder?.kind === 'remote' ? destination.folder.workdir : undefined
    const key = 'draft:' + JSON.stringify(['compose', !!destination, destination?.folder?.id,
      remote?.nodeId, remote?.workdirId, destination?.background?.id, destination?.background?.lines])
    if (previous.project === project && previous.key === key) return
    if (allowed(previous.project) && (files.value.length || (!previous.project && draft.text.value))) {
      pending.set(JSON.stringify(previous), { project: previous.project, files: files.value,
        text: previous.project ? undefined : draft.text.value })
    }
    const next = { project, key }
    const slot = JSON.stringify(next)
    const restored = pending.get(slot)
    pending.delete(slot)
    scope.value = next
    if (restored?.text !== undefined) draft.text.value = restored.text
    files.value = restored?.files ?? []
  }, { immediate: true })
  return { text: draft.text, retainSource() { target.value = source } }
}
