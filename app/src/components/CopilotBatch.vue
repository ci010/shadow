<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { collectSources, currentSourceDevice, defaultSourcePath, deviceSources, groupKey, pending, runBatch,
  sourceCounts, type BatchAction, type SourceDevice, type SourceRow } from '../copilot-batch.ts'
import { useInstallationContext } from '../composables/useInstallationContext.ts'
import UiInput from './UiInput.vue'
import { createFoldersClient, type FolderRecord } from '../folders-client.ts'
import { t } from '../i18n.ts'
import { importClient } from '../session-imports.ts'
import FolderDialog from './FolderDialog.vue'

const props = defineProps<{ apiBase: string; projectId: string }>()
const emit = defineEmits<{ saved: []; open: [id: string]; busy: [value: boolean] }>()
const picker = ref<HTMLInputElement>()
const installation = useInstallationContext()
const devices = shallowRef<SourceDevice[]>([])
const loading = ref(false)
const deviceError = ref(false)
const nodeId = ref('')
const path = ref(defaultSourcePath)
const browser = ref(false)
const selected = ref(false)
const scanError = ref('')
const canScan = computed(() => props.projectId && path.value.trim() && devices.value.some(d => d.available && d.nodeId === nodeId.value))
let discovery: AbortController | undefined
const indexPresent = ref(false)
const indexWarning = ref(false)
function archiveUnmapped() {
  for (const row of ready.value) {
    const key = groupKey(row)
    if (!mappings.value.has(key)) mappings.value.set(key, '')
  }
}
const rows = ref<SourceRow[]>([])
const counts = computed(() => sourceCounts(rows.value))
const mappings = ref(new Map<string, string>())
const folders = shallowRef<FolderRecord[]>([])
const folderClient = computed(() => createFoldersClient(props.apiBase))
const folderError = ref(false)
const registering = ref(false)
const current = ref('')
const action = ref<BatchAction>()
const cancelled = ref(false)
let request: AbortController | undefined
let listing: AbortController | undefined

const groups = computed(() => {
  const result = new Map<string, SourceRow[]>()
  for (const row of rows.value) {
    const key = groupKey(row)
    const group = result.get(key) ?? []
    group.push(row)
    result.set(key, group)
  }
  return [...result].map(([key, items]) => ({ key, items, meta: items[0].preview,
    needsMapping: items.some(item => item.preview && !item.saved) }))
})
const awaiting = computed(() => pending(rows.value, 'preview'))
const ready = computed(() => pending(rows.value, 'save'))
const canImport = computed(() => ready.value.length > 0 && ready.value.every(row => {
  const id = mappings.value.get(groupKey(row))
  return id === '' || folders.value.some(folder => folder.id === id)
}))

function clear() {
  listing?.abort()
  listing = undefined
  request?.abort()
  request = undefined
  if (action.value) emit('busy', false)
  action.value = undefined
  selected.value = cancelled.value = registering.value = folderError.value = false
  rows.value = []
  folders.value = []
  mappings.value.clear()
  browser.value = false
  scanError.value = current.value = ''
  indexPresent.value = indexWarning.value = false
}
function changeDevice(id: string) {
  clear()
  nodeId.value = id
  path.value = defaultSourcePath
}
async function loadDevices() {
  discovery?.abort()
  changeDevice('')
  devices.value = []
  deviceError.value = loading.value = false
  if (!props.projectId) return
  const controller = discovery = new AbortController()
  loading.value = true
  try {
    const result = await importClient(props.apiBase, props.projectId, controller.signal).devices()
    if (controller.signal.aborted) return
    devices.value = result
    nodeId.value = currentSourceDevice(installation.value, result)
  } catch {
    if (!controller.signal.aborted) deviceError.value = true
  } finally {
    if (!controller.signal.aborted) loading.value = false
  }
}
onMounted(loadDevices)
watch(() => [props.apiBase, props.projectId, installation.value.mode, installation.value.localNodeId], loadDevices)
onBeforeUnmount(() => {
  discovery?.abort()
  clear()
})

function pickDirectory() {
  if (!picker.value) return
  picker.value.webkitdirectory = true
  picker.value.click()
}

function choose(event: Event) {
  const input = event.target as HTMLInputElement
  if (!input.files?.length || action.value) return
  clear()
  browser.value = true
  indexPresent.value = Array.from(input.files).some(file => file.webkitRelativePath === '.copilot/session-store.db')
  rows.value = collectSources(input.files)
  selected.value = true
  input.value = ''
}

async function listFolders() {
  listing?.abort()
  const controller = listing = new AbortController()
  folderError.value = false
  try {
    const result = await folderClient.value.list(controller.signal)
    if (!controller.signal.aborted) folders.value = result
  } catch {
    if (!controller.signal.aborted) folderError.value = true
  }
}
function registered(folder: FolderRecord) {
  listing?.abort()
  folders.value = [folder, ...folders.value.filter(item => item.id !== folder.id)]
}

