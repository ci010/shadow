<template>
  <section class="inbox-chat" :aria-label="t('Inbox')">
    <header>
      <h1>{{ detail?.thread.title || t('Inbox') }}</h1>
      <span>{{ t('Read-only') }}</span>
    </header>
    <div v-if="error" class="status" role="alert">
      {{ t('Could not update this thread.') }} <button class="btn btn-sm" @click="$emit('retry')">{{ t('Retry') }}</button>
    </div>
    <div v-else-if="!detail" class="status" role="status">{{ t('Loading...') }}</div>
    <div v-if="detail" ref="history" class="history" tabindex="0">
      <div v-if="!detail.messages.length" class="status">{{ t('No messages yet.') }}</div>
      <article v-for="message in detail.messages" :key="message.id">
        <div class="metadata"><bdi>{{ detail.thread.source }}</bdi><time>{{ formatDateTime(message.createdAt) }}</time></div>
        <div class="message">
          <template v-for="(part, index) in message.parts" :key="index">
            <div v-if="part.type === 'text'" class="prose" dir="auto" v-html="renderText(part.text)" />
            <InboxAttachment v-else :api-base="apiBase" :thread-id="detail.thread.id" :file="part" />
          </template>
        </div>
      </article>
    </div>
  </section>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import type { InboxDetail } from '../inbox.ts'
import { formatDateTime, t } from '../i18n.ts'
import InboxAttachment from './InboxAttachment.vue'
import { MarkdownExit } from 'markdown-exit'
import DOMPurify from 'dompurify'

// External text must not create resource loads, local references or interactive links.
const markdown = new MarkdownExit({ html: false, breaks: true, linkify: false })
markdown.disable(['link', 'image', 'autolink'])
function renderText(text: string) {
  return DOMPurify.sanitize(markdown.render(text), {
    ALLOWED_TAGS: ['p', 'br', 'em', 'strong', 's', 'hr', 'pre', 'code', 'blockquote', 'ul', 'ol', 'li',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
    ALLOWED_ATTR: [],
  })
}

const props = defineProps<{ apiBase: string; detail?: InboxDetail; error: boolean }>()
defineEmits<{ retry: [] }>()
const history = ref<HTMLElement>()
watch(() => props.detail, async (value, previous) => {
  const el = history.value
  if (value?.thread.id === previous?.thread.id && el && el.scrollHeight - el.scrollTop - el.clientHeight > 48) return
  await nextTick()
  if (history.value) history.value.scrollTop = history.value.scrollHeight
}, { immediate: true })
</script>

<style scoped>
.inbox-chat { display: flex; flex-direction: column; height: 100%; min-height: 0; min-width: 0; color: var(--c-text); background: var(--c-bg); }
header, .metadata { display: flex; align-items: baseline; gap: 8px; font-size: 12px; color: var(--c-text-secondary); }
header { justify-content: space-between; padding: 12px 16px; border-bottom: 1px solid var(--c-border); background: var(--c-bg-card); }
h1 { color: var(--c-text); font-size: 14px; font-weight: 500; margin: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
header span, time { flex: none; }
.status { padding: 12px 16px; font-size: 13px; color: var(--c-text-muted); }
.history { overflow: auto; overscroll-behavior: contain; padding: 16px; flex: 1; }
article { max-width: 72ch; margin: 0 auto 20px; overflow-wrap: anywhere; }
.metadata { margin-bottom: 4px; flex-wrap: wrap; }
.message { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; width: fit-content; max-width: 100%; padding: 10px 12px; background: var(--c-bg-card); color: var(--c-text-body); border: 1px solid var(--c-border-soft); font-size: 14px; line-height: 1.6; }
.prose { min-width: 0; overflow-x: auto; }
.prose :deep(> :first-child) { margin-top: 0; }
.prose :deep(> :last-child) { margin-bottom: 0; }
</style>
