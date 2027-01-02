<script setup lang="ts">
import { computed, ref, watch, nextTick } from 'vue'
import { useRouter } from 'vue-router'
import UiSelect from './UiSelect.vue'
import HoverInfo from './HoverInfo.vue'
import { t } from '../i18n.ts'
import { modelDisplayName } from '../model-selection.ts'
import { type AssistantProps, useRealtimeAssistant } from '../composables/useRealtimeAssistant.ts'
import type { RealtimeMode } from '../realtime-client.ts'

const props = defineProps<AssistantProps>()
const emit = defineEmits<{ open: [projectId: string, sessionId: string]; show: []; status: [value: string] }>()
const router = useRouter()
const { project, folder, folders, device, model, models, binding, state, busy, locked, waiting, ask, question, tasks, phase, phaseLabel,
  mode, draft, destination, transcript, receipt, pending, error, offline, audio, listening, acquiring, consent, level, settings,
  floating, canFloat, control, setMode, forwardTo, changeFolder, connect, sync, toggleBar, toggleMic, pause, stop, approve, submit, targetTitle,
} = useRealtimeAssistant(props, (p, id) => emit('open', p, id), () => emit('show'), label => emit('status', label))
const modes = computed(() => [
  { value: 'assistant', label: t('Assistant'), icon: 'i-lucide-audio-lines' },
  { value: 'desktop', label: t('Desktop control'), icon: 'i-lucide-monitor' },
  { value: 'forward', label: t('Forward verbatim'), icon: 'i-lucide-forward' },
] as const)
const hint = computed(() => mode.value === 'desktop' ? t('Describe a desktop action in plain text…')
  : mode.value === 'forward' ? t('Send exactly what you type to the selected conversation…') : t('Ask a question or tell me what to work on…'))
const screenNotice = computed(() => t('Screenshots and window controls from {device} will be sent to {model}.', { device: device.value, model: modelDisplayName(model.value) }))
const prompt = computed(() => pending.value?.kind === 'desktop' ? t('Allow desktop control?') : pending.value?.kind === 'open'
  ? t('Open conversation') : t('Forward verbatim'))
