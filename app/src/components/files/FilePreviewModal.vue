<template>
  <Teleport to="body" :disabled="inline">
    <div v-bind="$attrs" class="file-modal-backdrop" :class="{ fullscreen, inline }" @click.self="closePreview" @keydown.esc.stop="closePreview">
    <div class="file-modal" :class="{ fullscreen, inline, 'source-editor-open': editorOpen }" :role="inline ? 'region' : 'dialog'" :aria-modal="inline ? undefined : true" :aria-label="t('Preview {name}', { name: entry.name })">
      <div class="file-modal-header">
        <HoverInfo :text="path" v-slot="{ triggerProps }"><span v-bind="triggerProps" class="file-modal-title" tabindex="0">{{ inline ? path : entry.name }}</span></HoverInfo>
        <div class="file-modal-actions">
          <button v-if="isCanvas && !textMode && canQuote && canvas?.ready" type="button" class="file-modal-btn canvas-inspect"
            :aria-pressed="canvas.picking" @click="canvas.inspect()">
            <span class="i-lucide-mouse-pointer-square-dashed w-4 h-4" aria-hidden="true" />{{ canvas.picking ? t('Cancel picking') : t('Pick element') }}
          </button>
          <label v-if="textMode && !editorOpen" class="file-encoding-control">{{ t('Encoding') }}
            <UiSelect v-model="encoding" :aria-label="t('Text encoding')" @change="loadText">
              <option v-for="option in textEncodings" :key="option.value" :value="option.value">{{ option.label }}</option>
            </UiSelect>
          </label>
          <button v-if="!editorOpen && (isOtio || modelHasSource || isMarkdown || isMemoryLogs || (kind === 'html' && !resources.native && !entry.archive))" class="file-modal-btn" :aria-pressed="sourceView" @click="sourceView = !sourceView">{{ sourceView ? t('Preview') : t('Source') }}</button>
          <template v-if="editorOpen">
            <HoverInfo :text="t('Find in file')" v-slot="{ triggerProps }">
              <button type="button" v-bind="triggerProps" class="file-modal-btn" :aria-label="t('Find in file')"
                aria-keyshortcuts="Control+F Meta+F" :disabled="!sourceEditor?.ready" @keydown.esc.stop @click="sourceEditor?.find()">
                <span class="file-action-icon i-lucide-search w-4 h-4" aria-hidden="true" /><span class="file-action-label">{{ t('Find in file') }}</span>
              </button>
            </HoverInfo>
            <HoverInfo :text="t('Save')" v-slot="{ triggerProps }">
              <button type="button" v-bind="triggerProps" class="file-modal-btn file-editor-save" :aria-label="t('Save')"
                aria-keyshortcuts="Control+S Meta+S" :disabled="!sourceEditor?.canSave" @keydown.esc.stop @click="sourceEditor?.save()">
                <span class="file-action-icon i-lucide-save w-4 h-4" aria-hidden="true" /><span class="file-action-label">{{ t('Save') }}</span>
              </button>
            </HoverInfo>
            <HoverInfo :text="t('Back to source preview')" v-slot="{ triggerProps }">
              <button type="button" v-bind="triggerProps" class="file-modal-btn" :aria-label="t('Back to source preview')" :aria-pressed="editorOpen" @click="toggleEditor">
                <span class="file-action-icon i-lucide-arrow-left w-4 h-4" aria-hidden="true" /><span class="file-action-label">{{ t('Back to source preview') }}</span>
              </button>
            </HoverInfo>
          </template>
          <button v-else-if="canOpenEditor" type="button" class="file-modal-btn" :aria-pressed="false" @click="toggleEditor">{{ t('Open source editor') }}</button>
          <HoverInfo v-if="canReloadPreview && !editorOpen" :text="t('Reload preview')" v-slot="{ triggerProps }">
            <button type="button" v-bind="triggerProps" class="file-modal-btn file-reload-btn" :aria-label="t('Reload preview')"
              :aria-disabled="!active || loading" @click="reloadPreview">
              <span class="i-lucide-refresh-cw w-4 h-4" aria-hidden="true" />
            </button>
          </HoverInfo>
          <HoverInfo v-if="!inline || kind === 'video'" :text="fullscreen ? t('Exit fullscreen') : t('Fullscreen')" v-slot="{ triggerProps }">
          <button
            class="file-modal-btn"
            v-bind="triggerProps"
            @click="toggleFullscreen"
            :aria-label="fullscreen ? t('Exit fullscreen') : t('Fullscreen')"
          ><span class="w-4 h-4" :class="fullscreen ? 'i-lucide-minimize' : 'i-lucide-maximize'" aria-hidden="true" /></button>
          </HoverInfo>
          <HoverInfo v-if="raw && !offline" :text="downloads.pending.has(raw) ? t('Downloading...') : t('Download')" v-slot="{ triggerProps }">
            <a v-bind="triggerProps" class="file-modal-btn" :href="raw" :download="entry.name" :aria-label="t('Download {name}', { name: entry.name })" referrerpolicy="no-referrer"
              :aria-busy="downloads.pending.has(raw)" :aria-disabled="downloads.pending.has(raw)"
              @click="downloads.download($event, raw, entry.name)">
              <span class="w-4 h-4" :class="downloads.pending.has(raw) ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-download'" aria-hidden="true" />
              <span class="file-action-label">{{ downloads.pending.has(raw) ? t('Downloading...') : t('Download') }}</span>
            </a>
          </HoverInfo>
          <HoverInfo v-if="!inline" text="Close file preview" v-slot="{ triggerProps }"><button v-bind="triggerProps" class="file-modal-btn" :aria-label="t('Close file preview')" @click="closePreview"><span class="i-lucide-x w-4 h-4" aria-hidden="true" /></button></HoverInfo>
        </div>
      </div>
      <p v-if="fullscreenError" class="file-download-error" role="alert">{{ fullscreenError }}</p>
      <p v-if="raw && downloads.errors.has(raw)" class="file-download-error" role="alert">{{ downloads.errors.get(raw) }}</p>
      <div ref="previewBody" class="file-modal-body" :class="{ 'editor-preview': editorOpen, 'video-preview': kind === 'video', 'viewer-preview': !!viewerFormat || ((isOtio || isModel) && !sourceView), 'html-preview': kind === 'html' && !textMode && !offline && (!remote || loaded) }">
        <HtmlCanvas v-if="isCanvas && (previewUrl || attachmentUrl)" v-show="!textMode" ref="canvas" :key="frameNonce"
          :name="entry.name" :path="path" :url="previewUrl" :attachment-url="attachmentUrl" :active="active && !textMode"
          :can-quote="canQuote" @quote="emit('quote', $event)" />
        <FileSourceEditor v-if="editorOpen" ref="sourceEditor" :path="path" :read="readSource" :write="saveSource"
          :autofocus="editorChoice === 'editor'" @load-error="fallbackToPreview" />
        <template v-else-if="isCanvas && !textMode && (previewUrl || attachmentUrl)" />
        <NodeOfflineState v-else-if="offline" :checking="loading" :description="t('This preview will be available when the owning node reconnects.')" @retry="loadText" />
        <div v-else-if="entry.archive && (!loaded || error)" class="file-modal-note" :role="error ? 'alert' : 'status'">
          {{ error || t('Reading archive entry...') }} <button v-if="error" class="file-modal-btn" @click="loadText">{{ t('Retry') }}</button>
        </div>
        <div v-else-if="archiveContainer" class="file-modal-note">
          {{ t('Expand this archive in the file tree to browse its contents, or use Download to save it.') }}
        </div>
        <GltfFilePreview v-else-if="isModel && !sourceView" :key="JSON.stringify([apiBase, sessionId, folderId, sessionWorkspace, remote, path, entry.archive, attachmentUrl])"
          :api-base="apiBase" :session-id="sessionId" :folder-id="folderId" :session-workspace="sessionWorkspace" :path="path" :active="active" :remote="remote"
          :source-blob="archiveBlob" :archive="entry.archive" :attachment-url="attachmentUrl" :can-review="canQuote || !!attachmentUrl" :file-editor="inline" />
        <OtioFilePreview v-else-if="isOtio && !sourceView" :key="JSON.stringify([apiBase, sessionId, folderId, sessionWorkspace, remote, path, entry.archive, entry.mtime, attachmentUrl])" :api-base="apiBase" :session-id="sessionId"
          :folder-id="folderId" :session-workspace="sessionWorkspace" :path="path" :mtime="entry.mtime" :active="active"
          :remote="remote" :source-blob="archiveBlob" :attachment-url="attachmentUrl" :can-review="!entry.archive && !remote && (inline || canQuote || !!attachmentUrl)"
          @added="!inline && emit('close')" />
        <FileViewerPreview v-else-if="viewerFormat && (!attachmentUrl || loaded)" :api-base="apiBase" :session-id="sessionId" :folder-id="folderId" :session-workspace="sessionWorkspace"
          :path="path" :name="entry.name" :active="active" :source-blob="archiveBlob" />
        <div v-else-if="(remote || attachmentUrl) && !textMode && !loaded" class="file-modal-note" :role="error ? 'alert' : 'status'">
          {{ error || t('Loading…') }} <button v-if="error" class="file-modal-btn" @click="loadText">{{ t('Retry') }}</button>
        </div>
        <img v-else-if="kind === 'image' && entry.archive" :src="rawSource" :alt="entry.name" class="file-modal-media"
          referrerpolicy="no-referrer" @error="archiveMediaError" />
        <ImageAnnotationPreview v-else-if="kind === 'image'" :key="`image:${rawSource}`" :src="rawSource" :name="entry.name"
          :source-key="JSON.stringify([apiBase, sessionId, folderId, sessionWorkspace, path])" :context-key="contextKey"
          :active="active" :editable="canQuote && !entry.archive" :keyboard-active="selectionActive"
          :bytes-only="!!remote && !!folderId && !sessionWorkspace && !attachmentUrl"
          @image-context="emit('image-context', $event)" @image-busy="emit('image-busy', $event)" />
        <MediaPlayer v-else-if="kind === 'video' && active" ref="videoPlayer" :key="`video:${videoIdentity}:${rawSource}`"
          kind="video" :src="raw" :label="entry.name" :mobile-source="resources.native ? rawSource : undefined"
          class="file-modal-media" :autoplay="videoAutoplay" @element="setVideo" @loadedmetadata="restoreVideo"
          @fullscreenchange="fullscreen = $event" @error="archiveMediaError" />
        <MediaPlayer v-else-if="kind === 'audio' && active" :key="`audio:${rawSource}`" kind="audio" :src="raw" :label="entry.name"
          :mobile-source="resources.native ? rawSource : undefined" class="file-modal-audio" @error="archiveMediaError" />
        <div v-else-if="kind === 'html' && !textMode && (previewError || !previewUrl)" class="file-modal-note" :role="previewError ? 'alert' : 'status'">
          {{ previewError || t('Loading…') }} <button v-if="previewError" class="file-modal-btn" @click="reloadFrame">{{ t('Retry') }}</button>
        </div>
        <iframe
          v-else-if="kind === 'html' && active && !textMode"
          :key="frameNonce"
          :src="previewUrl"
          class="file-modal-frame"
          sandbox="allow-scripts allow-forms allow-popups"
          referrerpolicy="no-referrer"
          :title="entry.name"
        ></iframe>
        <div v-else-if="textMode" class="file-modal-text-wrap">
          <p v-if="kind === 'html' && resources.native" class="file-modal-note">{{ t('HTML source is shown on mobile. Interactive HTML previews and their linked assets require the browser app.') }}</p>
          <p v-if="entry.archive" class="file-modal-note">{{ t('Read-only archive entry. Linked assets are not loaded from the workspace.') }}</p>
          <p v-if="loaded && encodingWarning" class="file-encoding-warning" role="status">{{ encodingWarning }}</p>
          <div v-if="loading" class="file-modal-note" role="status">{{ t('Loading…') }}</div>
          <div v-else-if="error" class="file-modal-note" role="alert">{{ error }} <button class="file-modal-btn" @click="loadText">{{ t('Retry') }}</button></div>
          <div v-else-if="binary" class="file-modal-note">{{ t('This file contains binary data. Use Download to save it.') }}</div>
          <div v-else-if="isMemoryLogs && !sourceView" ref="selectionRoot" class="file-memory-logs" role="list" :aria-label="t('Memory logs')">
            <MemoryLogRecord v-for="record in memoryRecords" :key="record.start" :record="record" />
          </div>
          <article v-else-if="isMarkdown && !sourceView" ref="selectionRoot" class="file-markdown selectable-text" :aria-label="t('Markdown preview')">
            <div v-for="(block, index) in renderedMarkdown" :key="index" class="file-source-block"
              :data-source-start="block.start" :data-source-end="block.end" :data-source-provenance="block.provenance" v-markdown-link-hints v-html="block.html" />
          </article>
          <pre v-else ref="selectionRoot" class="file-modal-text"><FileHighlightText :key="selectionKey" ref="highlight" :source="textContent" :path="path" :active="active && loaded && !loading && !binary" @error="highlightError = $event" /></pre>
          <div v-if="highlightError && ((!isMarkdown && !isMemoryLogs) || sourceView)" class="file-modal-note file-highlight-notice" role="status">{{ highlightError }} <button class="file-modal-btn" @click="highlight?.retry()">{{ t('Retry') }}</button></div>
          <div v-if="truncated" class="file-modal-note">{{ t('Preview truncated — use “Download” for the full file.') }}</div>
        </div>
        <div v-else class="file-modal-note">
          {{ t('No inline preview available. Use Download to save the file.') }}
        </div>
        <SelectionMenu v-if="selectionEnabled" :key="selectionKey" :container="selectionRoot" :active="selectionEnabled" :can-quote="canQuote" @quote="quoteSelection" />
      </div>
    </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
