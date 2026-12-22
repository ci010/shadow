<template>
  <div class="feedback" @keydown.esc.stop.prevent="emit('close')">
    <div class="heading"><strong>{{ t('Attention feedback') }}</strong><button type="button" @click="emit('close')">{{ t('Done') }}</button></div>
    <UiSelect v-if="projects.length > 1" :model-value="project" :aria-label="t('Project')" @change="selectProject">
      <option v-for="p in projects" :key="p.id" :value="p.id">{{ p.name }}</option>
    </UiSelect>
    <p>{{ t('Rate the shortcuts and groups below. Only totals are saved on this device for 7 days. Nothing is sent.') }}</p>
    <label><input type="checkbox" :checked="store.data.enabled" @change="toggle" />{{ t('Also count views, opens, follow-ups and focus edits') }}</label>
    <dl v-for="source in sources" :key="source">
      <dt>{{ source === 'recent' ? t('Pick up a conversation') : t('Suggested focus') }}</dt>
      <dd>{{ t('{up} helpful · {down} unhelpful', sum[source]) }}</dd>
      <dd v-if="store.data.enabled || sum[source].seen || sum[source].opened || sum[source].resumed">{{ t('{seen} views · {opened} opens · {resumed} follow-ups', sum[source]) }}</dd>
    </dl>
    <div class="controls">
      <button type="button" @click="copy">{{ t('Copy totals') }}</button>
      <button type="button" @click="clear">{{ confirming ? t('Clear and turn off?') : t('Clear') }}</button>
      <button v-if="confirming" type="button" @click="confirming = false">{{ t('Cancel') }}</button>
    </div>
    <div role="status">{{ status }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { t } from '../i18n.ts'
import { sources, summarize, utcDay, type LocalFeedback } from '../attention-feedback.ts'
import type { ProjectRecord } from '../projects.ts'
import UiSelect from './UiSelect.vue'
const props = defineProps<{ projects: ProjectRecord[]; project: string; store: LocalFeedback }>()
const emit = defineEmits<{ select: [id: string]; close: []; reset: [] }>()
const sum = computed(() => summarize(props.store.data))
const confirming = ref(false)
const status = ref('')
function selectProject(event: Event) { emit('select', (event.target as HTMLSelectElement).value) }
async function toggle(event: Event) {
  const input = event.target as HTMLInputElement
  emit('reset')
  await props.store.setEnabled(input.checked)
  input.checked = props.store.data.enabled
  status.value = ''
}
async function clear() {
  if (!confirming.value) { confirming.value = true; return }
  emit('reset')
  await props.store.clear()
  confirming.value = false
  status.value = props.store.failed ? '' : t('Feedback cleared')
}
async function copy() {
  try {
    // No Project name, item keys or exact event timestamps in the clipboard.
    await navigator.clipboard.writeText(JSON.stringify({ attention: '7d', throughUTC: new Date(utcDay(Date.now()) * 86400000).toISOString().slice(0, 10),
      countingNow: props.store.data.enabled, totals: sum.value }))
    status.value = t('Copied')
  } catch { status.value = t('Could not copy totals.') }
}
</script>

<style scoped>
.feedback { font-size: 12px; line-height: 1.5; padding: 6px var(--sidebar-gutter); color: var(--c-text-secondary); background: var(--c-bg-soft); overflow-wrap: anywhere; margin-bottom: 6px; }
.heading, .controls, label { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.heading { justify-content: space-between; }
strong, dt { font-weight: 500; color: var(--c-text); }
.ui-select { width: 100%; }
label { align-items: start; flex-wrap: nowrap; cursor: pointer; }
input { margin: 3px 0 0; }
p, dl { margin: 6px 0; }
dd { margin: 0; font-variant-numeric: tabular-nums; }
button { min-height: var(--sidebar-action-size); border: 0; background: transparent; color: var(--c-primary); padding: 0 3px; font: inherit; cursor: pointer; }
button:hover { background: var(--c-bg-muted); }
button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
@media (max-width: 700px), (pointer: coarse) { button, label { min-height: 44px; } }
</style>
