<template>
  <main class="offline-reader" v-if="snapshot">
    <header>
      <button v-if="selected" @click="selected = undefined">{{ t('Back') }}</button>
      <h1>{{ selected?.title || t('Saved conversations') }}</h1>
      <button @click="cache.lock()">{{ t('Close') }}</button>
    </header>
    <div class="notice">
      <strong>{{ t('Offline · Read only') }}</strong>
      <span>{{ t('Saved on this phone · {time}', { time: formatDateTime(selected?.savedAt ?? snapshot.verifiedAt) }) }}</span>
    </div>
    <div v-if="!selected" class="recent">
      <button v-for="row in rows" :key="JSON.stringify([row.project, row.id])" @click="selected = row">
        <small>{{ row.project }}<template v-if="row.draft"> · {{ t('Draft') }}</template></small>
        <strong>{{ row.title }}</strong>
        <span>{{ row.draft || row.lines.at(-1)?.text || t('No saved messages for this conversation.') }}</span>
      </button>
    </div>
    <!-- Plain text only: never resolve markdown, remote images, links, attachment tickets or actions. -->
    <article v-else>
      <section v-for="(line, i) in selected.lines" :key="i">
        <strong>{{ line.role === 'user' ? t('My message') : t('Assistant') }}</strong>
        <p dir="auto">{{ line.text }}</p>
      </section>
      <section v-if="selected.draft"><strong>{{ t('Draft') }}</strong><p dir="auto">{{ selected.draft }}</p></section>
      <p v-if="!selected.draft && !selected.lines.length">{{ t('No saved messages for this conversation.') }}</p>
    </article>
  </main>
</template>

<script setup lang="ts">
import { computed, shallowRef } from 'vue'
import { formatDateTime, t } from './i18n.ts'
import type { MobileOffline, OfflineLine } from './mobile-offline.ts'
const props = defineProps<{ cache: MobileOffline }>()
const snapshot = computed(() => props.cache.reading.value)
type Entry = { project: string; id: string; title: string; savedAt?: number; lines: OfflineLine[]; draft?: string }
const selected = shallowRef<Entry>()
const rows = computed(() => {
  const copy = snapshot.value
  if (!copy) return []
  const byKey = new Map<string, Entry>()
  function row(project: string, id: string, title = '') {
    const key = JSON.stringify([project, id])
    let entry = byKey.get(key)
    if (!entry) {
      entry = { project, id, title: title || t('New conversation'), lines: [] }
      byKey.set(key, entry)
    } else if (title) entry.title = title
    return entry
  }
  for (const d of copy.drafts) row(d.project, d.key).draft = d.text
  for (const c of copy.chats) {
    const r = row(c.project, c.id, c.title)
    r.lines = c.lines
    r.savedAt = c.savedAt
  }
  for (const l of copy.lists) for (const r of l.rows) row(l.project, r.id, r.title)
  return [...byKey.values()]
})
</script>

<style scoped>
.offline-reader { display: flex; flex-direction: column; height: 100dvh; box-sizing: border-box; padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); background: var(--c-bg-card); color: var(--c-text); }
header, .notice { display: flex; gap: 12px; align-items: center; padding: 0 16px; }
h1, .recent strong, .recent span { font-size: 15px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
h1 { margin: 0; flex: 1; }
button { background: transparent; border: 0; text-align: start; font: inherit; padding: 0; color: var(--c-primary); min-height: 48px; min-width: 44px; }
button:focus-visible { outline: 2px solid var(--c-primary); outline-offset: -2px; }
.notice { padding-block: 10px; justify-content: space-between; flex-wrap: wrap; background: var(--c-bg-soft); font-size: 12px; }
.notice span, small, .recent span, article strong { color: var(--c-text-secondary); }
article, .recent { overflow-y: auto; overscroll-behavior: contain; }
.recent button { display: grid; gap: 5px; padding: 13px 16px; border-bottom: 1px solid var(--c-border-soft); width: 100%; color: var(--c-text); overflow-wrap: anywhere; }
.recent span, article strong { font-size: 13px; }
article { padding: 16px; }
article p { margin: 6px 0 24px; line-height: 1.6; overflow-wrap: anywhere; white-space: pre-wrap; user-select: text; }
</style>
