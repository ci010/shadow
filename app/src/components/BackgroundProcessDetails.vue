<template>
  <div class="background-details">
    <div class="background-source">
      <button v-if="source && source.sessionId !== sessionId" type="button" @click="emit('inspect', source.sessionId)">
        {{ t('View') }} {{ source.mode === 'session' ? t('conversation') : t('execution') }} · {{ source.label || source.sessionId }}
      </button>
      <span v-else>{{ source?.label || meta.source }}</span>
      <MessageTimestamp :timestamp="timestamp" />
    </div>
    <div v-if="meta.attrs.title" class="background-command">{{ meta.attrs.title }}</div>
    <details>
      <summary @click="emit('interact')">{{ t('Event details') }}</summary>
      <dl><template v-for="(value, key) in meta.attrs" :key="key"><dt>{{ key }}</dt><dd>{{ value }}</dd></template></dl>
    </details>
  </div>
</template>

<script setup lang="ts">
import type { ChatEventMeta } from '../chat-events.ts'
import type { SidebarSession } from '../folders-sidebar.ts'
import { t } from '../i18n.ts'
import MessageTimestamp from './MessageTimestamp.vue'

defineProps<{ meta: ChatEventMeta; source?: SidebarSession; sessionId?: string; timestamp?: string }>()
const emit = defineEmits<{ inspect: [id: string]; interact: [] }>()
</script>

<style scoped>
.background-details { font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
.background-source { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; color: var(--c-text-muted); }
.background-source :deep(.message-time) { font-size: inherit; }
button { padding: 0; border: 0; background: transparent; color: var(--c-primary); font: inherit; text-align: start; cursor: pointer; }
button:hover { text-decoration: underline; }
.background-command { white-space: pre-wrap; font-family: 'IBM Plex Mono', ui-monospace, monospace; color: var(--c-text); }
summary { cursor: pointer; width: fit-content; color: var(--c-text-muted); }
dl { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 3fr); gap: 2px 8px; margin: 4px 0; }
dd { margin: 0; white-space: pre-wrap; }
</style>
