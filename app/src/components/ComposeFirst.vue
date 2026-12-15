<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useId, watch } from 'vue'
import { hostBase, projectBase } from '../api-url.ts'
import { composeCursor, filterComposeProjects, resolveComposeTarget, type ComposeTarget } from '../compose-first.ts'
import { createFoldersClient, type FolderRecord } from '../folders-client.ts'
import { t } from '../i18n.ts'
import type { ProjectRecord } from '../projects.ts'
import { appendChatAttachments, revokeChatAttachmentPreviews, type PendingChatAttachment } from '../chat-attachments.ts'
import type { ComposerInput } from '../composer-references.ts'
import { useMobileChrome } from '../composables/useMobileChrome.ts'
import type { ImagePreview } from '../image-viewer.ts'
import DraftHeading from './DraftHeading.vue'
import ComposerAttachments from './ComposerAttachments.vue'
import ReferenceComposer from './ReferenceComposer.vue'
import HoverInfo from './HoverInfo.vue'
import ImageViewer from './ImageViewer.vue'

const mobile = useMobileChrome()
const props = defineProps<{
  active: boolean; apiBase: string; projects: ProjectRecord[]; busy: boolean; error: string; modelValue: string; files: File[]
}>()
const emit = defineEmits<{
  'update:modelValue': [value: string]; 'update:files': [value: File[]]; submit: [target: ComposeTarget]
}>()
const surface = ref<HTMLElement>()
const menu = ref<HTMLElement>()
const editor = ref<ComposerInput>()
const search = ref<HTMLInputElement>()
const upload = ref<HTMLInputElement>()
const listId = useId()
const page = ref<'edit' | 'project' | 'send' | 'folder'>('edit')
const target = defineModel<ComposeTarget>('target')
const resolved = computed(() => resolveComposeTarget(props.projects, target.value))
const project = computed(() => props.projects.find(p => p.id === resolved.value?.projectId))
const ready = computed(() => props.active && !props.busy && (!!props.modelValue.trim() || props.files.length > 0))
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
  if (!props.active || props.busy) return
  if (editor.value?.closest('.reference-composer') === document.activeElement) rememberSelection()
  query.value = ''
  cursor.value = project.value?.id ?? results.value[0]?.id
  page.value = intent
  nextTick(() => { if (props.active) search.value?.focus() })
}
let selection: [number, number] | undefined
function rememberSelection() {
  const input = editor.value
  if (input && !input.disabled && page.value === 'edit') selection = [input.selectionStart, input.selectionEnd]
}
function focus() {
  if (!props.active || props.busy) return
  if (page.value !== 'edit') return (search.value ?? menu.value)?.focus()
  if (editor.value?.closest('.reference-composer') === document.activeElement) return
  editor.value?.focus()
  editor.value?.closest('.reference-composer')?.scrollIntoView({ block: 'nearest' })
  if (selection) editor.value?.setSelectionRange(...selection)
}
defineExpose({ focus })
function edit() {
  page.value = 'edit'
  nextTick(focus)
}
function submit() {
  if (!ready.value) return
  if (!resolved.value) return pickProject('send')
  target.value = resolved.value
  emit('submit', resolved.value)
}
function choose(id: string) {
  if (!props.active || props.busy || !results.value.some(p => p.id === id)) return
  const destination = resolved.value?.projectId === id ? resolved.value : { projectId: id }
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
  if (!props.active || props.busy || !resolved.value) return
  target.value = resolved.value // Pin the project even if it was the sole project.
  page.value = 'folder'
  nextTick(focus)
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
  if (!props.active || props.busy || !project.value || (folder && !folders.value.includes(folder))) return
  target.value = { projectId: project.value.id, ...(folder && { folder }) }
  edit()
}
function attach(files: File[]) {
  if (props.active && !props.busy && files.length) emit('update:files', [...props.files, ...files])
}
function paste(event: ClipboardEvent) {
  const images = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith('image/'))
  if (!images.length) return
  if (!event.clipboardData?.getData('text/plain')) event.preventDefault()
  attach(images)
}
const attachments = shallowRef<PendingChatAttachment[]>([])
const preview = shallowRef<ImagePreview>()
// Keep File[] as the sole draft state. Object URLs exist only for local previews.
watch(() => props.files, files => {
  preview.value = undefined
  revokeChatAttachmentPreviews(attachments.value)
  attachments.value = appendChatAttachments([], files)
}, { immediate: true })
onBeforeUnmount(() => revokeChatAttachmentPreviews(attachments.value))
function remove(key: string) {
  if (!props.busy) emit('update:files', attachments.value.filter(item => item.key !== key).map(item => item.file))
}

