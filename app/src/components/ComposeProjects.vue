<script setup lang="ts">
import { ref, watchPostEffect } from 'vue'
import { scrollEditorTabs } from '../editor-tab-scroll.ts'
import { t } from '../i18n.ts'
import type { ProjectRecord } from '../projects.ts'
import { useMobileChrome } from '../composables/useMobileChrome.ts'
import HoverInfo from './HoverInfo.vue'
import UiSelect from './UiSelect.vue'

const mobile = useMobileChrome()

const props = defineProps<{ projects: ProjectRecord[]; selectedId?: string; busy: boolean }>()
const emit = defineEmits<{ select: [projectId: string | undefined] }>()
const strip = ref<HTMLElement>()
function reveal(button: HTMLElement) {
  const list = strip.value
  if (!list) return
  const bounds = list.getBoundingClientRect(), item = button.getBoundingClientRect()
  if (item.left < bounds.left) list.scrollLeft -= bounds.left - item.left
  else if (item.right > bounds.right) list.scrollLeft += item.right - bounds.right
}
watchPostEffect(() => {
  if (!props.selectedId || !strip.value) return
  const selected = strip.value.querySelector<HTMLElement>('[aria-pressed="true"]')
  if (selected) reveal(selected)
})
function move(event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !strip.value) return
  const cards = Array.from(strip.value.querySelectorAll<HTMLButtonElement>('.project-card'))
  const index = cards.indexOf(event.target as HTMLButtonElement)
  if (index < 0) return
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? cards.length - 1
    : event.key === 'ArrowRight' ? index + 1 : event.key === 'ArrowLeft' ? index - 1 : undefined
  if (next === undefined) return
  event.preventDefault()
  const card = cards[next]
  if (!card) return
  card.focus({ preventScroll: true })
  reveal(card)
}
</script>

<template>
  <div v-if="projects.length && mobile?.enabled.value" class="compose-projects compact">
    <span>{{ t('Project') }}</span>
    <UiSelect class="project-choice" :class="{ selected: selectedId }" :disabled="busy" :aria-label="t('Choose a project')"
      :model-value="selectedId ?? ''" @update:model-value="emit('select', $event || undefined)">
      <option value="">{{ selectedId ? t('Clear') : t('Choose a project') }}</option>
      <option v-for="project in projects" :key="project.id" :value="project.id">{{ project.name }}</option>
    </UiSelect>
  </div>
  <div v-else-if="projects.length" ref="strip" class="compose-projects" :class="{ wide: projects.length >= 3 }" role="group" :aria-label="t('Choose a project')"
    @wheel="scrollEditorTabs($event, $event.currentTarget as HTMLElement)" @keydown="move">
    <HoverInfo v-for="project in projects" :key="project.id" v-slot="{ triggerProps }" :text="`${project.name} · ${project.id}`">
      <button v-bind="triggerProps" type="button" class="project-card" :data-project-id="project.id"
        :disabled="busy" :aria-pressed="selectedId === project.id"
        @click="emit('select', selectedId === project.id ? undefined : project.id)">
        <span :class="selectedId === project.id ? 'i-lucide-check' : 'i-lucide-layers'" aria-hidden="true" />
        <span class="project-name">{{ project.name }}</span>
      </button>
    </HoverInfo>
  </div>
</template>

<style scoped>
.compose-projects { flex: none; display: flex; justify-content: safe center; gap: 6px; width: calc(100% - 40px); max-width: var(--conversation-max-width); margin: 0 auto; overflow-x: auto; overscroll-behavior-x: contain; }
.project-card { box-sizing: border-box; flex: 1 0 80px; min-width: 80px; max-width: 240px; display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 40px; padding: 8px 5px; border: 1px solid var(--c-border); border-radius: var(--radius-control); background: var(--c-bg-card); color: var(--c-text-body); font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; }
.compose-projects.wide .project-card { max-width: none; }
.project-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.project-card [aria-hidden] { flex: none; font-size: 14px; color: var(--c-text-secondary); }
.project-card[aria-pressed="true"] { background: var(--c-selection-bg); border-color: var(--c-selection-border); color: var(--c-primary); }
.project-card[aria-pressed="true"] [aria-hidden] { color: inherit; }
.project-card:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
.project-card:disabled { opacity: .55; cursor: not-allowed; }
@media (hover: hover) {
  .project-card:hover:enabled { border-color: var(--c-blue); color: var(--c-primary); }
}
@media (max-width: 700px), (pointer: coarse) {
  .project-card { min-height: 44px; }
}
@media (max-width: 700px) {
  .compose-projects { width: calc(100% - 24px); }
}
.mobile-chat .compose-projects { width: calc(100% - max(8px, var(--safe-area-inset-left, env(safe-area-inset-left, 0px))) - max(8px, var(--safe-area-inset-right, env(safe-area-inset-right, 0px)))); }
.compose-projects.compact { align-items: center; gap: 12px; overflow: visible; font-size: 13px; color: var(--c-text-secondary); }
.compact .project-choice { flex: 1; padding: 0; border-color: var(--c-border); font-size: 14px; font-weight: 500; }
.project-choice :deep(.ui-select-trigger) { min-height: 42px; padding-inline: 12px; }
.compact .project-choice.selected { border-color: var(--c-selection-border); background: var(--c-selection-bg); color: var(--c-primary); }
</style>