async function run(mode: BatchAction) {
  if (action.value || !props.projectId || (mode === 'save' && !canImport.value)) return
  const scan = mode === 'preview' && !selected.value
  if (scan && !canScan.value) return
  const controller = request = new AbortController()
  const client = importClient(props.apiBase, props.projectId, controller.signal)
  action.value = mode
  cancelled.value = false
  emit('busy', true)
  try {
    if (scan) {
      const id = nodeId.value
      const directory = path.value.trim()
      scanError.value = ''
      try {
        const result = await client.scan(id, directory)
        if (controller.signal.aborted) return
        rows.value = deviceSources(id, directory, result.keys)
        indexPresent.value = result.indexPresent
        indexWarning.value = !!result.indexWarning
        selected.value = true
      } catch (cause) {
        if (!controller.signal.aborted) scanError.value = cause instanceof Error && cause.message || 'request'
        return
      }
    }
    await runBatch(rows.value, mode, client, controller.signal, mappings.value, key => { current.value = key })
  } finally {
    if (request === controller) {
      request = undefined
      action.value = undefined
      cancelled.value = controller.signal.aborted
      emit('busy', false)
      if (mode === 'save') emit('saved')
      else if (ready.value.length) void listFolders()
    }
  }
}
</script>

<template>
  <section class="batch">
    <input ref="picker" hidden type="file" multiple @change="choose" />
    <template v-if="!browser">
      <div class="line fields">
        <label>{{ t('Source device') }}
          <select class="source-device" :value="nodeId" :disabled="!!action || loading || !devices.length"
            @change="changeDevice(($event.target as HTMLSelectElement).value)">
            <option disabled value="">{{ loading ? t('Loading…') : t('Choose a source device') }}</option>
            <option v-for="device in devices" :key="device.nodeId" :value="device.nodeId" :disabled="!device.available">
              {{ device.name }} · {{ device.role === 'main' ? t('Main') : t('Child') }} · {{ device.nodeId }}
              {{ device.available ? '' : t('Unavailable') }}
            </option>
          </select>
        </label>
        <label>{{ t('Source directory') }}
          <UiInput v-model="path" :disabled="!!action || !nodeId" autocomplete="off" spellcheck="false" @update:model-value="clear" />
        </label>
      </div>
      <div v-if="!loading && (deviceError || !devices.some(d => d.available))" class="line" role="status">
        {{ deviceError ? t('Could not load source devices.') : t('No source devices available.') }}
        <button :disabled="!projectId" @click="loadDevices">{{ t('Retry') }}</button>
      </div>
      <p v-if="devices.some(d => d.role === 'child' && !d.available)" class="warning">
        {{ t('If a Child is unavailable, check its connection, permission to read its home directory, and whether its version supports import.') }}
      </p>
      <p>{{ t('Edit the path under the selected device’s home directory using ~ or a relative path. For other locations, browse this client.') }}</p>
    </template>
    <p v-else role="status">{{ t('Using a folder selected on this client.') }}</p>
    <div class="line">
      <button :disabled="!!action || !projectId" @click="pickDirectory">{{ t('Browse this client for .copilot or session-state') }}</button>
      <button v-if="browser" :disabled="!!action" @click="clear">{{ t('Use a source device') }}</button>
      <button v-else-if="selected" :disabled="!!action" @click="clear">{{ t('Reset preview') }}</button>
    </div>
    <p v-if="!browser">{{ t('For missing logs, device preview reads the adjacent session-store.db in read-only mode and sends reconstructed messages to Main. Cloud history may be incomplete.') }}</p>
    <p v-else>{{ t('Client browsing counts only nonempty session folders and never reads SQLite indexes.') }}</p>
    <p v-if="indexWarning" class="warning" role="alert">{{ t('Could not read the index. Sessions without logs may be missing.') }}</p>
    <p v-if="browser && indexPresent" class="warning">{{ t('Index detected but not read. Index-only sessions cannot be counted or restored.') }}</p>
    <p v-if="selected && !rows.length" role="status">{{ t('No session folders found.') }}</p>
    <p v-if="scanError" class="error" role="alert">{{ t('Could not scan the source directory.') }} <bdi>{{ scanError }}</bdi></p>
    <template v-if="!selected || rows.length">
      <p class="warning">{{ t('Preview sends full events.jsonl and optional workspace.yaml files to Main. They may contain sensitive data.') }}</p>
      <div v-if="rows.length" class="line" role="status">
        <strong>{{ t('Sources') }} {{ counts.total }}</strong>
        <span>{{ t('New imports') }} {{ counts.imported }}</span>
        <span>{{ t('Already archived') }} {{ counts.existing }}</span>
        <span v-if="counts.partial" class="warning">{{ t('Partial history') }} {{ counts.partial }}</span>
        <span>{{ t('Missing log') }} {{ counts.missing }}</span>
        <span>{{ t('Raw only') }} {{ counts.unsupported }}</span>
        <span :class="{ error: counts.failed }">{{ t('Failed') }} {{ counts.failed }}</span>
      </div>
      <div class="line">
        <template v-if="action">
          <span role="status">{{ action === 'preview' ? t('Previewing…') : t('Importing…') }} <bdi>{{ current }}</bdi></span>
          <button @click="request?.abort()">{{ t('Cancel') }}</button>
        </template>
        <template v-else>
          <span v-if="cancelled" role="status">{{ t('Cancelled. Saved archives are kept.') }}</span>
          <button v-if="!selected" class="primary" :disabled="!canScan" @click="run('preview')">
            {{ scanError ? t('Retry preview') : t('Preview sessions') }}
          </button>
          <button v-else-if="awaiting.length" class="primary" @click="run('preview')">
            {{ awaiting.some(row => row.error) ? t('Retry preview') : t('Preview sessions') }} ({{ awaiting.length }})
          </button>
          <template v-if="ready.length">
            <button v-if="!canImport" @click="archiveUnmapped">{{ t('Archive unmapped sessions without a workspace') }}</button>
            <button @click="registering = true">{{ t('Register workspace') }}</button>
            <button class="primary" :disabled="!canImport" @click="run('save')">
              {{ ready.every(row => row.error) ? t('Retry import') : t('Confirm import') }} ({{ ready.length }})
            </button>
          </template>
        </template>
      </div>
      <div v-if="folderError && ready.length" class="line error" role="alert">
        {{ t('Workspace list unavailable') }} <button :disabled="!!action" @click="listFolders">{{ t('Retry') }}</button>
      </div>
      <p v-if="counts.existing" role="status">{{ t('Existing archives keep their workspace. Open an archive to change it.') }}</p>
      <div v-if="rows.length" class="sources">
        <div v-for="group in groups" :key="group.key" class="group">
          <label v-if="group.meta">
            <bdi>{{ group.meta.folderConflict ? t('Conflicting folders') : group.meta.sourceFolder || t('Unknown folder') }}</bdi>
            <select v-if="group.needsMapping" :disabled="!!action" :value="mappings.get(group.key) ?? 'pending'"
              @change="mappings.set(group.key, ($event.target as HTMLSelectElement).value)">
              <option disabled value="pending">{{ t('Choose a workspace or archive only') }}</option>
              <option value="">{{ t('Archive only') }}</option>
              <option v-for="folder in folders" :key="folder.id" :value="folder.id">
                {{ folder.name }} · {{ 'workdir' in folder ? folder.workdir.nodeId : 'Main' }} {{ folder.path }}
              </option>
            </select>
          </label>
          <div v-for="row in group.items" :key="row.key" class="line">
            <bdi class="name">{{ row.key }}</bdi>
            <bdi v-if="row.preview?.title">{{ row.preview.title }}</bdi>
            <span v-if="row.preview?.metadataWarning" class="warning">{{ t('Check workspace metadata') }}</span>
            <span v-if="row.preview?.rawOnly" class="warning">{{ t('Raw only') }}</span>
            <span v-if="row.partial" class="warning">{{ t('Partial history') }} · {{ t('JSONL reconstructed from the index') }}</span>
            <span v-if="(row.preview?.turns ?? row.turns) != null">{{ t('Turns: {count}', { count: row.preview?.turns ?? row.turns ?? 0 }) }}</span>
            <span v-if="!row.log && !row.partial" class="warning">{{ t('Missing log') }}</span>
            <template v-else-if="row.saved">
              <span>{{ row.saved.duplicate ? t('Already archived') : t('New imports') }}</span>
              <button :disabled="!!action" @click="emit('open', row.saved.archive.id)">{{ t('Open') }}</button>
            </template>
            <span v-else-if="row.error" class="error">{{ t('Failed') }} · <bdi>{{ row.error }}</bdi></span>
            <span v-else>{{ row.preview ? t('Ready to import') : t('Awaiting preview') }}</span>
          </div>
        </div>
      </div>
    </template>
    <FolderDialog inline :mode="registering ? 'open' : null" :api-base="apiBase" :client="folderClient"
      @registered="registered" @close="registering = false" />
  </section>