defineOptions({ inheritAttrs: false })
import { vMarkdownLinkHints } from '../../markdown-link-hints'
import { readAttachmentBytes } from '../../attachment-preview.ts'
import UiSelect from '../UiSelect.vue'
import { t } from '../../i18n.ts'
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onUnmounted, ref, shallowRef, watch } from 'vue'
import { isGltfFile, isPlaygroundFile } from '../../gltf-file-source.ts'
import FileSourceEditor from './FileSourceEditor.vue'
import HtmlCanvas from './HtmlCanvas.vue'
const GltfFilePreview = defineAsyncComponent(() => import('./GltfFilePreview.vue'))
import { isOtioFile } from '../../otio-review.ts'
const OtioFilePreview = defineAsyncComponent(() => import('./OtioFilePreview.vue'))
import { useFileDownload } from '../../composables/useFileDownload.ts'
import DOMPurify from 'dompurify'
import { useMobileResources } from '../../mobile-resources.ts'
const resources = useMobileResources()
const downloads = useFileDownload()
import SelectionMenu from '../SelectionMenu.vue'
import HoverInfo from '../HoverInfo.vue'
import MediaPlayer from '../MediaPlayer.vue'
import FileHighlightText from './FileHighlightText.vue'
import FileViewerPreview from './FileViewerPreview.vue'
import { fileViewerFormat } from '../../file-viewer.ts'
import MemoryLogRecord from './MemoryLogRecord.vue'
import ImageAnnotationPreview from './ImageAnnotationPreview.vue'
import NodeOfflineState from './NodeOfflineState.vue'
import { isNodeOfflineError } from '../../workdir-request-error.ts'
import type { ImageContextBusy, ImageContextUpdate } from '../../image-context.ts'
import { EDIT_TEXT_LIMIT } from '../../../../src/execution/filesystem/edit-text-contract.ts'
import { decodeTextPreview, textEncodings, type TextEncoding } from '../../../../src/execution/filesystem/text-encoding.ts'
import { isArchive } from '../../archive-format.ts'
import { readArchiveEntry } from '../../archive-files.ts'
import { isMemoryLogFile, parseMemoryLogs } from '../../memory-logs.ts'
import { fileMarkdownUrl, formatFileQuote, markdownSelectionLines, markdownSourceBlocks, plainSelectionLines, renderedSelectionLines } from '../../file-selection.ts'
import {
  type FileEntry,
  fileKind,
  joinPath,
  useSessionFiles,
} from '../../composables/useSessionFiles'

