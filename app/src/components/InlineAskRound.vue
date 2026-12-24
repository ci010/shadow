<template>
  <div class="ask-round" :class="{ 'ask-list': multiple }">
    <header v-if="multiple" class="ask-header ask-caption">
      <span v-if="editable" role="status">{{ t('{answered} of {total} answers ready', { answered: answeredCount, total: round.questions.length }) }}</span>
      <span v-else>{{ round.receipt ? t('Recorded response') : inputStatusLabel(round.status) }}</span>
      <MessageTimestamp :timestamp="round.timestamp" />
    </header>
    <article v-for="(question, index) in round.questions" :key="index" class="ask-card"
      :data-request-id="round.requestId" :data-ask-index="index" :aria-label="questionLabel(index)">
      <span v-if="multiple" class="ask-number" aria-hidden="true">{{ index + 1 }}</span>
      <MarkdownContent class="ask-question prose selectable-text" :text="question.content" :render-content="renderContent" />
      <template v-if="editable">
        <div class="ask-options" role="group" :aria-label="questionLabel(index)">
          <button v-for="option in question.options" :key="option" type="button" class="ask-option reveal-border" :disabled="busy"
            :aria-pressed="multiple ? optionSelected(index, option) : undefined" @click="emit('choose', index, option)">
            <span v-if="multiple" :class="optionSelected(index, option) ? 'i-lucide-circle-dot' : 'i-lucide-circle'" aria-hidden="true" />
            <span>{{ option }}</span>
          </button>
          <button type="button" class="ask-option ask-option-ghost reveal-border" :disabled="busy" :aria-controls="composerId"
            :aria-pressed="target === index" @click="emit('custom', index)">
            <span v-if="multiple" class="i-lucide-pencil" aria-hidden="true" />
            {{ multiple ? t('Custom') : t('Or type your own answer...') }}
          </button>
        </div>
        <p v-if="drafts[index] && 'text' in drafts[index]!" class="ask-answer selectable-text">
          <strong>{{ t('Your answer') }}</strong> {{ drafts[index]!.text }}
        </p>
        <p v-if="drafts[index] && 'text' in drafts[index]! && drafts[index]!.media?.length" class="ask-caption">
          {{ t('{count} attached file(s)', { count: drafts[index]!.media!.length }) }}
        </p>
      </template>
      <section v-else-if="round.receipt?.answers[index]" class="ask-answer selectable-text" :aria-label="t('Recorded response')">
        <strong v-if="!multiple">{{ t('Recorded response') }}</strong>
        <p>{{ answerText(round.receipt.answers[index]!) }}</p>
        <MessageAttachments v-if="answerMedia(round.receipt.answers[index]!).length" :paths="answerMedia(round.receipt.answers[index]!)"
          :api-base="apiBase" :session-id="sessionId" :workdir="workdir" @preview="emit('preview', $event)" @open="emit('open', $event)" />
      </section>
      <p v-else-if="!multiple" class="ask-caption">{{ inputStatusLabel(round.status) }}</p>
    </article>
    <footer v-if="editable && (multiple || error || deadline)" class="ask-submit">
      <p v-if="error" class="ask-error" role="alert">{{ error }}</p>
      <button v-if="error" class="btn btn-sm" type="button" :disabled="busy || loading" @click="emit('refresh')">{{ t('Reload question') }}</button>
      <span v-if="deadline" class="ask-caption">{{ deadline }}</span>
      <button v-if="multiple" class="btn btn-sm btn-primary" type="button" data-inline-ask-submit :disabled="busy || answeredCount !== round.questions.length"
        @click="emit('submit')">{{ busy ? t('Submitting…') : t('Submit answers') }}</button>
    </footer>
    <div v-if="!multiple" class="ask-footer"><MessageTimestamp :timestamp="round.timestamp" /></div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { t } from '../i18n.ts'
import { inputStatusLabel } from '../input-history.ts'
import type { InlineAskRound } from '../inline-ask-history.ts'
import type { InlineAskAnswer } from '../inline-ask.ts'
import type { SessionDetails } from '../session-details.ts'
import type { ImagePreview } from '../image-viewer.ts'
import type { OpenFile } from '../file-workbench.ts'
import MarkdownContent from './MarkdownContent.vue'
import MessageAttachments from './MessageAttachments.vue'
import MessageTimestamp from './MessageTimestamp.vue'

const props = defineProps<{
  round: InlineAskRound; drafts: readonly (InlineAskAnswer | undefined)[]; editable: boolean; busy: boolean;
  target: number; composerId: string; deadline?: string; error?: string; loading?: boolean; renderContent: (source: string) => string;
  apiBase: string; sessionId: string; workdir?: SessionDetails['workdir'];
}>()
const emit = defineEmits<{ choose: [index: number, option: string]; custom: [index: number]; submit: []; refresh: []; preview: [image: ImagePreview]; open: [file: OpenFile] }>()
const multiple = computed(() => props.round.questions.length > 1)
const answeredCount = computed(() => props.drafts.filter(Boolean).length)
const questionLabel = (index: number) => multiple.value
  ? t('Question {number} of {total}', { number: index + 1, total: props.round.questions.length }) : t('Question')
