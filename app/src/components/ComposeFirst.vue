<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch } from 'vue'
import { hostBase, projectBase } from '../api-url.ts'
import { composeCursor, filterComposeProjects, resolveComposeTarget, type ComposeTarget } from '../compose-first.ts'
import { createFoldersClient, type FolderRecord } from '../folders-client.ts'
import { t } from '../i18n.ts'
import type { ProjectRecord } from '../projects.ts'

const props = defineProps<{
  apiBase: string; projects: ProjectRecord[]; busy: boolean; error: string; modelValue: string; files: File[]
}>()
const emit = defineEmits<{
  'update:modelValue': [value: string]; 'update:files': [value: File[]]; close: []; submit: [target: ComposeTarget]
}>()
const dialog = ref<HTMLDialogElement>()
const editor = ref<HTMLTextAreaElement>()
const search = ref<HTMLInputElement>()
const upload = ref<HTMLInputElement>()
const listId = useId()
const page = ref<'edit' | 'project' | 'send' | 'folder'>('edit')
const target = defineModel<ComposeTarget>('target')
const resolved = computed(() => resolveComposeTarget(props.projects, target.value))
const project = computed(() => props.projects.find(p => p.id === resolved.value?.projectId))
const ready = computed(() => !props.busy && (!!props.modelValue.trim() || props.files.length > 0))
const heading = computed(() => {
  switch (page.value) {
    case 'edit': return t('New chat')
    case 'project': return t('Choose a project')
    case 'send': return t('Which project should receive this message?')
    case 'folder': return t('Choose a repository')
  }
})
const query = ref('')
const results = computed(() => filterComposeProjects(props.projects, query.value))
const cursor = ref<string>()
const index = computed(() => results.value.findIndex(p => p.id === cursor.value))
const activeId = computed(() => index.value < 0 ? undefined : `${listId}-${index.value}`)
watch(query, () => { cursor.value = results.value[0]?.id })
watch(results, () => { if (index.value < 0) cursor.value = undefined })
watch(activeId, id => {
  if (id) document.getElementById(id)?.scrollIntoView({ block: 'nearest' })
}, { flush: 'post' })

function pickProject(intent: 'project' | 'send') {
  query.value = ''
  cursor.value = project.value?.id ?? results.value[0]?.id
  page.value = intent
  nextTick(() => search.value?.focus())
}
function edit() {
  page.value = 'edit'
  nextTick(() => editor.value?.focus())
}
function back() {
  if (props.busy) return
  if (page.value === 'edit') emit('close')
  else edit()
}
function submit() {
  if (!ready.value) return
  if (!resolved.value) return pickProject('send')
  target.value = resolved.value
  emit('submit', resolved.value)
}
function choose(id: string) {
  if (props.busy || !results.value.some(p => p.id === id)) return
  const destination = target.value?.projectId === id ? target.value : { projectId: id }
  target.value = destination
  const send = page.value === 'send'
  edit()
  // Parent v-model updates arrive on the next render. Use this exact selection.
  if (send && ready.value) emit('submit', destination)
}

const folders = shallowRef<FolderRecord[]>([])
const loading = ref(false)
const failed = ref(false)
function pickFolder() {
  if (!resolved.value) return
  target.value = resolved.value // Pin the project even if it was the sole project.
  page.value = 'folder'
  nextTick(() => dialog.value?.querySelector<HTMLButtonElement>('header button')?.focus())
}
watch([page, () => props.apiBase, () => project.value?.id], async ([view, base, id], _, cleanup) => {
  folders.value = []
  if (view !== 'folder') return
  if (!id) return edit()
  const controller = new AbortController()
  cleanup(() => controller.abort())
  loading.value = true
  failed.value = false
  try {
    const rows = await createFoldersClient(projectBase(hostBase(base), id)).list(controller.signal)
    if (!controller.signal.aborted) folders.value = rows.filter(row => !row.projectId || row.projectId === id)
  } catch {
    if (!controller.signal.aborted) failed.value = true
  } finally {
    if (!controller.signal.aborted) loading.value = false
  }
})
function chooseFolder(folder?: FolderRecord) {
  if (props.busy || !project.value || (folder && !folders.value.includes(folder))) return
  target.value = { projectId: project.value.id, ...(folder && { folder }) }
  edit()
}
function attach(files: File[]) {
  if (!props.busy && files.length) emit('update:files', [...props.files, ...files])
}
function paste(event: ClipboardEvent) {
  const images = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith('image/'))
  if (!images.length) return
  if (!event.clipboardData?.getData('text/plain')) event.preventDefault()
  attach(images)
}
const composing = ref(false)
function keydown(event: KeyboardEvent) {
  if (composing.value || event.isComposing || event.keyCode === 229) return
  if (event.key === 'Escape') {
    event.preventDefault()
    if (!event.repeat) back()
  } else if (event.key === 'Enter') {
    if (event.shiftKey && event.target === editor.value) return
    if (event.repeat) return event.preventDefault()
    if (event.target !== editor.value && event.target !== search.value) return
    event.preventDefault()
    if (event.shiftKey) return
    if (event.target === editor.value) submit()
    else if (cursor.value) choose(cursor.value)
  } else if (event.target === search.value && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
    event.preventDefault()
    cursor.value = composeCursor(results.value.map(p => p.id), cursor.value, event.key === 'ArrowDown' ? 1 : -1)
  }
}
onMounted(() => { dialog.value?.showModal(); editor.value?.focus() })
onBeforeUnmount(() => dialog.value?.close())
</script>

