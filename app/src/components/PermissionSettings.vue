<template>
  <section class="permissions" aria-labelledby="permission-settings-title">
    <header>
      <h2 id="permission-settings-title">{{ t('Permissions') }}</h2>
      <button type="button" class="btn" :disabled="busy || copiesBusy" @click="refresh">{{ t('Refresh') }}</button>
    </header>
    <p>{{ t('Choose what Shadow can access on each device. Ask prompts you before the next use.') }}</p>
    <h3>{{ t('Browser and desktop access') }}</h3>
    <p v-if="error" role="alert">{{ t('Could not load or save permissions. Refresh to check your settings.') }}</p>
    <p v-if="busy && !snapshot" role="status">{{ t('Loading…') }}</p>
    <p v-else-if="snapshot && !snapshot.entries.length">{{ t('Resources appear here when Shadow requests access.') }}</p>
    <div v-for="entry in snapshot?.entries" :key="entry.key" class="row">
      <div class="info">
        <strong>{{ describePermission(entry.capability).name }}</strong>
        <div><bdi>{{ entry.label }}</bdi> · <bdi>{{ entry.resourceId.slice(0, 12) }}</bdi></div>
        <div>{{ t('Device') }}: <bdi>{{ entry.deviceId }}</bdi> · {{ entry.projectId ? t('Project') : t('All Projects') }}<bdi v-if="entry.projectId">: {{ entry.projectId }}</bdi></div>
        <div v-if="entry.lastUsedAt">{{ t('Last requested') }}: {{ formatDateTime(entry.lastUsedAt) }}</div>
      </div>
      <UiSelect :model-value="entry.decision" :disabled="busy" :aria-label="[describePermission(entry.capability).name, entry.deviceId, entry.label, entry.projectId, entry.resourceId.slice(0, 12)].join(' ')"
        @update:model-value="run({ action: 'set', key: entry.key, decision: $event })">
        <option value="ask">{{ t('Ask') }}</option>
        <option value="allow">{{ t('Allow') }}</option>
        <option value="block">{{ t('Block') }}</option>
      </UiSelect>
    </div>
    <button type="button" class="btn reset" :disabled="busy" @click="confirm(null)">{{ t('Reset browser and desktop permissions') }}</button>
    <MediaPermissionSettings />
    <h3>{{ t('Retained browser copies') }}</h3>
    <p>{{ t('Only released copies can be deleted. Active or unverified copies are protected.') }}</p>
    <p v-if="copyError" role="alert">{{ t('Could not load or delete browser copies. Refresh and try again.') }}</p>
    <p v-else-if="copiesBusy" role="status">{{ t('Loading…') }}</p>
    <p v-else-if="!copies.length">{{ t('No retained browser copies.') }}</p>
    <div v-for="copy in copies" :key="copy.id" class="row">
      <div class="info">
        <strong><bdi>{{ copy.label }}</bdi></strong>
        <div>{{ t('Project') }}: <bdi>{{ copy.projectId }}</bdi> · {{ formatDateTime(copy.createdAt) }}</div>
      </div>
      <span v-if="copy.active">{{ t('Protected') }}</span>
      <button type="button" class="btn destructive" :disabled="copy.active || copiesBusy" @click="confirm(copy)">{{ t('Delete copy') }}</button>
    </div>
    <h3>{{ t('Recent permission activity') }}</h3>
    <p v-if="snapshot && !snapshot.activity.length">{{ t('No recent activity.') }}</p>
    <div v-for="(item, index) in snapshot?.activity" :key="index" class="row">
      <div class="info">
        <strong>{{ describePermission(item.capability).name }} · {{ activityLabel(item.action) }}</strong>
        <div><bdi>{{ item.label }}</bdi> · <bdi>{{ item.deviceId }}</bdi></div>
      </div>
      <time :datetime="item.at">{{ formatDateTime(item.at) }}</time>
    </div>
    <dialog ref="confirmation" aria-labelledby="permission-confirm" @keydown.stop>
      <h2 id="permission-confirm">{{ selected ? t('Delete this browser copy?') : t('Reset browser and desktop permissions?') }}</h2>
      <template v-if="selected">
        <p><bdi>{{ selected.label }}</bdi> · <bdi>{{ selected.projectId }}</bdi> · {{ formatDateTime(selected.createdAt) }}</p>
        <p>{{ t('This permanently deletes the saved copy, not the original profile.') }}</p>
      </template>
      <p v-else>{{ t('Shadow will ask again for all browser and desktop resources. Saved browser copies are not deleted.') }}</p>
      <footer>
        <button type="button" class="btn" autofocus @click="confirmation?.close()">{{ t('Cancel') }}</button>
        <button type="button" class="btn destructive" :disabled="selected ? selected.active || copiesBusy : busy" @click="applyConfirmed">{{ selected ? t('Delete copy') : t('Reset') }}</button>
      </footer>
    </dialog>
  </section>
