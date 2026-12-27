import { computed, onMounted, onUnmounted, ref } from 'vue'

// Settings and composers may be mounted concurrently, including in other windows.
const revision = ref(0)
export function useAudioAutoSend(projectBase: () => string) {
  const key = computed(() => `shadow.audio.autoSend:${projectBase().replace(/\/+$/, '')}`)
  function sync(event: StorageEvent) {
    if (!event.key || event.key === key.value) revision.value++
  }
  onMounted(() => {
    const host = window
    host.addEventListener('storage', sync)
    onUnmounted(() => host.removeEventListener('storage', sync))
  })
  const enabled = computed(() => {
    void revision.value
    try { return window.localStorage.getItem(key.value) === 'true' }
    catch { return false }
  })
  function save(value: boolean) {
    try {
      window.localStorage.setItem(key.value, String(value))
      revision.value++
      return true
    } catch { return false }
  }
  return { enabled, save }
}
