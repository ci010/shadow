<template>
  <section class="source-editor" :aria-label="t('Source editor')" @keydown.esc.stop>
    <div class="source-toolbar">
      <button type="button" class="source-action" :disabled="!ready" aria-keyshortcuts="Control+F Meta+F" @click="find">{{ t('Find in file') }}</button>
      <button type="button" class="source-action source-save" aria-keyshortcuts="Control+S Meta+S" :disabled="!ready || !dirty || saving" @click="save">{{ t('Save') }}</button>
      <span role="status">{{ status }}</span>
      <button v-if="!ready && error" type="button" class="source-action" @click="load">{{ t('Retry') }}</button>
    </div>
    <p v-if="error" class="source-error" role="alert">{{ error }}</p>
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
defineExpose({ confirmClose, closeBlocked })
</script>

<style scoped>
.source-editor { width: 100%; height: 100%; min-width: 0; min-height: 0; display: flex; flex-direction: column; background: var(--c-bg-card); }
.source-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; padding: .5rem .75rem; border-bottom: 1px solid var(--c-border); color: var(--c-text-muted); font-size: .75rem; }
.source-action { border: 1px solid var(--c-border); border-radius: var(--radius-control); padding: .25rem .55rem; background: var(--c-bg-card); color: var(--c-text); }
.source-action:disabled { opacity: .6; }
.source-save:not(:disabled) { background: var(--c-primary-bg); color: var(--c-text-on-primary); }
.source-error { padding: .5rem .75rem; color: var(--c-error); margin: 0; }
.source-surface { flex: 1; min-height: 0; }
</style>