const props = withDefaults(defineProps<{
  attachmentUrl?: string
  apiBase: string
  sessionId: string
  sessionWorkspace?: boolean; folderId?: string
  dir: string
  entry: FileEntry
  inline?: boolean
  active?: boolean
  selectionActive?: boolean
  canQuote?: boolean
  contextKey?: string
  remote?: boolean
}>(), { active: true, selectionActive: false, canQuote: false, contextKey: '' })

const emit = defineEmits<{ close: []; quote: [text: string]; 'image-context': [update: ImageContextUpdate]; 'image-busy': [update: ImageContextBusy] }>()

const files = computed(() => useSessionFiles(props.apiBase, props.folderId, props.sessionWorkspace))

const path = computed(() => joinPath(props.dir, props.entry.name))
const kind = computed(() => fileKind(props.entry.ext))
const viewerFormat = computed(() => fileViewerFormat(props.entry.ext))
const archiveContainer = computed(() => isArchive(props.entry.name))
const archiveBlob = shallowRef<Blob>()
const archiveUrl = ref('')
function releaseArchive() {
  if (archiveUrl.value) URL.revokeObjectURL(archiveUrl.value)
  archiveUrl.value = ''
  archiveBlob.value = undefined
}
const isMarkdown = computed(() => !props.entry.archive && ['.md', '.markdown'].includes(props.entry.ext.toLowerCase()))
const isMemoryLogs = computed(() => !props.entry.archive && isMemoryLogFile(path.value))
const isModel = computed(() => isGltfFile(props.entry.name) || (!props.attachmentUrl && !props.entry.archive && isPlaygroundFile(props.entry.name)))
const modelHasSource = computed(() => isModel.value && props.entry.ext.toLowerCase() !== '.glb')
const isOtio = computed(() => isOtioFile(props.entry.name))
const sourceView = ref(false)
const canvas = ref<InstanceType<typeof HtmlCanvas>>()
const isCanvas = computed(() => props.inline && kind.value === 'html' && !props.entry.archive && !resources.native && !props.remote)
const textMode = computed(() => ((!isOtio.value && !isModel.value) || sourceView.value) && !archiveContainer.value && !viewerFormat.value && (kind.value === 'text' || (kind.value === 'html' && (sourceView.value || resources.native || !!props.entry.archive || (!!props.attachmentUrl && !isCanvas.value)))))
// Refresh read-only content in place. Do not remount specialized viewers,
// which can own unsaved annotations or editor drafts.
const canReloadPreview = computed(() => textMode.value || (kind.value === 'html' && !props.entry.archive))
async function reloadPreview(): Promise<void> {
  if (!canReloadPreview.value || !props.active || loading.value) return
  if (!textMode.value) {
    if (props.remote) void loadText()
    reloadFrame()
    return
  }
  const body = previewBody.value
  const position = body && { top: body.scrollTop, left: body.scrollLeft }
  if (props.entry.archive) releaseArchive()
  const pending = loadText()
  const refresh = loadVersion
  await pending
  await nextTick()
  // The loading placeholder collapses the scroll range. Restore only after
  // the refreshed content renders, and never apply it to a newer preview.
  if (body && position && body === previewBody.value && refresh === loadVersion
    && props.active && textMode.value && loaded.value && !binary.value) {
    body.scrollTop = position.top
    body.scrollLeft = position.left
  }
}
const rawSource = computed(() => props.attachmentUrl ?? (props.entry.archive ? archiveUrl.value : files.value.rawUrl(props.sessionId, path.value)))
const raw = computed(() => resources.resolve(rawSource.value))
const staticSrc = computed(() => files.value.staticUrl(props.sessionId, path.value))

