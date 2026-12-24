import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import { sidebarChatActivity, type SidebarSession } from '../folders-sidebar.ts'

// Delay only ranking keys, never the live rows or the active-chat override.
export function useSidebarOrder(scope: () => string, sessions: () => SidebarSession[], drafts: () => ReadonlyMap<string, number>) {
  const activity = computed(() => {
    const edits = drafts()
    return new Map(sessions().map(row => [row.sessionId, sidebarChatActivity(row, edits.get(row.sessionId))]))
  })
  const order = shallowRef(activity.value)
  let quiet: ReturnType<typeof setTimeout> | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  function cancel() {
    clearTimeout(quiet)
    clearTimeout(deadline)
    quiet = deadline = undefined
  }
  function publish() {
    cancel()
    order.value = activity.value
  }
  watch([scope, activity], ([key, next], [previousKey, previous]) => {
    if (key !== previousKey || !next.size || !previous.size) return publish()
    // New chats appear immediately, then use the same stable keys as existing rows.
    let changed = false
    let membership = next.size !== previous.size
    for (const [id, time] of next) {
      if (!previous.has(id)) membership = true
      else if (previous.get(id) !== time) changed = true
    }
    if (membership) order.value = new Map([...next].map(([id, time]) => [id, order.value.get(id) ?? time]))
    if (!changed) return
    clearTimeout(quiet)
    quiet = setTimeout(publish, 800)
    // Continuous streaming must not freeze recency indefinitely.
    deadline ??= setTimeout(publish, 4000)
  })
  onScopeDispose(cancel)
  return order
}
