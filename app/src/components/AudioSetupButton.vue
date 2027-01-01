<template>
  <div class="audio-input">
    <HoverInfo v-if="canRealtime" :text="realtimeAction" v-slot="{ triggerProps }">
      <button v-bind="triggerProps" type="button" data-composer-microphone class="realtime-button"
        :class="{ listening: realtime }" :aria-label="realtimeAction" :aria-pressed="realtime"
        :disabled="!realtime && (disabled || loading || phase !== 'idle' || !keyboardActive)"
        @click="toggleContinuous($event, true)">
        <span :class="realtime ? 'i-lucide-mic-off' : 'i-lucide-radio'" class="w-5 h-5" aria-hidden="true" />
      </button>
    </HoverInfo>
    <HoverInfo v-if="!desktopKey && dictation === 'true' && !realtime" :text="dictationHint" v-slot="{ triggerProps }">
      <button v-bind="triggerProps" type="button" data-composer-microphone
        class="dictation-button" :class="{ listening: continuous }" :aria-label="dictationAction" :aria-pressed="continuous"
        :disabled="!continuous && (disabled || loading || !canRecord || phase !== 'idle' || !keyboardActive)"
        @click="toggleContinuous($event, false)">
        <span :class="continuous ? 'i-lucide-square' : 'i-lucide-audio-lines'" class="w-5 h-5" aria-hidden="true" />
      </button>
    </HoverInfo>
    <HoverInfo v-if="!desktopKey" :text="hint" :disabled="phase !== 'idle'" v-slot="{ triggerProps }">
      <button v-bind="triggerProps" type="button" data-composer-microphone
        :data-keyboard-active="!!shortcut && !recordingShortcut && visible && keyboardActive && !disabled && !loading && phase === 'idle' && canRecord"
        :data-talk-preference="preferenceKey"
        :disabled="disabled || continuous || phase === 'processing'" :aria-disabled="disabled || continuous || loading || phase === 'processing'"
        :aria-busy="loading || phase === 'processing'" :aria-label="continuous ? t('Audio input') : mouse && phase === 'idle' ? `${actionLabel}. ${hint}` : actionLabel"
        :aria-keyshortcuts="mouse ? undefined : shortcut || undefined"
        :data-talk-mouse="mouse"
        @click="click" @pointerdown="pointerDown" @pointermove="pointerMove" @contextmenu.prevent>
        <span v-if="!continuous && canRecord && autoSend" class="audio-auto-send i-lucide-send" aria-hidden="true" />
        <span class="audio-mic-indicator" :class="`audio-mic-${phase}`" :data-audio-phase="phase" :style="{ '--audio-level': level }" aria-hidden="true"><span class="i-lucide-mic w-5 h-5" /></span>
      </button>
    </HoverInfo>
    <Teleport :to="feedbackTarget || 'body'" :disabled="!feedbackTarget">
      <div v-if="phase !== 'idle' || error || notice || consentRoute" class="audio-feedback">
        <div v-if="consentRoute" class="desktop-consent">
          <p>{{ t('Recordings go to {target} ({model}). This service may forward audio to a third party.', { target: status?.asr.target, model: status?.asr.model }) }}</p>
          <p>{{ t('Speech segments will upload continuously. Transcripts can control the desktop.') }}</p>
          <button type="button" class="btn btn-sm" data-composer-microphone @click="toggleContinuous($event, true, consentRoute)">{{ t('Allow uploads and start listening') }}</button>
          <button type="button" class="btn btn-sm" @click="cancel">{{ t('Cancel') }}</button>
        </div>
        <template v-if="phase !== 'idle'">
          <div class="audio-progress">
            <strong role="status" aria-live="polite">{{ phaseLabel }}</strong>
            <span v-if="phase === 'recording'" aria-hidden="true">{{ duration }}</span>
            <span v-if="realtime && desktopKey">{{ t('Say “stop” or press Esc to stop listening and cancel the desktop action.') }}</span>
            <span v-else-if="realtime">{{ t('Say “stop” or press Esc to stop listening and cancel your voice request.') }}</span>
            <span v-else-if="continuous">{{ t('Esc cancels pending dictation.') }}</span>
            <span v-else-if="phase !== 'processing'">{{ swipeCancel ? t('Release to cancel') : t('Esc or swipe up on the microphone to cancel.') }}</span>
          </div>
          <div v-if="continuous && entry === 'remote-ready'">{{ t('Recordings go to {target} ({model}). This service may forward audio to a third party.', { target: status?.asr.target, model: status?.asr.model }) }}</div>
          <div v-else-if="entry === 'remote-ready' && phase !== 'processing'">{{ t('After recording: {target} ({model})', { target: status?.asr.target, model: status?.asr.model }) }}</div>
          <div v-if="provisional" class="audio-provisional" role="status"><small>{{ t('Provisional · buffered local transcription') }}</small><p>{{ provisional }}</p></div>
        </template>
        <span v-if="error" role="alert">{{ error }}</span>
        <span v-if="notice" role="status">{{ notice }}</span>
      </div>
    </Teleport>
  </div>
