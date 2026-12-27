import { computed, onMounted, onUnmounted, ref } from 'vue'
import { isSideShortcut, sideShortcut, storedTalkShortcut } from '../../desktop/src/composer-shortcut.ts'
import { t } from './i18n.ts'

// Settings and composers may be mounted concurrently, including in other windows.
const revision = ref(0)
export const recordingShortcut = ref(false)
export function useAudioPreference(projectBase: () => string, name: string) {
  const key = computed(() => `shadow.audio.${name}:${projectBase().replace(/\/+$/, '')}`)
  function sync(event: StorageEvent) {
    if (!event.key || event.key === key.value) revision.value++
  }
  onMounted(() => {
    const host = window
    host.addEventListener('storage', sync)
    onUnmounted(() => host.removeEventListener('storage', sync))
  })
  const stored = computed(() => {
    void revision.value
    try { return window.localStorage.getItem(key.value) }
    catch { return null }
  })
  function save(value: string | boolean) {
    try {
      window.localStorage.setItem(key.value, String(value))
      revision.value++
      return true
    } catch { return false }
  }
  return { stored, save, key }
}

export function useAudioAutoSend(projectBase: () => string) {
  const { stored, save } = useAudioPreference(projectBase, 'autoSend')
  return { enabled: computed(() => stored.value === 'true'), save }
}

export function useTalkShortcut(projectBase: () => string) {
  const { stored, save, key } = useAudioPreference(projectBase, 'talkShortcut')
  const shortcut = computed(() => storedTalkShortcut(stored.value))
  const mouse = computed(() => isSideShortcut(shortcut.value) ? shortcut.value : undefined)
  const label = computed(() => mouse.value ? t(mouse.value === 'Mouse4' ? 'Mouse 4' : 'Mouse 5') : shortcut.value.replace('Control', 'Ctrl'))
  const instructions = computed(() => label.value
    ? t('Click to record; click again to transcribe. Hold the microphone or {shortcut} to talk.', { shortcut: label.value })
    : t('Click to record; click again to transcribe. Hold the microphone to talk.'))
  return { shortcut, mouse, label, instructions, save, key }
}

// Mouse events, unlike pointerup, report the release of each individual button.
// Keep swallowing navigation through auxclick even if release changes the binding.
export function useSideHold(
  accept: (binding: string) => boolean,
  press: (binding: string) => void,
  release: (binding: string) => void,
  discard: () => void,
) {
  let held = '', released = ''
  function handle(event: MouseEvent) {
    const binding = sideShortcut(event.button)
    if (!binding) return
    if (event.type === 'mousedown') {
      released = ''
      if (event.defaultPrevented || held || !document.hasFocus() || document.hidden || !accept(binding)) return
      held = binding
    } else if (event.type === 'mouseup') {
      if (binding !== held) return
      held = ''; released = binding
    } else {
      if (binding !== released) return
      released = ''
    }
    event.preventDefault()
    event.stopImmediatePropagation()
    if (event.type === 'mousedown') press(binding)
    if (event.type === 'mouseup') release(binding)
  }
  function reset() {
    if (held) discard()
    held = released = ''
  }
  // A release outside the document may never reach the window.
  function lost(event: MouseEvent) {
    if (held && !(event.buttons & (held === 'Mouse4' ? 8 : 16))) reset()
  }
  const events = ['mousedown', 'mouseup', 'auxclick'] as const
  onMounted(() => {
    const host = window, doc = document
    for (const type of events) host.addEventListener(type, handle, { capture: true })
    host.addEventListener('mousemove', lost, { capture: true })
    doc.addEventListener('visibilitychange', reset)
    doc.addEventListener('mouseleave', reset)
    host.addEventListener('blur', reset)
    host.addEventListener('pointercancel', reset)
    onUnmounted(() => {
      for (const type of events) host.removeEventListener(type, handle, { capture: true })
      host.removeEventListener('mousemove', lost, { capture: true })
      doc.removeEventListener('visibilitychange', reset)
      doc.removeEventListener('mouseleave', reset)
      host.removeEventListener('blur', reset)
      host.removeEventListener('pointercancel', reset)
    })
  })
}
