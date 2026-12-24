<template>
  <HoverInfo :text="pin ? (pinned ? t('Unpin') : t('Keep in focus')) : t('Edit focus on this device')"><template #default="{ triggerProps }">
    <button type="button" class="edit" v-bind="triggerProps" :aria-label="pin ? (pinned ? t('Unpin chat: {name}', { name }) : t('Pin chat: {name}', { name })) : t('Edit focus: {name}', { name })"
      :aria-pressed="pin ? !!pinned : undefined" :aria-expanded="pin ? undefined : expanded" @click="$emit('click')">
      <span :class="pin ? 'i-lucide-pin' : 'i-lucide-ellipsis'" class="w-4 h-4" aria-hidden="true" />
    </button>
  </template></HoverInfo>
</template>

<script setup lang="ts">
import { t } from '../i18n.ts'
import HoverInfo from './HoverInfo.vue'
defineProps<{ name: string; expanded?: boolean; pin?: boolean; pinned?: boolean }>()
defineEmits<{ click: [] }>()
</script>

<style scoped>
.edit { display: grid; place-items: center; width: var(--sidebar-action-size); min-height: var(--sidebar-action-size); padding: 0; color: var(--c-text-secondary); border: 0; background: transparent; cursor: pointer; }
.edit:hover { background: var(--c-bg-muted); color: var(--c-text); }
.edit[aria-pressed=true] { color: var(--c-primary); background: var(--c-selection-bg); }
.edit:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
@media (max-width: 700px), (pointer: coarse) { .edit { min-height: 44px; } }
</style>
