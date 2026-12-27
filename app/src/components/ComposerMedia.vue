<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { recordingFile, type MediaPicker } from '../composer-media.ts'
import { t } from '../i18n.ts'

const emit = defineEmits<{ pick: [mode: MediaPicker]; attach: [file: File] }>()
const phase = ref<'idle' | 'asking' | 'recording' | 'saving'>('idle')
const seconds = ref(0)
const error = ref('')
let generation = 0
let stream: MediaStream | undefined
let recorder: MediaRecorder | undefined
let timer: ReturnType<typeof setInterval> | undefined

function cancel() {
  generation++
  clearInterval(timer)
  if (recorder?.state === 'recording') recorder.stop()
  stream?.getTracks().forEach(track => track.stop())
  stream = recorder = undefined
  phase.value = 'idle'
}
function background() { if (document.hidden) cancel() }
onMounted(() => document.addEventListener('visibilitychange', background))
onBeforeUnmount(() => { document.removeEventListener('visibilitychange', background); cancel() })

function finish() {
  if (recorder?.state !== 'recording') return
  phase.value = 'saving'
  clearInterval(timer)
  recorder.stop()
}
async function record() {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    emit('pick', 'audio')
    return
  }
  const id = ++generation
  error.value = ''
  phase.value = 'asking'
  function fail() {
    if (id !== generation) return
    cancel()
    error.value = t('Could not record audio. Check microphone access or attach an audio file.')
  }
  try {
    const source = await navigator.mediaDevices.getUserMedia({ audio: true })
    if (id !== generation) { source.getTracks().forEach(track => track.stop()); return }
    stream = source
    const session = recorder = new MediaRecorder(source)
    const chunks: Blob[] = []
    session.ondataavailable = event => { if (event.data.size) chunks.push(event.data) }
    session.onerror = fail
    session.onstop = () => {
      if (id !== generation) return
      if (phase.value !== 'saving' || !chunks.length) return fail()
      cancel()
      emit('attach', recordingFile(chunks, session.mimeType))
    }
    session.start()
    phase.value = 'recording'
    seconds.value = 0
    const start = Date.now()
    timer = setInterval(() => {
      seconds.value = Math.floor((Date.now() - start) / 1000)
      if (seconds.value >= 600) finish()
    }, 1000)
  } catch { fail() }
}
</script>

<template>
  <div class="media-actions">
    <template v-if="phase === 'idle'">
      <button type="button" @click="emit('pick', 'library')"><span class="i-lucide-images" aria-hidden="true" />{{ t('Photo library') }}</button>
      <button type="button" @click="emit('pick', 'photo')"><span class="i-lucide-camera" aria-hidden="true" />{{ t('Take photo') }}</button>
      <button type="button" @click="emit('pick', 'video')"><span class="i-lucide-video" aria-hidden="true" />{{ t('Record video') }}</button>
      <button type="button" @click="record"><span class="i-lucide-mic" aria-hidden="true" />{{ t('Record audio') }}</button>
    </template>
    <template v-else>
      <span role="status">{{ phase === 'asking' ? t('Waiting for microphone access…') : phase === 'saving' ? t('Saving…') : t('Recording…') }}</span>
      <span v-if="phase === 'recording'">{{ Math.floor(seconds / 60) }}:{{ String(seconds % 60).padStart(2, '0') }} / 10:00</span>
      <button type="button" @click="cancel">{{ t('Cancel') }}</button>
      <button v-if="phase === 'recording'" type="button" class="stop" @click="finish"><span class="i-lucide-square" aria-hidden="true" />{{ t('Stop and attach') }}</button>
    </template>
  </div>
  <p v-if="error" role="alert">{{ error }}</p>
</template>

<style scoped>
.media-actions { display: flex; flex-wrap: wrap; align-items: center; padding-block: 4px 8px; border-bottom: 1px solid var(--c-border); }
button, .media-actions > span { box-sizing: border-box; flex: 1 1 25%; min-width: 0; display: flex; flex-direction: column; gap: 6px; align-items: center; justify-content: center; min-height: 64px; border: 0; padding: 4px; font: inherit; font-size: 13px; color: var(--c-text); background: transparent; text-align: center; overflow-wrap: anywhere; }
button { cursor: pointer; }
button span { font-size: 21px; }
button:active { background: var(--c-bg-muted); }
button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
.stop, p { color: var(--c-error); }
p { font-size: 14px; padding-inline: 10px; }
</style>
