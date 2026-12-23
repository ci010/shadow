<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch } from 'vue'
import { formatDateTime, t, type MessageKey } from '../i18n.ts'
import { excerpts, importClient, maxLength, maxLines, type ImportedEvent, type Meta } from '../session-imports.ts'

import { createFoldersClient, type FolderRecord } from '../folders-client.ts'
import CopilotBatch from './CopilotBatch.vue'
import ImportSource from './ImportSource.vue'
import FolderDialog from './FolderDialog.vue'

const props = defineProps<{ apiBase: string; projectId: string; projectName: string }>()
const emit = defineEmits<{ close: []; continue: [payload: { id: string; summary: string; lines: number[]; folder?: FolderRecord }] }>()
const heading = useId()
const dialog = ref<HTMLDialogElement>()
const reader = ref<HTMLElement>()
const destination = ref('')
const controller = new AbortController()
const client = importClient(props.apiBase, props.projectId, controller.signal)
const busy = ref(false)
const error = ref<MessageKey>()
const archives = shallowRef<Meta[]>([])
const deleting = ref('')
const preview = shallowRef<{ file: File; archive: Meta }>()
const opened = shallowRef<{ archive: Meta; events: ImportedEvent[] }>()
const archive = computed(() => preview.value?.archive ?? opened.value?.archive)
const duplicate = ref(false)
const batchBusy = ref(false)
const showSource = ref(false)
const initialPage = ref(1)
const initialLine = ref(1)
function showLine(line: number) {
  const id = opened.value?.archive.id
  if (id) run(async () => {
    initialPage.value = await client.pageForLine(id, line)
    initialLine.value = line
    showSource.value = true
  })
}
const rawReview = ref(false)
const catalogQuery = ref('')
const matching = computed(() => {
  const q = catalogQuery.value.trim().toLowerCase()
  return !q ? archives.value : archives.value.filter(a => [a.title, a.sourceKey, a.sourceFolder, a.sourceSessionId, a.id]
    .some(v => v?.toLowerCase().includes(q)))
})
const foldersClient = createFoldersClient(props.apiBase)
const folders = shallowRef<FolderRecord[]>([])
const registering = ref(false)
const folderError = ref(false)
const mapping = ref('')
const mapped = computed(() => folders.value.find(f => f.id === opened.value?.archive.folderId))
const mappingValid = computed(() => mapping.value === (opened.value?.archive.folderId ?? '') && (!mapping.value || !!mapped.value))
async function loadFolders() {
  folderError.value = false
  folders.value = []
  try { folders.value = await foldersClient.list(controller.signal) }
  catch { folderError.value = true }
}
function registered(folder: FolderRecord) {
  folders.value = [folder, ...folders.value.filter(f => f.id !== folder.id)]
  mapping.value = folder.id
}
async function openArchive(id: string) {
  const item = await client.open(id)
  mapping.value = item.archive.folderId ?? ''
  showSource.value = !!item.archive.rawOnly && !(item.archive.paged ? item.archive.count : item.events.length)
  await loadFolders()
  opened.value = item
}
function saveMapping() {
  const item = opened.value
  if (!item) return
  run(async () => {
    const updated = await client.map(item.archive.id, mapping.value || null)
    opened.value = { ...item, archive: updated }
    archives.value = archives.value.map(a => a.id === updated.id ? updated : a)
  })
}
const query = ref('')
const page = ref(1)
const pageSize = 20
type IndexedEvent = ImportedEvent & { index: number }
const selected = ref(new Map<number, IndexedEvent>())
function toggle(event: IndexedEvent) {
  if (!selected.value.delete(event.index)) {
    if (selected.value.size >= maxLines) return
    selected.value.set(event.index, event)
  }
  changed.value = true
}
const reviewing = ref(false)
const summary = ref('')
const original = ref('')
const clipped = ref(false)
const changed = ref(false)
const kinds = { user: 'User', assistant: 'Assistant', call: 'Tool call', result: 'Tool result' } as const
const statuses = { success: 'Succeeded', failed: 'Failed', unknown: 'Unknown', missing: 'Missing result' } as const
// One JSONL record can contain a message and several independent calls.
const indexed = computed(() => opened.value?.events.map((event, index) => ({ ...event, index })) ?? [])
const lines = ref<number[]>([])
const filtered = computed(() => {
  const events = indexed.value
  const keyword = query.value.trim().toLowerCase()
  return keyword ? events.filter(e => [e.text, e.tool, e.callId].some(text => text?.toLowerCase().includes(keyword))) : events
})
const pagedId = computed(() => opened.value?.archive.paged ? opened.value.archive.id : undefined)
const timeline = shallowRef<{ events: IndexedEvent[]; total: number }>()
const timelineError = ref(false)
const retry = ref(0)
const total = computed(() => pagedId.value ? timeline.value?.total ?? 0 : filtered.value.length)
const pages = computed(() => Math.ceil(total.value / pageSize))
function jumpPage(input: HTMLInputElement) {
  if (input.validity.valid && Number.isSafeInteger(input.valueAsNumber)) page.value = input.valueAsNumber
  input.value = String(page.value)
}
const visible = computed(() => pagedId.value ? timeline.value?.events ?? []
  : filtered.value.slice((page.value - 1) * pageSize, page.value * pageSize))
