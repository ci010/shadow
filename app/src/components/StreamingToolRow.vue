<script setup lang="ts">
import { computed, ref } from 'vue'
import type { PreviewTool } from '../../../src/shared/generation-preview.ts'
import { matchedFileIcon } from '../file-icons.ts'
import { formatNumber, t } from '../i18n.ts'

const props = defineProps<{ tool: PreviewTool; active: boolean }>()
const emit = defineEmits<{ interact: [] }>()
const open = ref(false)
const operation = computed(() => {
  switch (props.tool.name) {
    case 'write': return { title: t('Write'), icon: (props.tool.basename && matchedFileIcon(props.tool.basename)) || 'i-lucide-file-pen-line' }
    case 'read': return { title: t('Read'), icon: 'i-lucide-file' }
    case 'search': return { title: t('Search'), icon: 'i-lucide-search' }
    case 'exec': return { title: t('Command'), icon: 'i-lucide-terminal' }
    default: return { title: props.tool.name || t('Tool'), icon: 'i-lucide-wrench' }
  }
})
const expandable = computed(() => props.tool.name === 'write' && !!props.tool.preview)
// Keep the source as a single selectable text node; size the gutter from the
// bounded prefix, not from the total (possibly much larger) line count.
const visibleLines = computed(() => props.tool.preview?.match(/[^\r\n]*(?:\r\n?|\n)|[^\r\n]+$/g)?.length ?? 0)
const count = computed(() => props.tool.lines ?? visibleLines.value)
const gutter = computed(() => Array.from({ length: visibleLines.value }, (_, i) => i + 1).join('\n'))
function toggle(event: Event) {
  if (event.currentTarget instanceof HTMLDetailsElement) open.value = event.currentTarget.open
}
</script>

<template>
  <component :is="expandable ? 'details' : 'div'" class="draft" @toggle.self="toggle">
    <component :is="expandable ? 'summary' : 'div'" class="row" @click="expandable && emit('interact')">
      <span class="icon" :class="operation.icon" aria-hidden="true" />
      <span class="operation">{{ operation.title }}<template v-if="tool.basename"> <bdi>{{ tool.basename }}</bdi></template></span>
      <span v-if="tool.preview !== undefined" class="meta">{{ t('{count} lines', { count: formatNumber(count) }, count) }}</span>
      <span class="meta">{{ tool.done ? t('Ready') : t('Preparing…') }}</span>
      <span v-if="expandable" class="icon chevron i-lucide-chevron-right" aria-hidden="true" />
    </component>
    <div v-if="expandable && active && open" class="preview">
      <div class="meta">{{ t('Write preview (read-only)') }}<template v-if="tool.previewTruncated"> · {{ t('Live preview truncated') }}</template></div>
      <pre tabindex="0" :aria-label="t('Write preview (read-only)')"><span aria-hidden="true">{{ gutter }}</span><code>{{ tool.preview }}</code></pre>
    </div>
  </component>
</template>

<style scoped>
.draft { min-width: 0; }
.row { display: flex; align-items: center; gap: 8px; min-height: 32px; padding: 4px; line-height: 20px; }
summary { cursor: pointer; list-style: none; border-radius: var(--radius-control); }
summary::-webkit-details-marker { display: none; }
summary:is(:hover, :focus-visible) { color: var(--c-text); background: var(--c-bg-muted); }
:is(summary, pre):focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
.icon { flex: 0 0 16px; width: 16px; height: 16px; }
.operation { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.meta { color: var(--c-text-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.row .meta { flex-shrink: 0; }
.chevron { transition: transform 140ms ease-out; }
[open] .chevron { transform: rotate(90deg); }
.preview { padding: 4px 8px 12px 28px; }
pre { max-height: min(32vh, 20rem); overflow: auto; padding: 8px; margin: 4px 0 0; color: var(--c-text); background: var(--c-chat-action-bg); display: flex; gap: 12px; white-space: pre; font: 12px/1.6 var(--font-mono); }
pre > span { text-align: right; color: var(--c-text-muted); user-select: none; }
code { font: inherit; user-select: text; }
@container (max-width: 480px) {
  .row { flex-wrap: wrap; gap: 0 6px; }
  .operation { flex: 1 1 8ch; }
  .preview { padding-left: 8px; }
}
@media (pointer: coarse), (max-width: 640px) { summary.row { min-height: 44px; } }
@media (prefers-reduced-motion: reduce) { .chevron { transition: none; } }
</style>
