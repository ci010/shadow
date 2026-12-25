<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, triggerRef, useId } from 'vue'
import { projectBase } from '../api-url.ts'
import { collectSources, currentSourceDevice, defaultSourcePath, deviceSources, pendingImport, runBatch,
  sourceCounts, type SourceDevice, type SourceRow } from '../copilot-batch.ts'
import { useInstallationContext } from '../composables/useInstallationContext.ts'
import { t } from '../i18n.ts'
import type { ProjectRecord } from '../projects.ts'
import { importClient } from '../session-imports.ts'
import UiInput from './UiInput.vue'

const props = defineProps<{ apiBase: string; projectId?: string; projects: ProjectRecord[] }>()
const emit = defineEmits<{ close: []; imported: [projectId: string]; openChat: [projectId: string, sessionId: string] }>()
const heading = useId()
const dialog = ref<HTMLDialogElement>()
const directory = ref<HTMLInputElement>()
const file = ref<HTMLInputElement>()
const installation = useInstallationContext()
const devices = shallowRef<SourceDevice[]>([])
const loading = ref(false)
const deviceError = ref(false)
const nodeId = ref('')
const path = ref(defaultSourcePath)
const canScan = computed(() => path.value.trim() && devices.value.some(d => d.available && d.nodeId === nodeId.value))
const target = ref(props.projectId ?? '')
const validTarget = computed(() => props.projects.some(p => p.id === target.value))
const source = ref('')
// Update the totals once per batch, not once per file in a large directory.
const rows = shallowRef<SourceRow[]>([])
const counts = computed(() => sourceCounts(rows.value))
const eligible = computed(() => counts.value.total - counts.value.missing)
const complete = computed(() => !rows.value.some(pendingImport))
const singleChat = computed(() => eligible.value === 1 && rows.value.find(row => row.saved)?.saved?.sessionId)
const indexWarning = ref(false)
const scanError = ref(false)
const attempted = ref(false)
const cancelled = ref(false)
const progress = ref('')
const discovery = new AbortController()
let request: AbortController | undefined

// Discovery is read-only. A global composer may not have a current project;
// in that case require an explicit destination before sending any file.
function client(signal: AbortSignal, projectId = props.projectId ?? props.projects[0].id) {
  return importClient(projectBase(props.apiBase, projectId), projectId, signal)
}
async function loadDevices() {
  loading.value = true
  deviceError.value = false
  try {
    const result = await client(discovery.signal).devices()
    if (!discovery.signal.aborted) {
      devices.value = result
      nodeId.value = currentSourceDevice(installation.value, result)
    }
  } catch { deviceError.value = true }
  finally { loading.value = false }
}
function pickDirectory() {
  if (!directory.value) return
  directory.value.webkitdirectory = true
  directory.value.click()
}
onMounted(() => {
  dialog.value?.showModal()
  void loadDevices()
})
onBeforeUnmount(() => {
  discovery.abort()
  request?.abort()
  dialog.value?.close()
})
function reset() {
  source.value = ''
  rows.value = []
  scanError.value = indexWarning.value = cancelled.value = attempted.value = false
}
function choose(event: Event, single: boolean) {
  const input = event.target as HTMLInputElement
  const files = input.files
  if (!files?.length || request) return
  reset()
  source.value = single ? files[0].name : files[0].webkitRelativePath.split('/')[0]
  rows.value = single ? [{ key: files[0].name, single, log: files[0] }] : collectSources(files)
  input.value = ''
}
async function scan() {
  if (request || !canScan.value) return
  reset()
  const { signal } = request = new AbortController()
  const node = nodeId.value, location = path.value.trim()
  progress.value = t('Scanning...')
  try {
    const result = await client(signal).scan(node, location)
    if (signal.aborted) return
    source.value = `${devices.value.find(d => d.nodeId === node)?.name ?? node} · ${location}`
    rows.value = deviceSources(node, location, result.keys)
    indexWarning.value = !!result.indexWarning
  } catch { scanError.value = !signal.aborted }
  finally {
    request = undefined
    progress.value = ''
  }
}
async function run() {
  if (request || !validTarget.value || !eligible.value || complete.value) return
  const projectId = target.value
  const { signal } = request = new AbortController()
  cancelled.value = false
  attempted.value = true
  try {
    await runBatch(rows.value, client(signal, projectId), signal, (index, total) => {
      progress.value = t('Importing {index} of {total}…', { index, total })
    })
  } finally {
    request = undefined
    progress.value = ''
    triggerRef(rows)
    cancelled.value = signal.aborted
    if (!discovery.signal.aborted) emit('imported', projectId)
  }
}
function cancel() {
  if (request) request.abort()
  else emit('close')
}
function failure(code: string) {
  if (code === 'too_large') return t('File size, event count or output exceeds the import limit. Choose a smaller session.')
  if (code === 'unsupported_format') return t('No readable Copilot messages found.')
  if (code === 'preview_changed') return t('The file changed during import. Retry to use the latest version.')
  return t('Import failed. Check the source and connection, then retry.')
}
</script>

