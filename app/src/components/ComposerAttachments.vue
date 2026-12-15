<script setup lang="ts">
import type { PendingChatAttachment } from '../chat-attachments.ts'
import type { ImagePreview } from '../image-viewer.ts'
import { t } from '../i18n.ts'
import HoverInfo from './HoverInfo.vue'

defineProps<{ attachments: PendingChatAttachment[]; busy: boolean; allowInsert?: boolean }>()
const emit = defineEmits<{ preview: [image: ImagePreview]; insert: [attachment: PendingChatAttachment]; remove: [key: string] }>()
</script>

<template>
  <div v-if="attachments.length" class="composer-context composer-attachments" :aria-label="t('Attached files')">
    <span v-for="attachment in attachments" :key="attachment.key" class="context-chip attachment-chip" :class="{ 'attachment-reference': attachment.sourceKey }" :title="attachment.source?.path ?? attachment.file.name">
      <button v-if="attachment.previewUrl" type="button" class="attachment-preview" aria-haspopup="dialog" :aria-label="t('View image: {name}', { name: attachment.file.name })"
        @click="emit('preview', { src: attachment.previewUrl, name: attachment.file.name, trigger: $event.currentTarget as HTMLButtonElement })">
        <img :src="attachment.previewUrl" class="attachment-thumb" :alt="attachment.file.name">
      </button>
      <span v-else class="context-icon i-lucide-paperclip" aria-hidden="true" />
      <span class="attachment-caption"><span>{{ attachment.file.name }}</span><span v-if="attachment.sourceKey" class="attachment-reference-label">{{ t('Image reference') }}</span><span v-if="attachment.source" class="attachment-source-path">{{ attachment.source.path }}</span></span>
      <HoverInfo v-if="allowInsert && attachment.kind === 'image'" :text="t('Insert image reference')" v-slot="{ triggerProps }">
        <button v-bind="triggerProps" type="button" class="attachment-insert" :disabled="busy" :aria-label="t('Insert reference to {name}', { name: attachment.file.name })" @click="emit('insert', attachment)"><span class="i-lucide-text-cursor-input w-3.5 h-3.5" aria-hidden="true" /></button>
      </HoverInfo>
      <button :disabled="busy" :aria-label="t('Remove {name}', { name: attachment.file.name })" @click="emit('remove', attachment.key)"><span class="i-lucide-x w-3.5 h-3.5" aria-hidden="true" /></button>
    </span>
  </div>
</template>

<style scoped src="./composer-chips.css"></style>
