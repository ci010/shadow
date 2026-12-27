<template>
  <button ref="trigger" type="button" class="history-thumbnail" aria-haspopup="dialog"
    :aria-label="t('View image: {name}', { name })" :aria-busy="visible && !url && !failed"
    @contextmenu.prevent @dragstart.prevent @click="open">
    <img v-if="url && !failed" :src="url" :alt="name" draggable="false" decoding="async" @error="failed = true" />
    <span v-else-if="failed" role="status">{{ t('An image could not be displayed.') }}</span>
    <span v-else-if="visible">{{ t('Loading image...') }}</span>
  </button>
</template>

<script setup lang="ts">
import { inject, onBeforeUnmount, onMounted, ref } from 'vue'
import { historyImageScopeKey, type HistoryImageScope } from '../history-image.ts'
import { useHistoryImage } from '../composables/useHistoryImage.ts'
import type { ImagePreview } from '../image-viewer.ts'
import { t } from '../i18n.ts'

const props = defineProps<{ source: string; name: string; apiBase?: string; sessionId?: string }>()
const emit = defineEmits<{ preview: [image: ImagePreview] }>()
const inherited = inject(historyImageScopeKey, null)
function scope(): HistoryImageScope {
  return {
    apiBase: props.apiBase ?? inherited?.value.apiBase ?? '',
    sessionId: props.sessionId ?? inherited?.value.sessionId ?? '',
  }
}
const trigger = ref<HTMLButtonElement>()
const visible = ref(false)
const { url, failed } = useHistoryImage(() => visible.value
  ? { ...scope(), source: props.source, variant: 'thumb' } : undefined)
function open() {
  emit('preview', { src: props.source, name: props.name, trigger: trigger.value, historyScope: scope() })
}
let observer: IntersectionObserver | undefined
onMounted(() => {
  if (!trigger.value) return
  if (!globalThis.IntersectionObserver) { visible.value = true; return }
  observer = new IntersectionObserver(entries => { visible.value = entries[entries.length - 1].isIntersecting })
  observer.observe(trigger.value)
})
onBeforeUnmount(() => observer?.disconnect())
</script>

<style scoped>
.history-thumbnail { display: grid; place-items: center; width: min(100%, 240px); height: 160px; padding: 0; border: 0; background: var(--c-bg-soft); color: var(--c-text-secondary); font: 12px/1.5 system-ui, sans-serif; cursor: zoom-in; white-space: normal; }
.history-thumbnail:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
.history-thumbnail img { display: block; width: 100%; height: 160px; object-fit: contain; -webkit-touch-callout: none; }
</style>
