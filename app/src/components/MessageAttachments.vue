<template>
  <div v-if="paths.length" class="message-attachments" :aria-label="t('Attachments')">
    <div v-for="item in items" :key="item.path" class="message-attachment" :class="`attachment-${item.kind}`">
      <HistoryImageThumbnail v-if="isHistoryImage(item.path)" :source="item.path" :name="item.name"
        :api-base="apiBase" :session-id="sessionId" @preview="emit('preview', $event)" />
      <button v-else-if="item.kind === 'image' && item.url && !failed.has(item.path)" type="button" class="attachment-image-link"
        aria-haspopup="dialog" :aria-label="t('View image: {name}', { name: item.name })"
        draggable="true"
        @dragstart="startImageDrag($event, item)" @dragend="endImageDrag"
        @contextmenu.prevent.stop="openImageMenu($event, item)"
        @click="$emit('preview', { src: item.url, name: item.name, downloadUrl: item.downloadUrl ?? undefined, trigger: $event.currentTarget as HTMLButtonElement })">
        <img :src="item.url" :alt="item.name" loading="lazy" class="attachment-image" referrerpolicy="no-referrer" draggable="false" @error="failed.add(item.path)">
      </button>
      <MediaPlayer v-else-if="(item.kind === 'video' || item.kind === 'audio') && item.url && !failed.has(item.path)"
        :kind="item.kind" :src="item.url" :label="item.name" preload="none"
        :mobile-source="resources.native ? item.path : undefined" @error="failed.add(item.path)" />
      <div v-if="!isHistoryImage(item.path) && (item.kind !== 'image' || !item.url || failed.has(item.path))" class="attachment-details">
        <component :is="item.url ? 'button' : 'div'" class="attachment-main" :class="{ 'attachment-open': item.url }"
          :type="item.url ? 'button' : undefined" :aria-label="item.url ? t('Preview {name}', { name: item.name }) : undefined"
          :aria-busy="opening === item.path" @click="openAttachment(item)">
          <span class="attachment-icon" :class="isCanvas(item) ? 'i-lucide-panels-top-left' : item.kind === 'video' ? 'i-lucide-file-video' : item.kind === 'audio' ? 'i-lucide-file-audio' : 'i-lucide-file'" aria-hidden="true" />
          <span class="attachment-description">
            <span class="attachment-name" :title="item.name">{{ item.name }}</span>
            <span class="attachment-type">{{ opening === item.path ? t('Loading…') : isCanvas(item) ? t('HTML Canvas') : item.extension ? item.extension.toUpperCase() + t(' file') : t('File') }}</span>
          </span>
        </component>
        <HoverInfo v-if="canReveal(item)" :text="t('Show in file explorer')" v-slot="{ triggerProps }">
        <button v-bind="triggerProps" class="attachment-download attachment-reveal" type="button" :aria-label="t('Show in file explorer')" :disabled="revealState.pending.has(item.path)" :aria-busy="revealState.pending.has(item.path)" @click="reveal(item)"><span :class="revealState.pending.has(item.path) ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-folder-open'" aria-hidden="true" /></button>
      </HoverInfo>
        <HoverInfo v-if="item.downloadUrl && (!item.job || item.job.status === 'saved' || item.job.status === 'handed-off')"
          :text="t('Download {name}', { name: item.name })" v-slot="{ triggerProps }">
          <a v-bind="triggerProps" class="attachment-download" :href="item.downloadUrl" :download="item.name" :aria-label="t('Download {name}', { name: item.name })" referrerpolicy="no-referrer"
            @click="downloads.download($event, item.downloadUrl, item.name)">
            <span class="i-lucide-download" aria-hidden="true" /><span>{{ t('Download') }}</span>
          </a>
        </HoverInfo>
      </div>
      <HoverInfo v-if="item.kind === 'image' && item.url && !failed.has(item.path) && canReveal(item)" :text="t('Show in file explorer')" v-slot="{ triggerProps }">
        <button v-bind="triggerProps" class="attachment-download attachment-reveal" type="button" :aria-label="t('Show in file explorer')" :disabled="revealState.pending.has(item.path)" :aria-busy="revealState.pending.has(item.path)" @click="reveal(item)"><span :class="revealState.pending.has(item.path) ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-folder-open'" aria-hidden="true" /></button>
      </HoverInfo>
      <p v-if="!item.url && !isHistoryImage(item.path)" class="attachment-error" role="status">{{ t('Attachment unavailable in this conversation.') }}</p>
      <p v-else-if="failed.has(item.path)" class="attachment-error" role="status">{{ t('Preview unavailable. Download the file to open it on your device.') }}</p>
      <DownloadStatus v-if="item.job" :key="item.job.id" :job="item.job" inline />
      <p v-else-if="item.downloadUrl && downloads.errors.has(item.downloadUrl)" class="attachment-error" role="alert">{{ downloads.errors.get(item.downloadUrl) }}</p>
    </div>
    <p v-if="revealState.error" class="attachment-error" role="alert">{{ t('Could not show this path in file explorer. It may have moved or been deleted.') }}</p>
    <FilePreviewModal v-if="preview" :api-base="apiBase" :session-id="sessionId" :entry="preview.entry" dir="" :attachment-url="preview.url" @close="preview = undefined" />
    <ImageContextMenu v-if="imageMenu" :request="imageMenu"
      :save="downloads.download"
      :saving="downloads.pending.has(imageMenu.downloadUrl || imageMenu.url)"
      :save-error="downloads.errors.get(imageMenu.downloadUrl || imageMenu.url)"
      @close="imageMenu = undefined" />
  </div>