<template>
  <dialog ref="dialog" :aria-labelledby="heading" @keydown.stop @cancel.prevent="cancel">
    <h2 :id="heading">{{ t('Import Copilot sessions') }}</h2>
    <template v-if="!source">
      <label>{{ t('Source device') }}
        <select class="ui-field source-device" v-model="nodeId" :disabled="!!progress || loading || !devices.length"
          @change="path = defaultSourcePath; reset()">
          <option disabled value="">{{ loading ? t('Loading…') : t('Choose a source device') }}</option>
          <option v-for="device in devices" :key="device.nodeId" :value="device.nodeId" :disabled="!device.available">
            {{ device.name }} · {{ device.role === 'main' ? t('Main') : t('Child') }}
            {{ devices.some(d => d.name === device.name && d.nodeId !== device.nodeId) ? ` · ${device.nodeId}` : '' }}
            {{ device.available ? '' : t('Unavailable') }}
          </option>
        </select>
      </label>
      <p v-if="!loading && (deviceError || !devices.some(d => d.available))" role="status">
        {{ deviceError ? t('Could not load source devices.') : t('No source devices available.') }}
        <button class="btn btn-sm" @click="loadDevices">{{ t('Retry') }}</button>
      </p>
      <label>{{ t('Source directory') }}
        <UiInput v-model="path" :disabled="!!progress || !nodeId" autocomplete="off" spellcheck="false" @update:model-value="reset" @keydown.enter.prevent="scan" />
        <span>{{ t('Use ~ or a path relative to the device’s home directory.') }}</span>
      </label>
      <div class="browse">
        <p>{{ t('Or choose .copilot, session-state or events.jsonl on this device.') }}</p>
        <input ref="directory" type="file" hidden multiple @change="choose($event, false)" />
        <input ref="file" type="file" hidden accept=".jsonl" @change="choose($event, true)" />
        <button class="btn" :disabled="!!progress" @click="pickDirectory">{{ t('Choose folder') }}</button>
        <button class="btn" :disabled="!!progress" @click="file?.click()">{{ t('Choose file') }}</button>
      </div>
      <p v-if="scanError" role="alert">{{ t('Could not scan the source directory.') }}</p>
    </template>
    <template v-else>
      <div class="summary">
        <p>{{ source }}</p>
        <strong>{{ eligible ? t('Sessions to import: {count}', { count: eligible }) : t('No importable sessions found.') }}</strong>
        <p v-if="counts.missing">{{ t('Skipped without a log: {count}', { count: counts.missing }) }}</p>
        <p v-if="counts.partial" class="warning">{{ t('Partial histories recovered from the index: {count}', { count: counts.partial }) }}</p>
        <p v-if="indexWarning" class="warning">{{ t('Could not read the index. Sessions without logs may be missing.') }}</p>
      </div>
      <label v-if="eligible">{{ t('Destination project') }}
        <select class="ui-field destination" v-model="target" :disabled="!!progress || attempted">
          <option disabled value="">{{ t('Choose a project') }}</option>
          <option v-for="project in projects" :key="project.id" :value="project.id">
            {{ project.name }}{{ projects.some(p => p.name === project.name && p.id !== project.id) ? ` · ${project.id}` : '' }}
          </option>
        </select>
      </label>
      <template v-if="eligible && !attempted">
        <p>{{ rows[0]?.device ? t('Shadow creates chats and automatically registers available workspaces in this project.')
          : t('File uploads can only match existing workspaces. Scan a device to add new ones automatically.') }}</p>
        <p class="warning">{{ t('Main stores the source logs separately from chats. They may contain sensitive data.') }}</p>
      </template>
      <div v-if="attempted && !progress" role="status">
        <p v-if="cancelled">{{ t('Import stopped. Saved chats are kept.') }}</p>
        <strong>{{ t('New chats: {added} · Already imported: {existing} · Failed: {failed}', { added: counts.imported, existing: counts.existing, failed: counts.failed }) }}</strong>
        <p v-if="counts.workspaceWarnings" class="warning">{{ t('Workspace unavailable. Chats without a workspace: {count}', { count: counts.workspaceWarnings }) }}</p>
        <details v-if="counts.failed">
          <summary>{{ t('Import errors') }}</summary>
          <p v-for="row in rows.filter(r => r.error)" :key="row.key">{{ row.key }}: {{ failure(row.error!) }}</p>
        </details>
      </div>
    </template>
    <footer>
      <button v-if="source && !progress" class="btn ghost" @click="reset">{{ t('Change source') }}</button>
      <span role="status">{{ progress }}</span>
      <button class="btn" @click="cancel">{{ progress ? t('Cancel') : t('Close') }}</button>
      <template v-if="!progress">
        <button v-if="!source" class="btn primary" :disabled="!canScan" @click="scan">{{ t('Scan sessions') }}</button>
        <button v-else-if="eligible && !complete" class="btn primary" :disabled="!validTarget" @click="run">{{ attempted ? t('Retry import') : t('Import') }}</button>
        <button v-else-if="singleChat && validTarget" class="btn primary" @click="emit('openChat', target, singleChat)">{{ t('Open chat') }}</button>
      </template>
    </footer>
  </dialog>
</template>

<style scoped>
dialog {
  box-sizing: border-box; width: min(460px, calc(100vw - 24px)); max-height: calc(100dvh - 32px);
  margin: auto; padding: 20px; border: 0; background: var(--c-bg-card); color: var(--c-text);
  font-size: 13px; line-height: 1.5; overflow: auto; overflow-wrap: anywhere;
}
dialog[open] { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; }
dialog::backdrop { background: rgb(0 0 0 / 36%); }
h2 { font-size: 15px; font-weight: 600; margin: 0; }
label { display: grid; gap: 5px; font-weight: 500; }
p, label span { color: var(--c-text-secondary); margin: 0; font-weight: 400; }
.warning { color: var(--c-warn); }
[role=alert], details p { color: var(--c-error); }
summary { cursor: pointer; color: var(--c-primary); }
.browse, footer { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.browse p { width: 100%; }
footer { border-top: 1px solid var(--c-border-soft); padding-top: 14px; }
footer span { flex: 1; font-variant-numeric: tabular-nums; }
</style>
