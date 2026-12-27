import { inject, onActivated, onDeactivated, ref, watch } from 'vue'
import { historyImageEpoch, loadHistoryImage, type HistoryImageScope, type HistoryImageVariant } from '../history-image.ts'
import { mobileSessionKey } from '../mobile-client.ts'

/** Only mounted, visible consumers hold object URLs. Cache entries are Blobs,
 * so eviction cannot invalidate an image still open in a different view. */
export function useHistoryImage(request: () => (HistoryImageScope & {
  source: string; variant: HistoryImageVariant; attempt?: number
}) | undefined) {
  const mobile = inject(mobileSessionKey, null)
  const active = ref(true)
  const url = ref<string>()
  const failed = ref(false)
  onActivated(() => { active.value = true })
  onDeactivated(() => { active.value = false })
  let release: (() => void) | undefined
  // Drop displayed bytes immediately, but do not reload with a stale scope
  // while the host is tearing down its authorization.
  watch(historyImageEpoch, () => release?.(), { flush: 'sync' })
  watch(() => active.value && (!mobile?.view || mobile.view.value === 'connected') ? request() : undefined,
    (image, _, cleanup) => {
      failed.value = false
      if (!image) return
      const controller = new AbortController()
      release = () => {
        controller.abort()
        if (url.value) URL.revokeObjectURL(url.value)
        url.value = undefined
        release = undefined
      }
      cleanup(release)
      void loadHistoryImage(image, image.source, image.variant, controller.signal).then(blob => {
        if (!controller.signal.aborted) url.value = URL.createObjectURL(blob)
      }).catch(() => { if (!controller.signal.aborted) failed.value = true })
    }, { immediate: true, flush: 'sync' })
  return { url, failed }
}