</template>

<script setup lang="ts">
import { t } from '../i18n.ts'
import { isHistoryImage } from '../history-image.ts'
import HistoryImageThumbnail from './HistoryImageThumbnail.vue'
import HoverInfo from './HoverInfo.vue'
import DownloadStatus from './DownloadStatus.vue'
import ImageContextMenu, { type ImageContextMenuRequest } from './ImageContextMenu.vue'
import MediaPlayer from './MediaPlayer.vue'
import FilePreviewModal from './files/FilePreviewModal.vue'
import type { FileEntry } from '../composables/useSessionFiles.ts'
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { useFileDownload } from '../composables/useFileDownload.ts'
import { canRevealAttachment, createAttachmentReveal } from '../attachment-reveal.ts'
import { buildMediaUrl } from '../media-url.ts'
import { imageFileFromElement, startMediaImageDrag } from '../media-image-actions.ts'
import { useMobileResources } from '../mobile-resources.ts'
import { attachmentExtension, attachmentKind, attachmentName, canvasFile } from '../message-attachments.ts'
import type { ImagePreview } from '../image-viewer.ts'
import type { OpenFile } from '../file-workbench.ts'
import type { SessionDetails } from '../session-details.ts'

const props = defineProps<{ paths: string[]; apiBase: string; sessionId: string; workdir?: SessionDetails['workdir']; htmlCanvas?: boolean }>()
const emit = defineEmits<{ preview: [image: ImagePreview]; open: [file: OpenFile] }>()
const failed = reactive(new Set<string>())
const resources = useMobileResources()
const downloads = useFileDownload()
watch(() => JSON.stringify([props.apiBase, props.sessionId, props.paths]), () => failed.clear())
const items = computed(() => props.paths.map(path => {
  const url = resources.resolve(buildMediaUrl(props.apiBase, props.sessionId, path))
  const downloadUrl = resources.resolve(buildMediaUrl(props.apiBase, props.sessionId, path, true))
  return {
    path, name: attachmentName(path), kind: attachmentKind(path), extension: attachmentExtension(path),
    url, downloadUrl, job: downloadUrl ? downloads.job(downloadUrl) : undefined,
  }
}))
const preview = ref<{ url: string; entry: FileEntry }>()
const imageMenu = ref<ImageContextMenuRequest>()
let releaseImageDrag: (() => void) | undefined
type Item = typeof items.value[number]
function openImageMenu(event: MouseEvent, item: Item) {
  if (!item.url) return
  imageMenu.value = { event, url: item.url, downloadUrl: item.downloadUrl ?? undefined, name: item.name }
}
function endImageDrag() {
  releaseImageDrag?.()
  releaseImageDrag = undefined
}
function startImageDrag(event: DragEvent, item: Item) {
  if (!event.dataTransfer || !item.url) {
    event.preventDefault()
    return
  }
  const container = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  const img = container?.querySelector<HTMLImageElement>('img.attachment-image')
  const file = img ? imageFileFromElement(img, item.name) : undefined
  if (!file) {
    event.preventDefault()
    return
  }
  endImageDrag()
  releaseImageDrag = startMediaImageDrag(event.dataTransfer, `media:${props.sessionId}:${item.path}`, file)
}
const opening = ref<string>()
let canvasRequest: AbortController | undefined
function isCanvas(item: Item) {
  return props.htmlCanvas && !resources.native && /^html?$/.test(item.extension) && !/^(https?:|data:)/i.test(item.path)
}
function cancelCanvas() {
  canvasRequest?.abort()
  canvasRequest = undefined
  opening.value = undefined
}
watch(() => JSON.stringify([props.apiBase, props.sessionId, props.paths, props.htmlCanvas]), cancelCanvas, { flush: 'sync' })
onBeforeUnmount(cancelCanvas)
async function openAttachment(item: Item) {
  if (!item.url) return
  cancelCanvas()
  const entry: FileEntry = { name: item.name, ext: item.extension ? `.${item.extension}` : '', type: 'file', size: 0, mtime: null }
  if (!isCanvas(item)) { preview.value = { url: item.url, entry }; return }
  const controller = canvasRequest = new AbortController()
  opening.value = item.path
  let file: OpenFile | undefined
  try {
    const url = new URL(item.url)
    url.searchParams.set('canvas', '1')
    const response = await fetch(url, { method: 'HEAD', cache: 'no-store', redirect: 'error', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) })
    if (response.ok) file = canvasFile(response.headers.get('X-Shadow-Canvas-File'), props.sessionId)
  } catch { /* No file mapping: the tab can only request the original authorized attachment. */ }
  if (controller.signal.aborted) return
  opening.value = undefined
  canvasRequest = undefined
  emit('open', file ?? { path: item.name, entry, attachmentPath: item.path, source: { sessionId: props.sessionId } })
}
const desktop = typeof window === 'undefined' ? undefined : window.shadowDesktop?.fileExplorer
const revealState = reactive({ pending: new Set<string>(), error: false })
const revealAction = createAttachmentReveal(revealState, async (mediaUrl, signal) => {
  const url = new URL(mediaUrl, window.location.href)
  url.searchParams.set('reveal', '1')
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), cache: 'no-store' })
  if (!response.ok) throw new Error('Proof unavailable')
  return (await response.json()).proof
}, async proof => !!await desktop?.attachment(proof, true))
function canReveal(item: Item) {
  return canRevealAttachment(item.path, item.url, !!desktop?.attachment, props.workdir)
}
watch(() => JSON.stringify([props.apiBase, props.sessionId, props.paths, props.workdir]), () => {
  preview.value = undefined
  imageMenu.value = undefined
  endImageDrag()
  revealAction.reset()
}, { flush: 'sync' })
onBeforeUnmount(() => {
  endImageDrag()
  revealAction.reset()
})
async function reveal(item: Item) {
  if (canReveal(item) && item.url) await revealAction.run(item.path, item.url)
}
</script>

