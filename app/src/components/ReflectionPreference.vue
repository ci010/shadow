<template>
  <section v-if="job || catalog.error.value" class="reflection-preference">
    <label v-if="job">
      <input type="checkbox" :checked="configured" :disabled="disabled" @click.prevent="toggle" />
      {{ t('In-context reflection') }}
    </label>
    <p v-if="job">{{ t('Reflection happens during conversations, not on a schedule.') }}</p>
    <p v-if="job?.disabledByGlobal">{{ t('Learning is disabled globally. Only the preference is saved.') }}</p>
    <p v-if="catalog.error.value || failed" role="alert">
      {{ catalog.error.value || t('Automation could not be updated. Check Main and retry.') }}
      <button type="button" class="btn btn-sm" :disabled="catalog.loading.value" @click="retry">{{ t('Retry') }}</button>
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref } from 'vue'
import { canToggleAutomation, reflectionId, setAutomationEnabled } from '../automations.ts'
import { useAutomationCatalog } from '../composables/useAutomationCatalog.ts'
import { t } from '../i18n.ts'

const props = defineProps<{ apiBase: string }>()
const catalog = useAutomationCatalog(() => props.apiBase, () => true)
const job = computed(() => catalog.jobs.value.find(item => item.id === reflectionId && item.schedule === 'Context-driven'))
const configured = computed(() => job.value?.configuredEnabled ?? job.value?.enabled ?? false)
const saving = ref(false), failed = ref(false)
const disabled = computed(() => !catalog.enabled.value || saving.value || catalog.loading.value || !!catalog.error.value || !job.value || !canToggleAutomation(job.value))
const controller = new AbortController()
onScopeDispose(() => controller.abort())
function retry() { failed.value = false; catalog.refresh() }
async function toggle() {
  if (disabled.value) return
  saving.value = true
  failed.value = false
  try {
    await setAutomationEnabled(props.apiBase, reflectionId, !configured.value, controller.signal)
  } catch {
    if (!controller.signal.aborted) failed.value = true
  } finally {
    saving.value = false
    if (!controller.signal.aborted) catalog.refresh()
  }
}
</script>

<style scoped>
.reflection-preference { margin-top: 24px; font-size: 13px; }
label { display: flex; align-items: center; gap: 8px; }
p { margin-top: 8px; color: var(--c-text-secondary); line-height: 1.6; }
[role="alert"] { color: var(--c-error); }
</style>
