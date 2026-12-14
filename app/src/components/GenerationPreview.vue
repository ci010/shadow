<script setup lang="ts">
import { computed } from 'vue'
import { previewBlocks, type createGenerationFeed } from '../generation-feed.ts'
import { formatNumber, t } from '../i18n.ts'

// Subscribe in this leaf, not the history list: a batch only patches the draft.
const props = defineProps<{ feed: ReturnType<typeof createGenerationFeed> }>()
const preview = computed(() => props.feed.current.value)
const text = computed(() => preview.value?.text ?? '')
const blocks = computed(() => previewBlocks(text.value))
</script>

<template>
  <article v-if="preview && (preview.text || preview.summary || preview.tools.length)"
    :key="JSON.stringify([preview.turnId, preview.responseId, preview.attemptId])"
    class="chat-bubble chat-assistant generation" :aria-label="t('Live preview')" aria-busy="true">
    <details v-if="preview.summary">
      <summary>{{ t('Reasoning summary') }}</summary>
      <div class="literal summary-body">{{ preview.summary }}</div>
    </details>
    <template v-for="(block, index) in blocks" :key="index">
      <pre v-if="block.code" class="literal"><code>{{ block.text }}</code></pre>
      <div v-else class="literal">{{ block.text }}</div>
    </template>
    <div v-for="tool in preview.tools" :key="`tool-${tool.index}`" class="tool">
      <div class="progress">
        <code>{{ tool.name || t('Tool') }}</code>
        <span>{{ tool.done ? t('Arguments ready · {count} characters', { count: formatNumber(tool.characters) }) : t('Generating arguments · {count} characters', { count: formatNumber(tool.characters) }) }}</span>
      </div>
      <details v-if="tool.name.toLowerCase() === 'write' && tool.preview !== undefined">
        <summary>{{ t('Write preview (read-only)') }}</summary>
        <pre class="literal"><code>{{ tool.preview }}</code></pre>
      </details>
    </div>
    <div class="status">{{ preview.truncated ? t('Live preview truncated') : t('Live preview') }}</div>
  </article>
</template>

<style scoped>
.generation { overflow-wrap: anywhere; }
.literal { white-space: pre-wrap; user-select: text; line-height: 1.6; }
pre, .summary-body { margin: 4px 0; padding: 12px; background: var(--c-chat-action-bg); }
pre, code { font-family: var(--font-mono); }
summary, .progress, .status { color: var(--c-text-secondary); font-size: 12px; }
summary { min-height: 40px; padding-block: 10px; box-sizing: border-box; cursor: pointer; }
summary:hover { color: var(--c-text); background: var(--c-chat-action-bg); }
summary:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
.progress { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 12px; font-variant-numeric: tabular-nums; }
.progress code { color: var(--c-text); }
.tool, .status { margin-top: 6px; }
@media (pointer: coarse), (max-width: 640px) { summary { min-height: 44px; } }
</style>
