<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef } from 'vue'
import { hostBase, projectBase } from '../api-url.ts'
import { useLiveClientPool } from '../composables/useLiveClient.ts'
import { provideModelSelection } from '../model-selection.ts'
import { configReasoning, createProjectSettingsClient, readProjectModelCatalog, type ProjectConfig } from '../project-settings.ts'
import type { ConversationSettings } from '../session-settings.ts'
import { t } from '../i18n.ts'
import ModelSelector from './ModelSelector.vue'

// The parent keys this control by scope. Before a Project is chosen the host
// catalog is available, but there is no Project default to borrow from a tab.
const props = defineProps<{ apiBase: string; projectId?: string; busy: boolean }>()
const settings = defineModel<ConversationSettings>({ required: true })
const host = hostBase(props.apiBase)
const base = props.projectId ? projectBase(host, props.projectId) : host
const pool = useLiveClientPool()
const config = shallowRef<ProjectConfig>()
const catalog = shallowRef<Awaited<ReturnType<typeof readProjectModelCatalog>>>()
const error = ref('')
const inherited = computed(() => config.value?.agent.model ?? '')
const current = computed(() => settings.value.model || inherited.value)
if (props.projectId) {
  const client = createProjectSettingsClient(base, fetch, pool)
  const controller = new AbortController()
  const stop = client.subscribe(value => { config.value = value; if (value) error.value = '' })
  void client.load(controller.signal).catch(() => {
    if (!controller.signal.aborted) error.value = t('Could not load project models. Retry.')
  })
  onScopeDispose(() => { controller.abort(); stop?.(); client.release() })
}
provideModelSelection({
  current, inherited, error, loading: ref(false),
  inheriting: computed(() => !settings.value.model),
  defaultReasoning: computed(() => config.value ? configReasoning(config.value) : {}),
  options: computed(() => catalog.value?.models ?? []),
  providers: computed(() => catalog.value?.providers ?? []),
  disabled: computed(() => props.busy),
  async loadCatalog(signal) {
    const result = await readProjectModelCatalog(base, signal)
    if (!signal?.aborted) catalog.value = result
  },
  async select(model) {
    if (!props.busy) settings.value = { ...settings.value, model: model || null }
  },
})
</script>

<template>
  <ModelSelector catalog-only :settings="settings" :usage-api-base="base" :busy="busy" :settings-disabled="busy"
    @change-settings="patch => { if (!busy) settings = { ...settings, ...patch } }" />
</template>
