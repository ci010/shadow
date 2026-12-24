<template>
  <div class="discussion-link" :class="{ source: original }">
    <div class="discussion-label">
      <span class="w-4 h-4 shrink-0" :class="original ? 'i-lucide-workflow' : 'i-lucide-messages-square'" aria-hidden="true" />
      <span>{{ original ? link.jobName : link.title }}</span>
      <time v-if="original" :datetime="link.publishedAt">{{ formatDateTime(link.publishedAt, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }}</time>
    </div>
    <button type="button" @click="emit('open')">
      {{ original ? t('View original run') : t('Continue conversation') }}
      <span class="i-lucide-arrow-right w-4 h-4" aria-hidden="true" />
    </button>
    <div v-if="original" class="excerpt">{{ link.excerpt }}</div>
  </div>
</template>
<script setup lang="ts">
import type { ResultDiscussion } from '../automation-reply.ts'
import { formatDateTime, t } from '../i18n.ts'
defineProps<{ link: ResultDiscussion; original?: boolean }>()
const emit = defineEmits<{ open: [] }>()
</script>
<style scoped>
.discussion-link { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 16px; justify-content: space-between; box-sizing: border-box; max-width: var(--conversation-item-max-width); padding: 6px 12px; border: 1px solid var(--c-border-soft); border-radius: var(--radius-control); color: var(--c-text); font-size: 13px; }
.source { background: var(--c-bg-soft); padding-bottom: 12px; }
.discussion-label, button { display: flex; gap: 7px; align-items: center; }
.discussion-label { min-width: 0; flex-wrap: wrap; font-weight: 500; }
time, .excerpt { color: var(--c-text-secondary); font-weight: 400; }
.excerpt { flex-basis: 100%; line-height: 1.6; }
button { border: 0; padding: 0; background: transparent; color: var(--c-primary); font: inherit; min-height: 32px; cursor: pointer; }
button:hover { text-decoration: underline; }
button:focus-visible { outline: 2px solid var(--c-blue); }
@media (pointer: coarse) { button { min-height: 44px; } }
</style>
