<template>
  <section class="audio-settings">
    <h2>{{ t('Audio input') }}</h2>
    <UiSelect v-if="projects.length" :aria-label="t('Project')" :value="projectId" @change="selection = ($event.target as HTMLSelectElement).value">
      <option v-for="item in projects" :key="item.id" :value="item.id">{{ item.name }} ({{ item.id }})</option>
    </UiSelect>
    <p v-else>{{ t('No Projects available.') }}</p>
    <template v-if="projectId">
      <div class="service">
        <span role="status">{{ loading ? t('Checking Project audio status…') : error ? '' : !status?.asr.ready ? t('Not configured') : status.asr.route === 'remote' ? t('Remote transcription') : t('Local transcription') }}</span>
        <button type="button" :disabled="loading" @click="refresh()">{{ t('Refresh audio status') }}</button>
      </div>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-if="status?.asr.ready && status.asr.route === 'remote'">{{ t('Recordings go to {target} ({model}). This service may forward audio to a third party.', { target: status.asr.target, model: status.asr.model }) }}</p>
      <p v-else-if="status?.tts.ready && !status.asr.ready">{{ t('Speech output is configured, but transcription still needs setup.') }}</p>
      <p>{{ instructions }}</p>
      <div class="service" role="group" :aria-label="t('Push-to-talk shortcut')">
        <span>{{ t('Push-to-talk shortcut') }} <kbd aria-live="polite">{{ label || t('Disabled') }}</kbd></span>
        <button type="button" :aria-pressed="listening" @click="listening = !listening" @blur="listening = false">{{ listening ? t('Cancel') : t('Record shortcut') }}</button>
        <template v-if="!listening">
          <button v-if="shortcut" type="button" @click="setShortcut('')">{{ t('Disable') }}</button>
          <button v-if="shortcut !== DEFAULT_TALK_SHORTCUT" type="button" @click="setShortcut(DEFAULT_TALK_SHORTCUT)">{{ t('Restore default') }}</button>
        </template>
      </div>
      <p v-if="listening" role="status">{{ t('Press and release Mouse 4 or Mouse 5, or a keyboard shortcut such as F8 or Ctrl+Alt+M. Esc cancels.') }}</p>
      <p v-if="invalid" role="alert">{{ t('Unsupported or reserved shortcut. Try F8 or Ctrl+Alt+M.') }}</p>
      <label><input type="checkbox" :checked="enabled" @change="toggle" />{{ t('Send final text automatically in this Project') }}</label>
      <p>{{ enabled ? t('Busy chat or existing draft? Text stays in the composer.') : t('Review and edit the transcript before sending.') }}</p>
      <label><input type="checkbox" :checked="dictation === 'true'" @change="toggleDictation" />{{ t('Show the continuous dictation button') }}</label>
      <p>{{ t('Click the waveform to start listening. Click stop to finish. Leaving this chat or switching windows cancels dictation. Speech is detected on this device and sent in segments to Project transcription. Text goes to your draft, never directly to chat.') }}</p>
      <label><input type="checkbox" :checked="realtime === 'true'" @change="toggleRealtime" />{{ t('Show the Realtime Agent button') }}</label>
      <p>{{ t('In an existing private Web chat with local transcription, click to start sending speech as text when idle. No desktop control. Switch away to stop.') }}</p>
      <p v-if="saveFailed" role="alert">{{ t('Could not save the audio preference on this device.') }}</p>
      <details>
        <summary>{{ t('Change audio setup') }}</summary>
        <p>{{ t('Ask your agent to use the audio-input Skill to set up transcription, then refresh audio status.') }}</p>
        <p>{{ t('Local · configure on this computer') }} <code>project-audio configure</code></p>
        <p>{{ t('Remote · configure an API') }} <code>project-audio configure-remote</code></p>
      </details>
    </template>
  </section>
</template>
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiSelect from './UiSelect.vue'
import { projectBase } from '../api-url.ts'
import { useAudioPreference, useAudioAutoSend, useTalkShortcut, useSideHold, recordingShortcut } from '../audio-preference.ts'
import { DEFAULT_TALK_SHORTCUT, talkChord, talkKey, validTalkShortcut } from '../../../desktop/src/composer-shortcut.ts'
import { audioStatusResource } from '../audio-status-resource.ts'
import type { AudioStatus } from '../audio-input.ts'
import { useLiveClientPool } from '../composables/useLiveClient.ts'
import { t } from '../i18n.ts'

