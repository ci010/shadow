<template>
  <div class="settings-view">
    <header class="settings-heading"><h1>{{ t('App settings') }}</h1><p v-if="section !== 'account' && section !== 'subscriptions'">{{ t('Provider connections and web search settings are shared across Projects. Model defaults can be overridden by Projects and conversations.') }}</p></header>
    <p v-if="!sections.length" role="status">{{ t('Settings are managed by Main administrators.') }}</p>
    <div v-else class="settings-layout">
      <UiSelect v-if="teamMode" class="compact-sections" :aria-label="t('Settings sections')" :value="section"
        @change="$router.push({ name: 'settings', params: { section: ($event.target as HTMLSelectElement).value } })">
        <option v-for="item in sections" :key="item.id" :value="item.id">{{ item.label }}</option>
      </UiSelect>
      <nav class="settings-navigation" :aria-label="t('Settings sections')">
        <RouterLink v-for="item in sections" :key="item.id" :to="{ name: 'settings', params: { section: item.id } }"
          :aria-current="section === item.id ? 'page' : undefined" :class="{ selected: section === item.id }">
          <span :class="item.icon" aria-hidden="true" />{{ item.label }}
        </RouterLink>
      </nav>
      <div class="settings-section">
        <AccountSettings v-if="active && section === 'account'" />
        <ProjectSubscriptions v-if="active && section === 'subscriptions'" />
        <NodesView v-if="active && section === 'nodes'" :api-base="apiBase" embedded />
        <template v-if="section === 'models'">
          <ModelDefaultsForm :api-base="apiBase" scope="app" />
          <ProviderAvailabilityForm :api-base="apiBase" />
          <AgentVersionDefaultsForm :api-base="apiBase" />
          <CompactionSettingsForm :api-base="apiBase" />
        </template>
        <WebSearchSettings v-if="section === 'web-search'" :api-base="apiBase" />
        <ProxySettings v-if="section === 'proxy'" :api-base="apiBase" />
        <LiveConnectionSettings v-if="section === 'live-connection'" />
        <SoundSettings v-if="section === 'sounds'" />
        <section v-if="section === 'language'" aria-labelledby="language-settings-title">
          <h2 id="language-settings-title">{{ t('Language') }}</h2>
          <p>{{ t('Choose the language used by this app. Your choice is saved on this device and does not change agent responses.') }}</p>
          <LanguageSelector />
        </section>
        <ProvidersView v-if="available" v-show="section === 'providers'" v-bind="props" embedded :active="active && section === 'providers'"
          @configured="$emit('configured')" @retry="$emit('retry')" @close="$emit('close')" />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import type { ProviderSetupStatus } from '../provider-setup.ts'
import { useInstallationContext } from '../composables/useInstallationContext.ts'
import { teamMode } from '../team.ts'
import AccountSettings from './AccountSettings.vue'
import UiSelect from './UiSelect.vue'
import ProjectSubscriptions from './ProjectSubscriptions.vue'
import NodesView from './NodesView.vue'
import ProvidersView from './ProvidersView.vue'
import ModelDefaultsForm from './ModelDefaultsForm.vue'
import ProviderAvailabilityForm from './ProviderAvailabilityForm.vue'
import AgentVersionDefaultsForm from './AgentVersionDefaultsForm.vue'
import CompactionSettingsForm from './CompactionSettingsForm.vue'
import WebSearchSettings from './WebSearchSettings.vue'
import ProxySettings from './ProxySettings.vue'
import LiveConnectionSettings from './LiveConnectionSettings.vue'
import SoundSettings from './SoundSettings.vue'
import LanguageSelector from './LanguageSelector.vue'
import { t } from '../i18n.ts'

