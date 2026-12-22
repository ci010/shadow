<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { t } from '../i18n.ts'
import { importClient, sourceSelection } from '../session-imports.ts'

const props = defineProps<{ apiBase: string; projectId: string; id: string; partial?: boolean; initialPage: number; initialLine: number }>()
const emit = defineEmits<{ excerpt: [text: string, lines: number[]] }>()
const page = ref(props.initialPage)
const sourceText = ref<HTMLTextAreaElement>()
const requested = ref(1)
const result = ref<{ text: string; pages: number; startLine: number }>()
const error = ref(false)
const reload = ref(0)
const selection = ref<ReturnType<typeof sourceSelection>>()
const tooLong = ref(false)
function selectText(event: Event) {
  if (!result.value) return
  const input = event.target as HTMLTextAreaElement
  selection.value = sourceSelection(result.value.text, result.value.startLine, input.selectionStart, input.selectionEnd)
  tooLong.value = !selection.value && input.selectionEnd > input.selectionStart
}
watch([() => props.id, page, reload], async (_, __, cleanup) => {
  const controller = new AbortController()
  cleanup(() => controller.abort())
  error.value = false
  result.value = undefined
  requested.value = page.value
  selection.value = undefined
  tooLong.value = false
  try {
    const data = await importClient(props.apiBase, props.projectId, controller.signal).source(props.id, page.value)
    if (controller.signal.aborted) return
    result.value = data
    if (page.value === props.initialPage && props.initialLine > 1) {
      await nextTick()
      const field = sourceText.value
      if (!field || controller.signal.aborted) return
      let pos = 0
      for (let i = data.startLine; i < props.initialLine; i++) pos = field.value.indexOf('\n', pos) + 1
      field.focus()
      field.setSelectionRange(pos, pos)
    }
  } catch { if (!controller.signal.aborted) error.value = true }
}, { immediate: true })
</script>

<template>
  <section class="source-reader">
    <button v-if="error" @click="reload++">{{ t('Retry') }}</button>
    <p v-else-if="!result" role="status">{{ t('Loading…') }}</p>
    <template v-else>
      <p v-if="partial">{{ t('JSONL reconstructed from the index') }}</p>
      <p v-else>{{ t('Original lines, including unrecognized records. Long lines continue on the next page with the same number.') }}</p>
      <p>{{ t('Page starts at line {line}', { line: result.startLine }) }} <span v-if="selection">· #{{ selection.lines[0] }}–{{ selection.lines.at(-1) }}</span></p>
      <textarea ref="sourceText" readonly spellcheck="false" :aria-label="partial ? t('JSONL reconstructed from the index') : t('Original JSONL')" :value="result.text" @select="selectText" @click="selectText" @keyup="selectText" />
      <form @submit.prevent="page = requested">
        <button type="button" :disabled="page <= 1" @click="page--">{{ t('Previous') }}</button>
        <input v-model.number="requested" required :aria-label="t('Source page')" type="number" min="1" :max="result.pages" /> / {{ result.pages }}
        <button>{{ t('Go to page') }}</button>
        <button type="button" :disabled="page >= result.pages" @click="page++">{{ t('Next') }}</button>
        <button type="button" :disabled="!selection?.excerpt.trim()" @click="selection && emit('excerpt', selection.excerpt, selection.lines)">{{ t('Review selected text') }}</button>
      </form>
      <p v-if="tooLong">{{ t('Select up to 50 lines and 6,000 characters.') }}</p>
    </template>
  </section>
</template>

<style scoped>
.source-reader { display: grid; gap: 8px; min-width: 0 }
p { color: var(--c-text-secondary) }
textarea { width: 100%; height: 42dvh; resize: vertical; padding: 8px; font: 12px/1.6 ui-monospace, monospace; overflow-wrap: anywhere; unicode-bidi: plaintext }
textarea, input, button { background: var(--c-bg-input); color: var(--c-text); border: 1px solid var(--c-control-border) }
form { display: flex; align-items: center; flex-wrap: wrap; gap: 6px }
input { width: 78px; padding: 5px }
button { cursor: pointer; padding: 5px 8px }
button:disabled { opacity: .55; cursor: default }
:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px }
</style>
