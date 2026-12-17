<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef } from 'vue'
import { hostBase, projectBase } from '../api-url.ts'
import { useLiveClientPool } from '../composables/useLiveClient.ts'
import { provideModelSelection } from '../model-selection.ts'
import { createModelDefaultsClient, type ModelDefaults } from '../model-defaults.ts'
import { configReasoning, createProjectSettingsClient } from '../project-settings.ts'
import { createModelCatalog, scopedModelCatalog } from '../model-catalog.ts'
import type { ConversationSettings } from '../session-settings.ts'
import { t } from '../i18n.ts'
import ModelSelector from './ModelSelector.vue'

// The parent keys this control by scope. Use the App's effective defaults
// before addressing the draft, never defaults from a previously active tab.
const props = defineProps<{ apiBase: string; projectId?: string; busy: boolean }>()
const settings = defineModel<ConversationSettings>({ required: true })
const host = hostBase(props.apiBase)
const base = props.projectId ? projectBase(host, props.projectId) : host
const pool = useLiveClientPool()
// Defaults are presentation state, never an explicit override in the first send.
const defaults = shallowRef<ModelDefaults>()
const catalog = props.projectId ? scopedModelCatalog(base, pool) : createModelCatalog(base)
const effortsForModel = (model: string) => catalog.value.value?.efforts.get(model)
async function loadCatalog(signal?: AbortSignal) {
  if (error.value) void refreshDefaults()
  await catalog.read(signal)
}
const error = ref('')
const inherited = computed(() => defaults.value?.model ?? '')
const current = computed(() => settings.value.model || inherited.value)
defineExpose({ current, defaults, effortsForModel, loadCatalog })
const project = props.projectId ? createProjectSettingsClient(base, fetch, pool) : undefined
const app = project ? undefined : createModelDefaultsClient(host, 'app')
const stop = project?.subscribe(value => {
  defaults.value = value ? { model: value.agent.model, ...configReasoning(value) } : undefined
  if (value) error.value = ''
})
let request: AbortController | undefined
async function refreshDefaults() {
  request?.abort()
  const controller = request = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
  error.value = ''
  try {
    if (app) {
      const value = await app.load(signal)
      if (!signal.aborted) defaults.value = value
    } else await project?.load(signal) // Project changes come through the subscription.
  } catch {
    if (!controller.signal.aborted) error.value = t('Could not load defaults.')
  }
}
function configChanged(event: Event) {
  const id = (event as CustomEvent<{ projectId?: string }>).detail?.projectId
  if (id && id !== props.projectId) return
  project?.invalidate()
  void refreshDefaults()
}
void refreshDefaults()
window.addEventListener('shadow:config-changed', configChanged)
onScopeDispose(() => {
  window.removeEventListener('shadow:config-changed', configChanged)
  request?.abort()
  stop?.()
  project?.release()
  if ('release' in catalog) catalog.release()
  else catalog.dispose()
})
provideModelSelection({
  current, inherited, error, loading: ref(false),
  inheriting: computed(() => !settings.value.model),
  defaultReasoning: computed(() => defaults.value ?? {}),
  options: computed(() => catalog.value.value?.models ?? []),
  providers: computed(() => catalog.value.value?.providers ?? []),
  disabled: computed(() => props.busy),
  catalogRevision: catalog.revision, loadCatalog, effortsForModel,
  async select(model, patch) {
    if (!props.busy) settings.value = { ...settings.value, model: model || null, ...patch }
  },
})
</script>

<template>
  <ModelSelector catalog-only :conversation-defaults="!projectId" :settings="settings" :usage-api-base="base" :busy="busy" :settings-disabled="busy"
    @change-settings="patch => { if (!busy) settings = { ...settings, ...patch } }" />
</template>