watch(query, () => { page.value = 1 })
watch([pagedId, query, page, retry], ([id, keyword, number], previous, cleanup) => {
  timeline.value = undefined
  timelineError.value = false
  if (!id) return
  const request = new AbortController()
  const load = async () => {
    try {
      const result = await client.timeline(id, number, keyword.trim(), request.signal)
      if (!request.signal.aborted) timeline.value = result
    } catch {
      if (!request.signal.aborted) timelineError.value = true
    }
  }
  // Debounce typing, not page navigation or retries.
  const timer = keyword && previous[1] !== keyword ? setTimeout(load, 250) : undefined
  if (!timer) void load()
  cleanup(() => { clearTimeout(timer); request.abort() })
})
watch([query, page], () => { if (reader.value) reader.value.scrollTop = 0 })
onMounted(() => dialog.value?.showModal())
onBeforeUnmount(() => { controller.abort(); dialog.value?.close() })
watch(() => [props.projectId, props.apiBase], () => { controller.abort(); emit('close') })

async function run(action: () => Promise<void>) {
  if (busy.value || !destination.value || destination.value !== props.projectId || controller.signal.aborted) return
  busy.value = true
  error.value = undefined
  try { await action() }
  catch (cause) {
    const code = cause instanceof Error ? cause.message : ''
    error.value = code === 'too_large' ? 'File size, event count or output exceeds the import limit. Choose a smaller session.'
      : code === 'preview_changed' ? 'The file has changed. Preview it again before saving.'
      : code === 'unsupported_format' ? 'Unsupported format. Choose a Copilot JSONL session file.'
      : 'Archive request failed. Check the connection and try again.'
  } finally { busy.value = false }
}
function refresh() {
  deleting.value = ''
  run(async () => { archives.value = await client.list() })
}
function chooseFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  deleting.value = ''
  run(async () => { preview.value = { file, archive: await client.preview(file) } })
}
function save() {
  const pending = preview.value
  if (!pending) return
  run(async () => {
    const saved = await client.save(pending.file, pending.archive.id)
    archives.value = [saved.archive, ...archives.value.filter(a => a.id !== saved.archive.id)]
    preview.value = undefined
    await openArchive(saved.archive.id)
    duplicate.value = saved.duplicate
  })
}
function remove(id: string) {
  run(async () => {
    await client.remove(id)
    archives.value = archives.value.filter(a => a.id !== id)
    deleting.value = ''
  })
}
function browse(id: string) {
  deleting.value = ''
  run(() => openArchive(id))
}
function reviewRaw(text: string, sourceLines: number[]) {
  if (!mappingValid.value || !text.trim() || text.length > maxLength || sourceLines.length > maxLines) return
  original.value = summary.value = text
  lines.value = sourceLines
  clipped.value = false
  rawReview.value = reviewing.value = true
}
function back() {
  if (reviewing.value) {
    if (rawReview.value) { rawReview.value = false; changed.value = true }
    reviewing.value = false
    return
  }
  initialPage.value = initialLine.value = 1
  showSource.value = false
  opened.value = undefined
  preview.value = undefined
  error.value = undefined
  query.value = summary.value = original.value = ''
  duplicate.value = changed.value = false
  selected.value.clear()
  page.value = 1
}
function review() {
  if (!opened.value || !selected.value.size || selected.value.size > maxLines) return
  if (changed.value) {
    const draft = excerpts([...selected.value.values()].sort((a, b) => a.index - b.index))
    original.value = summary.value = draft.text
    clipped.value = draft.clipped
    lines.value = draft.lines
    changed.value = false
  }
  reviewing.value = true
}
const canAttach = computed(() => !!summary.value.trim() && summary.value.length <= maxLength
  && mappingValid.value && (rawReview.value || selected.value.size > 0) && selected.value.size <= maxLines)
