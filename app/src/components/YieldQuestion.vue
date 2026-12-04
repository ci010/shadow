<template>
  <section v-if="enabled && !inlineRound && (request || error)" class="yield-question" :data-request-id="expectedRequestId ?? request?.id"
    :class="{ 'yield-question-custom': customMode, 'is-embedded': embedded }" :aria-label="t('Pending question')">
    <form v-if="request" @submit.prevent="submit" @keydown="handleKeydown">
      <header class="yield-heading">
        <span>{{ t('Input') }} · {{ request.recipient.kind === 'user' ? t('Needs your reply') : request.recipient.kind === 'parent' ? t('Waiting for parent') : t('Waiting for caller') }}</span>
        <span class="i-lucide-signpost" aria-hidden="true" />
      </header>
      <div class="yield-body">
        <h2 :id="`${id}-question`" class="yield-prompt selectable-text">{{ request.question }}</h2>
        <div v-if="request.workContext" class="yield-context">
          <WorkContextPath :context="request.workContext" :navigable="workNavigable" @select="emit('work', $event)" />
        </div>
        <fieldset :aria-labelledby="`${id}-question`" :disabled="!answerable || busy" :aria-describedby="`${id}-status${request.deadline ? ` ${id}-deadline` : ''}`">
          <legend class="yield-sr-only">{{ t('Your response') }}</legend>
          <div v-if="!useComposer" :id="`${id}-custom`" class="yield-custom input-response">
            <label :for="`${id}-response`" class="yield-sr-only">{{ t('Your response') }}</label>
            <textarea :id="`${id}-response`" ref="customInput" v-model="customText" rows="3" required
              :placeholder="t('Type your answer...')" :maxlength="MAX_YIELD_CUSTOM_TEXT_LENGTH" />
          </div>
        </fieldset>
        <p :id="`${id}-status`" class="yield-status" :class="{ 'yield-sr-only': answerable }">{{ request.recipient.kind === 'parent'
          ? t('Waiting for the parent session. Only that session can answer.') : request.recipient.kind === 'caller' ? t('Waiting for the authenticated A2A caller.')
          : canAnswer ? t('Provide the requested information. This reply does not grant new permissions.') : t('Waiting for an authorized user. You have read-only access.') }}</p>
        <p v-if="request.deadline" :id="`${id}-deadline`" class="yield-status">{{ yieldDeadlineText(request, now) }}</p>
      </div>
      <div class="yield-actions">
        <button v-if="error" class="btn yield-reload" type="button" :disabled="loading || busy" @click="refresh">{{ loading ? t('Reloading…') : t('Reload question') }}</button>
        <button v-if="answerable" class="btn yield-cancel" type="button" :disabled="busy" :title="t('Cancel this question and stop the current task without choosing an option')" @click="cancelQuestion">{{ cancelling ? t('Cancelling…') : t('Cancel task') }}</button>
        <button v-if="answerable && !useComposer" class="btn yield-continue" type="submit" :disabled="busy || !customText.trim()">
          <span>{{ submitting ? t('Submitting…') : t('Send response') }}</span>
        </button>
      </div>
    </form>
    <p v-if="error" class="yield-error" role="alert">{{ error }}</p>
    <button v-if="error && !request" class="btn btn-sm" type="button" :disabled="loading" @click="refresh">{{ loading ? t('Retrying…') : t('Retry') }}</button>
  </section>
</template>

<script setup lang="ts">
import { t } from '../i18n.ts'
import { computed, onMounted, onUnmounted, ref, useId, watch } from 'vue'
import { MAX_YIELD_CUSTOM_TEXT_LENGTH, useYieldRequest, yieldDeadlineText, type AskRequest } from '../yield-requests.ts'
import { isInlineAskRequest } from '../inline-ask.ts'
import type { InlineAskConfirmation } from '../inline-ask-history.ts'
import WorkContextPath from './WorkContextPath.vue'

const props = defineProps<{ apiBase: string; sessionId: string; active: boolean; stage?: string | null; canAnswer: boolean; expectedRequestId?: string; useComposer?: boolean; composerId?: string; composerBusy?: boolean; embedded?: boolean; workNavigable?: boolean }>()
const emit = defineEmits<{ cancelled: [sessionId: string]; request: [request: AskRequest | null]; confirmed: [confirmation: InlineAskConfirmation | null]; inspect: [sessionId: string]; custom: []; work: [key: string] }>()
const id = `yield-${useId()}`
const documentVisible = ref(typeof document === 'undefined' || document.visibilityState !== 'hidden')
const enabled = computed(() => props.active && documentVisible.value)
const customInput = ref<HTMLTextAreaElement>()
const { request, roundConfirmation, customMode, customText, error, submitting, cancelling, busy: requestBusy, loading, now, answerable, refresh, submit, submitCustom, submitRound, cancelQuestion: cancelPendingQuestion } = useYieldRequest(
  () => ({ ...props, active: enabled.value }),
)
const busy = computed(() => requestBusy.value || props.composerBusy)
const inlineRound = computed(() => isInlineAskRequest(request.value))
const roundError = computed(() => inlineRound.value ? error.value : '')
defineExpose({ submitCustom, submitRound, roundError, busy, loading, refresh })
watch(roundConfirmation, value => emit('confirmed', value), { flush: 'sync' })
watch(request, (value, previous) => {
  if (value?.id !== previous?.id) emit('request', value)
}, { immediate: true })
function handleKeydown(event: KeyboardEvent) {
  if (event.target instanceof HTMLTextAreaElement && event.target === customInput.value
    && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    event.preventDefault()
    void submit()
  }
}
async function cancelQuestion() {
  if (await cancelPendingQuestion()) emit('cancelled', props.sessionId)
}
function onVisibilityChange() { documentVisible.value = document.visibilityState !== 'hidden' }
onMounted(() => { document.addEventListener('visibilitychange', onVisibilityChange) })
onUnmounted(() => {
  document.removeEventListener('visibilitychange', onVisibilityChange)
  emit('request', null)
})
</script>