const composing = ref(false)
watch(() => props.active, active => {
  if (active) return
  page.value = 'edit'
  preview.value = undefined
  composing.value = false
})
watch(page, (view, _, cleanup) => {
  if (view === 'edit') return
  function dismiss(event: Event) {
    if (!menu.value?.contains(event.target as Node)) page.value = 'edit'
  }
  // Stay below the composer. When even a single result won't fit, scroll the
  // draft pane just enough to show the menu instead of covering the message.
  const observer = new ResizeObserver(() => {
    const panel = menu.value, pane = surface.value
    if (!panel || !pane) return
    const available = pane.getBoundingClientRect().bottom - panel.getBoundingClientRect().top - 8
    panel.style.maxHeight = `${Math.min(340, Math.max(190, available))}px`
    panel.scrollIntoView({ block: 'nearest' })
  })
  if (surface.value) observer.observe(surface.value)
  document.addEventListener('pointerdown', dismiss, true)
  document.addEventListener('focusin', dismiss, true)
  cleanup(() => {
    observer.disconnect()
    document.removeEventListener('pointerdown', dismiss, true)
    document.removeEventListener('focusin', dismiss, true)
  })
})
function keydown(event: KeyboardEvent) {
  if (!props.active || composing.value || event.isComposing || event.keyCode === 229) return
  if (event.key === 'Escape' && page.value !== 'edit') {
    event.preventDefault()
    event.stopPropagation()
    edit()
  } else if (event.key === 'Enter') {
    if (event.repeat && !event.shiftKey) return event.preventDefault()
    if (event.target !== search.value) return
    event.preventDefault()
    if (!event.shiftKey && cursor.value) choose(cursor.value)
  } else if (event.target === search.value && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
    event.preventDefault()
    cursor.value = composeCursor(results.value.map(p => p.id), cursor.value, event.key === 'ArrowDown' ? 1 : -1)
  }
}
function editorKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || composing.value || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  if (!event.repeat) submit()
}
</script>

<template>
  <section ref="surface" class="compose-first" :class="{ 'mobile-chat': mobile?.enabled.value }" :aria-label="t('New chat')" :aria-busy="busy"
    @keydown="keydown" @compositionstart="composing = true" @compositionend="composing = false">
    <DraftHeading>
      <button class="composer-control project" :disabled="busy" :aria-expanded="page === 'project'" @click="pickProject('project')">
        <span class="i-lucide-layers w-4 h-4" aria-hidden="true" /><span>{{ project?.name ?? t('Choose a project') }}</span>
        <span class="i-lucide-chevron-down w-4 h-4" aria-hidden="true" />
      </button>
      <button v-if="project" class="composer-control repo" :disabled="busy" :aria-expanded="page === 'folder'" @click="pickFolder">
        <span class="i-lucide-folder w-4 h-4" aria-hidden="true" /><span>{{ target?.folder?.name ?? t('Choose a repository') }}</span>
        <span class="i-lucide-chevron-down w-4 h-4" aria-hidden="true" />
      </button>
    </DraftHeading>
    <div class="chat-composer">
      <div class="composer-box">
        <input ref="upload" class="composer-file-input" type="file" multiple tabindex="-1" :disabled="busy" :aria-label="t('Attach files')"
          @change="attach(Array.from(upload!.files ?? [])); upload!.value = ''" />
        <ComposerAttachments :attachments="attachments" :busy="busy" @preview="preview = $event" @remove="remove" />
        <div class="composer-input">
          <ReferenceComposer ref="editor" :model-value="modelValue" :disabled="busy" role="textbox"
            :aria-label="t('Message')" :placeholder="t('Write a message…')" @update:model-value="emit('update:modelValue', $event)"
            @keydown="editorKeydown" @blur="rememberSelection" @paste.capture="paste" />
        </div>
        <div class="composer-toolbar">
          <div class="composer-controls">
            <HoverInfo :text="t('Attach files')" v-slot="{ triggerProps }">
              <button v-bind="triggerProps" class="composer-control" :aria-label="t('Attach files')" :disabled="busy" @click="upload?.click()">
                <span class="i-lucide-plus w-5 h-5" aria-hidden="true" />
              </button>
            </HoverInfo>
          </div>
          <div class="composer-submit">
            <span class="composer-hint" role="status">{{ busy ? t('Sending...') : t('Enter to send · Shift+Enter for a new line') }}</span>
            <HoverInfo :text="t('Send message')" v-slot="{ triggerProps }">
              <button v-bind="triggerProps" class="composer-send send" :disabled="!ready" :aria-label="t('Send message')" @click="submit">
                <span class="i-lucide-arrow-up w-5 h-5" aria-hidden="true" />
              </button>
            </HoverInfo>
          </div>
        </div>
      </div>
      <p v-if="error" class="composer-error" role="alert">{{ error }}</p>
      <div v-if="page !== 'edit'" ref="menu" tabindex="-1" class="destination-menu" :class="{ sending: page === 'send' }">
        <strong>{{ heading }}</strong>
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
        <template v-else>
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
      </div>
    </div>
    <ImageViewer v-if="preview" :image="preview" @close="preview = undefined" />
  </section>
