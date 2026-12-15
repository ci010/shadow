<template>
  <Teleport :to="anchor?.closest('dialog[open]') ?? 'body'">
    <div class="image-menu-backdrop" @pointerdown.self="close" @contextmenu.prevent.self="close">
      <div ref="menu" class="image-menu" role="menu" :aria-label="t('Image actions')" :style="position" @keydown="keydown">
        <button role="menuitem" :disabled="busy" @click="copyImage">
          <span :class="copying ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-copy'" aria-hidden="true" />
          <span>{{ copying ? t('Copying...') : t('Copy image') }}</span>
        </button>
        <button v-if="downloadUrl" role="menuitem" :disabled="busy" @click="saveImage($event)">
          <span :class="saving ? 'i-lucide-loader-circle animate-spin' : 'i-lucide-download'" aria-hidden="true" />
          <span>{{ saving ? t('Downloading...') : t('Save image') }}</span>
        </button>
        <p v-if="error" class="image-menu-error" role="alert">{{ error }}</p>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { t } from '../i18n.ts'
import { copyImageToClipboard } from '../media-image-actions.ts'

export interface ImageContextMenuRequest {
  event: MouseEvent
  url: string
  downloadUrl?: string
  name: string
}

const props = defineProps<{
  request: ImageContextMenuRequest
  save: (event: MouseEvent, url: string, name: string) => Promise<void>
  saveError?: string
  saving?: boolean
}>()
const emit = defineEmits<{ close: [] }>()

const menu = ref<HTMLElement>()
const position = ref({ left: '0px', top: '0px' })
const copying = ref(false)
const copyError = ref('')
const downloadUrl = computed(() => props.request.downloadUrl || props.request.url)
const busy = computed(() => copying.value || !!props.saving)
const error = computed(() => copyError.value || props.saveError || '')

const target = props.request.event.target
const anchor = target instanceof HTMLElement ? target.closest<HTMLElement>('button, [tabindex]') ?? target : undefined
let copyController: AbortController | undefined

function close() {
  copyController?.abort()
  emit('close')
  anchor?.focus({ preventScroll: true })
}

async function copyImage() {
  if (busy.value) return
  copying.value = true
  copyError.value = ''
  copyController?.abort()
  const controller = new AbortController()
  copyController = controller
  try {
    await copyImageToClipboard(props.request.url, controller.signal)
    if (!controller.signal.aborted) close()
  } catch (cause) {
    if (!controller.signal.aborted) {
      copyError.value = cause instanceof Error ? cause.message : t('Could not copy this image.')
    }
  } finally {
    if (copyController === controller) copyController = undefined
    copying.value = false
  }
}

async function saveImage(event: MouseEvent) {
  if (busy.value || !downloadUrl.value) return
  copyError.value = ''
  await props.save(event, downloadUrl.value, props.request.name)
  if (!props.saveError) close()
}

function items() {
  return Array.from(menu.value?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])
}

function keydown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing) return
  if (event.key === 'Escape') {
    event.preventDefault()
    close()
    return
  }
  const list = items()
  if (!list.length) return
  const index = list.indexOf(document.activeElement as HTMLButtonElement)
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    list[(index + 1) % list.length]?.focus()
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    list[(index - 1 + list.length) % list.length]?.focus()
  } else if (event.key === 'Home') {
    event.preventDefault()
    list[0]?.focus()
  } else if (event.key === 'End') {
    event.preventDefault()
    list[list.length - 1]?.focus()
  }
}

async function place() {
  await nextTick()
  const el = menu.value
  if (!el) return
  const { width, height } = el.getBoundingClientRect()
  const margin = 8
  const left = Math.max(margin, Math.min(props.request.event.clientX, window.innerWidth - width - margin))
  const top = Math.max(margin, Math.min(props.request.event.clientY, window.innerHeight - height - margin))
  position.value = { left: `${left}px`, top: `${top}px` }
}

const dismiss = () => close()
onMounted(async () => {
  window.addEventListener('resize', dismiss)
  window.addEventListener('scroll', dismiss, true)
  await place()
  items()[0]?.focus({ preventScroll: true })
})
onUnmounted(() => {
  copyController?.abort()
  window.removeEventListener('resize', dismiss)
  window.removeEventListener('scroll', dismiss, true)
})
watch(() => props.request, async () => {
  copyError.value = ''
  await place()
  items()[0]?.focus({ preventScroll: true })
})
</script>

<style scoped>
.image-menu-backdrop { position: fixed; inset: 0; z-index: 200; }
.image-menu {
  position: fixed;
  min-width: 170px;
  padding: 4px;
  border: 1px solid var(--c-border);
  border-radius: 8px;
  background: var(--c-bg);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.22);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.image-menu [role="menuitem"] {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 32px;
  padding: 0 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--c-text);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.image-menu [role="menuitem"]:hover:not(:disabled),
.image-menu [role="menuitem"]:focus-visible {
  background: var(--c-bg-soft);
  outline: none;
}
.image-menu [role="menuitem"]:disabled {
  opacity: 0.55;
  cursor: default;
}
.image-menu [role="menuitem"] > span:first-child {
  width: 15px;
  height: 15px;
  flex-shrink: 0;
  color: var(--c-text-secondary);
}
.image-menu-error {
  margin: 4px 8px 4px;
  font-size: 12px;
  color: var(--c-danger, #dc2626);
  max-width: 240px;
  overflow-wrap: anywhere;
}
</style>
