<template>
  <section class="html-canvas" :aria-label="t('HTML Canvas')" @keydown.esc.stop="cancel">
    <div v-if="selection && canQuote" class="canvas-selection">
      <div class="canvas-target selectable-text"><code>{{ selection.selector }}</code><span v-if="selection.text">{{ selection.text }}</span></div>
      <button type="button" class="btn btn-sm" @click="quote">{{ t('Add to conversation') }}</button>
      <button type="button" class="btn btn-sm" @click="cancel">{{ t('Cancel') }}</button>
    </div>
    <p v-if="error" role="alert">{{ error }} <button type="button" class="btn btn-sm" @click="loadAttachment">{{ t('Retry') }}</button></p>
    <iframe v-else-if="url || documentHtml" ref="frame" :title="name" sandbox="allow-scripts" referrerpolicy="no-referrer"
      :src="url ? `${url}?canvas=1` : undefined" :srcdoc="documentHtml" />
    <p v-else role="status">{{ t('Loading…') }}</p>
  </section>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { standaloneCanvas } from '../../../../src/shared/html-canvas.ts'
import { readAttachmentBytes } from '../../attachment-preview.ts'
import { t } from '../../i18n.ts'

// Keyed by the owner, file and reload generation, never by tab visibility.
const props = defineProps<{ name: string; path: string; url: string; attachmentUrl?: string; active: boolean; canQuote: boolean }>()
const emit = defineEmits<{ quote: [text: string] }>()
const frame = ref<HTMLIFrameElement>()
const ready = ref(false)
const picking = ref(false)
const selection = ref<{ selector: string; text: string }>()
const error = ref('')
const documentHtml = ref<string>()
const lifetime = new AbortController()

async function loadAttachment() {
  if (!props.attachmentUrl) return
  error.value = ''
  try {
    const { bytes, truncated } = await readAttachmentBytes(props.attachmentUrl, lifetime.signal, 32 * 1024 * 1024)
    if (truncated) throw new Error(t('Attachment too large to preview. Use Download.'))
    documentHtml.value = standaloneCanvas(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch (cause) {
    if (!lifetime.signal.aborted) error.value = cause instanceof Error ? cause.message : t('Could not load preview. Retry.')
  }
}
function setPicking(enabled: boolean) {
  picking.value = enabled
  frame.value?.contentWindow?.postMessage({ type: 'shadow:canvas:inspect', enabled }, '*')
}
function cancel() { selection.value = undefined; setPicking(false) }
function inspect() {
  if (!props.active || !props.canQuote || !ready.value) return
  selection.value = undefined
  setPicking(!picking.value)
}
function receive(event: MessageEvent) {
  if (!frame.value?.contentWindow || event.source !== frame.value.contentWindow || event.origin !== 'null') return
  const data = event.data
  if (data?.type === 'shadow:canvas:ready') { ready.value = true; return }
  if (!props.active || !props.canQuote || !picking.value) return
  if (data?.type === 'shadow:canvas:cancel') { cancel(); return }
  if (data?.type !== 'shadow:canvas:selection' || typeof data.selector !== 'string' || !data.selector || data.selector.length > 400
    || typeof data.text !== 'string' || data.text.length > 300 || /[\u0000-\u001f\u007f]/.test(data.selector + data.text)) return
  setPicking(false)
  selection.value = { selector: data.selector, text: data.text }
}
function quote() {
  if (!props.active || !props.canQuote || !selection.value) return
  // Only this explicit host click can add bounded, visible text to the draft.
  const path = props.attachmentUrl ? new URL(props.attachmentUrl).searchParams.get('path') ?? props.path : props.path
  emit('quote', `HTML Canvas · ${path}\n${JSON.stringify(selection.value)}`)
  cancel()
}
watch(() => props.active && props.canQuote, enabled => { if (!enabled && picking.value) setPicking(false) })
onMounted(() => {
  window.addEventListener('message', receive, { signal: lifetime.signal })
  void loadAttachment()
})
onBeforeUnmount(() => lifetime.abort())
defineExpose({ inspect, picking, ready })
</script>

<style scoped>
.html-canvas { display: flex; flex-direction: column; width: 100%; height: 100%; min-height: 0; min-width: 0; }
iframe { flex: 1; width: 100%; min-height: 0; border: 0; background: white; }
p { padding: 12px 16px; font-size: 13px; overflow-wrap: anywhere; }
p[role=alert] { color: var(--c-error); }
.canvas-selection { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 6px 12px; border-bottom: 1px solid var(--c-border); background: var(--c-bg-soft); }
.canvas-target { flex: 1 1 180px; display: grid; gap: 3px; max-height: 80px; overflow: auto; overflow-wrap: anywhere; color: var(--c-text-secondary); font-size: 12px; }
.canvas-target code { color: var(--c-text); }
.canvas-selection button { min-height: 32px; }
@media (pointer: coarse) { .canvas-selection button { min-height: 44px; } }
</style>