</template>

<style scoped src="./chat-composer.css"></style>
<style scoped>
.compose-first { display: flex; flex-direction: column; justify-content: safe center; flex: 1; min-width: 0; min-height: 0; height: 100%; box-sizing: border-box; overflow-y: auto; padding: 40px 0 80px; }
.chat-composer { position: relative; }
.composer-control { display: inline-flex; align-items: center; justify-content: center; min-width: 0; padding: 5px 9px; min-height: 32px; border: none; background: transparent; color: var(--c-text-secondary); font: inherit; cursor: pointer; }
.composer-control > span { flex-shrink: 0; }
.composer-control > span:nth-child(2) { flex-shrink: 1; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.repo { margin-left: 6px; }
.composer-control:hover:not(:disabled), .composer-control[aria-expanded=true], .destination-menu button:hover { background: var(--c-bg-muted); color: var(--c-text); }
.composer-control:disabled { opacity: .5; cursor: not-allowed; }
.destination-menu { position: absolute; top: 0; left: 50%; transform: translateX(-50%); z-index: 4; width: min(100%, 420px); max-height: min(340px, 48dvh); display: flex; flex-direction: column; box-sizing: border-box; padding: 8px; gap: 6px; background: var(--c-bg-card); color: var(--c-text); border: 1px solid var(--c-border-hover); box-shadow: 0 8px 24px var(--c-shadow); font-size: 13px; overflow-y: auto; }
.destination-menu.sending { top: calc(100% + 6px); left: 0; transform: none; }
.destination-menu input { background: var(--c-bg-input); color: inherit; border: 1px solid var(--c-control-border); padding: 7px; font: inherit; }
.destination-menu button { width: 100%; padding: 9px; border: none; text-align: start; background: transparent; color: inherit; font: inherit; overflow-wrap: anywhere; cursor: pointer; }
.options { min-height: 38px; overflow-y: auto; overscroll-behavior: contain; }
.options [aria-selected=true] { background: var(--c-selection-bg); color: var(--c-primary); }
.destination-menu small { margin-left: 6px; }
.destination-menu small, .destination-menu p { margin-block: 0; color: var(--c-text-secondary); font-size: 12px; }
.destination-menu [role=alert] { color: var(--c-error); }
.composer-control:focus-visible, .destination-menu :focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
@media (max-width: 700px), (pointer: coarse) {
  .compose-first { padding: 58px 0 28px; }
  .destination-menu input { font-size: 16px; }
  .composer-control, .destination-menu button { min-height: 44px; }
}
</style>
