import { computed, onActivated, onDeactivated, onUnmounted, ref, watch } from 'vue'
import { apiUrl } from '../api-url.ts'

interface Exposure {
  exposed: boolean
  address?: string
  path?: string
}

export function useSessionExposure(props: {
  apiBase: string; sessionId: string; active: boolean; turnRevision?: number
}) {
  const enabled = computed(() => props.turnRevision !== undefined && props.sessionId.startsWith('web:'))
  const mounted = ref(true)
  const state = ref<Exposure>()
  const busy = ref(false)
  const failed = ref(false)
  let request: AbortController | undefined
  let writing = false
  let queued = false

  function reset() {
    request?.abort()
    request = undefined
    state.value = undefined
    busy.value = failed.value = writing = queued = false
  }

  async function refresh(exposed?: boolean) {
    if (!mounted.value || !enabled.value || !props.active) return
    // A turn can finish while a manual change is saving. Read back after the write.
    if (writing) { queued = true; return }
    request?.abort()
    const controller = request = new AbortController()
    const { sessionId, apiBase } = props
    writing = exposed !== undefined
    busy.value = true
    failed.value = false
    try {
      const response = await fetch(apiUrl(apiBase, '/api/session-expose', writing ? undefined : { sessionId }), {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
        ...(writing ? { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, exposed }) } : {}),
      })
      if (!response.ok) throw new Error('Session exposure unavailable')
      const data = await response.json()
      if (typeof data?.exposed !== 'boolean' || (data.address !== undefined && typeof data.address !== 'string')
        || (data.path !== undefined && typeof data.path !== 'string')) throw new Error('Invalid session exposure')
      if (!controller.signal.aborted) state.value = data
    } catch {
      if (!controller.signal.aborted) {
        state.value = undefined
        failed.value = true
      }
    } finally {
      if (request === controller) {
        request = undefined
        busy.value = writing = false
        if (queued) { queued = false; void refresh() }
      }
    }
  }

  watch([() => props.apiBase, () => props.sessionId, () => props.active, enabled], () => {
    reset()
    void refresh()
  }, { immediate: true })
  watch(() => props.turnRevision, () => void refresh())
  onActivated(() => {
    if (!mounted.value) { mounted.value = true; void refresh() }
  })
  onDeactivated(() => { mounted.value = false; reset() })
  onUnmounted(reset)
  return { enabled, state, busy, failed, refresh }
}