<style scoped>
.yield-question { box-sizing: border-box; display: flex; flex-direction: column; flex: 0 1 auto; min-height: 0; width: calc(100% - 40px); max-width: 860px; max-height: min(50dvh, 420px); overflow: hidden; margin: 8px auto 0; padding: 16px; border: 1px solid var(--c-border); border-radius: 0; background: var(--c-bg-card); color: var(--c-text); font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; }
.yield-question:last-child { margin-bottom: 16px; }
.yield-question-custom { max-height: min(60dvh, 540px); }
.yield-question.is-embedded { width: 100%; max-width: none; max-height: none; margin: 18px 0 0; border-left: 3px solid var(--c-blue); }
.yield-question.is-embedded .yield-body { overflow: visible; }
.yield-question form { display: flex; flex-direction: column; min-height: 0; }
.yield-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-shrink: 0; padding: 0 4px; margin-bottom: 8px; color: var(--c-text-secondary); font-size: 12px; font-weight: 600; }
.yield-heading > span:last-child { width: 18px; height: 18px; }
.yield-body { min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 4px; }
fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
.yield-prompt { margin: 0 0 18px; font-size: 20px; line-height: 1.45; font-weight: 600; letter-spacing: -.015em; white-space: pre-wrap; }
.yield-context { margin: 0 0 16px; padding-top: 12px; border-top: 1px solid var(--c-border); color: var(--c-text-secondary); }
.yield-options { display: grid; gap: 6px; }
.yield-option { position: relative; display: flex; align-items: flex-start; gap: 12px; width: 100%; min-height: 40px; box-sizing: border-box; padding: 10px 12px; border: 1px solid var(--c-border); border-radius: 0; background: transparent; color: var(--c-text); font: inherit; text-align: start; cursor: pointer; }
fieldset:not(:disabled) .yield-option:hover { background: var(--c-bg-muted); border-color: var(--c-border-hover); }
.yield-option.selected { border-color: var(--c-selection-border); background: var(--c-selection-bg); box-shadow: inset 3px 0 var(--c-blue); }
.yield-option:has(input:focus-visible) { outline: 2px solid var(--c-blue); outline-offset: 1px; }
.yield-index { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 24px; height: 24px; border: 1px solid var(--c-border); border-radius: 0; background: var(--c-bg-soft); color: var(--c-text-secondary); font-size: 12px; line-height: 1; }
.yield-option.selected .yield-index { border-color: var(--c-blue); background: var(--c-primary-bg); color: var(--c-text-on-primary); }
.yield-option-text { flex: 1; min-width: 0; white-space: pre-wrap; }
.yield-default { flex: 0 0 auto; padding-top: 2px; color: var(--c-text-secondary); font-size: 12px; }
.yield-selected { visibility: hidden; flex: 0 0 16px; height: 16px; margin-top: 3px; color: var(--c-blue); }
.yield-selected.visible { visibility: visible; }
fieldset:disabled .yield-option { cursor: default; }
fieldset:disabled .yield-index { color: var(--c-text-muted); }
.yield-status { margin: 8px 0 0; color: var(--c-text-secondary); font-size: 12px; }
.yield-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; flex-shrink: 0; gap: 8px; margin-top: 16px; padding: 12px 4px 0; border-top: 1px solid var(--c-border); }
.yield-actions:empty { display: none; }
.yield-reload { margin-right: auto; }
.yield-cancel { margin-right: auto; border-color: transparent; background: transparent; color: var(--c-text-secondary); }
.yield-custom-toggle { color: var(--c-text-secondary); border-color: transparent; }
.yield-custom-toggle.selected { color: var(--c-text); }
.yield-custom { margin: 8px 4px 4px 48px; }
.yield-custom.input-response { margin-inline: 0; }
.yield-custom textarea { display: block; box-sizing: border-box; width: 100%; min-width: 0; min-height: 80px; padding: 8px 12px; border: 1px solid var(--c-control-border); border-radius: 0; background: var(--c-bg-input); color: var(--c-text); font: inherit; line-height: 1.5; resize: vertical; }
.yield-custom textarea::placeholder { color: var(--c-text-muted); }
.yield-error { flex-shrink: 0; max-height: 6em; overflow-y: auto; margin: 12px 4px 0; color: var(--c-error); font-size: 12px; }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 36px; padding: 6px 12px; border: 1px solid var(--c-border); border-radius: 0; background: var(--c-bg-card); color: var(--c-text); font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; }
.btn:hover:not(:disabled) { background: var(--c-bg-muted); }
.btn:active:not(:disabled) { background: var(--c-selection-bg); }
.btn:disabled { opacity: .5; cursor: not-allowed; }
.yield-continue { border-color: transparent; background: var(--c-primary-bg); color: var(--c-text-on-primary); }
.yield-continue:hover:not(:disabled) { background: var(--c-primary-bg-hover); }
.yield-enter { width: 16px; height: 16px; }
.yield-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
button:focus-visible, input:focus-visible, textarea:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
@media (max-width: 600px) { .yield-question { width: calc(100% - 24px); padding: 12px; } .yield-option { padding-inline: 8px; gap: 8px; } .yield-custom { margin-left: 40px; } .yield-custom textarea { font-size: 16px; } .yield-prompt { font-size: 18px; } }
@media (max-width: 600px), (pointer: coarse) { .yield-option, .btn { min-height: 44px; } }
</style>