function attach() {
  if (!opened.value || !reviewing.value || !canAttach.value || controller.signal.aborted) return
  emit('continue', { id: opened.value.archive.id, summary: summary.value, lines: [...lines.value], folder: mapped.value })
}
</script>

<template>
  <dialog ref="dialog" :aria-labelledby="heading" @keydown.stop @cancel.prevent="emit('close')">
    <header class="row">
      <h2 :id="heading" class="grow">{{ t('Import sessions') }}</h2>
      <button @click="emit('close')">{{ t('Close') }}</button>
    </header>
    <template v-if="!destination">
      <label>{{ t('Choose the destination project') }}
        <select v-model="destination" autofocus @change="refresh">
          <option disabled value="">—</option>
          <option :value="projectId">{{ projectName }} ({{ projectId }})</option>
        </select>
      </label>
      <p>{{ t('To import elsewhere, switch projects first.') }}</p>
    </template>
    <div v-else class="row">
      <button v-if="archive" :disabled="busy" @click="back">{{ t('Back') }}</button>
      <span class="grow">{{ projectName }} ({{ projectId }})</span>
    </div>
    <p v-if="busy" role="status">{{ t('Loading…') }}</p>
    <p v-if="error" role="alert" class="danger">{{ t(error) }}</p>
    <div v-if="destination" v-show="!archive" :inert="busy">
      <CopilotBatch :api-base="apiBase" :project-id="projectId" @busy="batchBusy = $event" @saved="refresh" @open="browse" />
    </div>
    <fieldset v-if="destination && !archive" :disabled="batchBusy || busy">
      <p class="warning">{{ t('Or choose one events.jsonl file. Remove sensitive information before previewing on Main.') }}</p>
      <input type="file" accept=".jsonl" :aria-label="t('Choose file')" @change="chooseFile">
      <div class="row">
        <h3 class="grow">{{ t('Saved archives') }}</h3>
        <button :disabled="busy" @click="refresh">{{ t('Refresh') }}</button>
      </div>
      <p v-if="!busy && !error && !archives.length">{{ t('No archives in this project yet.') }}</p>
      <input v-if="archives.length" v-model="catalogQuery" type="search" :aria-label="t('Find by title, folder or session ID')" :placeholder="t('Find by title, folder or session ID')" />
      <div v-if="archives.length" class="list">
        <p v-if="!matching.length">{{ t('No matching entries.') }}</p>
        <div v-for="item in matching" :key="item.id" class="row entry">
          <button class="grow name" :disabled="busy" @click="browse(item.id)">{{ item.title || item.id }}
            <small><bdi>{{ item.sourceKey || item.sourceSessionId || item.id.slice(0, 12) }}</bdi> · {{ formatDateTime(item.importedAt) }} · {{ item.id.slice(0, 8) }}</small>
            <small v-if="item.partial" class="warning">{{ t('Partial history') }}</small>
            <small v-if="item.sourceFolder"><bdi>{{ item.sourceFolder }}</bdi></small>
          </button>
          <template v-if="deleting === item.id">
            <span>{{ t('Delete this archive permanently?') }}</span>
            <button :disabled="busy" @click="deleting = ''">{{ t('Cancel') }}</button>
            <button :disabled="busy" class="danger" @click="remove(item.id)">{{ t('Delete') }}</button>
          </template>
          <button v-else :disabled="busy" class="danger" @click="deleting = item.id">{{ t('Delete') }}</button>
        </div>
      </div>
    </fieldset>
    <template v-if="archive">
      <h3>{{ archive.title || archive.id }}</h3>
      <p><bdi>{{ archive.sourceKey || archive.sourceSessionId || archive.id.slice(0, 12) }}</bdi> · <bdi>{{ archive.sourceFolder || t('Unknown folder') }}</bdi></p>
      <p v-if="archive.folderConflict || archive.metadataWarning" class="warning">{{ t('Check workspace metadata') }}</p>
      <p v-if="archive.partial" class="warning">{{ t('Partial history') }} · {{ t('JSONL reconstructed from the index') }}<br>{{ t('Line numbers refer to reconstructed messages. Original tool records are unavailable.') }}</p>
      <p v-if="archive.turns != null">{{ t('Turns: {count}', { count: archive.turns }) }}</p>
      <details v-if="archive.rawHash">
        <summary>{{ t(archive.partial ? '{lines} reconstructed lines · {bytes} bytes' : '{lines} source lines · {bytes} bytes', { lines: archive.sourceLines ?? 0, bytes: archive.sourceBytes ?? 0 }) }}</summary>
        <code>SHA-256: {{ archive.rawHash }}</code>
        <p v-if="archive.sourceSessionId">Session ID: <bdi>{{ archive.sourceSessionId }}</bdi></p>
      </details>
      <p v-else-if="!archive.partial" class="warning">{{ t('Legacy archive: select the original single file again to restore source lines.') }}</p>
      <p v-if="archive.rawOnly && !archive.partial" class="warning">{{ t('Limited or unsupported timeline. Check the original JSONL for all records.') }}</p>
      <div v-if="opened && !reviewing" class="row">
        <label class="grow">{{ t('Workspace') }}
          <select v-model="mapping" :disabled="busy">
            <option value="">{{ t('Archive only') }}</option>
            <option v-if="archive.folderId && !mapped" disabled :value="archive.folderId">{{ t('Workspace unavailable') }} · {{ archive.folderId }}</option>
            <option v-for="folder in folders" :key="folder.id" :value="folder.id">{{ folder.name }} · {{ 'workdir' in folder ? folder.workdir.nodeId : 'Main' }} · {{ folder.path }}</option>
          </select>
        </label>
        <button v-if="folderError" :disabled="busy" @click="loadFolders">{{ t('Retry') }}</button>
        <button :disabled="busy" @click="registering = true">{{ t('Register workspace') }}</button>
        <button v-if="!mappingValid" :disabled="busy || (!!mapping && !folders.some(f => f.id === mapping))" @click="saveMapping">{{ t('Save mapping') }}</button>
      </div>
      <p v-if="opened && !mappingValid" class="warning">{{ t('Save or repair the workspace mapping before continuing.') }}</p>
      <p v-if="!reviewing">{{ t('{count} events · {skipped} skipped · {incomplete} incomplete · {truncated} truncated', { ...archive }) }}</p>
      <p v-if="archive.truncated && !reviewing" class="warning">{{ t('Truncation can also mean an oversized line was omitted from the conversation view.') }}</p>
      <template v-if="preview">
        <p>{{ t('Preview') }} · {{ preview.file.name }}</p>
        <p class="warning">{{ t('Check for sensitive information before saving.') }}</p>
        <p>{{ t('History only. Roles and instructions are plain text. Tools will not run.') }}</p>
        <button class="primary" :disabled="busy" @click="save">{{ t('Save archive') }}</button>
      </template>
      <template v-else-if="reviewing">
        <p>{{ t('Edit the excerpt. Only the reviewed summary and references are shared with the new conversation after you send a new request.') }}</p>
        <p v-if="mapped">{{ t('Workspace') }}: {{ mapped.name }} · {{ 'workdir' in mapped ? mapped.workdir.nodeId : 'Main' }} · {{ mapped.path }}</p>
        <p v-if="clipped" class="warning">{{ t('Long excerpts were shortened to fit. Check the text before attaching.') }}</p>
        <textarea v-model="summary" :maxlength="maxLength" :aria-label="t('Summary')" rows="12" spellcheck="false" />
        <div class="row">
          <span class="grow">{{ summary.length }}/{{ maxLength }}</span>
          <button class="primary" :disabled="!canAttach" @click="attach">{{ t('Attach to new draft') }}</button>
        </div>
      </template>
      <template v-else-if="opened">
        <p v-if="duplicate" role="status">{{ t('This file is already archived. Showing the existing copy.') }}</p>
        <button v-if="archive.rawHash" @click="showSource = !showSource">{{ showSource ? t('Conversation view') : archive.partial ? t('JSONL reconstructed from the index') : t('Original JSONL') }}</button>
        <ImportSource v-if="showSource" :initial-page="initialPage" :initial-line="initialLine" :partial="archive.partial" :api-base="apiBase" :project-id="projectId" :id="archive.id" @excerpt="reviewRaw" />
        <template v-else>
        <input v-model="query" type="search" :aria-label="t('Search this archive')" :placeholder="t('Search this archive')">
        <div v-if="timelineError" class="row danger" role="alert">
          {{ t('Archive request failed. Check the connection and try again.') }}
          <button @click="retry++">{{ t('Retry') }}</button>
        </div>
        <p v-else-if="pagedId && !timeline" role="status">{{ t('Loading…') }}</p>
        <p v-else-if="!visible.length">{{ t('No matching events.') }}</p>
        <div v-else ref="reader" class="list events">
          <div v-for="event in visible" :key="event.index" class="entry">
            <label class="row">
              <input type="checkbox" :checked="selected.has(event.index)" :value="event.index"
                :disabled="selected.size >= maxLines && !selected.has(event.index)" @change="toggle(event)">
              #{{ event.line }} {{ t(kinds[event.kind]) }}
              <span v-if="event.status">{{ t(statuses[event.status]) }}</span>
              <code>{{ event.tool }} {{ event.callId }}</code>
            </label>
            <button v-if="archive.rawHash && event.text.endsWith('…')" :disabled="busy" @click="showLine(event.line)">
              {{ archive.partial ? t('JSONL reconstructed from the index') : t('Original JSONL') }} · #{{ event.line }}
            </button>
            <div class="text" :class="{ mono: event.kind === 'call' || event.kind === 'result' }">{{ event.text }}</div>
          </div>
        </div>
        <p v-if="summary !== original" class="warning">{{ t('Changing the selection will replace your edits.') }}</p>
        <div class="row">
          <template v-if="pages > 1">
            <button :disabled="page <= 1" @click="page--">{{ t('Previous') }}</button>
            <input type="number" class="timeline-page" :value="page" min="1" :max="pages" :aria-label="t('Go to page')"
              @change="jumpPage($event.target as HTMLInputElement)" /> / {{ pages }}
            <button :disabled="page >= pages" @click="page++">{{ t('Next') }}</button>
          </template>
          <button class="primary" :disabled="busy || !mappingValid || !selected.size" @click="review">{{ t('Review summary ({count}/50)', { count: selected.size }) }}</button>
        </div>
        </template>
      </template>
    </template>
    <FolderDialog inline :mode="registering ? 'open' : null" :api-base="apiBase" :client="foldersClient"
      @registered="registered" @close="registering = false" />
  </dialog>