function optionSelected(index: number, option: string) {
  const draft = props.drafts[index]
  return draft && 'option' in draft ? draft.option === option : false
}
function answerText(answer: InlineAskAnswer) { return 'option' in answer ? answer.option : answer.text }
function answerMedia(answer: InlineAskAnswer) { return 'text' in answer ? answer.media ?? [] : [] }
</script>

<style scoped>
.ask-round {
  box-sizing: border-box;
  width: fit-content;
  max-width: var(--conversation-item-max-width, 80%);
  min-width: 0;
  padding: .5rem .75rem;
  color: var(--c-text);
  font-size: .8rem;
  line-height: 1.5;
  background: var(--c-chat-assistant-bg);
  border: 1px solid var(--c-chat-border);
  border-radius: var(--radius-surface);
  overflow-wrap: anywhere;
}
.ask-caption { color: var(--c-text-secondary); font-size: 12px; margin-block: 0 .4rem; }
.ask-options, .ask-submit, .ask-header { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
.ask-options { margin-block: .9rem .35rem; }
.ask-option {
  max-width: 100%;
  text-align: start;
  white-space: normal;
  padding: 0.35rem 0.7rem;
  border: 1px solid var(--c-border);
  border-radius: var(--radius-control);
  background: color-mix(in srgb, var(--c-bg-card) 72%, transparent);
  backdrop-filter: blur(10px) saturate(1.15);
  -webkit-backdrop-filter: blur(10px) saturate(1.15);
  color: var(--c-text);
  font-size: 0.75rem;
  font-weight: 500;
  line-height: 1.4;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}
.ask-option-ghost { background: color-mix(in srgb, var(--c-bg-card) 42%, transparent); color: var(--c-text-secondary); }
.ask-option:hover:not(:disabled) { background: color-mix(in srgb, var(--c-bg-hover) 82%, transparent); color: var(--c-text); }
.ask-option:active:not(:disabled) { background: color-mix(in srgb, var(--c-bg-muted) 88%, transparent); }
.ask-option:disabled { opacity: 0.5; cursor: not-allowed; }
.ask-options .ask-option[aria-pressed='true'] { background: var(--c-selection-bg); border-color: var(--c-selection-border); color: var(--c-primary); }
.ask-submit > span { flex: 1 1 16rem; margin: 0; }
.ask-submit > .btn-primary { margin-inline-start: auto; }
.ask-error { flex-basis: 100%; color: var(--c-error); margin: 0; }
.ask-answer { border-block-start: 1px solid var(--c-chat-border); margin-block: .6rem 0; padding-block-start: .45rem; white-space: pre-wrap; }
.ask-answer p { margin-block: .25rem; }
.ask-footer { margin-block-start: .3rem; }

.ask-list {
  container-type: inline-size;
  width: min(var(--ai-surface-width, 100%), var(--conversation-max-width));
  padding: 0;
}
.ask-header, .ask-list .ask-submit { padding: .55rem 1rem; margin: 0; }
.ask-header { font-variant-numeric: tabular-nums; }
.ask-list .ask-card, .ask-list .ask-submit { border-block-start: 1px solid var(--c-border); }
.ask-list .ask-card {
  display: grid;
  grid-template-columns: 1rem minmax(0, 1fr);
  column-gap: .65rem;
  padding: .9rem 1rem;
}
.ask-number { font-size: .85rem; font-variant-numeric: tabular-nums; color: var(--c-text-muted); line-height: 1.5rem; }
.ask-list .ask-question { font-size: .85rem; line-height: 1.55; color: var(--c-text-body); }
.ask-list .ask-question :deep(.markdown-body > p:first-child) {
  font-size: .95rem;
  line-height: 1.5rem;
  font-weight: 600;
  color: var(--c-text);
}
.ask-list .ask-question :deep(.markdown-body > p) { margin-block: 0; }
.ask-list .ask-question :deep(.markdown-body > p + p) { margin-block-start: .25rem; }
.ask-list .ask-options, .ask-list .ask-answer, .ask-list .ask-card > .ask-caption { grid-column: 2; }
.ask-list .ask-options {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, max-content)) max-content;
  align-items: stretch;
  margin: .6rem 0 0;
}
.ask-list .ask-option {
  display: flex;
  align-items: flex-start;
  gap: .45rem;
  padding: .45rem .65rem;
  font-size: .85rem;
  font-weight: 400;
  line-height: 1.5;
  overflow-wrap: anywhere;
  min-width: 0;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
.ask-list .ask-option > [aria-hidden] { align-self: flex-start; margin-block-start: .25em; }
.ask-list .ask-option-ghost:not([aria-pressed='true']) { border-color: transparent; }
.ask-list .ask-answer { margin-block-start: .35rem; border: 0; padding: 0; color: var(--c-text-body); }
@container (max-width: 34rem) {
  .ask-list .ask-card { padding: .75rem; column-gap: .35rem; }
  .ask-header, .ask-list .ask-submit { padding-inline: .75rem; }
  .ask-list .ask-options { display: flex; gap: .35rem; }
  .ask-list .ask-option { min-height: 44px; padding: .68rem .5rem; }
  .ask-list .ask-option:not(.ask-option-ghost) { flex: 1 1 auto; }
}
</style>
