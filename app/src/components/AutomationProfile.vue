<template>
  <section class="automation-profile" :aria-label="t('Automation statistics')" :aria-busy="loading">
    <header>
      <select :aria-label="t('Statistics period')" :value="period" :disabled="!active" @change="period = ($event.target as HTMLSelectElement).value as AutomationPeriod">
        <option value="24h">{{ t('Rolling 24h') }}</option>
        <option value="7d">{{ t('Rolling 7 days') }}</option>
        <option value="30d">{{ t('Rolling 30 days') }}</option>
      </select>
      <button class="btn btn-sm" type="button" :disabled="loading || !active" @click="refresh">{{ t(error ? 'Retry' : 'Refresh') }}</button>
    </header>
    <p v-if="error" class="profile-error" role="alert">{{ error }}</p>
    <p v-else-if="!profile" role="status">{{ t(loading ? 'Loading metrics…' : 'No metrics available.') }}</p>
    <template v-if="profile">
      <template v-if="!reuse">
        <p v-if="profile.learningOutcomes"><strong>{{ t('Receipts per attempt') }}</strong> · {{ receipts(profile.learningOutcomes) }}</p>
        <template v-if="batches">
          <p><strong>{{ t('Distinct batches') }}</strong> · {{ stats('{acknowledged} of {touched} acknowledged · {retried} retried · {recovered} completed after retry', batches) }}</p>
          <p>{{ stats('{artifacts} artifacts · {events} events · {evaluated} evaluated · {unfinishedWithWrites} unacknowledged batches with writes', batches) }}</p>
          <p v-if="batches.backlog">{{ stats('Backlog now (all dates): {pending} pending (includes {parked} parked) · {running} running separately', batches.backlog) }}
            <span v-if="batches.backlog.oldestAt"> · {{ t('Oldest: {time}', { time: date(batches.backlog.oldestAt) }) }}</span>
          </p>
        </template>
        <template v-if="organization">
          <p><strong>{{ t('Organization results') }}</strong> · {{ stats('{completed} completed · {partial} partial · {running} running · {unknown} unknown', organization) }}</p>
          <p>{{ stats('{committedRuns} runs with commits · {patches} patches · {coveredCount} items covered (including repeats)', organization) }}</p>
          <p v-if="preflight">{{ stats('Latest preflight: {eligible} eligible of {candidates} · {atCapacity} excluded by capacity · {unchanged} unchanged · {busy} busy · {cooling} cooling down', preflight) }}
            <span v-if="preflight.rotations != null"> · {{ stats('{rotations} candidates awaiting rotation', preflight) }}</span>
          </p>
          <p v-else>{{ t('Latest preflight unavailable.') }}</p>
        </template>
        <p v-if="profile.executionOutcomes"><strong>{{ t('Execution') }}</strong> · {{ stats('{completed} completed · {failed} failed · {cancelled} cancelled · {running} running · {unknown} unknown', profile.executionOutcomes) }}</p>
      </template>
      <template v-if="activity">
        <p><strong>{{ stats('Schedule attempts ended: {attempts}', activity) }}</strong> · {{ stats('{returned} returned · {failed} failed · {cancelled} cancelled', activity) }}</p>
        <p>{{ stats('Returns include {delivered} delivered and {buffered} buffered. A return does not mean AI success.', activity) }}</p>
        <p v-if="activity.partial" class="incomplete">{{ t('Partial tracking: started late or has gaps.') }}</p>
        <p>{{ t('Tracking since {time}', { time: date(activity.since) }) }}<span v-if="activity.lastAt"> · {{ t('Last attempt ended {time}', { time: date(activity.lastAt) }) }}</span></p>
      </template>
      <p v-else-if="reuse || profile.frequency.kind === 'schedule'">{{ t('Schedule activity unavailable.') }}</p>
      <p v-if="reuse">{{ t('Delivery to an existing conversation is not a separate model run. Conversation usage is not attributed here.') }}</p>
      <template v-else>
        <details v-if="profile.daily?.length">
          <summary>{{ t('Days with runs (UTC)') }}</summary>
          <p>{{ t('Grouped by start date. The first and last days may be partial.') }}</p>
          <p v-for="day in profile.daily" :key="day.date" class="day">
            <strong>{{ day.date }}</strong> ·
            <span v-if="day.learningOutcomes || profile.learningOutcomes || batches">{{ formatNumber(day.runs.total) }} {{ t('Runs') }} · {{ day.learningOutcomes ? receipts(day.learningOutcomes) : t('Unknown') }}</span>
            <span v-else>{{ stats('{total} runs · {completed} completed · {partial} partial · {failed} failed · {cancelled} cancelled · {running} running · {unknown} unknown', day.runs) }}</span>
            <span v-if="day.committedRuns != null"> · {{ t('{count} runs with commits', { count: day.committedRuns }) }}</span>
          </p>
        </details>
        <details v-if="profile.executionOutcomes || organization || batches || activity">
          <summary>{{ t('Model usage') }} · {{ t('Recorded provider calls') }}: {{ profile.usage.providerCalls }}</summary>
          <ProfileMetrics :usage="profile.usage" />
        </details>
        <ProfileMetrics v-else :usage="profile.usage" />
      </template>
      <details class="measurement"><summary>{{ t('Measurement scope and limitations') }}<span v-if="!reuse"> · {{ profile.runs.total }} {{ t('Runs') }} · {{ t('Coverage') }}: {{ t(profile.coverage === 'complete' ? 'Complete' : profile.coverage === 'partial' ? 'Partial' : 'Unknown') }}</span></summary>
        <div class="measurement-body">
          <p v-if="!reuse && !profile.learningOutcomes && !batches">{{ profile.runs.completed }} {{ t('Completed') }} · {{ profile.runs.running }} {{ t('Running') }} · {{ profile.runs.failed }} {{ t('Failed') }} · {{ profile.runs.partial }} {{ t('Partial') }} · {{ profile.runs.cancelled }} {{ t('Cancelled') }} · {{ profile.runs.unknown }} {{ t('Unknown') }}</p>
          <p>{{ t('Window') }}: <time :datetime="profile.window.from" :title="profile.window.from">{{ date(profile.window.from) }}</time> — <time :datetime="profile.window.asOf" :title="profile.window.asOf">{{ date(profile.window.asOf) }}</time></p>
          <p>{{ t('Frequency') }}: {{ profile.frequency.description }} ({{ profile.frequency.scope }})</p>
          <p v-if="profile.organizationScopes"><span v-for="(metrics, mode) in profile.organizationScopes" :key="mode">{{ t(mode === 'full' ? 'Full' : 'Delta') }}: {{ profile.runs[mode] }} {{ t('Runs') }} / {{ metrics?.providerCalls }} {{ t('Recorded provider calls') }} / {{ token(metrics?.inputTokens ?? null) }} {{ t('Input tokens') }} / {{ token(metrics?.outputTokens ?? null) }} {{ t('Output tokens') }} · </span></p>
          <p v-if="!reuse">{{ t('Unknown is not zero. Known tokens are subtotals when usage is incomplete.') }}</p>
          <ul><li v-for="item in profile.limitations" :key="item">{{ item }}</li></ul>
        </div>
      </details>
    </template>
  </section>
