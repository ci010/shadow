<script setup lang="ts">
import ComposerPopover from './ComposerPopover.vue'
import { mobileSessionKey } from '../mobile-client.ts'
import { computed, inject, nextTick, onBeforeUnmount, ref, shallowRef, useId, watch } from 'vue'
import { composeCursor, filterComposeProjects, resolveComposeTarget, type ComposeTarget } from '../compose-first.ts'
import type { FolderRecord } from '../folders-client.ts'
import type { ConversationSettings } from '../session-settings.ts'
import ComposeProjects from './ComposeProjects.vue'
import SessionImports from './SessionImports.vue'
import ComposeWorkspaces from './ComposeWorkspaces.vue'
import ComposeModelSelector from './ComposeModelSelector.vue'
import ComposerEffort from './ComposerEffort.vue'
import { t } from '../i18n.ts'
import type { ProjectRecord } from '../projects.ts'
import { appendChatAttachments, revokeChatAttachmentPreviews, type PendingChatAttachment } from '../chat-attachments.ts'
import type { ComposerInput } from '../composer-references.ts'
import { useMobileChrome } from '../composables/useMobileChrome.ts'
import type { ImagePreview } from '../image-viewer.ts'
import DraftHeading from './DraftHeading.vue'
import ComposerAttachments from './ComposerAttachments.vue'
import type { PhotoQuality } from '../chat-photo.ts'
import ComposerMedia from './ComposerMedia.vue'
import { configurePicker, type MediaPicker } from '../composer-media.ts'
import MessageComposer from './MessageComposer.vue'
import SessionReferenceMenu from './SessionReferenceMenu.vue'
import { projectBase } from '../api-url.ts'
import { useProjectLiveState } from '../composables/useProjectLiveState.ts'
import HoverInfo from './HoverInfo.vue'
import ImageViewer from './ImageViewer.vue'

const mobile = useMobileChrome()
const props = defineProps<{
  active: boolean; apiBase: string; currentProjectId: string; projects: ProjectRecord[]; busy: boolean; error: string; modelValue: string; files: File[]
}>()
const emit = defineEmits<{
  imported: [projectId: string]; openChat: [projectId: string, sessionId: string]
  'update:modelValue': [value: string]; 'update:files': [value: File[]]; submit: [target: ComposeTarget, quality: PhotoQuality]
}>()
const quality = ref<PhotoQuality>('original')
watch(() => props.files.length, count => { if (!count) quality.value = 'original' })
const surface = ref<HTMLElement>()
const menu = ref<HTMLElement>()
const composer = ref<InstanceType<typeof MessageComposer>>()
const editor = computed<ComposerInput | undefined>(() => composer.value?.editor)
const search = ref<HTMLInputElement>()
const upload = ref<HTMLInputElement>()
const mobileSession = inject(mobileSessionKey, undefined)
let releasePicker: (() => void) | undefined
let pickerKey: string | undefined
function closePicker() { releasePicker?.(); releasePicker = undefined }
onBeforeUnmount(closePicker)
function pick(mode: MediaPicker) {
  if (!upload.value || props.busy) return
  closePicker()
  pickerKey = audioDraftKey.value
  configurePicker(upload.value, mode)
  releasePicker = mobileSession?.beginFilePicker()
  try { upload.value.click() } catch (cause) { closePicker(); throw cause }
}
function picked() {
  closePicker()
  if (!upload.value) return
  if (pickerKey === audioDraftKey.value) attach(Array.from(upload.value.files ?? []))
  upload.value.value = ''
}
const listId = useId()
const choosing = ref(false)
const settings = defineModel<ConversationSettings>('settings', { required: true })
const modelSelector = ref<InstanceType<typeof ComposeModelSelector>>()
const effort = ref<InstanceType<typeof ComposerEffort>>()
function applyEffort(patch: ConversationSettings) {
  settings.value = { ...settings.value, ...patch }
}
const target = defineModel<ComposeTarget>('target')
const resolved = computed(() => resolveComposeTarget(props.projects, target.value))
const project = computed(() => props.projects.find(p => p.id === resolved.value?.projectId))
const importing = ref(false)
const ready = computed(() => props.active && !props.busy && !importing.value && (target.value?.background
  ? !!resolved.value && !!props.modelValue.trim() && !props.modelValue.trimStart().startsWith('/')
  : !!props.modelValue.trim() || props.files.length > 0))