const props = defineProps<{ apiBase: string; projects: { id: string; name: string }[]; currentProjectId?: string }>()
const pool = useLiveClientPool()
const selection = ref('')
const projectId = computed(() => props.projects.find(p => p.id === (selection.value || props.currentProjectId))?.id ?? props.projects[0]?.id)
const base = computed(() => projectId.value ? projectBase(props.apiBase, projectId.value) : '')
const { enabled, save } = useAudioAutoSend(() => base.value)
const saveFailed = ref(false)
const { stored: dictation, save: saveDictation } = useAudioPreference(() => base.value, 'dictation')
const { stored: realtime, save: saveRealtime } = useAudioPreference(() => base.value, 'realtime')
function toggleRealtime(event: Event) {
  const input = event.target as HTMLInputElement
  saveFailed.value = !saveRealtime(input.checked)
  input.checked = realtime.value === 'true'
}
function toggleDictation(event: Event) {
  const input = event.target as HTMLInputElement
  saveFailed.value = !saveDictation(input.checked)
  input.checked = dictation.value === 'true'
}
const { shortcut, label, instructions, save: saveShortcut } = useTalkShortcut(() => base.value)
const listening = ref(false), invalid = ref(false)
function setShortcut(value: string) {
  listening.value = false
  saveFailed.value = !saveShortcut(value)
}
let sideCandidate = ''
useSideHold(() => listening.value, binding => {
  sideCandidate = binding
  invalid.value = false
}, binding => {
  if (listening.value && sideCandidate === binding) setShortcut(binding)
}, () => { listening.value = false })
watch(base, () => { listening.value = false }, { flush: 'sync' })
watch(listening, (active, _, cleanup) => {
  if (!active) return
  recordingShortcut.value = true
  let candidate = ''
  const cancel = () => { listening.value = false }
  function capture(event: KeyboardEvent) {
    if (event.key === 'Tab') { cancel(); return }
    event.stopImmediatePropagation()
    if (event.isComposing || event.keyCode === 229) { cancel(); return }
    event.preventDefault()
    if (event.key === 'Escape') { cancel(); return }
    if (event.repeat || sideCandidate) return
    if (event.type === 'keydown') {
      const next = talkChord(event)
      // Don't turn an unsupported chord into a modifier-only shortcut on release.
      invalid.value = !next || (!!candidate && !candidate.split('+').every(key => next.split('+').includes(key)))
      candidate = invalid.value ? '' : next
    } else if (candidate.split('+').includes(talkKey(event))) {
      if (validTalkShortcut(candidate)) setShortcut(candidate)
      else { invalid.value = true; candidate = '' }
    }
  }
  const host = window
  host.addEventListener('keydown', capture, { capture: true })
  host.addEventListener('keyup', capture, { capture: true })
  host.addEventListener('blur', cancel)
  cleanup(() => {
    sideCandidate = ''
    recordingShortcut.value = false
    invalid.value = false
    host.removeEventListener('keydown', capture, { capture: true })
    host.removeEventListener('keyup', capture, { capture: true })
    host.removeEventListener('blur', cancel)
  })
}, { flush: 'sync' })
function toggle(event: Event) {
  const input = event.target as HTMLInputElement
  saveFailed.value = !save(input.checked)
  input.checked = enabled.value
}
const status = ref<AudioStatus>(), loading = ref(false), error = ref('')
let refresh: () => Promise<void>
watch(base, (url, _, cleanup) => {
  status.value = undefined; error.value = ''; saveFailed.value = false
  if (!url) return
  const resource = audioStatusResource(pool, url)
  const controller = new AbortController()
  const unsubscribe = resource.subscribe(value => { status.value = value })
  cleanup(() => { controller.abort(); unsubscribe(); resource.release() })
  refresh = async () => {
    loading.value = true; error.value = ''
    try { await resource.read(controller.signal, true) }
    catch (e) { if (!controller.signal.aborted) error.value = e instanceof Error ? e.message : String(e) }
    finally { if (!controller.signal.aborted) loading.value = false }
  }
  void refresh()
}, { immediate: true })
</script>
<style scoped>
.audio-settings { font-size: 13px; line-height: 1.55; overflow-wrap: anywhere; }
h2 { margin: 0 0 16px; font-size: 16px; }
.service, label { display: flex; align-items: center; gap: 10px; margin-top: 20px; }
.service { flex-wrap: wrap; }
p { margin: 6px 0; color: var(--c-text-secondary); }
[role=alert] { color: var(--c-error); }
button { padding: 6px 10px; border: 1px solid var(--c-border); background: var(--c-bg-card); color: var(--c-text); font: inherit; cursor: pointer; }
button:hover { background: var(--c-bg-muted); }
button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
kbd { margin-inline-start: 6px; padding: 2px 5px; background: var(--c-bg-muted); font: inherit; }
input { margin: 0; accent-color: var(--c-primary); }
details { margin-top: 22px; border-top: 1px solid var(--c-border); padding-top: 14px; }
summary, label { cursor: pointer; }
code { display: block; color: var(--c-text); }
</style>
