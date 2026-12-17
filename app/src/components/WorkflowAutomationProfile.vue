<template>
  <section class="workflow-automation-profile" :aria-label="t('Automation statistics')">
    <AutomationProfile v-if="featureId && !catalog.error.value" :key="featureId" :api-base="apiBase" :feature-id="featureId" :existing="existing" :active="active" />
    <template v-else>
      <header class="profile-fallback-header">
        <strong>{{ t('Rolling 24h') }}</strong>
        <button class="btn btn-sm" :disabled="!active || catalog.loading.value" @click="catalog.refresh">{{ t('Retry') }}</button>
      </header>
      <p v-if="catalog.error.value" class="profile-fallback-error" role="alert">{{ catalog.error.value }}</p>
      <p v-else class="profile-fallback-status" role="status">{{ t(catalog.loading.value ? 'Loading metrics…' : 'No uniquely linked automation statistics are available for this workflow.') }}</p>
    </template>
  </section>
</template>
<script setup lang="ts">
import { computed } from 'vue'
import { t } from '../i18n.ts'
import { useAutomationCatalog } from '../composables/useAutomationCatalog.ts'
import { existingScheduleId, workflowAutomation } from '../workflow-automation.ts'
import { scheduleNodeDelivery } from '../../../src/cron/delivery.ts'
import type { WorkflowDefinition } from '../workflows.ts'
import AutomationProfile from './AutomationProfile.vue'
const props = defineProps<{ apiBase: string; definition: WorkflowDefinition; active: boolean }>()
const catalog = useAutomationCatalog(() => props.apiBase, () => props.active)
const existing = computed(() => props.definition.source.kind === 'schedule'
  && props.definition.nodes.some(node => scheduleNodeDelivery(node)?.kind === 'session'))
const featureId = computed(() => {
  if (!catalog.loaded.value) return
  return existing.value ? existingScheduleId(props.definition, catalog.jobs.value)
    : workflowAutomation(catalog.jobs.value, props.definition.id)?.id
})
</script>
<style scoped>
.workflow-automation-profile {
  padding: 12px;
  border: 1px solid var(--c-border);
  background: var(--c-bg-soft);
  min-width: 0;
  font-size: 12px;
}

.profile-fallback-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.profile-fallback-header strong {
  font-weight: 600;
  color: var(--c-text-secondary);
}

.profile-fallback-status {
  margin: 8px 0 0;
  color: var(--c-text-muted);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.profile-fallback-error {
  margin: 8px 0 0;
  color: var(--c-error);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.workflow-automation-profile :deep(.automation-profile) {
  padding: 0;
  max-height: none;
  overflow: visible;
}

.workflow-automation-profile :deep(.automation-profile header strong) {
  font-weight: 600;
}

.workflow-automation-profile :deep(.profile-metrics) {
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1px;
  margin: 10px 0 8px;
  background: var(--c-border-soft);
  border: 1px solid var(--c-border-soft);
}

.workflow-automation-profile :deep(.profile-metrics > div) {
  padding: 8px 10px;
  background: var(--c-bg-card);
  border-inline-start: 0;
}

.workflow-automation-profile :deep(.profile-metrics dt) {
  font-size: 11px;
  line-height: 1.4;
  color: var(--c-text-muted);
}

.workflow-automation-profile :deep(.profile-metrics dd) {
  margin-top: 3px;
  font-size: 15px;
  line-height: 1.3;
  font-weight: 600;
  color: var(--c-text);
}

.workflow-automation-profile :deep(.profile-coverage) {
  font-size: 11px;
  line-height: 1.5;
  color: var(--c-text-muted);
}

.workflow-automation-profile :deep(.measurement) {
  margin-top: 8px;
  border-top: 1px solid var(--c-border-soft);
  padding-top: 6px;
}
</style>
