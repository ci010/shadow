<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'
import type { createGenerationFeed } from '../generation-feed.ts'
import { useStreamReveal } from '../stream-reveal.ts'
import { t } from '../i18n.ts'
import StreamingMarkdown from './StreamingMarkdown.vue'
import ReasoningItem from './ReasoningItem.vue'

// Only this leaf subscribes to text deltas and animation frames. The surrounding
// timeline row and assistant bubble survive promotion to the confirmed response.
const props = defineProps<{ feed: ReturnType<typeof createGenerationFeed>; summary?: boolean }>()
const preview = computed(() => props.feed.current.value)
const text = useStreamReveal(() => props.summary ? '' : preview.value?.text ?? '', () => preview.value?.attemptId ?? '')
const markdown = ref<InstanceType<typeof StreamingMarkdown>>()

// Confirmation enables rich content and replaces the inert Markdown subtree.
// Restore a selection only if the exact text still exists at the same offset in
// the same bubble. Never guess across edits, retries or conversation switches.
onBeforeUnmount(() => {
  const root = markdown.value?.$el as HTMLElement | undefined
  const bubble = root?.closest('.chat-assistant')
  const selection = root?.ownerDocument.getSelection()
  if (!root || !bubble || !selection?.rangeCount || selection.isCollapsed) return
  const original = selection.getRangeAt(0)
  if (!root.contains(original.commonAncestorContainer)) return
  const prefix = original.cloneRange()
  prefix.selectNodeContents(root)
  prefix.setEnd(original.startContainer, original.startOffset)
  const offset = prefix.toString().length
  const selected = original.toString()
  if (!selected) return
  void nextTick(() => {
    if (!bubble.isConnected || bubble.hasAttribute('aria-busy') || !selection.isCollapsed) return
    const body = bubble.querySelector('.chat-content .markdown-body')
    if (!body) return
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    let position = 0
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const next = position + (node.textContent?.length ?? 0)
      if (position <= offset && offset < next) range.setStart(node, offset - position)
      if (offset + selected.length <= next) {
        range.setEnd(node, offset + selected.length - position)
        if (range.toString() === selected) {
          selection.removeAllRanges()
          selection.addRange(range)
        }
        return
      }
      position = next
    }
  })
})
</script>

<template>
  <ReasoningItem v-if="summary" literal :text="preview?.summary ?? ''" :render-content="() => ''" />
  <template v-else>
    <StreamingMarkdown ref="markdown" class="chat-content prose selectable-text" :text="text" />
    <span v-if="preview?.truncated" class="truncated">{{ t('Live preview truncated') }}</span>
  </template>
</template>

<style scoped>
.truncated { color: var(--c-text-secondary); font-size: 12px; }
</style>
