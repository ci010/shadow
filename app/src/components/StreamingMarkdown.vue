<script setup lang="ts">
import { computed } from 'vue'
import { createStreamingMarkdown } from '../streaming-markdown.ts'

const props = defineProps<{ text: string }>()
const render = createStreamingMarkdown()
const blocks = computed(() => render(props.text))
const Content = () => blocks.value
</script>

<template>
  <div>
    <div class="markdown-body"><Content /></div>
  </div>
</template>

<style scoped>
.markdown-body :deep(> :first-child) { margin-top: 0; }
.markdown-body :deep(> :last-child) { margin-bottom: 0; }
.markdown-body :deep(> :is(p, h1, h2, h3, h4, h5, h6):last-child)::after,
.markdown-body :deep(> pre:last-child > code)::after,
.markdown-body :deep(> :is(ul, ol):last-child > li:last-child)::after,
.markdown-body :deep(> blockquote:last-child > p:last-child)::after,
.markdown-body :deep(> table:last-child > :last-child > tr:last-child > :last-child)::after {
  content: '';
  display: inline-block;
  width: 2px;
  height: 1em;
  margin-inline-start: 2px;
  vertical-align: -.12em;
  background: currentColor;
  opacity: .6;
  animation: streaming-caret 1s ease-in-out var(--caret-iterations, infinite) alternate;
}
@media (prefers-reduced-motion: reduce) {
  .markdown-body { --caret-iterations: 0; }
}
@keyframes streaming-caret { to { opacity: .25; } }
</style>