// State belongs to this tab, not a URL (archive/native URLs can be replaced).
// Keep it outside the media element, which is released while the tab is hidden.
const videoPlayer = ref<InstanceType<typeof MediaPlayer>>()
let video: HTMLVideoElement | undefined
let videoPosition = 0
let videoNeedsRestore = false
const videoAutoplay = ref(props.active)
function rememberVideo(): void {
  if (!video) return
  if (video.readyState >= 1 && Number.isFinite(video.currentTime)) videoPosition = video.currentTime
  video.pause()
}
// pause() alone does not cancel an unloaded element's autoplay selection.
// Explicitly reset the native media resource before detaching it (including
// component unmount, where a function ref is not a reliable cleanup hook).
function releaseVideo(): void {
  const previous = video
  if (!previous) return
  rememberVideo()
  video = undefined
  videoNeedsRestore = false
  previous.autoplay = false
  previous.removeAttribute('autoplay')
  previous.removeAttribute('src')
  previous.load()
}
onBeforeUnmount(releaseVideo)
function setVideo(element: HTMLMediaElement | null): void {
  if (element === video || (!element && !video)) return
  releaseVideo()
  video = element ? element as HTMLVideoElement : undefined
  videoNeedsRestore = !!video
}
function restoreVideo(event?: Event): void {
  if (!video || !videoNeedsRestore || (event && event.target !== video)) return
  videoNeedsRestore = false
  if (videoPosition > 0) video.currentTime = Number.isFinite(video.duration)
    ? Math.min(videoPosition, video.duration) : videoPosition
  if (!props.active || !videoAutoplay.value) video.pause()
}
const videoIdentity = computed(() => JSON.stringify([props.apiBase, props.sessionId, props.folderId, props.sessionWorkspace, path.value, kind.value, props.remote, props.entry.archive, props.attachmentUrl]))
watch(videoIdentity, () => {
  // Invalidate the old element before its ref is detached; it must not write
  // the previous file's position into a reused preview instance.
  releaseVideo()
  videoPosition = 0
  videoAutoplay.value = props.active
}, { flush: 'sync' })
watch(() => props.active, active => {
  if (!active) {
    releaseVideo()
    videoAutoplay.value = false
  }
}, { flush: 'sync' })

// Bumping this recreates the preview iframe, forcing a fresh reload.
const frameNonce = ref(0)
function reloadFrame(): void {
  frameNonce.value++
}