// The desktop prompt also serves Markdown chat clients. This surface renders
// text only, so unwrap the host's outer code fence, never evaluate markup.
const questionText = computed(() => question.value?.content.replace(/\n\n(`{3,})\n([\s\S]*)\n\1$/, '\n\n$2'))
const recent = ref<HTMLElement>()
const input = ref<HTMLTextAreaElement>()
const micLabel = computed(() => listening.value || acquiring.value ? t('Stop listening') : t('Start listening'))
function switchMode(value: RealtimeMode) {
  setMode(value)
  void nextTick(() => input.value?.focus())
}
function send() { void submit(draft.value) }
function key(event: KeyboardEvent) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); send() }
}
async function answer(option: string) {
  const request = ask.request.value
  if (!request || !props.active || !waiting.value || ask.busy.value || !question.value?.options.includes(option)) return
  if (await ask.submitRound(request.id, [{ option }])) void sync()
}
watch([() => JSON.stringify(state.value.history), waiting, pending, consent, settings, () => props.active], async () => {
  await nextTick(); if (recent.value) recent.value.scrollTop = recent.value.scrollHeight
})
const samples = Array.from({ length: 87 }, (_, i) => {
  const x = i - 43
  return { x: 8 + i * 6, strength: (Math.exp(-x*x/380) * (.4 + .6 * Math.cos(x/4.4)**2) + .19 * Math.exp(-((Math.abs(x)-24)**2)/60)) * (.74 + .26 * Math.cos(x*2.8)) }
})
</script>

<template>
  <section class="rt-page" :aria-label="t('Realtime assistant')" :data-phase="phase">
    <header class="rt-header">
      <h1>{{ t('Realtime assistant') }}</h1>
      <div class="rt-context">
        <UiSelect v-model="project" :disabled="locked" :aria-label="t('Project')">
          <option v-for="item in projects" :key="item.id" :value="item.id">{{ item.name }}</option>
        </UiSelect>
        <UiSelect :model-value="folder" :disabled="locked" :aria-label="t('Workspace')" @update:model-value="changeFolder">
          <option value="">{{ t('Main · Default workspace') }}</option>
          <option v-for="item in folders" :key="item.id" :value="item.id">{{ item.kind === 'remote' ? (item.workdir.displayName || item.workdir.nodeId) : 'Main' }} · {{ item.name }}</option>
        </UiSelect>
      </div>
      <button v-if="canFloat" class="rt-plain rt-popout" :aria-pressed="floating" @click="toggleBar">
        <span class="i-lucide-picture-in-picture-2" />{{ floating ? t('Hide floating bar') : t('Floating bar') }}
      </button>
      <HoverInfo :text="t('Assistant settings')" v-slot="{triggerProps}">
        <button v-bind="triggerProps" class="rt-plain rt-settings" :aria-label="t('Assistant settings')" :aria-expanded="settings" @click="settings = !settings"><span class="i-lucide-sliders-horizontal" /></button>
      </HoverInfo>
    </header>
    <div v-if="settings" class="rt-options">
      <label>{{ t('Assistant model') }}
        <UiSelect :model-value="model" :disabled="locked" @update:model-value="connect">
          <option v-if="model && !models.some(item => item.id === model)" :value="model">{{ modelDisplayName(model) }}</option>
          <option v-for="item in models" :key="item.id" :value="item.id">{{ item.label }}</option>
        </UiSelect>
      </label>
      <span>{{ t('Thinking off · Use a vision model for desktop control.') }}</span>
      <button class="rt-plain" @click="router.push({name:'settings',params:{section:'audio'}})"><span class="i-lucide-mic" />{{ t('Audio input') }} · {{ audio?.model ?? t('Set up') }} ↗</button>
    </div>
    <div class="rt-layout">
      <div class="rt-main">
        <div class="rt-stage">
          <div class="rt-modes" role="group" :aria-label="t('Send to')">
            <button v-for="entry in modes" :key="entry.value" :class="`rt-mode-${entry.value}`" :aria-pressed="mode === entry.value" :disabled="busy || !!pending" @click="switchMode(entry.value)">
              <span :class="entry.icon" />{{ entry.label }}
            </button>
          </div>
          <div v-if="waiting || pending || consent" class="rt-decision" role="region" :aria-label="t('Waiting for confirmation')">
            <template v-if="waiting">
              <h2><span class="i-lucide-shield-check" />{{ t('Confirm desktop action') }}</h2>
              <p v-if="question" class="rt-quote">{{ questionText }}</p>
              <p v-else>{{ ask.error.value || t('Waiting for confirmation') }}</p>
              <div class="rt-actions">
                <button v-for="(choice, i) in question?.options" :key="choice" class="btn" :class="i === 0 ? 'rt-approve btn-primary' : ''" :disabled="ask.busy.value || !ask.answerable.value" @click="answer(choice)">{{ choice }}</button>
                <button v-if="ask.error.value" class="btn" @click="ask.refresh()">{{ t('Retry') }}</button>
              </div>
              <p v-if="question && ask.error.value" role="alert">{{ ask.error.value }}</p>
            </template>
            <template v-else-if="pending">
              <h2><span class="i-lucide-arrow-right" />{{ prompt }}</h2>
              <p>{{ pending.kind === 'desktop' ? screenNotice : targetTitle(pending.sessionId) }}</p>
              <p class="rt-quote">{{ pending.text }}</p>
              <div class="rt-actions"><button class="btn btn-primary rt-approve" :disabled="busy || !!offline" @click="approve">{{ pending.kind === 'open' ? t('Open') : pending.kind === 'desktop' ? t('Allow and run') : t('Forward verbatim') }}</button><button class="btn" @click="pending = undefined">{{ t('Cancel') }}</button></div>
            </template>
            <template v-else-if="audio">
              <h2><span class="i-lucide-mic" />{{ t('Start listening') }}</h2>
              <p>{{ audio.routeToken ? t('Recordings go to {target} ({model}). This service may forward audio to a third party.', audio) : t('Speech is transcribed on Main.') }}</p>
              <p>{{ mode === 'desktop' ? screenNotice : mode === 'forward' ? t('Review the transcript before it goes to another conversation.') : t('Recognized speech goes directly to the assistant.') }}</p>
              <p v-if="canFloat">{{ t('Listening continues outside Shadow while the floating bar is visible.') }}</p>
              <div class="rt-actions rt-consent"><button class="btn btn-primary rt-mic-allow" data-composer-microphone @click="toggleMic($event, true)">{{ t('Allow and listen') }}</button><button class="btn" @click="pause">{{ t('Cancel') }}</button></div>
            </template>
          </div>
          <div v-else class="rt-signal">
            <svg viewBox="0 0 532 110" role="presentation" aria-hidden="true" :class="{live:listening, processing:busy}">
              <g v-for="(sample, i) in samples" :key="i" :transform="`translate(${sample.x},55)`">
                <path :d="`M0 ${-1-sample.strength*(listening ? 15+37*level : busy ? 32 : 19)} V${1+sample.strength*(listening ? 15+37*level : busy ? 32 : 19)}`" :style="{animationDelay:`${-i*0.076}s`, opacity: .25 + sample.strength*.75}" />
              </g>
            </svg>
            <h2 role="status">{{ phaseLabel }}</h2>
            <p v-if="transcript && listening" class="rt-transcript">{{ transcript }}</p>
            <p v-else-if="mode === 'desktop'">{{ screenNotice }}</p>
            <p v-else-if="mode === 'forward'">{{ t('No rewrite. The destination receives your original words.') }}</p>
            <p v-else>{{ t('Ask about your sessions, hand off work, or control a desktop.') }}</p>
          </div>
          <div class="rt-entry">
            <div v-if="mode === 'forward'" class="rt-recipient">
              <label>{{ t('Send to') }}</label>
              <UiSelect v-model="destination" class="rt-target" :aria-label="t('Send to')" :disabled="locked">
                <option value="">{{ t('New conversation') }}</option>
                <option v-for="item in state.sessions" :key="item.sessionId" :value="item.sessionId">{{ item.title || item.sessionId }}</option>
              </UiSelect>
            </div>
            <form class="rt-form" @submit.prevent="send">
              <HoverInfo :text="micLabel" v-slot="{triggerProps}">
                <button v-bind="triggerProps" type="button" class="rt-mic" data-composer-microphone :aria-label="micLabel" :aria-pressed="listening || acquiring" :disabled="!audio || !binding || !!offline || waiting || !!pending || (busy && !listening && mode !== 'desktop')" @click="toggleMic($event)">
                  <span :class="listening || acquiring ? 'i-lucide-mic-off' : 'i-lucide-mic'" />
                </button>
              </HoverInfo>
              <textarea ref="input" v-model="draft" class="rt-input" :aria-label="hint" rows="1" :placeholder="hint" @keydown="key" :disabled="!!pending || waiting || consent" />
              <button v-if="busy" type="button" class="rt-stop" :disabled="!control || control.state.stopping" @click="stop"><span class="i-lucide-square" />{{ t('Stop') }}</button>
              <button v-else type="submit" class="rt-send" :disabled="!binding || !draft.trim() || !!offline || !!pending || consent || waiting">
                {{ mode === 'forward' ? t('Forward message') : t('Send') }}<span class="i-lucide-arrow-up" />
              </button>
            </form>
            <div class="rt-meta">
              <button @click="settings = !settings">{{ modelDisplayName(model) || t('Assistant model') }} <span class="i-lucide-chevron-down" /></button>
              <span v-if="!audio">{{ t('Voice unavailable · type instead') }}</span>
              <span v-else-if="floating">{{ t('Floating bar on · background listening available') }}</span>
              <span v-else>{{ listening ? t('Esc to stop') : audio.model }}</span>
            </div>
            <p v-if="error || offline" role="alert">{{ error || offline }} <button class="rt-link" @click="binding ? (error = '', sync()) : connect()">{{ t('Retry') }}</button></p>
            <p v-if="receipt" class="rt-receipt" role="status"><span class="i-lucide-check" />{{ t('Original message queued for {target}.', { target: state.sessions.find(row => row.sessionId === receipt)?.title || t('New conversation') }) }} <button class="rt-link" @click="emit('open', project, receipt)">{{ t('Open conversation') }} ↗</button></p>
          </div>
        </div>
        <section class="rt-log">
          <h3>{{ t('Recent interactions') }}</h3>
          <div ref="recent" class="rt-log-rows">
            <p v-if="!state.history.length" class="rt-muted">{{ t('Your voice and text requests will appear here.') }}</p>
            <div v-for="(item, i) in state.history" :key="i" class="rt-line"><span>{{ item.role === 'user' ? t('You') : 'Shadow' }}</span><p>{{ item.text }}</p></div>
          </div>
        </section>
      </div>
      <aside class="rt-sessions">
        <header><h3>{{ t('Project conversations') }}</h3><span>{{ t('{count} running', { count: tasks }) }}</span></header>
        <button class="rt-create" :disabled="locked" @click="forwardTo(''); input?.focus()"><span class="i-lucide-plus" />{{ t('Forward to a new conversation') }}</button>
        <p v-if="!state.sessions.length" class="rt-muted">{{ t('Work sent to another conversation continues in the background.') }}</p>
        <article v-for="row in state.sessions" :key="row.sessionId" class="rt-session">
          <button class="rt-name" @click="emit('open', project, row.sessionId)"><span>{{ row.title || row.sessionId }}</span><span class="i-lucide-arrow-up-right" /></button>
          <p v-if="row.summary">{{ row.summary }}</p>
          <footer>
            <span :class="{working:row.busy}"><span :class="row.status === 'waiting' ? 'i-lucide-message-circle' : row.busy ? 'i-lucide-activity' : row.status === 'completed' ? 'i-lucide-check' : 'i-lucide-minus'" />{{ row.status === 'waiting' ? t('Needs your reply') : row.busy ? t('Running') : row.status === 'completed' ? t('Completed') : row.status === 'failed' ? t('Failed') : t('Idle') }}</span>
            <button class="rt-link" :disabled="locked" @click="forwardTo(row.sessionId); input?.focus()"><span class="i-lucide-forward" />{{ t('Forward here') }}</button>
          </footer>
        </article>
      </aside>
    </div>
  </section>
</template>

<style scoped src="./realtime-page.css"></style>
