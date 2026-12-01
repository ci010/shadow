<template>
  <section class="source-editor" :aria-label="t('Source editor')" @keydown.esc.stop>
    <p class="source-status" :class="{ 'has-text': status }" role="status">{{ status }}</p>
    <div v-if="error" class="source-error">
      <p role="alert">{{ error }}</p>
      <button v-if="!ready" type="button" class="btn btn-sm" @click="load">{{ t('Retry') }}</button>
    </div>
    <div v-show="ready" ref="host" class="source-surface" />
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { t } from '../../i18n.ts'
import type { createSourceEditor } from './monaco-source.ts'

const props = defineProps<{
  path: string
  autofocus?: boolean
  read: (signal: AbortSignal) => Promise<{ content: string; version: string }>
  write: (content: string, version: string, signal: AbortSignal) => Promise<string>
}>()
const emit = defineEmits<{ 'load-error': [] }>()
const host = ref<HTMLElement>()
const ready = ref(false)
const dirty = ref(false)
const saving = ref(false)
const error = ref('')
const saved = ref(false)
const status = computed(() => saving.value ? t('Saving…') : dirty.value ? t('Unsaved changes')
  : saved.value ? t('Saved') : !ready.value && !error.value ? t('Loading…') : '')
let editor: ReturnType<typeof createSourceEditor> | undefined
let version = ''
let baseline = 0
let theme: MutationObserver | undefined
const lifetime = new AbortController()

async function load() {
  error.value = ''
  try {
    const [snapshot, { createSourceEditor }] = await Promise.all([props.read(lifetime.signal), import('./monaco-source.ts')])
    if (lifetime.signal.aborted || !host.value) return
    editor = createSourceEditor(host.value, props.path, snapshot.content, t('Source of {name}', { name: props.path }), () => { void save() })
    if (editor.model.getValue(undefined, true) !== snapshot.content) throw new Error(t('The source editor cannot preserve this file exactly.'))
    version = snapshot.version
    baseline = editor.model.getAlternativeVersionId()
    editor.model.onDidChangeContent(() => {
      dirty.value = editor!.model.getAlternativeVersionId() !== baseline
      if (dirty.value) saved.value = false
    })
    const updateTheme = () => editor?.setDark(document.documentElement.classList.contains('dark'))
    updateTheme()
    theme = new MutationObserver(updateTheme)
    theme.observe(document.documentElement, { attributeFilter: ['class'] })
    ready.value = true
    await nextTick()
    if (props.autofocus && host.value?.getClientRects().length) editor?.instance.focus()
  } catch (cause) {
    disposeEditor()
    if (!lifetime.signal.aborted) {
      error.value = cause instanceof Error ? cause.message : t('Could not load source editor.')
      emit('load-error')
    }
  }
}

function find() {
  editor?.instance.focus()
  void editor?.instance.getAction('actions.find')?.run()
}

async function save() {
  if (!editor || saving.value || !dirty.value) return
  const { model, instance } = editor
  const content = model.getValue(undefined, true)
  const revision = model.getAlternativeVersionId()
  saving.value = true
  instance.updateOptions({ readOnly: true })
  error.value = ''
  try {
    version = await props.write(content, version, lifetime.signal)
    if (lifetime.signal.aborted) return
    baseline = revision
    dirty.value = model.getAlternativeVersionId() !== baseline
    saved.value = true
  } catch (cause) {
    if (!lifetime.signal.aborted) error.value = cause instanceof Error ? cause.message : t('Could not save source.')
  } finally {
    if (!lifetime.signal.aborted) { saving.value = false; instance.updateOptions({ readOnly: false }) }
  }
}

function confirmClose() {
  return !saving.value && (!dirty.value || window.confirm(t('Discard unsaved source changes?')))
}
function preventUnload(event: BeforeUnloadEvent) {
  if (dirty.value || saving.value) { event.preventDefault(); event.returnValue = '' }
}
function disposeEditor() {
  theme?.disconnect()
  editor?.instance.dispose()
  editor?.model.dispose()
  editor = undefined
}
onMounted(() => { window.addEventListener('beforeunload', preventUnload); void load() })
onBeforeUnmount(() => {
  lifetime.abort()
  window.removeEventListener('beforeunload', preventUnload)
  disposeEditor()
})
const closeBlocked = computed(() => dirty.value || saving.value)
const canSave = computed(() => ready.value && dirty.value && !saving.value)
defineExpose({ confirmClose, closeBlocked, ready, canSave, find, save })
</script>

<style scoped>
.source-editor { width: 100%; height: 100%; min-width: 0; min-height: 0; display: flex; flex-direction: column; background: var(--c-bg-card); }
.source-status, .source-error { margin: 0; font-size: .75rem; overflow-wrap: anywhere; }
.source-status { color: var(--c-text-secondary); }
.source-status.has-text, .source-error { padding: .375rem .75rem; }
.source-error { color: var(--c-error); }
.source-error p { margin: 0; }
.source-error button { margin-top: .375rem; }
.source-surface { flex: 1; min-height: 0; }
</style>