// Whether the modal fills the whole viewport.
const fullscreen = ref(false)
const fullscreenError = ref('')
async function toggleFullscreen(): Promise<void> {
  if (kind.value !== 'video') { fullscreen.value = !fullscreen.value; return }
  fullscreenError.value = ''
  if (!video || !props.active) return
  try {
    // Prefer the shared control surface; retain the native-element adapter for
    // callers that supply a video element directly.
    if (videoPlayer.value) { await videoPlayer.value.toggleFullscreen(); return }
    if (video.ownerDocument.fullscreenElement === video) await video.ownerDocument.exitFullscreen()
    else if (video.requestFullscreen) await video.requestFullscreen()
    else {
      const native = video as HTMLVideoElement & { webkitEnterFullscreen?: () => void }
      if (!native.webkitEnterFullscreen) throw new Error(t('Fullscreen is not supported by this browser.'))
      native.webkitEnterFullscreen()
    }
  } catch (cause) {
    fullscreenError.value = cause instanceof Error ? cause.message : t('Could not enter fullscreen.')
  }
}

const textContent = ref('')
const sourcePath = ref<string>()
const encoding = ref<TextEncoding>('auto')
const encodingWarning = ref('')
const truncated = ref(false)
const memoryRecords = computed(() => isMemoryLogs.value ? parseMemoryLogs(textContent.value, truncated.value) : [])
const loading = ref(false)
const error = ref('')
function archiveMediaError() {
  if (props.entry.archive) error.value = t('The browser could not decode this archive entry. Retry or download the file.')
}
const offline = ref(false)
const binary = ref(false)
const loaded = ref(false)
const highlight = ref<InstanceType<typeof FileHighlightText>>()
const highlightError = ref('')
const selectionRoot = ref<HTMLElement>()
const editorOpen = ref(false)
const editorChoice = ref<'default' | 'preview' | 'editor'>('default')
const sourceEditor = ref<InstanceType<typeof FileSourceEditor>>()
const previewSize = ref(0)
const previewEncoding = ref<TextEncoding>()
const canOpenEditor = computed(() => props.active && loaded.value && textMode.value && !binary.value && !offline.value
  && !props.remote && !sourcePath.value && !props.attachmentUrl && !props.entry.archive && !resources.native
  && (!isMarkdown.value && !isMemoryLogs.value || sourceView.value)
  && previewSize.value <= EDIT_TEXT_LIMIT && !encodingWarning.value
  && (!previewEncoding.value || previewEncoding.value === 'utf-8')
  && (encoding.value === 'auto' || encoding.value === 'utf-8'))
const defaultsToEditor = computed(() => canOpenEditor.value && kind.value === 'text'
  && !isMarkdown.value && !isMemoryLogs.value && !isModel.value && !isOtio.value)
watch(defaultsToEditor, enabled => {
  if (enabled && editorChoice.value === 'default') editorOpen.value = true
})
function fallbackToPreview() {
  // The backend owns write eligibility (e.g. Windows or a read-only resource).
  // Keep the already-loaded preview if opening the automatic editor fails.
  if (editorChoice.value !== 'default') return
  editorChoice.value = 'preview'
  editorOpen.value = false
}
function readSource(signal: AbortSignal) { return files.value.readSource(props.sessionId, path.value, signal) }
async function saveSource(content: string, version: string, signal: AbortSignal) {
  const saved = await files.value.saveSource(props.sessionId, path.value, content, version, signal)
  if (isCanvas.value && !signal.aborted) reloadFrame()
  return saved
}
function confirmSourceClose() { return sourceEditor.value?.confirmClose() ?? true }
function closePreview() { if (props.inline || confirmSourceClose()) emit('close') }
function toggleEditor() {
  if (editorOpen.value) {
    if (!confirmSourceClose()) return
    editorChoice.value = 'preview'
    editorOpen.value = false
    void loadText()
  } else if (canOpenEditor.value) {
    editorChoice.value = 'editor'
    editorOpen.value = true
  }
}
const sourceCloseBlocked = computed(() => sourceEditor.value?.closeBlocked ?? false)
defineExpose({ confirmSourceClose, sourceCloseBlocked })
const selectionEnabled = computed(() => !editorOpen.value && props.active && props.selectionActive && !props.entry.archive && textMode.value
  && loaded.value && !loading.value && !error.value && !binary.value && !!textContent.value.trim())
const selectionKey = computed(() => JSON.stringify([props.apiBase, props.sessionId, props.folderId, props.sessionWorkspace, path.value, sourceView.value, frameNonce.value, encoding.value]))
function quoteSelection(text: string, range: Range): void {
  if (!selectionEnabled.value || !props.canQuote || !selectionRoot.value || !text.trim()) return
  const lines = isMemoryLogs.value && !sourceView.value
    ? renderedSelectionLines(selectionRoot.value, range, memoryRecords.value)
    : isMarkdown.value && !sourceView.value
      ? markdownSelectionLines(selectionRoot.value, range, renderedMarkdown.value)
      : plainSelectionLines(selectionRoot.value, range, textContent.value)
  if (lines) emit('quote', formatFileQuote(sourcePath.value ?? path.value, text, lines, truncated.value))
}
const renderedMarkdown = computed(() => markdownSourceBlocks(textContent.value).map(block => ({ ...block, html: sanitizeMarkdown(block.html) })))
function sanitizeMarkdown(html: string): string {
  const fragment = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true }, RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: ['style', 'form', 'iframe'],
    FORBID_ATTR: ['style', 'srcset'],
    SANITIZE_NAMED_PROPS: true,
  })
  const root = new URL(files.value.staticUrl(props.sessionId, ''))
  for (const element of fragment.querySelectorAll('a[href], img[src]')) {
    const attribute = element.tagName === 'A' ? 'href' : 'src'
    const value = element.getAttribute(attribute)!
    const url = props.attachmentUrl
      ? (/^https?:\/\//i.test(value) && attribute === 'href' ? value : undefined)
      : fileMarkdownUrl(value, attribute, staticSrc.value, root.href)
    if (!url) {
      element.removeAttribute(attribute)
      continue
    }
    element.setAttribute(attribute, url)
    if (attribute === 'href') {
      element.setAttribute('target', '_blank')
      element.setAttribute('rel', 'noopener noreferrer')
    } else element.setAttribute('loading', 'lazy')
  }
  const container = document.createElement('div')
  container.append(fragment)
  return resources.html(container.innerHTML)
}
const previewBody = ref<HTMLElement>()
let request: AbortController | undefined
let loadVersion = 0