watch([() => project.value?.id, () => props.active, () => props.apiBase], () => { importing.value = false })
const headingBox = ref<HTMLElement>()
// Match Audio settings before a destination is picked. This fallback supplies
// transcription and preferences only; it must not address a first message.
const audioBase = computed(() => {
  const scope = project.value ?? props.projects.find(item => item.id === props.currentProjectId) ?? props.projects[0]
  return scope && projectBase(props.apiBase, scope.id)
})
const audioDraftKey = computed(() => JSON.stringify(['compose', target.value?.projectId, resolved.value?.projectId,
  target.value?.folder?.id, target.value?.background?.id]))
async function sendTranscript(text: string) {
  const destination = resolved.value
  if (!destination || target.value?.background || props.files.length || composing.value) return
  const key = audioDraftKey.value
  // Wait for the controlled draft to round-trip before testing readiness.
  await nextTick()
  if (key === audioDraftKey.value && props.modelValue === text && !props.files.length && !composing.value
    && !choosing.value && !preview.value && ready.value) submit()
}
const importProject = computed(() => project.value ?? props.projects.find(item => item.id === props.currentProjectId))
function openImportedChat(projectId: string, sessionId: string) {
  importing.value = false
  emit('openChat', projectId, sessionId)
}
function removeImport() {
  if (target.value) target.value = { ...target.value, background: undefined }
  edit()
}
const heading = computed(() => t('Which project should receive this message?'))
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

function pickProject() {
  if (!props.active || props.busy) return
  if (editor.value?.closest('.reference-composer') === document.activeElement) rememberSelection()
  query.value = ''
  cursor.value = project.value?.id ?? results.value[0]?.id
  choosing.value = true
  nextTick(() => { if (props.active) search.value?.focus() })
}
const references = ref<InstanceType<typeof SessionReferenceMenu>>()
const focused = ref(false)
const live = useProjectLiveState()
const base = computed(() => project.value && projectBase(props.apiBase, project.value.id))
const lease = shallowRef<ReturnType<typeof live.acquireProject>>()
watch([() => references.value?.open, base], ([open, url], _, cleanup) => {
  lease.value = undefined
  if (!open || !url || !project.value) return
  const current = lease.value = live.acquireProject(url, project.value.id)
  cleanup(() => current.release())
})
const referenceStatus = computed(() => {
  if (!project.value) return t('Choose a project')
  const state = lease.value?.sessions.state
  if (!state?.value) return state?.error ? t('Could not load sessions for {project}', { project: project.value.name }) : t('Loading…')
})
async function completeReference(text: string, caret: number) {
  emit('update:modelValue', text)
  await nextTick()
  editor.value?.focus({ preventScroll: true })
  editor.value?.setSelectionRange(caret, caret)
  rememberSelection()
}
const selection = shallowRef<[number, number]>()
function rememberSelection() {
  const input = editor.value
  if (input && !input.disabled && !choosing.value) selection.value = [input.selectionStart, input.selectionEnd]
}
function focus() {
  if (!props.active || props.busy) return
  if (choosing.value) return (search.value ?? menu.value)?.focus()
  if (editor.value?.closest('.reference-composer') === document.activeElement) return
  const saved = selection.value
  editor.value?.focus()
  editor.value?.closest('.reference-composer')?.scrollIntoView({ block: 'nearest' })
  if (saved) editor.value?.setSelectionRange(...saved)
  rememberSelection()
}
defineExpose({ focus })
function edit() {
  choosing.value = false
  nextTick(focus)
}
function submit() {
  if (!ready.value) return
  if (!resolved.value) return pickProject()
  target.value = resolved.value
  emit('submit', resolved.value, quality.value)
}
function choose(id: string) {
  if (!props.active || props.busy || !results.value.some(p => p.id === id)) return
  const destination = resolved.value?.projectId === id ? resolved.value : { projectId: id }
  target.value = destination
  edit()
  // Parent v-model updates arrive on the next render. Use this exact selection.
  if (ready.value) emit('submit', destination, quality.value)
}

