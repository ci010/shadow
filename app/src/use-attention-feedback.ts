import { computed, onScopeDispose, ref, shallowReactive, watch, type ObjectDirective } from 'vue'
import { feedbackKey, LocalFeedback, startJourney, stopJourney, utcDay, type Source } from './attention-feedback.ts'
import type { AttentionDirection } from './sidebar-attention.ts'

export type Recommendation = AttentionDirection & { source: Source }
type Scope = { apiBase: string; projects: { id: string }[]; selectedProjectId: string; selectedSessionId: string }

/** Kept independent of the catalog, server-side preferences and model inputs. */
export function useAttentionFeedback(props: Scope, now: () => number) {
  const stores = shallowReactive(new Map<string, LocalFeedback>())
  const panel = ref(''), prompt = ref('')
  const prompted = new Set<Source>()
  const activePanel = computed(() => stores.get(panel.value))
  const error = computed(() => [...stores.values()].some(store => store.failed))
  const token = (item: Recommendation) => `${item.source}:${item.key}`
  function openPanel() {
    if (panel.value) { panel.value = ''; return }
    prompt.value = ''
    panel.value = (stores.has(props.selectedProjectId) ? props.selectedProjectId : props.projects[0]?.id) ?? ''
    activePanel.value?.refresh()
  }
  function suggest(item: Recommendation) {
    // At most once per entry point per sidebar mount, never interrupt the chat.
    if (panel.value || prompted.has(item.source)) return
    prompted.add(item.source)
    prompt.value = token(item)
  }
  function show(item: Recommendation) {
    return panel.value ? panel.value === item.projectId : prompt.value === token(item)
  }
  let pending: { item: Recommendation; session: string; at: number } | undefined
  function reset() { pending = undefined; stopJourney() }
  function navigate(item: Recommendation | undefined, session: string) {
    if (item?.projectId === props.selectedProjectId && session === props.selectedSessionId) return
    reset()
    prompt.value = ''
    if (item && item.sessionIds.includes(session)) {
      pending = { item, session, at: Date.now() }
    }
  }
  watch(() => [props.selectedProjectId, props.selectedSessionId] as const, ([project, session]) => {
    const intent = pending
    reset()
    prompt.value = ''
    if (!intent || intent.item.projectId !== project || intent.session !== session || Date.now() - intent.at > 5000) return
    const { item } = intent
    if (item.source === 'recent') suggest(item)
    const store = stores.get(project)
    if (!store?.data.enabled) return
    store.record(item.source, 'opened', item.key)
    startJourney(props.apiBase, project, session, () => store.record(item.source, 'resumed', item.key))
  })
  watch(() => props.projects.map(p => p.id), ids => {
    for (const project of stores.keys()) if (!ids.includes(project)) {
      stores.delete(project)
      if (panel.value === project) panel.value = ''
      reset()
    }
    for (const id of ids) if (!stores.has(id)) stores.set(id, shallowReactive(new LocalFeedback(feedbackKey(props.apiBase, id))))
  }, { immediate: true })
  watch(() => utcDay(now()), () => { for (const store of stores.values()) store.refresh() })
  function sync(event: StorageEvent) {
    for (const [id, store] of stores) if (event.key === null || store.key === event.key || store.consentKey === event.key) {
      store.refresh(event.key === null || (event.key === store.key && event.newValue === null))
      if (!store.data.enabled && id === props.selectedProjectId) reset()
    }
  }
  window.addEventListener('storage', sync)
  onScopeDispose(() => { window.removeEventListener('storage', sync); reset() })

  // A visible row, not the existence of an item in a sorted list. A disclosure
  // row counts once for the group, not once for each nested conversation.
  const observers = new Map<HTMLElement, { token: string; release: () => void }>()
  function release(el: HTMLElement) { observers.get(el)?.release(); observers.delete(el) }
  function observe(el: HTMLElement, { value }: { value?: Recommendation }) {
    if (!value) return release(el)
    if (observers.get(el)?.token === token(value)) return
    release(el)
    if (typeof IntersectionObserver === 'undefined') return
    let timer: ReturnType<typeof setTimeout> | undefined
    const cancel = () => { clearTimeout(timer); timer = undefined }
    const io = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting || entry.intersectionRatio < 0.5 || document.visibilityState !== 'visible') cancel()
        else timer ??= setTimeout(() => {
          timer = undefined
          if (el.isConnected && document.visibilityState === 'visible' && observers.get(el)?.token === token(value)) {
            stores.get(value.projectId)?.record(value.source, 'seen', value.key)
          }
        }, 1000)
      }
    }, { threshold: 0.5 })
    const visibility = () => { cancel(); io.disconnect(); if (document.visibilityState === 'visible') io.observe(el) }
    document.addEventListener('visibilitychange', visibility)
    observers.set(el, { token: token(value), release: () => { cancel(); io.disconnect(); document.removeEventListener('visibilitychange', visibility) } })
    visibility()
  }
  const exposure: ObjectDirective<HTMLElement, Recommendation | undefined> = { mounted: observe, updated: observe, beforeUnmount: release }
  return { stores, panel, activePanel, prompt, show, suggest, exposure, navigate, reset, openPanel, error }
}
