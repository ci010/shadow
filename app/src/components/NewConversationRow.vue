<template>
  <TreeRow class="chat-new-row" :class="{ 'global-new-row': global }" :button-class="global ? 'compose-trigger' : 'chat-new'"
    :label="t('New conversation')" :icon-only="iconOnly" :ariaLabel="projectName ? t('New chat in {projectName}', { projectName }) : t('New conversation')"
    :button-attrs="shortcut ? { 'aria-keyshortcuts': 'Control+N Meta+N' } : undefined" @select="emit('select')">
    <template #icon><span class="i-lucide-square-pen" /></template>
    <template v-if="shortcut && !iconOnly" #meta><kbd class="chat-new-shortcut" aria-hidden="true">Ctrl+N</kbd></template>
  </TreeRow>
</template>

<script setup lang="ts">
import TreeRow from './TreeRow.vue'
import { t } from '../i18n.ts'

defineProps<{ global?: boolean; projectName?: string; shortcut?: boolean; iconOnly?: boolean }>()
const emit = defineEmits<{ select: [] }>()
</script>

<style scoped>
.chat-new-row { --tree-row-height: var(--sidebar-chat-row-height, 48px); --tree-row-inset: var(--sidebar-row-inset); --tree-icon-gap: var(--sidebar-icon-gap); --tree-gap: var(--sidebar-heading-gap); transition: background-color 150ms ease; }
.global-new-row {
  --tree-row-height: 40px;
  --tree-row-inset: 0px;
  background: color-mix(in srgb, var(--c-text) 3%, var(--c-bg-muted));
  border-radius: var(--radius-control);
  box-shadow: inset 0 0 0 1px var(--c-border);
}
.global-new-row:hover { background: color-mix(in srgb, var(--c-text) 6%, var(--c-bg-muted)); }
.global-new-row :deep(.compose-trigger) { padding-inline: var(--sidebar-gutter); font-size: 14px; font-weight: 600; }
.global-new-row :deep(.tree-icon) { color: var(--c-text); }
.global-new-row :deep(.tree-toggle-spacer) { display: none; }
@media (max-width: 700px), (pointer: coarse) { .global-new-row { --tree-row-height: 44px; } }
.chat-new-shortcut { padding: 1px 4px; border: 1px solid var(--c-border); border-radius: var(--radius-sm); background: var(--c-bg-soft); color: var(--c-text-secondary); font-family: var(--font-mono, ui-monospace, monospace); font-size: 11px; font-weight: 400; line-height: 16px; white-space: nowrap; }
@media (prefers-reduced-motion: reduce) { .chat-new-row { transition: none; } }
</style>
