<template>
  <nav class="project-editor-tabs" :aria-label="t('Open documents')" @wheel="scrollEditorTabs($event, $event.currentTarget as HTMLElement)">
    <div v-for="group in groups" :key="group.id" class="project-editor-tab-group" :class="`project-tab-tint-${projectTabTintIndex(group.id)}`" role="group" :aria-label="group.name" :data-project-id="group.id" :data-project-tint="projectTabTintIndex(group.id)">
      <div v-if="hasAdjacentProject || groups.length > 1" class="project-editor-sticky-marker" aria-hidden="true">
        <span class="editor-project-marker">{{ group.name }}</span>
      </div>
      <div v-for="editor in group.tabs" :key="editor.id" class="project-editor-tab" @mousedown="$event.button === 1 && $event.preventDefault()" @auxclick="middleClose($event, editor.id, editor.closable)">
        <HoverInfo :text="editor.label" v-slot="{ triggerProps }"><button v-bind="triggerProps" type="button" class="project-editor-label" @click="emit('activate', editor.id)"><SessionActivity v-if="editor.activity" v-bind="editor.activity" compact icon-only status-icons /><span v-else :class="editor.icon" aria-hidden="true" /><span>{{ editor.label }}</span></button></HoverInfo>
        <HoverInfo v-if="editor.closable" :text="t('Close')" v-slot="{ triggerProps }"><button v-bind="triggerProps" type="button" :aria-label="t('Close {value1}', { value1: editor.label })" @click="emit('close', editor.id)"><span class="i-lucide-x" aria-hidden="true" /></button></HoverInfo>
      </div>
    </div>
  </nav>
</template>

<script setup lang="ts">
import type { ProjectTopTabGroup } from '../project-top-tabs.ts'
import { projectTabTintIndex } from '../project-tab-tint.ts'
import { scrollEditorTabs } from '../editor-tab-scroll.ts'
import { t } from '../i18n.ts'
import HoverInfo from './HoverInfo.vue'
import SessionActivity from './SessionActivity.vue'

defineProps<{ groups: ProjectTopTabGroup[]; hasAdjacentProject?: boolean }>()
const emit = defineEmits<{ activate: [id: string]; close: [id: string] }>()
function middleClose(event: MouseEvent, id: string, closable: boolean) {
  if (event.button !== 1 || !closable) return
  event.preventDefault()
  emit('close', id)
}
</script>

<style scoped>
.project-editor-tabs { display: flex; min-width: 0; overflow-x: auto; overflow-y: hidden; }
/* Match the local editor tabs; scrollbar-width: thin overrides this in Chromium. */
.project-editor-tabs::-webkit-scrollbar { height: 3px; }
.project-editor-tabs::-webkit-scrollbar-thumb { background: var(--c-scrollbar-thumb); border-radius: 0; }
.project-editor-tabs::-webkit-scrollbar-thumb:hover { background: var(--c-scrollbar-thumb-hover); }
.project-editor-tab-group, .project-editor-tab { display: flex; flex: none; align-items: stretch; }
.project-editor-tab-group { background: var(--project-tab-tint-bg, var(--c-bg-soft)); }
.project-editor-tab-group + .project-editor-tab-group { border-inline-start: 1px solid var(--c-border); }
/* Pin the current project until its group scrolls out and the next takes over. */
.project-editor-sticky-marker { position: sticky; inset-inline-start: 0; z-index: 1; display: flex; flex: none; height: 36px; background: var(--project-tab-tint-bg, var(--c-bg-soft)); }
.project-editor-tab { height: 36px; box-sizing: border-box; border-top: 2px solid transparent; border-inline-end: 1px solid var(--c-border-soft); }
.project-editor-tab button { display: flex; align-items: center; gap: 5px; padding: 0 6px; border: 0; background: transparent; color: var(--c-text-secondary); font: inherit; font-size: 12px; cursor: pointer; }
.project-editor-tab button:hover { background: var(--project-tab-tint-hover, var(--c-bg-muted)); color: var(--c-text); }
.project-editor-tab button:focus-visible { outline: 2px solid var(--project-tab-tint-accent, var(--c-primary)); outline-offset: -2px; }
.project-editor-label > span:last-child { max-width: 12rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style>

<style>
/* Calm per-project tab group tints aligned with Quiet Workbench graph/surface tokens. */
.project-tab-tint-0 { --project-tab-tint-bg: var(--c-graph-connection-bg); --project-tab-tint-hover: color-mix(in srgb, var(--c-graph-connection-bg) 82%, var(--c-text)); --project-tab-tint-marker: color-mix(in srgb, var(--c-graph-connection-bg) 88%, var(--c-text)); --project-tab-tint-accent: #2b6cb0; }
.project-tab-tint-1 { --project-tab-tint-bg: var(--c-graph-source-bg); --project-tab-tint-hover: color-mix(in srgb, var(--c-graph-source-bg) 82%, var(--c-text)); --project-tab-tint-marker: color-mix(in srgb, var(--c-graph-source-bg) 88%, var(--c-text)); --project-tab-tint-accent: #26705c; }
.project-tab-tint-2 { --project-tab-tint-bg: var(--c-graph-gate-bg); --project-tab-tint-hover: color-mix(in srgb, var(--c-graph-gate-bg) 82%, var(--c-text)); --project-tab-tint-marker: color-mix(in srgb, var(--c-graph-gate-bg) 88%, var(--c-text)); --project-tab-tint-accent: #8a6d24; }
.project-tab-tint-3 { --project-tab-tint-bg: var(--c-graph-binding-bg); --project-tab-tint-hover: color-mix(in srgb, var(--c-graph-binding-bg) 82%, var(--c-text)); --project-tab-tint-marker: color-mix(in srgb, var(--c-graph-binding-bg) 88%, var(--c-text)); --project-tab-tint-accent: #6d4aa3; }
.project-tab-tint-4 { --project-tab-tint-bg: var(--c-graph-deployment-bg); --project-tab-tint-hover: color-mix(in srgb, var(--c-graph-deployment-bg) 82%, var(--c-text)); --project-tab-tint-marker: color-mix(in srgb, var(--c-graph-deployment-bg) 88%, var(--c-text)); --project-tab-tint-accent: #9e446b; }
.project-tab-tint-5 { --project-tab-tint-bg: var(--c-graph-action-bg); --project-tab-tint-hover: color-mix(in srgb, var(--c-graph-action-bg) 82%, var(--c-text)); --project-tab-tint-marker: color-mix(in srgb, var(--c-graph-action-bg) 88%, var(--c-text)); --project-tab-tint-accent: #504ea3; }
.dark .project-tab-tint-0 { --project-tab-tint-accent: #7cb8e8; }
.dark .project-tab-tint-1 { --project-tab-tint-accent: #78c9b0; }
.dark .project-tab-tint-2 { --project-tab-tint-accent: #d9be72; }
.dark .project-tab-tint-3 { --project-tab-tint-accent: #b89ce6; }
.dark .project-tab-tint-4 { --project-tab-tint-accent: #e08eb0; }
.dark .project-tab-tint-5 { --project-tab-tint-accent: #9d9be6; }
.editor-project-marker { align-self: center; flex: none; max-width: 8rem; margin-inline: 5px; padding: 2px 6px; border-radius: var(--radius-control); background: var(--project-tab-tint-marker, var(--c-bg-muted)); color: var(--c-text-secondary); font-size: 0.65rem; line-height: 1.2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style>
