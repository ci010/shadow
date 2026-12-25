<template>
  <div>
    <div ref="content" class="markdown-body" v-answer-html v-markdown-link-hints v-html="html" />
    <Teleport v-for="(block, index) in blocks" :key="index" :to="block.target">
      <CopyIconButton class="code-copy" :value="block.text" :label="t('Copy code block')" />
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { vMarkdownLinkHints } from '../markdown-link-hints'
import { computed, ref, shallowRef, watch } from 'vue'
import { vAnswerHtml } from '../answer-html'
import { renderWithPlainFences } from '../markdown-highlight.ts'
import { observeFence } from '../markdown-fences.ts'
import CopyIconButton from './CopyIconButton.vue'
import { t } from '../i18n.ts'

const props = defineProps<{
  text: string
  renderContent: (text: string) => string
}>()

// Keep parsing, sanitizing and math rendering out of the parent render loop.
const html = computed(() => renderWithPlainFences(props.renderContent, props.text))
const content = ref<HTMLElement>()
const blocks = shallowRef<{ target: HTMLElement; text: string }[]>([])
watch([html, content], (_, previous, onCleanup) => {
  const fences: (() => void)[] = []
  const dispose: (() => void)[] = []
  blocks.value = Array.from(content.value?.querySelectorAll('pre') ?? []).flatMap(target => {
    const code = target.querySelector('code')
    if (!code) return []
    target.classList.add('copyable-code')
    const text = code.textContent ?? ''
    if (code.dataset.fence) fences.push(() => {
      const stop = observeFence(target, code, text)
      if (stop) dispose.push(stop)
    })
    return [{ target, text }]
  })
  if (!fences.length) return
  // Streaming updates replace v-html. Copy is immediate; wait for a pause before
  // asking the worker to tokenize a moving target.
  const start = () => fences.forEach(observe => observe())
  const timer = previous[1] ? window.setTimeout(start, 120) : undefined
  if (timer === undefined) start()
  onCleanup(() => {
    window.clearTimeout(timer)
    dispose.forEach(stop => stop())
  })
}, { flush: 'post' })
</script>

<style scoped>
.markdown-body :deep(> :first-child) { margin-top: 0; }
.markdown-body :deep(> :last-child) { margin-bottom: 0; }
:deep(.copyable-code) { position: relative; padding-right: 44px !important; }
:deep(.code-copy) { position: absolute; top: 4px; right: 4px; opacity: 0; pointer-events: none; }
:deep(.copyable-code:hover .code-copy), :deep(.copyable-code:focus-within .code-copy) { opacity: 1; pointer-events: auto; }
@media (hover: none) { :deep(.code-copy) { opacity: 1; pointer-events: auto; } }
</style>