</template>

<style scoped>
.batch { display: grid; gap: 8px; grid-template-columns: minmax(0, 1fr); overflow-wrap: anywhere }
.fields label { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; flex: 1 1 190px; min-width: 0 }
.fields label:last-child { flex: 2 1 260px }
.fields .ui-field { width: 100% }
.source-device { margin-block: 0; min-height: 36px }
p, .name { color: var(--c-text-secondary) }
.line { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center }
.sources { max-height: 38dvh; overflow: auto; border-block: 1px solid var(--c-border) }
.group { padding: 8px; border-bottom: 1px solid var(--c-border-soft) }
.group .line { margin-top: 4px }
.name { flex: 1 1 150px; font: 12px/1.6 ui-monospace, monospace }
button, select { border: 1px solid var(--c-control-border); color: var(--c-text); padding: 6px 10px; cursor: pointer }
select { width: 100%; background: var(--c-bg-input); margin-block: 4px }
button:hover:not(:disabled) { background: var(--c-bg-muted) }
.primary { background: var(--c-primary-bg); color: var(--c-text-on-primary); border-color: transparent }
.primary:hover:not(:disabled) { background: var(--c-primary-bg-hover) }
:disabled { opacity: .55; cursor: default }
:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px }
.warning { color: var(--c-warn) }
.error { color: var(--c-error) }
</style>