</template>
<script setup lang="ts">
import { inject, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { formatDateTime, t } from '../i18n.ts'
import { activityLabel, createPermissionClient, describePermission, permissionRevisionKey, type PermissionSnapshot, type RetainedCopy } from '../permissions.ts'
import UiSelect from './UiSelect.vue'
import MediaPermissionSettings from './MediaPermissionSettings.vue'

const props = defineProps<{ apiBase: string }>()
const lifetime = new AbortController()
const client = createPermissionClient(props.apiBase, lifetime.signal)
const revision = inject(permissionRevisionKey, ref(0))
const snapshot = shallowRef<PermissionSnapshot>()
const copies = shallowRef<RetainedCopy[]>([])
const busy = ref(false)
const copiesBusy = ref(false)
const error = ref(false)
const copyError = ref(false)
const confirmation = ref<HTMLDialogElement>()
const selected = shallowRef<RetainedCopy | null>(null)

async function run(action?: Parameters<typeof client.snapshot>[0]) {
  if (busy.value || lifetime.signal.aborted) return
  const current = revision.value
  busy.value = true
  error.value = false
  try { snapshot.value = await client.snapshot(action) }
  catch { error.value = true; snapshot.value = undefined }
  finally {
    busy.value = false
    if (current !== revision.value) void run()
  }
}
async function loadCopies(remove?: RetainedCopy) {
  if (copiesBusy.value || lifetime.signal.aborted) return
  copiesBusy.value = true
  copyError.value = false
  try { copies.value = remove ? await client.remove(remove) : await client.copies() }
  catch { copyError.value = true; copies.value = [] }
  finally { copiesBusy.value = false }
}
function confirm(copy: RetainedCopy | null) {
  if (copy?.active) return
  selected.value = copy
  void nextTick(() => confirmation.value?.showModal())
}
function applyConfirmed() {
  confirmation.value?.close()
  if (!selected.value) void run({ action: 'reset' })
  else if (!selected.value.active && copies.value.includes(selected.value)) void loadCopies(selected.value)
}
function refresh() { void run(); void loadCopies() }
watch(revision, refresh)
onMounted(refresh)
onBeforeUnmount(() => { lifetime.abort(); confirmation.value?.close() })
</script>
<style scoped>
.permissions { font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; }
header, footer, .row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
header { justify-content: space-between; }
h2 { font-size: 20px; margin: 0; }
h3 { font-size: 15px; margin: 28px 0 8px; }
p { color: var(--c-text-secondary); margin: 8px 0 12px; }
.row { padding: 12px 0; border-top: 1px solid var(--c-border); }
.info { flex: 1 1 260px; min-width: 0; }
.info, time { font-size: 13px; color: var(--c-text-secondary); }
strong { font-weight: 600; color: var(--c-text); font-size: 14px; }
.ui-select { width: 112px; }
.btn { white-space: normal; }
.reset { margin: 12px 0 28px; }
[role=alert], .destructive { color: var(--c-error); }
dialog { box-sizing: border-box; width: min(440px, calc(100vw - 32px)); margin: auto; padding: 22px; border: 0; background: var(--c-bg-card); color: var(--c-text); box-shadow: 0 10px 40px var(--c-shadow); }
dialog::backdrop { background: var(--c-shadow); }
footer { margin-top: 20px; justify-content: flex-end; }
</style>