const props = withDefaults(defineProps<{ apiBase: string; status: ProviderSetupStatus | null; error: string; checking: boolean; available: boolean; editorSection?: string; active?: boolean }>(), { active: true })
defineEmits<{ configured: []; retry: []; close: [] }>()
const route = useRoute()
const context = useInstallationContext()
const sections = computed(() => [
  ...(teamMode ? [
    { id: 'account', label: t('Account and devices'), icon: 'i-lucide-user-round' },
    { id: 'subscriptions', label: t('Project subscriptions'), icon: 'i-lucide-layers' },
  ] : []),
  { id: 'nodes', get label() { return t('Nodes') }, icon: 'i-lucide-network' },
  { id: 'providers', get label() { return t('Providers') }, icon: 'i-lucide-cpu' },
  { id: 'models', get label() { return t('Models') }, icon: 'i-lucide-sliders-horizontal' },
  { id: 'web-search', get label() { return t('Web search') }, icon: 'i-lucide-search' },
  { id: 'proxy', get label() { return t('Proxy') }, icon: 'i-lucide-network' },
  { id: 'sounds', get label() { return t('Sounds') }, icon: 'i-lucide-volume-2' },
  { id: 'language', get label() { return t('Language') }, icon: 'i-lucide-languages' },
  { id: 'live-connection', get label() { return t('Live connection') }, icon: 'i-lucide-radio' },
].filter(item => {
  if (item.id === 'account' || item.id === 'subscriptions' || item.id === 'live-connection') return true
  if (context.value.mode === 'client' && context.value.localNodeId === 'team-client') return item.id === 'sounds' || item.id === 'language'
  if (item.id === 'nodes') return context.value.mode !== 'client'
  if (item.id === 'sounds' || item.id === 'language') return props.available || context.value.mode === 'child'
  return props.available
}))
const section = computed(() => sections.value.find(item => item.id === (props.editorSection ?? route.params.section))?.id
  ?? (props.available ? 'providers' : sections.value[0]?.id))
</script>

<style scoped>
.settings-view { box-sizing: border-box; width: 100%; max-width: 1240px; min-width: 0; margin: 0 auto; padding: 28px 24px 48px; color: var(--c-text); }
.settings-heading { margin-bottom: 28px; }
.settings-heading h1 { margin: 0 0 8px; font-size: 24px; }
.settings-heading p { margin: 0; color: var(--c-text-secondary); font-size: 14px; }
.settings-layout { display: grid; grid-template-columns: 160px minmax(0, 1fr); gap: 32px; }
.settings-owner-hint { grid-column: 1 / -1; margin: 0; color: var(--c-text-secondary); }
.settings-navigation { display: flex; flex-direction: column; gap: 4px; align-self: start; }
.settings-navigation a { display: flex; align-items: center; gap: 10px; padding: 12px; color: var(--c-text-secondary); text-decoration: none; font-size: 14px; }
.settings-navigation span { display: inline-block; width: 16px; height: 16px; }
.settings-navigation a:hover, .settings-navigation .selected { background: var(--c-bg-muted); color: var(--c-text); }
.settings-navigation .selected { font-weight: 600; }
.settings-navigation a:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
.settings-section { width: 100%; min-width: 0; }
/* Subpages share the column geometry; only individual fields may be narrower. */
.settings-section > :deep(*) { box-sizing: border-box; width: 100%; max-width: none; margin-inline: 0; }
@media (max-width: 700px) {
  .settings-view { padding: 20px 16px 32px; }
  .settings-heading { margin-bottom: 20px; }
  .settings-layout { grid-template-columns: minmax(0, 1fr); gap: 24px; }
  .settings-navigation { flex-direction: row; flex-wrap: wrap; border-bottom: 1px solid var(--c-border); }
  .settings-navigation a { flex: 1 0 auto; min-height: 44px; }
}
@container app-settings (max-width: 700px) {
  .settings-view { padding: 20px 16px 32px; }
  .settings-heading { margin-bottom: 20px; }
  .settings-layout { grid-template-columns: minmax(0, 1fr); gap: 24px; }
  .settings-navigation { flex-direction: row; flex-wrap: wrap; border-bottom: 1px solid var(--c-border); }
  .settings-navigation a { flex: 1 0 auto; min-height: 44px; }
}
.compact-sections { display: none; width: 100%; }
.compact-sections + nav .selected { background: var(--c-selection-bg); color: var(--c-primary); }
@media (max-width: 700px) {
  .compact-sections { display: block; }
  .compact-sections + nav, .settings-view:has(.compact-sections) .settings-heading { display: none; }
}
@container app-settings (max-width: 700px) {
  .compact-sections { display: block; }
  .compact-sections + nav { display: none; }
}
</style>
