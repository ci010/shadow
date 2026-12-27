import { computed, onMounted, onUnmounted, ref } from 'vue'
import { storedTalkShortcut } from '../../desktop/src/composer-shortcut.ts'
import { t } from './i18n.ts'

// Settings and composers may be mounted concurrently, including in other windows.
const revision = ref(0)
export const recordingShortcut = ref(false)
function useAudioPreference(projectBase: () => string, name: string) {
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
  const label = computed(() => shortcut.value.replace('Control', 'Ctrl'))
  const instructions = computed(() => label.value
    ? t('Click to record; click again to transcribe. Hold the microphone or {shortcut} to talk.', { shortcut: label.value })
    : t('Click to record; click again to transcribe. Hold the microphone to talk.'))
  return { shortcut, label, instructions, save, key }
}
