<script setup lang="ts">
import { computed } from 'vue'
import { t } from '../i18n.ts'
import type { ProjectRecord } from '../projects.ts'
import HoverInfo from './HoverInfo.vue'

const props = defineProps<{ projects: ProjectRecord[]; selectedId?: string; busy: boolean }>()
const emit = defineEmits<{ select: [projectId: string | undefined]; more: [] }>()
const visible = computed(() => {
  const cards = props.projects.slice(0, 3)
  const selected = props.projects.find(p => p.id === props.selectedId)
  if (selected && !cards.includes(selected)) cards[2] = selected
  return cards
})
</script>

<template>
  <div v-if="visible.length" class="compose-projects" role="group" :aria-label="t('Choose a project')">
    <HoverInfo v-for="project in visible" :key="project.id" v-slot="{ triggerProps }" :text="`${project.name} · ${project.id}`">
      <button v-bind="triggerProps" type="button" class="project-card" :class="{ compact: visible.length < 3 }" :data-project-id="project.id"
        :disabled="busy" :aria-pressed="selectedId === project.id"
        @click="emit('select', selectedId === project.id ? undefined : project.id)">
        <span :class="selectedId === project.id ? 'i-lucide-check' : 'i-lucide-layers'" aria-hidden="true" />
        <span class="project-name">{{ project.name }}</span>
      </button>
    </HoverInfo>
    <HoverInfo v-if="projects.length > visible.length" v-slot="{ triggerProps }" :text="t('Search projects')">
      <button v-bind="triggerProps" type="button" class="more-projects" :aria-label="t('Search projects')"
        :disabled="busy" @click="emit('more')">
        <span class="i-lucide-search" aria-hidden="true" />
      </button>
    </HoverInfo>
  </div>
</template>

<style scoped>
.compose-projects { container-type: inline-size; flex: none; display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; width: calc(100% - 40px); max-width: var(--conversation-max-width); margin: 0 auto; }
button { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-width: 0; min-height: 40px; padding: 8px 12px; border: 1px solid var(--c-border); border-radius: var(--radius-control); background: var(--c-bg-card); color: var(--c-text-body); font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; }
.project-card { flex: 1 1 0; }
.compact { max-width: 240px; }
.project-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.more-projects { flex: 0 0 44px; }
button [aria-hidden] { flex: none; font-size: 16px; color: var(--c-text-secondary); }
button[aria-pressed="true"] { background: var(--c-selection-bg); border-color: var(--c-selection-border); color: var(--c-primary); }
button[aria-pressed="true"] [aria-hidden] { color: inherit; }
button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
button:disabled { opacity: .55; cursor: not-allowed; }
@media (hover: hover) {
  button:hover:enabled { border-color: var(--c-blue); color: var(--c-primary); }
}
@container (max-width: 450px) {
  .project-card, .more-projects { flex: 1 1 calc(50% - 4px); max-width: calc(50% - 4px); padding-inline: 8px; gap: 6px; }
}
@media (max-width: 700px), (pointer: coarse) {
  button { min-height: 44px; }
}
@media (max-width: 700px) {
  .compose-projects { width: calc(100% - 24px); }
}
.mobile-chat .compose-projects { width: calc(100% - max(8px, var(--safe-area-inset-left, env(safe-area-inset-left, 0px))) - max(8px, var(--safe-area-inset-right, env(safe-area-inset-right, 0px)))); }
</style>