async function loadText(): Promise<void> {
  loadVersion++
  request?.abort()
  request = undefined
  loading.value = false
  textContent.value = ''
  sourcePath.value = undefined
  encodingWarning.value = ''
  error.value = ''
  truncated.value = false
  binary.value = false
  loaded.value = false
  highlightError.value = ''
  if (!props.active || !(props.folderId || props.sessionId)) return
  if ((isOtio.value || isModel.value) && !sourceView.value && !props.entry.archive) return // The specialized viewer owns its bounded read and status.
  if (!props.attachmentUrl && !props.entry.archive && (archiveContainer.value || viewerFormat.value || (!textMode.value && !props.remote))) return
  const controller = new AbortController()
  request = controller
  loading.value = true
  try {
    if (props.attachmentUrl) {
      if (textMode.value) {
        const result = await readAttachmentBytes(props.attachmentUrl, controller.signal)
        const decoded = decodeTextPreview(result.bytes, encoding.value, result.truncated)
        if (controller.signal.aborted) return
        truncated.value = result.truncated
        binary.value = decoded.binary
        textContent.value = decoded.content ?? ''
        encodingWarning.value = decoded.encodingWarning ?? ''
      } else if (viewerFormat.value) {
        const result = await readAttachmentBytes(props.attachmentUrl, controller.signal, 64 * 1024 * 1024)
        if (result.truncated) throw new Error('Attachment too large to preview. Use Download.')
        if (controller.signal.aborted) return
        archiveBlob.value = new Blob([result.bytes as Uint8Array<ArrayBuffer>])
      }
      loaded.value = true
      return
    }
    if (props.entry.archive) {
      if (!archiveBlob.value) {
        const blob = await readArchiveEntry(props.apiBase, props.sessionId, props.folderId, props.entry.archive, controller.signal, props.sessionWorkspace)
        if (controller.signal.aborted) return
        archiveBlob.value = blob
        archiveUrl.value = URL.createObjectURL(blob)
      }
      if (textMode.value) {
        const bytes = new Uint8Array(await archiveBlob.value.slice(0, 65536).arrayBuffer())
        if (controller.signal.aborted) return
        truncated.value = archiveBlob.value.size > bytes.length
        const decoded = decodeTextPreview(bytes, encoding.value, truncated.value)
        binary.value = decoded.binary
        textContent.value = decoded.content ?? ''
        encodingWarning.value = decoded.encodingWarning ?? ''
      }
      offline.value = false
      loaded.value = true
      return
    }
    // Media elements cannot read structured API errors. Verify the owning
    // workdir before handing a scoped raw/static URL to the browser.
    if (!textMode.value) {
      await files.value.listDir(props.sessionId, props.dir, controller.signal)
      if (controller.signal.aborted) return
      offline.value = false
      loaded.value = true
      return
    }
    const p = await files.value.preview(props.sessionId, path.value, 65536, controller.signal, encoding.value)
    if (controller.signal.aborted) return
    offline.value = false
    binary.value = p.binary
    previewSize.value = p.size
    previewEncoding.value = p.encoding
    encodingWarning.value = p.encodingWarning ?? ''
    if (!p.binary && p.content != null) {
      textContent.value = p.content
      sourcePath.value = p.sourcePath
      truncated.value = !!p.truncated
    }
    loaded.value = true
  } catch (cause) {
    if (!controller.signal.aborted) {
      offline.value = isNodeOfflineError(cause)
      error.value = offline.value ? '' : cause instanceof Error ? cause.message : t('Could not load preview. Retry.')
    }
  } finally {
    if (request === controller) { request = undefined; loading.value = false }
  }
}

watch(() => [props.apiBase, props.sessionId, props.folderId, props.sessionWorkspace, path.value, kind.value, props.remote, props.entry.archive, props.attachmentUrl], () => {
  editorOpen.value = false
  editorChoice.value = 'default'
  releaseArchive()
  downloads.reset()
  encoding.value = 'auto'
  offline.value = false
  loaded.value = false
  sourceView.value = false
  frameNonce.value++
  void loadText()
}, { immediate: true })
watch(() => props.active, active => {
  if (active && !loaded.value) void loadText()
  else if (!active) {
    request?.abort(); request = undefined; loading.value = false
    if (props.entry.archive) { releaseArchive(); loaded.value = false; textContent.value = '' }
  }
})
watch(sourceView, () => {
  if (isOtio.value || isModel.value || kind.value === 'html') void loadText()
})
const previewUrl = ref('')
const previewError = ref('')
// A mounted Canvas may finish loading or request lazy assets when shown again.
// Keep its original bounded lease until reload, close or expiry; never renew it
// on visibility changes. Do not start a new lease for an inactive tab.
const needsFrame = computed(() => props.active && !textMode.value && kind.value === 'html' && !props.attachmentUrl)
const frameLifetime = computed(() => (isCanvas.value && !!previewUrl.value) || needsFrame.value)
watch([frameLifetime, frameNonce], async (_, __, onCleanup) => {
  let cancelled = false
  let lease: Awaited<ReturnType<ReturnType<typeof useSessionFiles>['htmlPreview']>> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => { cancelled = true; clearTimeout(timer); lease?.release() })
  previewUrl.value = ''
  previewError.value = ''
  if (!needsFrame.value) return
  if (props.remote && !props.sessionWorkspace) { previewError.value = t('This remote workdir does not support this file operation yet. No local folder was used.'); return }
  try {
    lease = await files.value.htmlPreview(props.sessionId, path.value)
    if (cancelled) { lease.release(); return }
    previewUrl.value = lease.url
    timer = setTimeout(() => {
      if (!isCanvas.value) { previewUrl.value = ''; previewError.value = t('Could not load preview. Retry.') }
      lease?.release()
      lease = undefined
    }, Math.max(0, lease.expiresAt - Date.now()))
  } catch (cause) {
    if (!cancelled) previewError.value = cause instanceof Error ? cause.message : t('Could not load preview. Retry.')
  }
}, { immediate: true })