function selectProject(projectId?: string) {
  if (!props.active || props.busy) return
  if (projectId && !props.projects.some(item => item.id === projectId)) return
  target.value = projectId ? { projectId } : undefined
  edit()
}
function chooseFolder(folder?: FolderRecord) {
  if (!props.active || props.busy || !project.value || (folder?.projectId && folder.projectId !== project.value.id)) return
  target.value = { ...resolved.value, projectId: project.value.id, folder }
  edit()
}
function attach(files: File[]) {
  if (props.active && !props.busy && files.length) emit('update:files', [...props.files, ...files])
}
const attachmentDropTarget = ref(false)
function dragOver(event: DragEvent) {
  const data = event.dataTransfer
  if (!data?.types.includes('Files')) return
  event.preventDefault()
  attachmentDropTarget.value = props.active && !props.busy
  data.dropEffect = attachmentDropTarget.value ? 'copy' : 'none'
}
function dragLeave(event: DragEvent) {
  if (event.currentTarget instanceof Node && event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
  attachmentDropTarget.value = false
}
function dropFiles(event: DragEvent) {
  attachmentDropTarget.value = false
  const data = event.dataTransfer
  if (!data?.types.includes('Files')) return
  event.preventDefault()
  event.stopPropagation()
  attach(Array.from(data.files))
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
  attachmentDropTarget.value = false
  choosing.value = false
  preview.value = undefined
  composing.value = false
})
watch(choosing, (open, _, cleanup) => {
  if (!open) return
  function dismiss(event: Event) {
    if (!menu.value?.contains(event.target as Node)) choosing.value = false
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
  if (event.key === 'Escape' && choosing.value) {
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
  if (references.value?.handleKeyDown(event)) return
  if (event.key !== 'Enter' || event.shiftKey || composing.value || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  // Never route an unfinished reference through the send-on-project-choice flow.
  if (references.value?.open && referenceStatus.value) return
  if (!event.repeat) submit()
}
</script>

<template>
  <section ref="surface" class="compose-first" :class="{ 'mobile-chat': mobile?.enabled.value }" :aria-label="t('New chat')" :aria-busy="busy"
    @keydown="keydown" @compositionstart="composing = true" @compositionend="composing = false">
    <div ref="headingBox" class="compose-heading">
      <DraftHeading />
      <ComposerEffort v-if="active" :key="project?.id" ref="effort" :model="modelSelector?.current ?? ''"
        :load-catalog="modelSelector?.loadCatalog" :efforts-for-model="modelSelector?.effortsForModel"
        :inherited="modelSelector?.defaults" :settings="settings" :disabled="busy" :apply="applyEffort" />
    </div>
    <ComposeProjects :projects="projects" :selected-id="project?.id" :busy="busy || !!target?.background" @select="selectProject" />
    <div class="chat-composer">
      <div v-if="target?.background" class="import-background" role="status">
        <span>GitHub Copilot · {{ target.background.id.slice(0, 12) }} · {{ resolved?.folder?.name ?? t('No workspace selected') }} · {{ modelValue.trimStart().startsWith('/')
          ? t('Send a new request, not a slash command.')
          : t('Enter a new request to send with the imported background.') }}</span>
        <button class="composer-control" :disabled="busy" @click="removeImport">{{ t('Remove imported background') }}</button>
      </div>
      <div class="composer-box" :class="{ 'attachment-drop-target': attachmentDropTarget }"
        @dragover="dragOver" @dragleave="dragLeave" @drop="dropFiles">
        <input ref="upload" class="composer-file-input" type="file" multiple tabindex="-1" :disabled="busy" :aria-label="t('Attach files')"
          @change="picked" @cancel="closePicker" />
        <ComposerAttachments v-model:quality="quality" :attachments="attachments" :busy="busy" @preview="preview = $event" @remove="remove" />
        <MessageComposer ref="composer" :model-value="modelValue" :disabled="busy"
          :aria-expanded="!!references?.open"
          :aria-controls="references?.open ? references.listId : undefined" :aria-activedescendant="references?.activeId"
          @focus="focused = true; rememberSelection()" @input="rememberSelection" @click="rememberSelection"
          @keyup="rememberSelection" @select="rememberSelection" @compositionend="rememberSelection"
          :aria-label="t('Message')" :placeholder="t('Write a message…')" @update:model-value="emit('update:modelValue', $event)"
          @keydown="editorKeydown" @wheel="effort?.wheel($event)" @blur="focused = false; rememberSelection()" @paste.capture="paste"
          :feedback-target="headingBox" :audio-base="audioBase" :draft-key="audioDraftKey"
          :visible="active && !importing && !choosing && !preview" :keyboard-active="active" :audio-disabled="busy || resolved?.folder?.kind === 'remote'"
          :draft-only="!resolved || !!target?.background" @auto-send="sendTranscript"
          :hint="busy ? t('Sending...') : attachmentDropTarget ? t('Drop files to attach') : t('Enter to send · Shift+Enter for a new line')">
          <template #suggestions>
            <SessionReferenceMenu ref="references" :api-base="base" :project-id="project?.id ?? ''" session-id=""
              :sessions="lease?.sessions.state.value ?? []" :empty-status="referenceStatus"
              :text="modelValue" :input="editor" :focused="focused" :active="active && !busy && !choosing && !composing"
              :selection-start="selection?.[0] ?? 0" :selection-end="selection?.[1] ?? 0" @complete="completeReference" />
          </template>
          <template #controls>
            <ComposerPopover v-if="mobile?.enabled.value" sheet :label="t('Message options')" :disabled="busy">
              <template #trigger><span class="i-lucide-plus w-5 h-5" aria-hidden="true" /></template>
              <template #default="{ close, open }">
                <ComposerMedia v-if="open && active && !busy" :key="audioDraftKey" @pick="close(); pick($event)" @attach="close(); attach([$event])" />
                <div class="mobile-view-row"><button type="button" @click="close(); pick('files')"><span class="i-lucide-file-plus" aria-hidden="true" />{{ t('Attach files') }}</button></div>
              </template>
            </ComposerPopover>
            <HoverInfo v-else :text="t('Attach files')" v-slot="{ triggerProps }">
              <button v-bind="triggerProps" class="composer-control" :aria-label="t('Attach files')" :disabled="busy" @click="pick('files')">
                <span class="i-lucide-plus w-5 h-5" aria-hidden="true" />
              </button>
            </HoverInfo>
            <HoverInfo v-if="!target?.background" :text="projects.length ? t('Import sessions') : t('Choose a project')" v-slot="{ triggerProps }">
              <button v-bind="triggerProps" class="composer-control" :aria-label="t('Import sessions')" aria-haspopup="dialog"
                :aria-disabled="!projects.length || busy" @click="projects.length && !busy && (importing = true)">
                <span class="i-lucide-file-input w-5 h-5" aria-hidden="true" />
                <span class="import-label">{{ t('Import sessions') }}</span>
              </button>
            </HoverInfo>
            <ComposeModelSelector v-if="active" ref="modelSelector" :key="JSON.stringify([apiBase, project?.id])" v-model="settings" @update:model-value="edit"
              :api-base="apiBase" :project-id="project?.id" :busy="busy" />
          </template>
          <template #send>
            <HoverInfo :text="t('Send message')" v-slot="{ triggerProps }">
              <button v-bind="triggerProps" class="composer-send send" :disabled="!ready" :aria-label="t('Send message')" @click="submit">
                <span class="i-lucide-arrow-up w-5 h-5" aria-hidden="true" />
              </button>
            </HoverInfo>
          </template>
        </MessageComposer>
      </div>
      <p v-if="error" class="composer-error" role="alert">{{ error }}</p>
      <div v-if="choosing" ref="menu" tabindex="-1" class="destination-menu">
        <strong>{{ heading }}</strong>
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
        <p v-else>{{ t('Selecting a project sends the message.') }}</p>
      </div>
    </div>
    <div class="workspace-slot">
      <ComposeWorkspaces v-if="project" :key="JSON.stringify([project.id, target?.background?.id])" :api-base="apiBase" :project-id="project.id"
        :active="active" :busy="busy" :selected="resolved?.folder" @select="chooseFolder" />
    </div>
    <ImageViewer v-if="preview" :image="preview" @close="preview = undefined" />
  </section>
  <SessionImports v-if="importing && active && projects.length" :api-base="apiBase" :projects="projects"
    :project-id="importProject?.id" @close="importing = false; edit()" @imported="emit('imported', $event)" @open-chat="openImportedChat" />
</template>

<style scoped src="./chat-composer.css"></style>
<style scoped>
.compose-first { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; height: 100%; box-sizing: border-box; overflow-y: auto; scrollbar-gutter: stable; padding: 40px 0 24px; }
/* Split spare height around the draft, giving the workspace slot a head start
   even when empty. Its contents never participate in centering. */
.compose-first::before { content: ''; flex: 1 0 0; }
/* Reuse the greeting's space without covering the project picker or moving the editor. */
.compose-heading { position: relative; display: grid; flex: none; }
.compose-heading .effort-feedback { bottom: 12px; }
/* Keep project cards and workspace choices reachable throughout recording. */
.compose-heading :deep(.audio-feedback) { width: min(calc(100% - 24px), var(--conversation-max-width)); margin-inline: auto; box-sizing: border-box; }
.compose-heading:has(.effort-meter, .audio-feedback) .draft-heading { opacity: 0; }
.workspace-slot { display: flex; flex-direction: column; flex: 1 1 200px; min-height: 0; }
.chat-composer { position: relative; }
.composer-control { display: inline-flex; align-items: center; justify-content: center; min-width: 0; padding: 5px 9px; min-height: 32px; border: none; background: transparent; color: var(--c-text-secondary); font: inherit; cursor: pointer; }
.composer-control:hover:not(:disabled), .composer-control[aria-expanded=true], .destination-menu button:hover { background: var(--c-bg-muted); color: var(--c-text); }
.composer-control:disabled, .composer-control[aria-disabled=true] { opacity: .5; cursor: not-allowed; }
.import-background { display: flex; align-items: center; justify-content: space-between; gap: 6px; color: var(--c-text-secondary); font-size: 12px; padding: 4px 0; }
.import-background button { flex: none; color: var(--c-primary); }
.destination-menu { position: absolute; top: calc(100% + 6px); left: 0; z-index: 4; width: min(100%, 420px); max-height: min(340px, 48dvh); display: flex; flex-direction: column; box-sizing: border-box; padding: 8px; gap: 6px; background: var(--c-bg-card); color: var(--c-text); border: 1px solid var(--c-border-hover); box-shadow: 0 8px 24px var(--c-shadow); font-size: 13px; overflow-y: auto; }
.destination-menu input { background: var(--c-bg-input); color: inherit; border: 1px solid var(--c-control-border); padding: 7px; font: inherit; }
.destination-menu button { width: 100%; padding: 9px; border: none; text-align: start; background: transparent; color: inherit; font: inherit; overflow-wrap: anywhere; cursor: pointer; }
.options { min-height: 38px; overflow-y: auto; overscroll-behavior: contain; }
.options [aria-selected=true] { background: var(--c-selection-bg); color: var(--c-primary); }
.destination-menu small { margin-left: 6px; }
.destination-menu small, .destination-menu p { margin-block: 0; color: var(--c-text-secondary); font-size: 12px; }
.destination-menu [role=alert] { color: var(--c-error); }
.composer-control:focus-visible, .destination-menu :focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
/* Measure the pane, not the layout viewport: the keyboard can shrink only the visual viewport. */
.compose-first.mobile-chat {
  container: draft-pane / size;
  padding: 8px 0 max(8px, var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)));
  scrollbar-gutter: auto;
  scrollbar-width: thin;
}
.mobile-chat .workspace-slot { flex-basis: 320px; }
.mobile-chat .workspace-slot:has(.compose-workspaces) { min-height: 152px; }
.mobile-chat .chat-composer { margin-bottom: 4px; }
.mobile-chat .import-background { flex-wrap: wrap; overflow-wrap: anywhere; }
@container draft-pane (max-height: 520px) {
  .compose-heading:not(:has(.audio-feedback, .effort-meter)) .draft-heading { display: none; }
  .workspace-slot { flex-basis: 100%; }
}
@container chat-composer (max-width: 560px) {
  .compose-first:not(.mobile-chat) :deep(.composer-controls) { flex-wrap: wrap; }
  .import-label { display: none; }
  .mobile-chat :deep(.composer-control:has(.model-label)) { display: grid; grid-template-columns: minmax(0, 1fr) 14px; gap: 0 4px; text-align: start; }
  .mobile-chat :deep(.model-effort) { grid-column: 1; display: block; font-size: 11px; overflow: hidden; text-overflow: ellipsis; }
  .mobile-chat :deep(.model-effort [aria-hidden]) { display: none; }
  .mobile-chat :deep(.model-chevron) { grid-area: 1 / 2 / 3 / 3; }
}
/* Keep both voice buttons available even when there isn't room for a readable model name. */
@container chat-composer (max-width: 335px) {
  .mobile-chat :deep(.composer-toolbar:has(.dictation-button)) { flex-direction: column; align-items: stretch; gap: 2px; }
}
.import-label { margin-left: 5px; font-size: 12px; white-space: nowrap }
@media (max-width: 900px) { .import-label { display: none } }
@media (max-width: 700px), (pointer: coarse) {
  .compose-first { padding: 58px 0 28px; }
  .destination-menu input { font-size: 16px; }
  .composer-control, .destination-menu button { min-height: 44px; }
}
</style>