</template>
<script setup lang="ts">
import HoverInfo from './HoverInfo.vue'
import { SpeechSegments, loadDetector } from '../audio-vad.ts'
import { useAudioPreference, useAudioAutoSend, useTalkShortcut, useSideHold, recordingShortcut } from '../audio-preference.ts'
import { talkChord, talkKey } from '../../../desktop/src/composer-shortcut.ts'
import { audioStatusResource } from '../audio-status-resource.ts'
import { useLiveClientPool } from '../composables/useLiveClient.ts'
import { computed, onMounted, onActivated, onDeactivated, onUnmounted, ref, watch } from 'vue'
import { audioEntry, recognizedTranscript, recordMicrophone, prepareMicrophone, type MicrophonePreparation, type AudioStatus, NoAudioSignalError } from '../audio-input'
import { AudioSignalMeter } from '../audio-signal.ts'
import { openAudioStream } from '../audio-stream.ts'
import { apiUrl } from '../api-url'
import { t } from '../i18n.ts'
const props = withDefaults(defineProps<{ disabled: boolean; desktopKey?: symbol; desktopTurn?: string | null; realtimeAllowed?: boolean; draftOnly?: boolean; feedbackTarget?: HTMLElement; visible?: boolean; keyboardActive?: boolean; apiBase: string; draftKey: string; draftRevision?: number; sessionId?: string; navigation?: string }>(), { visible: true, keyboardActive: true })
const livePool = useLiveClientPool()
const emit = defineEmits<{ transcript: [text: string, autoSend: boolean]; realtimeText: [text: string, sessionId: string, signal: AbortSignal, desktopKey?: symbol, turn?: string | null]; desktopStop: [key: symbol, turn?: string | null] }>()
const status = ref<AudioStatus>(), loading = ref(false), error = ref(''), notice = ref('')
const { enabled: directSend } = useAudioAutoSend(() => props.apiBase)
const autoSend = computed(() => !props.draftOnly && directSend.value)
const swipeCancel = ref(false)
let touchY: number | undefined
const level = ref(0), provisional = ref('')
let stream: Awaited<ReturnType<typeof openAudioStream>> | undefined
let streaming: Promise<void> | undefined
const phase = ref<'idle' | 'acquiring' | 'recording' | 'processing'>('idle')
const entry = computed(() => status.value ? audioEntry(status.value) : 'setup')
const canRecord = computed(() => entry.value !== 'setup')
const setupHint = computed(() => t('Set up transcription in App settings → Audio input.'))
const { shortcut, mouse, instructions, key: preferenceKey } = useTalkShortcut(() => props.apiBase)
const hint = computed(() => {
  if (loading.value) return t('Checking Project audio status…')
  if (!canRecord.value) return setupHint.value
  if (entry.value === 'remote-ready') return t('Recordings go to {target} ({model}). This service may forward audio to a third party.', { target: status.value?.asr.target, model: status.value?.asr.model }) + ' ' + instructions.value
  return instructions.value
})
const actionLabel = computed(() => canRecord.value && autoSend.value ? t(phase.value === 'idle' ? 'Record and send' : 'Stop and send') : t(phase.value === 'idle' ? 'Audio input' : 'Stop and transcribe'))
const { stored: dictation } = useAudioPreference(() => props.apiBase, 'dictation')
const continuous = ref(false), realtime = ref(false)
const { stored: realtimePreference } = useAudioPreference(() => props.apiBase, 'realtime')
const consentRoute = ref<string>()
const desktopRoute = computed(() => {
  const asr = status.value?.asr
  if (!props.desktopKey || entry.value !== 'remote-ready' || !asr?.target || !asr.model?.trim() || !asr.routeToken?.trim()) return
  try {
    const url = new URL(asr.target)
    if (url.origin === asr.target && ['http:', 'https:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return asr.routeToken
  } catch { return }
})
const canRealtime = computed(() => props.realtimeAllowed && props.sessionId?.startsWith('web:chat-')
  && (props.desktopKey || realtimePreference.value === 'true') && (entry.value === 'local-ready' || !!desktopRoute.value))
const realtimeAction = computed(() => realtime.value ? t('Stop Realtime Agent') : props.desktopKey ? t('Start continuous desktop voice control') : t('Start Realtime Agent · send speech as text'))
const dictationAction = computed(() => continuous.value ? t(phase.value === 'recording' ? 'Stop dictation' : 'Cancel dictation') : t('Start continuous dictation'))
const dictationHint = computed(() => continuous.value ? dictationAction.value : !canRecord.value ? setupHint.value : entry.value === 'remote-ready'
  ? `${dictationAction.value}. ${t('Recordings go to {target} ({model}). This service may forward audio to a third party.', { target: status.value?.asr.target, model: status.value?.asr.model })}` : dictationAction.value)
const phaseLabel = computed(() => t(phase.value === 'acquiring' ? 'Waiting for microphone…' : phase.value === 'recording' ? realtime.value ? props.desktopKey ? 'Desktop voice control · listening' : 'Realtime Agent · sending text when idle' : continuous.value ? 'Listening · draft only' : 'Recording…' : 'Processing audio…'))
const seconds = ref(0)
const duration = computed(() => {
  const pad = (n: number) => String(n).padStart(2, '0')
  const minutes = Math.floor(seconds.value / 60)
  const clock = minutes < 60 ? minutes : `${Math.floor(minutes / 60)}:${pad(minutes % 60)}`
  return `${clock}:${pad(seconds.value % 60)}`
})
watch(phase, (value, _, cleanup) => {
  if (value !== 'recording') return
  seconds.value = 0
  const started = performance.now()
  const timer = setInterval(() => { seconds.value = Math.floor((performance.now() - started) / 1000) }, 250)
  cleanup(() => clearInterval(timer))
})
watch([error, notice], ([problem, message], _, cleanup) => {
  if (!problem && !message) return
  const timer = setTimeout(() => { error.value = ''; notice.value = '' }, 8000)
  cleanup(() => clearTimeout(timer))
})
let captureRoute: string | undefined, sendOnFinish = false
let capture: Awaited<ReturnType<typeof recordMicrophone>> | undefined
let generation = 0, controller: AbortController | undefined, limit: ReturnType<typeof setTimeout> | undefined
let arm: ReturnType<typeof setTimeout> | undefined, hold: ReturnType<typeof setTimeout> | undefined
let preparation: MicrophonePreparation | undefined
let owner: 'click' | 'pointer' | 'keyboard' | 'side' | undefined, pendingStop = false, suppressClick = false, active = true, blockedChord = false
let pointerId: number | undefined, clickReset: ReturnType<typeof setTimeout> | undefined
let endDictation: (() => void) | undefined
defineExpose({ cancel })
function stopListening(turn?: string | null) {
  if (props.desktopKey && realtime.value) emit('desktopStop', props.desktopKey, turn)
  cancel()
}
function cancel() {
  consentRoute.value = undefined
  endDictation = undefined; continuous.value = false; realtime.value = false
  touchY = undefined; swipeCancel.value = false
  error.value = ''; notice.value = ''
  if (pointerId !== undefined) suppressClick = true
  preparation?.cancel(); preparation = undefined
  generation++; stream?.cancel(); stream = undefined; streaming = undefined; provisional.value = ''; level.value = 0; controller?.abort(); controller = undefined; capture?.cancel(); capture = undefined
  clearTimeout(limit); clearTimeout(arm); clearTimeout(hold); arm = hold = undefined
  owner = undefined; pendingStop = false; pointerId = undefined; blockedChord = false; phase.value = 'idle'; loading.value = false
}
let capability: ReturnType<typeof audioStatusResource> | undefined
let unobserveCapability: (() => void) | undefined
function releaseCapability() {
  unobserveCapability?.(); unobserveCapability = undefined
  capability?.release(); capability = undefined
  status.value = undefined
}
function activateCapability() {
  if (!active || !props.visible || capability) return
  capability = audioStatusResource(livePool, props.apiBase)
  unobserveCapability = capability.subscribe(value => { status.value = value })
  void refresh()
}
async function refresh() {
  if (!capability) return
  cancel()
  status.value = undefined; error.value = ''; loading.value = true
  const own = generation; controller = new AbortController()
  try {
    const value = await capability.read(controller.signal)
    if (own === generation) status.value = value
  } catch (e) { if (own === generation) error.value = audioError(e) }
  finally { if (own === generation) loading.value = false }
}
async function start(kind: typeof owner) {
  if (props.desktopKey || !active || props.disabled || phase.value !== 'idle' || !canRecord.value) return
  sendOnFinish = autoSend.value
  captureRoute = entry.value === 'remote-ready' ? status.value?.asr.routeToken : undefined
  owner = kind; pendingStop = false; error.value = ''; notice.value = ''; phase.value = 'acquiring'; const own = generation
  controller = new AbortController()
  try {
    let meter: AudioSignalMeter | undefined
    let queued: Float32Array[] = []
    let rate = 0
    const drain = () => { if (!stream || !meter?.hasSignal) return; for (const samples of queued) stream.push(samples, rate); queued = [] }
    const prepared = preparation; preparation = undefined
    const recording = await recordMicrophone(controller.signal, {
      onLevel: value => { if (own === generation) level.value = value },
      onSamples: (samples, sampleRate) => {
        if (own !== generation || captureRoute || !props.sessionId) return
        rate = sampleRate; meter ??= new AudioSignalMeter(rate); meter.push(samples)
        queued.push(samples); drain()
      },
    }, prepared)
    if (own !== generation) { recording.cancel(); return }
    capture = recording; phase.value = 'recording'
    if (props.sessionId && !captureRoute) {
      const signal = controller.signal
      streaming = (async () => {
        const opened = await openAudioStream(props.apiBase, props.sessionId!, signal, text => { if (own === generation) provisional.value = recognizedTranscript(text) })
        if (own !== generation) { opened?.cancel(); return }
        stream = opened; drain()
        if (!opened) notice.value = t('Streaming unavailable; transcribing locally when stopped.')
      })()
      // Mark rejection handled while the user is still recording; stop surfaces it.
      void streaming.catch(e => { if (own === generation) { cancel(); error.value = audioError(e) } })
    }
    limit = setTimeout(() => { cancel(); error.value = t('Recording limit reached. Record again and stop within 60 seconds.') }, 60_000)
    if (pendingStop) void stop()
  } catch (e) { if (own === generation) { phase.value = 'idle'; owner = undefined; error.value = audioError(e) } }
}
async function stop() {
  if (phase.value === 'acquiring') { pendingStop = true; return }
  const recording = capture; if (!recording || phase.value !== 'recording') return
  const route = captureRoute, own = generation
  const deliver = (raw: string) => {
    if (own !== generation) return
    const text = recognizedTranscript(raw)
    if (text) emit('transcript', text, sendOnFinish && autoSend.value)
    else notice.value = t('No speech recognized. Try again.')
  }
  capture = undefined; clearTimeout(limit); owner = undefined; phase.value = 'processing'
  try {
    const wav = await recording.stop()
    if (own !== generation) return
    await streaming
    if (own !== generation) return
    if (stream) {
      deliver(await stream.finish())
      return
    }
    if (own !== generation) return
    deliver(await transcribe(wav, route, controller!.signal))
  } catch (e) { if (own === generation) { if (e instanceof NoAudioSignalError) notice.value = t('No speech recognized. Try again.'); else error.value = audioError(e) } }
  finally { if (own === generation) { generation++; stream?.cancel(); stream = undefined; controller?.abort(); controller = undefined; streaming = undefined; provisional.value = ''; level.value = 0; phase.value = 'idle' } }
}
async function transcribe(wav: Blob, route: string | undefined, signal: AbortSignal): Promise<string> {
  const headers: Record<string, string> = { 'Content-Type': 'audio/wav' }
  if (route) headers['X-Shadow-ASR-Route'] = route
  const response = await fetch(apiUrl(props.apiBase, '/api/audio/transcribe'), { method: 'POST', headers, body: wav, signal })
  const value = await response.json()
  if (!response.ok) throw new Error(value.error || t('Transcription failed.'))
  if (typeof value.text !== 'string') throw new Error(t('Invalid transcription response.'))
  return value.text
}
async function toggleContinuous(event: MouseEvent, live: boolean, approvedRoute?: string) {
  if (continuous.value) { if (!realtime.value && endDictation) endDictation(); else stopListening(); return }
  if (!event.isTrusted || event.button !== 0 || (live ? !canRealtime.value : dictation.value !== 'true') || !active || !props.visible || !props.keyboardActive
    || props.disabled || loading.value || !canRecord.value || recordingShortcut.value || !document.hasFocus() || document.hidden
    || phase.value !== 'idle' || arm || hold) return
  if (approvedRoute && (approvedRoute !== consentRoute.value || approvedRoute !== desktopRoute.value)) return
  if (live && desktopRoute.value && !approvedRoute) {
    consentRoute.value = desktopRoute.value
    return
  }
  consentRoute.value = undefined
  if (!reserve()) return
  const sessionId = props.sessionId
  realtime.value = live
  const route = live ? approvedRoute : entry.value === 'remote-ready' ? status.value?.asr.routeToken : undefined
  const own = ++generation
  controller = new AbortController()
  const { signal } = controller
  continuous.value = true; phase.value = 'acquiring'; error.value = notice.value = ''
  // Bound acquisition only. Never renew the gesture grant or reopen a lost stream.
  const interrupted = () => {
    if (own !== generation) return
    cancel()
    if (live) error.value = t('Microphone unavailable. Check access and start Realtime Agent again.')
  }
  limit = setTimeout(interrupted, 60_000)
  let tail = Promise.resolve(), queued = 0, inserted = false
  const fail = (e: unknown) => {
    if (own !== generation) return
    cancel(); error.value = audioError(e)
  }
  try {
    const detect = await loadDetector(signal).catch(() => { throw new Error(t('Could not load speech detection. Try manual recording.')) })
    if (own !== generation) return
    const submit = (wav: Blob) => {
      const { desktopKey, desktopTurn } = props
      if (++queued > 3) throw new Error(live ? t('Transcription fell behind. Realtime Agent stopped.') : t('Transcription fell behind. Dictation stopped.'))
      tail = tail.then(async () => {
        if (own !== generation) return
        const text = recognizedTranscript(await transcribe(wav, route, signal))
        queued--
        if (own !== generation || !text) return
        if (!live) { inserted = true; emit('transcript', text, false); return }
        if (!canRealtime.value || !sessionId || sessionId !== props.sessionId || !props.visible || !props.keyboardActive
          || props.disabled || document.hidden || !document.hasFocus()) { cancel(); return }
        if (/^(?:stop|停止)[。.!！?？]*$/iu.test(text)) { stopListening(desktopTurn ?? null); return }
        emit('realtimeText', text, sessionId, signal, desktopKey, desktopTurn)
      }).catch(fail)
    }
    const segments = live ? new SpeechSegments(detect, submit, 'realtime') : new SpeechSegments(detect, submit)
    const prepared = preparation; preparation = undefined
    const recording = await recordMicrophone(signal, {
      streamOnly: true,
      onInterrupted: interrupted,
      onSamples(samples, rate) {
        if (own !== generation) return
        try { segments.push(samples, rate) } catch (e) { fail(e) }
      },
    }, prepared)
    if (own !== generation) { recording.cancel(); return }
    clearTimeout(limit)
    phase.value = 'recording'; capture = recording
    if (live) return // Stopping realtime always discards buffered speech, never flushes it.
    endDictation = () => {
      endDictation = undefined
      recording.cancel(); capture = undefined; phase.value = 'processing'
      try { segments.finish() } catch (e) { fail(e); return }
      limit = setTimeout(() => fail(new Error(t('Transcription failed.'))), 60_000)
      void tail.then(() => {
        if (own !== generation) return
        cancel()
        if (!inserted) notice.value = t('No speech recognized. Try again.')
      })
    }
  } catch (e) { fail(e) }
}
function click(event?: MouseEvent) {
  if (continuous.value) return
  if (suppressClick && event?.detail !== 0) { suppressClick = false; return }
  if (props.disabled || loading.value) return
  if (phase.value === 'acquiring' || phase.value === 'recording') { void stop(); return }
  if (canRecord.value) void start('click'); else notice.value = setupHint.value
}
function audioError(e: unknown) {
  const message = e instanceof Error ? e.message : String(e)
  return message.includes('Microphone requires a trusted composer gesture')
    ? t('Microphone gesture not recognized. Update and restart the desktop app, then try again.') : message
}
function reserve() {
  try { preparation?.cancel(); preparation = prepareMicrophone(); return true }
  catch (e) { error.value = audioError(e); return false }
}
function pointerDown(e: PointerEvent) {
  if (e.button !== 0 || pointerId !== undefined || !active || !props.visible || props.disabled || loading.value || !canRecord.value || hold || arm) return
  suppressClick = false
  if (e.pointerType === 'touch' && phase.value !== 'processing') {
    touchY = e.clientY
    if (phase.value !== 'idle') { pointerId = e.pointerId; return }
  }
  if (phase.value !== 'idle' || !reserve()) return
  pointerId = e.pointerId
  hold = setTimeout(() => { hold = undefined; suppressClick = true; void start('pointer') }, 300)
}
function pointerMove(e: PointerEvent) {
  if (e.pointerId === pointerId && touchY !== undefined) swipeCancel.value = touchY - e.clientY >= 40
}
function pointerUp(e: PointerEvent) {
  if (e.pointerId !== pointerId) return
  if (swipeCancel.value) { cancel(); return }
  touchY = undefined
  clearTimeout(hold); hold = undefined; pointerId = undefined
  // A short press opens no tracks; click gets a fresh trusted approval.
  preparation?.cancel(); preparation = undefined
  if (owner === 'pointer') void stop()
  // The synthetic click follows pointerup in the same task. An outside release
  // has no click, so do not swallow the user's next independent activation.
  clearTimeout(clickReset); clickReset = setTimeout(() => { clickReset = undefined; suppressClick = false }, 0)
}
function armShortcut(kind: 'keyboard' | 'side') {
  arm = setTimeout(() => {
    arm = undefined
    if (!document.hasFocus() || document.hidden) { cancel(); return }
    void start(kind)
  }, 300)
}
useSideHold(binding => !props.desktopKey && active && props.visible && props.keyboardActive && !recordingShortcut.value && mouse.value === binding,
  () => {
    if (props.disabled || phase.value !== 'idle' || arm || hold || loading.value || !canRecord.value || !reserve()) return
    armShortcut('side')
  },
  binding => {
    if (binding !== mouse.value) return
    if (arm) cancel()
    else if (owner === 'side') void stop()
  },
  () => { if (owner === 'side' || (mouse.value && arm)) cancel() })
function keyDown(e: KeyboardEvent) {
  if (!active || props.visible === false || props.keyboardActive === false || typeof document === 'undefined' || !document.hasFocus() || document.hidden) return
  if (recordingShortcut.value) return
  if (e.key === 'Escape') { cancel(); return }
  if (props.desktopKey) return
  const binding = shortcut.value
  if (!binding || mouse.value) return
  const chord = talkChord(e)
  if (e.defaultPrevented || !chord || !chord.split('+').every(key => binding.split('+').includes(key))) {
    if (arm || owner === 'keyboard') cancel()
    blockedChord = true
    return
  }
  if (chord !== binding || blockedChord) return
  if (e.repeat) {
    if (arm || owner === 'keyboard') e.preventDefault()
    return
  }
  if (props.disabled || phase.value !== 'idle' || arm || hold || loading.value || !canRecord.value) return
  if (!reserve()) return
  e.preventDefault()
  armShortcut('keyboard')
}
function keyUp(e: KeyboardEvent) {
  blockedChord = false
  if (!shortcut.value.split('+').includes(talkKey(e))) return
  if (arm) { clearTimeout(arm); arm = undefined; preparation?.cancel(); preparation = undefined }
  if (owner === 'keyboard') void stop()
}
watch([shortcut, recordingShortcut], () => {
  blockedChord = false
  if (arm || owner === 'keyboard' || owner === 'side') cancel()
}, { flush: 'sync' })
function visibility() { if (document.hidden) cancel() }
// Observe conflicts and releases even if an editor or shortcut handler stops
// propagation. Only the bubble listener may start a new hold.
function interruptHold(e: Event) {
  if (realtime.value && (e as KeyboardEvent).key === 'Escape') {
    e.preventDefault(); e.stopImmediatePropagation(); stopListening(); return
  }
  if (mouse.value) {
    if ((arm || owner === 'side') && (e as KeyboardEvent).key === 'Escape') cancel()
    return
  }
  if (!arm && owner !== 'keyboard') return
  if (e.type === 'compositionstart' || talkChord(e as KeyboardEvent) !== shortcut.value) cancel()
}
function attach() {
  active = true
  window.addEventListener('keydown', interruptHold, { capture: true })
  window.addEventListener('compositionstart', interruptHold, { capture: true })
  window.addEventListener('keydown', keyDown)
  window.addEventListener('keyup', keyUp, { capture: true })
  window.addEventListener('pointerup', pointerUp)
  window.addEventListener('pointercancel', cancel)
  window.addEventListener('blur', cancel)
  window.addEventListener('pagehide', cancel)
  document.addEventListener('visibilitychange', visibility)
}
function detach() {
  clearTimeout(clickReset); active = false; cancel(); releaseCapability()
  window.removeEventListener('keydown', interruptHold, { capture: true })
  window.removeEventListener('compositionstart', interruptHold, { capture: true })
  window.removeEventListener('keydown', keyDown)
  window.removeEventListener('keyup', keyUp, { capture: true })
  window.removeEventListener('pointerup', pointerUp)
  window.removeEventListener('pointercancel', cancel)
  window.removeEventListener('blur', cancel)
  window.removeEventListener('pagehide', cancel)
  document.removeEventListener('visibilitychange', visibility)
}
onMounted(() => { attach(); activateCapability() }); onActivated(() => { attach(); activateCapability() }); onDeactivated(detach); onUnmounted(detach)
watch(() => props.apiBase, () => { lastRoute = undefined; cancel(); releaseCapability(); activateCapability() })
watch(() => [props.draftKey, props.draftRevision, props.sessionId], () => { cancel() })
// Never continue capture or deliver a result across a service change.
let lastRoute: string | undefined
watch(status, value => {
  const route = value?.asr.ready ? JSON.stringify([value.asr.route, value.asr.routeToken, value.asr.target, value.asr.model]) : 'setup'
  if (lastRoute !== undefined && lastRoute !== route && (phase.value !== 'idle' || arm || hold || consentRoute.value)) cancel()
  lastRoute = route
}, { flush: 'sync' })
watch(() => props.desktopKey, cancel, { flush: 'sync' })
watch(() => props.disabled, value => { if (value) cancel() })
watch(() => props.visible, value => { if (!value) { cancel(); releaseCapability() } else activateCapability() })
watch(() => props.keyboardActive, value => { if (value === false && (continuous.value || owner === 'keyboard' || owner === 'side' || arm)) cancel() })
watch([() => props.navigation, recordingShortcut], () => { if (continuous.value) cancel() }, { flush: 'sync' })
watch(dictation, () => { if (continuous.value && !realtime.value) cancel() }, { flush: 'sync' })
watch(canRealtime, allowed => { if (!allowed && (realtime.value || consentRoute.value)) cancel() }, { flush: 'sync' })
</script>
<style scoped>
.audio-input { display: flex; align-items: center; gap: 4px; position: relative; font-size: 12px; }
.audio-input button { display: inline-flex; align-items: center; position: relative; justify-content: center; width: 32px; height: 32px; padding: 0; border: 0; border-radius: var(--radius-control); background: transparent; color: var(--c-text-secondary); font: inherit; cursor: pointer; touch-action: none; user-select: none; -webkit-touch-callout: none; }
.audio-mic-indicator { position: relative; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 50%; }
.audio-mic-recording { color: var(--c-primary); background: color-mix(in srgb, var(--c-primary) 8%, transparent); box-shadow: 0 0 0 calc(1px + var(--audio-level, 0) * 6px) color-mix(in srgb, var(--c-primary) 22%, transparent); transition: box-shadow 90ms linear; animation: input-breathe 9s ease-in-out infinite; }
.audio-mic-recording::before { content: ''; position: absolute; inset: -3px; border: 1px solid var(--c-primary); border-radius: 50%; opacity: calc(.15 + var(--audio-level, 0) * .6); transform: scale(calc(1 + var(--audio-level, 0) * .3)); transition: transform 90ms linear, opacity 90ms linear; }
.audio-mic-acquiring { opacity: .55; }
.audio-mic-processing::after { content: ''; position: absolute; inset: -3px; border: 2px solid currentColor; border-top-color: transparent; border-radius: 50%; animation: audio-processing-spin 1s linear infinite; }
@keyframes audio-processing-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .audio-mic-recording, .audio-mic-processing::after { animation: none; } }
.audio-input button:hover { background: var(--c-bg-muted); color: var(--c-text); }
.audio-input button.listening { color: var(--c-primary); background: var(--c-selection-bg); }
.audio-input button:disabled { cursor: default; opacity: .5; }
button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
.audio-input { flex-shrink: 0; }
.audio-auto-send { position: absolute; top: 0; right: 0; width: 11px; height: 11px; color: var(--c-primary); }
@media (pointer: coarse) { .audio-input button { width: 44px; height: 44px; } }
.audio-feedback { position: absolute; inset-inline: 0; bottom: calc(100% + 4px); z-index: 10; max-height: 28dvh; overflow: auto; overflow-wrap: anywhere; padding: 8px 12px; border: 1px solid var(--c-border); background: var(--c-bg-input); color: var(--c-text-secondary); font-size: 12px; line-height: 1.5; }
.audio-progress { display: flex; flex-wrap: wrap; gap: 2px 10px; font-variant-numeric: tabular-nums; }
.audio-progress strong { color: var(--c-primary); }
.audio-provisional p { margin: 2px 0 0; font-size: 14px; color: var(--c-text); white-space: pre-wrap; }
[role=alert] { color: var(--c-error); }
</style>