onUnmounted(() => { request?.abort(); releaseArchive() })
</script>

<style scoped>
.file-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2rem;
  backdrop-filter: blur(2px);
}

.file-modal {
  display: flex;
  flex-direction: column;
  max-width: min(1100px, 92vw);
  max-height: 88vh;
  width: 100%;
  background: var(--c-bg-card);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-overlay);
  overflow: hidden;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.35);
}

/* Fullscreen: fill the whole viewport. */
.file-modal-backdrop.fullscreen {
  padding: 0;
}

.file-modal.fullscreen {
  max-width: 100vw;
  max-height: 100vh;
  width: 100vw;
  height: 100vh;
  border: none;
  border-radius: 0;
}

.file-modal.fullscreen .file-modal-media {
  max-height: calc(100vh - 4rem);
}

.file-modal.fullscreen .file-modal-frame {
  height: calc(100vh - 3.2rem);
}

.file-modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.6rem 0.9rem;
  border-bottom: 1px solid var(--c-border);
  background: var(--c-bg-muted);
}

.file-modal-title {
  font-size: 0.85rem;
  font-weight: 600;
  color: var(--c-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.file-modal-actions {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
  max-width: 100%;
  flex-shrink: 0;
}
.file-encoding-control { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 12px; color: var(--c-text-secondary); }
.file-encoding-control .ui-select { max-width: 180px; min-height: 32px; padding: 4px 6px; border: 1px solid var(--c-border); background: var(--c-bg-card); color: var(--c-text); font: inherit; }
.file-encoding-control .ui-select:is(:focus-visible, :has(:focus-visible)) { outline: 2px solid var(--c-blue); outline-offset: 2px; }
.file-encoding-warning { margin: 0 0 12px; color: var(--c-warn); font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
.file-modal-backdrop.inline { position: relative; inset: auto; z-index: auto; flex: 1; min-width: 0; min-height: 0; padding: 0; background: transparent; backdrop-filter: none; }
.file-modal.inline { max-width: none; max-height: none; height: 100%; border: 0; border-radius: 0; box-shadow: none; background: var(--c-bg); }
.inline .file-modal-header { gap: 8px; flex-wrap: wrap; padding: 6px 16px; background: transparent; }
.inline .file-modal-title { min-width: 0; flex: 1; font-size: 12px; font-weight: 400; color: var(--c-text-secondary); }
.inline .file-modal-body {
  align-items: flex-start;
  padding: 20px 24px calc(var(--composer-height, 0px) + 48px);
  scroll-padding-bottom: calc(var(--composer-height, 0px) + 48px);
  background: transparent;
  overscroll-behavior: contain;
}
.inline .file-modal-text { padding: 0; background: transparent; border-radius: 0; font-size: 13px; line-height: 1.65; }
.inline .file-modal-body.html-preview {
  padding: 0 0 var(--composer-height, 0px);
  scroll-padding-bottom: 0;
  overflow: hidden;
}
.inline .html-preview .file-modal-frame {
  display: block;
  min-height: 0;
}
/* Keep the final line inside the content box so scrollable bottom padding follows it. */
.inline .file-modal-text-wrap { align-self: flex-start; }
.inline .file-modal-btn { border-color: transparent; background: transparent; color: var(--c-text-secondary); }
.inline .file-modal-btn:hover { border-color: transparent; background: var(--c-bg-muted); color: var(--c-text); }
.inline .file-modal-media { max-width: 100%; max-height: 100%; }
.inline .file-modal-frame { height: 100%; min-height: 280px; }

.file-modal-btn {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  justify-content: center;
  min-height: 32px;
  font-size: 0.75rem;
  padding: 0.2rem 0.55rem;
  border: 1px solid var(--c-border);
  border-radius: var(--radius-control);
  background: var(--c-bg-card);
  color: var(--c-text);
  cursor: pointer;
  text-decoration: none;
  line-height: 1.4;
}

.file-modal-btn:hover {
  border-color: var(--c-primary, #6366f1);
}
.file-modal-btn.canvas-inspect[aria-pressed='true'] { color: var(--c-primary); background: var(--c-selection-bg); }
.file-modal.source-editor-open { container-type: inline-size; }
.source-editor-open .file-modal-header { flex-wrap: nowrap; gap: 8px; }
.source-editor-open .file-modal-title { flex: 1; min-width: 0; }
.source-editor-open .file-modal-actions { flex-wrap: nowrap; }
.source-editor-open .file-modal-btn { box-sizing: border-box; white-space: nowrap; }
.file-action-icon { display: none; }
.file-modal-btn:disabled { opacity: .6; cursor: default; }
.file-modal-btn.file-editor-save:not(:disabled) {
  background: var(--c-primary-bg);
  color: var(--c-text-on-primary);
}
.file-modal-btn.file-editor-save:not(:disabled):hover { background: var(--c-primary-bg-hover); }
@container (max-width: 640px) {
  .source-editor-open .file-modal-header { gap: 4px; padding-inline: 8px; }
  .source-editor-open .file-modal-actions { gap: 2px; }
  .source-editor-open .file-action-label { display: none; }
  .source-editor-open .file-action-icon { display: inline-block; }
  .source-editor-open .file-modal-btn { min-width: 32px; padding-inline: 0; }
}
/* Exceptionally narrow split panes keep every control reachable without a second row. */
@container (max-width: 301px) {
  .source-editor-open .file-modal-header { overflow-x: auto; }
  .source-editor-open .file-modal-title { min-width: 24px; }
  .source-editor-open .file-modal-actions { max-width: none; }
}
@media (max-width: 700px), (pointer: coarse) {
  .file-modal-backdrop:not(.inline):has(.source-editor-open) { padding-inline: 4px; }
  .file-modal.source-editor-open { max-width: 100%; }
  .source-editor-open .file-modal-btn { min-width: 44px; min-height: 44px; }
}

.file-reload-btn[aria-disabled='true'] { opacity: 0.55; cursor: default; }
.file-modal-btn:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
.file-download-error { margin: 0; padding: 8px 16px; color: var(--c-error); font-size: 13px; overflow-wrap: anywhere; }

.file-modal-body {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: auto;
  padding: 1rem;
  background: var(--c-bg-muted);
}
.inline .file-modal-body.video-preview { align-items: center; padding: 20px 24px; scroll-padding-bottom: 0; }
.file-modal-body.video-preview { justify-content: center; }
.file-modal.source-editor-open:not(.inline):not(.fullscreen) { height: 80vh; }
.file-modal-body.editor-preview, .inline .file-modal-body.editor-preview { padding: 0; overflow: hidden; align-items: stretch; }
.file-modal-body.video-preview > .media-player { flex-shrink: 0; }
.file-modal-body.viewer-preview { padding: 0; overflow: hidden; height: calc(88vh - 4rem); }
.fullscreen .file-modal-body.viewer-preview { height: calc(100vh - 4rem); }
.inline .file-modal-body.viewer-preview { height: auto; padding: 0 0 var(--composer-height, 0px); scroll-padding-bottom: 0; }

.file-modal-media {
  max-width: 100%;
  max-height: calc(88vh - 4rem);
  object-fit: contain;
  border-radius: var(--radius-control);
}

/* Native controls and the header action both fullscreen the video itself.
   Match .file-modal.fullscreen .file-modal-media specificity, then win by
   source order over every inline/modal size cap in the fullscreen top layer. */
.file-modal .file-modal-media:fullscreen {
  width: 100vw;
  height: 100vh;
  max-width: none;
  max-height: none;
  border-radius: 0;
  background: #000;
  object-fit: contain;
}

.file-modal-audio {
  width: 80%;
}

.file-modal-frame {
  width: 100%;
  height: calc(88vh - 4rem);
  border: none;
  background: #fff;
}

.file-modal-text-wrap {
  align-self: stretch;
  width: 100%;
}

.file-modal-text {
  margin: 0;
  padding: 0.75rem 1rem;
  font-family: 'IBM Plex Mono', ui-monospace, monospace;
  font-size: 0.75rem;
  line-height: 1.55;
  color: var(--c-text);
  white-space: pre-wrap;
  word-break: break-word;
  background: var(--c-bg-card);
  border-radius: var(--radius-control);
}

.file-memory-logs { box-sizing: border-box; container: memory-logs / inline-size; max-width: 88ch; margin: 0 auto; padding: 12px 16px 32px; color: var(--c-text); }
.file-markdown { box-sizing: border-box; max-width: 75ch; margin: 0 auto; padding: 12px 16px 32px; color: var(--c-text); font-size: 16px; line-height: 1.7; overflow-wrap: anywhere; }
.file-source-block { display: contents; }
.file-markdown :deep(h1), .file-markdown :deep(h2), .file-markdown :deep(h3), .file-markdown :deep(h4), .file-markdown :deep(h5), .file-markdown :deep(h6) { font-weight: 600; line-height: 1.3; margin: 1.5em 0 .65em; }
.file-markdown :deep(h1) { font-size: 1.75em; }
.file-markdown :deep(h2) { font-size: 1.4em; }
.file-markdown :deep(h3) { font-size: 1.15em; }
.file-markdown :deep(.file-source-block:first-child > :first-child) { margin-top: 0; }
.file-markdown :deep(p), .file-markdown :deep(ul), .file-markdown :deep(ol) { margin: 0 0 1em; }
.file-markdown :deep(ul) { list-style: disc; padding-left: 1.5em; }
.file-markdown :deep(ol) { list-style: decimal; padding-left: 1.5em; }
.file-markdown :deep(a[href]) { color: var(--c-blue); text-decoration: underline; }
.file-markdown :deep(code) { font-family: 'IBM Plex Mono', ui-monospace, monospace; font-size: .85em; padding: .15em .3em; background: var(--c-bg-card); border-radius: var(--radius-sm); }
.file-markdown :deep(pre) { max-width: 100%; overflow: auto; padding: 16px; background: var(--c-bg-card); border-radius: var(--radius-control); line-height: 1.55; }
.file-markdown :deep(pre code) { padding: 0; white-space: pre; }
/* Blockquotes use the shared Markdown baseline in styles.css. */
/* Table geometry, alignment and blue tint use the shared Markdown baseline. */
.file-markdown :deep(img) { max-width: 100%; height: auto; }
.file-markdown :deep(hr) { margin: 24px 0; border: 0; border-top: 1px solid var(--c-border); }

.file-modal-note {
  padding: 0.6rem 1rem;
  font-size: 0.75rem;
  color: var(--c-text-muted);
  text-align: center;
}
</style>
