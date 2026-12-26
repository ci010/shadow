import { onMounted, onUnmounted, readonly, ref } from 'vue'

const now = ref(new Date())
let subscribers = 0
let timer: ReturnType<typeof setInterval> | undefined

/** One shared clock keeps visible message dates fresh across midnight and sleep. */
export function useMessageClock() {
  onMounted(() => {
    // Recycling one virtual row must not invalidate every mounted timestamp.
    if (subscribers++ === 0) {
      now.value = new Date()
      timer = setInterval(() => { now.value = new Date() }, 15_000)
    }
  })
  onUnmounted(() => {
    if (--subscribers === 0) {
      clearInterval(timer)
      timer = undefined
    }
  })
  return readonly(now)
}