</template>

<style scoped>
dialog {
  width: min(700px, 94vw); max-height: 90dvh; margin: auto; padding: 18px;
  background: var(--c-bg-card); color: var(--c-text); border: 1px solid var(--c-border);
  box-shadow: 0 8px 32px var(--c-shadow); font-size: 13px; line-height: 1.5;
  overflow: auto; overflow-wrap: anywhere;
}
dialog::backdrop { background: var(--c-shadow) }
dialog > * + *, fieldset > * + * { margin-top: 12px }
fieldset { border: 0; padding: 0; min-width: 0 }
summary { cursor: pointer; color: var(--c-primary) }
h2 { font-size: 15px; font-weight: 600 }
h3 { font-weight: 600 }
.row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px }
.grow { flex: 1; min-width: 0 }
p, small, label { color: var(--c-text-secondary) }
small, select { display: block; margin-top: 4px }
select, textarea, input:not([type=checkbox]) { width: 100%; padding: 7px; background: var(--c-bg-input); border: 1px solid var(--c-control-border); color: var(--c-text) }
textarea { resize: vertical }
button { padding: 6px 10px; border: 1px solid var(--c-border); cursor: pointer; color: inherit }
button:hover:not(:disabled) { background: var(--c-bg-muted) }
button:disabled { opacity: .55; cursor: default }
:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px }
.primary { margin-left: auto; background: var(--c-primary-bg); color: var(--c-text-on-primary); border-color: transparent }
button.primary:hover:not(:disabled) { background: var(--c-primary-bg-hover) }
.warning { color: var(--c-warn) }
.danger { color: var(--c-error) }
.list { max-height: 43dvh; overflow: auto; border-block: 1px solid var(--c-border) }
.events { height: 40dvh }
input.timeline-page[type=number] { width: 86px }
.entry { padding: 8px; border-bottom: 1px solid var(--c-border-soft) }
.entry:has(:checked) { background: var(--c-selection-bg) }
.name { text-align: left; border: 0; flex-basis: 160px; color: var(--c-primary) }
.text { margin: 4px 0 0 22px; white-space: pre-wrap; unicode-bidi: plaintext }
.mono, code { font: 12px/1.6 ui-monospace, monospace }
@media (max-width: 600px) {
  dialog { padding: 12px }
  input, select, textarea { font-size: 16px }
}
</style>
