<template>
  <div class="rating" role="group" :aria-label="`${question} ${name}`">
    <span>{{ question }}</span>
    <div class="choices">
      <HoverInfo v-for="choice in choices" :key="choice.value" :text="choice.label"><template #default="{ triggerProps }">
        <button type="button" v-bind="triggerProps" :aria-label="choice.label" :aria-pressed="value === choice.value"
          @click="emit('rate', choice.value)"><span :class="choice.icon" aria-hidden="true" /></button>
      </template></HoverInfo>
      <HoverInfo v-if="dismissible" :text="t('Dismiss')"><template #default="{ triggerProps }">
        <button type="button" v-bind="triggerProps" :aria-label="t('Dismiss')" @click="emit('dismiss')"><span class="i-lucide-x" aria-hidden="true" /></button>
      </template></HoverInfo>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { t } from '../i18n.ts'
import type { Source, Vote } from '../attention-feedback.ts'
import HoverInfo from './HoverInfo.vue'
const props = defineProps<{ source: Source; name: string; value?: Vote; dismissible: boolean }>()
const emit = defineEmits<{ rate: [value: Vote]; dismiss: [] }>()
const question = computed(() => props.source === 'recent' ? t('Useful shortcut?') : t('Grouped well?'))
const choices = computed(() => [
  { value: 'up', icon: 'i-lucide-thumbs-up', label: props.source === 'recent' ? t('Helpful shortcut') : t('This grouping fits') },
  { value: 'down', icon: 'i-lucide-thumbs-down', label: props.source === 'recent' ? t('Unhelpful shortcut') : t('This grouping needs work') },
] as const)
</script>

<style scoped>
.rating { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; color: var(--c-text-secondary); font-size: 12px; padding-inline: var(--sidebar-gutter) var(--sidebar-row-inset); }
.choices { display: flex; margin-inline-start: auto; }
button { display: grid; place-items: center; width: var(--sidebar-action-size); height: var(--sidebar-action-size); background: transparent; color: inherit; border: none; cursor: pointer; }
button span { width: 15px; height: 15px; }
button:hover { color: var(--c-text); background: var(--c-bg-muted); }
button[aria-pressed=true] { background: var(--c-selection-bg); color: var(--c-primary); box-shadow: inset 0 -2px var(--c-primary); }
button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
@media (max-width: 700px), (pointer: coarse) { button { width: 44px; height: 44px; } }
</style>
