<template>
  <section class="tool-file-read" :aria-label="t('File preview: {path}', { path })">
    <header class="read-file-header" :title="path">
      <span class="read-file-icon" :class="fileIcon(path)" aria-hidden="true" />
      <button v-if="target" type="button" class="read-file-path read-file-link"
        :aria-label="t('Open {name} in tab', { name: path })"
        @click="openFile">{{ path }}</button>
      <span v-else class="read-file-path">{{ path }}</span>
    </header>
    <div class="read-file-body" tabindex="0" :aria-label="t('Scroll file content for {path}', { path })">
      <ToolPayload :source="source || t('(Empty result)')" :images="images" :preview-image="previewImage" :file-path="path" :line-numbers="lineNumbers" />
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { t } from '../i18n.ts'
import { conversationFilePath } from '../conversation-file-link.ts'
import { fileIcon } from '../file-icons.ts'
import type { OpenFile } from '../file-workbench.ts'
import type { ImagePreview } from '../image-viewer.ts'
import { attachmentFile } from '../message-attachments.ts'
import type { SessionDetails } from '../session-details.ts'
import ToolPayload from './ToolPayload.vue'

const props = defineProps<{
  path: string
  source: string
  images?: string[]
  lineNumbers?: boolean
  workdir?: SessionDetails['workdir']
  previewImage?: (image: ImagePreview) => void
}>()
const emit = defineEmits<{ open: [file: OpenFile] }>()

const target = computed<OpenFile | undefined>(() =>
  conversationFilePath(props.path) ?? attachmentFile(props.path, props.workdir)
)

function openFile(): void {
  if (target.value) emit('open', target.value)
}
</script>

<style scoped>
.tool-file-read { margin: 4px 0 12px; min-width: 0; overflow: hidden; border: 1px solid var(--c-border); border-radius: var(--radius-surface); background: var(--c-bg-card); color: var(--c-text); }
.read-file-header { display: flex; align-items: center; gap: 8px; min-height: 36px; padding: 6px 12px; border-bottom: 1px solid var(--c-border); color: var(--c-text-secondary); }
.read-file-icon { flex: 0 0 16px; width: 16px; height: 16px; }
.read-file-path { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.read-file-link { border: 0; padding: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.read-file-link:hover { background: transparent; color: var(--c-text); text-decoration: underline; }
.read-file-body { max-height: 560px; overflow: auto; overscroll-behavior: contain; padding: 10px 12px; font: 12px/22px 'IBM Plex Mono', ui-monospace, monospace; }
.read-file-body:focus-visible, .read-file-link:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
</style>