<style scoped>
.message-attachments { display: flex; flex-direction: column; gap: 10px; margin-top: 8px; min-width: 0; }
.message-attachment { max-width: 100%; width: 420px; overflow: hidden; }
.attachment-image { width: auto; max-width: 100%; max-height: 320px; display: block; object-fit: contain; }
.attachment-image-link { display: block; width: fit-content; max-width: 100%; padding: 0; border: 0; background: transparent; cursor: zoom-in; }
.media-player + .attachment-details { margin-top: 12px; }
.attachment-details { position: relative; display: flex; align-items: center; gap: 12px; padding: 12px; border: 1px solid var(--c-border); background: var(--c-bg-soft); }
.attachment-main { display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1; padding: 0; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; }
.attachment-open { cursor: pointer; }
.attachment-open::after { content: ''; position: absolute; inset: 0; }
.attachment-open:hover .attachment-name { text-decoration: underline; }
.attachment-open:focus-visible { outline: none; }
.attachment-open:focus-visible::after { outline: 2px solid var(--c-text-secondary); outline-offset: -2px; }
.attachment-icon { width: 22px; height: 22px; flex: 0 0 22px; color: var(--c-text-secondary); }
.attachment-description { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 3px; }
.attachment-name { font-size: 13px; font-weight: 500; overflow-wrap: anywhere; color: var(--c-text); }
.attachment-type { font-size: 12px; color: var(--c-text-secondary); }
.attachment-download { position: relative; display: flex; align-items: center; justify-content: center; gap: 6px; min-height: 36px; padding: 0 8px; color: var(--c-text); font-size: 12px; text-decoration: none; flex-shrink: 0; }
.attachment-reveal { width: 36px; border: 0; background: transparent; cursor: pointer; }
.attachment-reveal > span:last-child { display: block; }
.attachment-download:hover { background: var(--c-bg-muted); }
.attachment-download > span:first-child { width: 16px; height: 16px; }
.attachment-download:focus-visible, .attachment-image-link:focus-visible { outline: 2px solid var(--c-text-secondary); outline-offset: -2px; }
.attachment-error { margin: 0; padding: 8px 12px; font-size: 12px; color: var(--c-text-secondary); background: var(--c-bg-soft); overflow-wrap: anywhere; }
@media (max-width: 480px) {
  .attachment-details { gap: 8px; padding: 10px; }
  .attachment-download:not(.attachment-reveal) > span:last-child { display: none; }
  .attachment-download { min-width: 36px; }
}
</style>
