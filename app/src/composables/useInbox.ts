import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { createInboxClient, type InboxDetail, type InboxThread } from '../inbox.ts'

export function useInbox(base: () => string, visible: () => boolean, selected: () => string) {
  const threads = shallowRef<InboxThread[]>()
  const detail = shallowRef<InboxDetail>()
  const listError = ref(false)
  const detailError = ref(false)
  const foreground = ref(false)
  const revision = ref(0)
  const retry = () => revision.value++
  const unread = computed(() => threads.value?.filter(thread => thread.unread).length ?? 0)
  function visibility() { foreground.value = !document.hidden }
  onMounted(() => {
    visibility()
    document.addEventListener('visibilitychange', visibility)
  })
  onUnmounted(() => document.removeEventListener('visibilitychange', visibility))

  watch([base, visible, selected, foreground, revision], ([host, active, id, shown], previous, cleanup) => {
    if (host !== previous[0]) threads.value = undefined
    if (host !== previous[0] || id !== previous[2]) detail.value = undefined
    if (!active || !shown) return
    const client = createInboxClient(host)
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout>
    cleanup(() => { controller.abort(); clearTimeout(timer) })
    listError.value = detailError.value = false
    async function loadList() {
      try {
        const rows = await client.list(signal)
        if (!signal.aborted) {
          threads.value = rows
          listError.value = false
        }
      } catch { if (!signal.aborted) listError.value = true }
    }
    async function loadThread() {
      try {
        const data = await client.open(id, signal)
        if (signal.aborted) return
        detail.value = data
        await nextTick()
        // Only acknowledge the displayed version, never a newer sidebar snapshot.
        if (signal.aborted || document.hidden || selected() !== id || !visible()) return
        if (data.thread.unread) await client.read(data.thread, signal)
        if (signal.aborted) return
        threads.value = threads.value?.map(row => row.id === id && row.lastId === data.thread.lastId
          ? { ...row, unread: false } : row)
        detailError.value = false
      } catch { if (!signal.aborted) detailError.value = true }
    }
    async function poll(initial: boolean) {
      if (initial && id) await loadThread()
      if (signal.aborted) return
      await loadList()
      if (signal.aborted) return
      const row = threads.value?.find(item => item.id === id)
      if (id && !initial && (detailError.value || listError.value || !row || row.unread || row.lastId !== detail.value?.thread.lastId)) {
        await loadThread()
      }
      if (!signal.aborted) timer = setTimeout(() => void poll(false), 15_000)
    }
    void poll(true)
  }, { immediate: true })
  return { threads, unread, detail, listError, detailError, retry }
}