<template>
  <dialog ref="dialog" class="compose-first" :aria-label="heading" :aria-busy="busy"
    @keydown.stop="keydown" @cancel.prevent="!composing && back()"
    @compositionstart="composing = true" @compositionend="composing = false">
    <header>
      <h2>{{ heading }}</h2>
      <button :disabled="busy" @click="back">{{ page === 'edit' ? t('Close') : t('Back') }}</button>
    </header>
    <div v-show="page === 'edit'">
      <textarea ref="editor" autofocus :aria-label="t('Message')" :placeholder="t('Write a message…')"
        :value="modelValue" :readonly="busy" @input="emit('update:modelValue', editor!.value)" @paste="paste" />
      <input ref="upload" type="file" multiple hidden @change="attach(Array.from(upload!.files ?? [])); upload!.value = ''" />
      <div v-if="files.length" class="files">
        <div v-for="(file, i) in files" :key="i" class="row">
          <span>{{ file.name }}</span>
          <button :disabled="busy" :aria-label="t('Remove {name}', { name: file.name })"
            @click="emit('update:files', files.filter((_, n) => n !== i))">{{ t('Remove') }}</button>
        </div>
      </div>
      <footer>
        <button class="project" :disabled="busy" @click="pickProject('project')">{{ project?.name ?? t('Choose a project') }}</button>
        <button v-if="project" class="repo" :disabled="busy" @click="pickFolder">{{ target?.folder?.name ?? t('Choose a repository') }}</button>
        <button :disabled="busy" @click="upload?.click()">{{ t('Attach files') }}</button>
        <button class="send" :disabled="!ready" @click="submit">{{ busy ? t('Sending...') : t('Send message') }}</button>
      </footer>
    </div>
    <template v-if="page === 'folder'">
      <button v-if="target?.folder" :disabled="busy" @click="chooseFolder()">{{ t('Use project without a repository') }}</button>
      <p v-if="failed" role="alert">{{ t('Could not load repositories. Go back and try again.') }}</p>
      <p v-else-if="loading" role="status">{{ t('Loading…') }}</p>
      <p v-else-if="!folders.length">{{ t('No folders') }}</p>
      <div class="options">
        <button v-for="folder in folders" :key="folder.id" :disabled="busy" @click="chooseFolder(folder)">
          {{ folder.name }} <small>{{ folder.path }}</small>
        </button>
      </div>
    </template>
    <template v-else-if="page !== 'edit'">
      <input ref="search" v-model="query" type="text" role="combobox" autocomplete="off" :disabled="busy"
        :aria-label="t('Search projects')" :placeholder="t('Search projects')" aria-expanded="true"
        :aria-controls="listId" :aria-activedescendant="activeId" />
      <div :id="listId" role="listbox" class="options" :aria-label="heading">
        <button v-for="(p, i) in results" :id="`${listId}-${i}`" :key="p.id" role="option" tabindex="-1"
          :aria-selected="i === index" :disabled="busy" @mousedown.prevent @click="choose(p.id)">
          {{ p.name }} <small>{{ p.id }}</small>
        </button>
      </div>
      <p v-if="!results.length" role="status">{{ t('No matching entries.') }}</p>
      <p v-else-if="page === 'send'">{{ t('Selecting a project sends the message.') }}</p>
    </template>
    <p v-if="error" role="alert">{{ error }}</p>
  </dialog>
</template>

<style scoped>
.compose-first {
  width: min(580px, 94vw); max-height: 85dvh; margin: auto; padding: 12px;
  background: var(--c-bg-card); color: var(--c-text); border: 1px solid var(--c-border);
  box-shadow: 0 12px 40px var(--c-shadow); font-size: 13px; overflow-wrap: anywhere;
}
.compose-first::backdrop { background: var(--c-shadow); }
header, footer, .row { display: flex; align-items: center; gap: 4px; justify-content: space-between; }
header { margin-bottom: 8px; }
h2 { font-size: 15px; font-weight: 600; margin: 0; }
textarea, input:not([hidden]) {
  display: block; box-sizing: border-box; width: 100%; padding: 9px; font: inherit; font-size: 14px;
  background: var(--c-bg-input); color: inherit; border: 1px solid var(--c-control-border);
}
textarea { height: clamp(100px, 21dvh, 220px); line-height: 1.6; resize: vertical; border-color: var(--c-border); }
button { font: inherit; color: inherit; background: transparent; border: none; padding: 7px 9px; cursor: pointer; }
button:hover:not(:disabled) { background: var(--c-bg-muted); }
button:disabled { opacity: .55; cursor: default; }
:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
footer { flex-wrap: wrap; justify-content: flex-start; margin-top: 8px; }
.project, .repo { color: var(--c-primary); max-width: 100%; white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
.send { margin-left: auto; background: var(--c-primary-bg); color: var(--c-text-on-primary); }
.send:hover:not(:disabled) { background: var(--c-primary-bg-hover); }
.files, .options { overflow: auto; max-height: 38dvh; margin-top: 6px; }
.files { max-height: 16dvh; }
.options button { display: block; text-align: start; width: 100%; overflow-wrap: anywhere; }
.options [aria-selected=true] { background: var(--c-selection-bg); color: var(--c-primary); }
small, p, ::placeholder { color: var(--c-text-muted); }
small { margin-left: 6px; font-size: 12px; }
p { margin: 8px 0 0; }
[role=alert] { color: var(--c-error); }
@media (max-width: 640px), (pointer: coarse) {
  textarea, input:not([hidden]) { font-size: 16px; }
  button { min-height: 44px; }
}
</style>