</template>
<script setup lang="ts">
import { computed, ref, watch, onUnmounted } from 'vue'
import { t, formatDateTime, formatNumber, type MessageKey } from '../i18n.ts'
import { automationProfileUrl } from '../profile-api.ts'
import ProfileMetrics from './ProfileMetrics.vue'
import type { AutomationPeriod, AutomationProfile, LearningReceipts } from '../../../src/cron/profile-contract.ts'
const props = defineProps<{ apiBase: string; featureId: string; active: boolean; existing?: boolean }>()
const profile = ref<AutomationProfile | null>(null), loading = ref(false), error = ref('')
const period = ref<AutomationPeriod>('24h')
const batches = computed(() => profile.value?.learningBatches)
const organization = computed(() => profile.value?.organizationOutcomes)
const preflight = computed(() => profile.value?.frequency.organizer?.preflight)
const activity = computed(() => profile.value?.scheduleActivity)
const reuse = computed(() => props.existing || profile.value?.sessionMode === 'existing')
// A missing counter is not a measured zero (e.g. after a rolling upgrade).
function stats(message: MessageKey, data: object) {
  const values: Record<string, string> = {}
  for (const [placeholder] of message.matchAll(/\{\w+\}/g)) {
    const key = placeholder.slice(1, -1)
    const value = (data as Record<string, unknown>)[key]
    values[key] = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? formatNumber(value) : t('Unknown')
  }
  return t(message, values)
}
const receipts = (data: LearningReceipts) => stats('{applied} applied · {no_change} unchanged · {partial} partial · {blocked} blocked · {draft_only} draft only · {unknown} unknown', data)
let controller: AbortController | undefined
const token = (value: number | null) => value === null ? t('Unknown') : value.toLocaleString()
const date = (value: string) => Number.isFinite(Date.parse(value))
  ? formatDateTime(new Date(value), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  : t('Unknown')
async function refresh() {
  controller?.abort()
  if (!props.active || !props.featureId) { loading.value = false; error.value = ''; return }
  const current = controller = new AbortController()
  loading.value = true; error.value = ''
  try {
    const response = await fetch(automationProfileUrl(props.apiBase, props.featureId, period.value), { signal: current.signal })
    if (!response.ok) {
      if (controller === current && !current.signal.aborted) error.value = t(response.status === 401 || response.status === 403 ? 'Statistics access denied. Check your connection and permissions, then retry.' : response.status === 404 ? 'Statistics endpoint unavailable. Check that the backend supports profiling, then retry.' : 'Statistics unavailable (HTTP {status}). Retry.', { status: response.status })
      return
    }
    const body = await response.json()
    if (controller !== current || current.signal.aborted) return
    const result: AutomationProfile = body?.profile
    if (!result?.usage || !result.window || !result.frequency || !result.runs
      || result.featureId !== undefined && result.featureId !== props.featureId
      || props.existing && result.sessionMode === 'fresh') throw new Error('Invalid profile')
    if ((result.period ?? '24h') !== period.value) {
      error.value = t('This period is unavailable. Try the last 24 hours.')
      return
    }
    profile.value = result
  } catch { if (!current.signal.aborted && controller === current) error.value = t('Statistics could not be loaded. Check your connection, then retry.') }
  finally { if (controller === current) loading.value = false }
}
watch(() => [props.apiBase, props.featureId, props.active, props.existing, period.value], () => { profile.value = null; void refresh() }, { immediate: true })
onUnmounted(() => controller?.abort())
</script>
<style scoped>
.automation-profile { flex: 0 0 auto; padding: 8px 16px; font-size: 12px; min-width: 0; max-height: 180px; overflow: auto; }
header { display: flex; gap: 12px; align-items: center; justify-content: space-between; min-width: 0; }
select { min-width: 0; padding: 4px; font: inherit; color: var(--c-text); border: 1px solid var(--c-control-border); background: var(--c-bg-input); }
select:focus-visible, summary:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 1px; }
strong { color: var(--c-text); font-weight: 600; }
.incomplete { color: var(--c-warn); }
.day { padding-block: 4px; border-block-end: 1px solid var(--c-border-soft); }
summary { cursor: pointer; color: var(--c-text-secondary); padding: 4px 0; }
header button { flex: 0 0 auto; white-space: nowrap; min-width: 48px; }
.automation-profile :deep(.profile-metrics) { margin: 12px 0 10px; gap: 16px; }
.automation-profile :deep(.profile-metrics > div) { border-inline-start: 0; padding-inline-start: 0; }
.automation-profile :deep(.profile-metrics dt) { font-size: 12px; line-height: 1.5; }
.automation-profile :deep(.profile-metrics dd) { margin-top: 4px; font-size: 18px; line-height: 1.3; font-weight: 600; }
.automation-profile :deep(.profile-coverage) { font-size: 11px; line-height: 1.6; }
p { margin: 4px 0; color: var(--c-text-secondary); } .profile-error { color: var(--c-error); overflow-wrap: anywhere; }
p { line-height: 1.5; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.measurement-body { overflow-wrap: anywhere; }
@media (max-width: 700px) { .automation-profile { padding-inline: 12px; max-height: 220px; } .automation-profile :deep(.profile-metrics) { gap: 12px 16px; } }
</style>
