<template>
  <section class="media-access" aria-labelledby="media-access-title">
    <h3 id="media-access-title">{{ t('Device access') }}</h3>
    <p v-if="mobileCaptureRestricted()">{{ t(MOBILE_CAPTURE_UNAVAILABLE) }}</p>
    <template v-else>
      <p>{{ t('These choices apply only to this app or browser on this device. You start each capture. Sending recordings to an external speech service requires separate approval.') }}</p>
      <div v-for="kind in mediaKinds" :key="kind" class="media-row">
        <div>{{ mediaLabel(kind) }}
          <small>{{ usage(kind) }}</small>
          <small v-if="mediaUnsaved(kind)" role="alert">{{ t('Could not save this choice. It applies only in this tab until reload.') }}</small>
        </div>
        <UiSelect :value="mediaChoice(kind)" :aria-label="mediaLabel(kind)" @change="change(kind, $event)">
          <option value="allow">{{ t('Allow manual start') }}</option>
          <option value="block">{{ t('Block') }}</option>
        </UiSelect>
      </div>
      <p>{{ t('Block stops ongoing capture. Browser and system permissions still apply. You choose what to share each time you share your screen.') }}</p>
    </template>
  </section>
</template>

<script setup lang="ts">
import UiSelect from './UiSelect.vue'
import { formatDateTime, t } from '../i18n.ts'
import { MOBILE_CAPTURE_UNAVAILABLE, mobileCaptureRestricted } from '../io/mobile-policy.ts'
import { lastMediaUse, mediaChoice, mediaKinds, mediaLabel, mediaUnsaved, setMediaChoice, type MediaKind } from '../media-permissions.ts'

function change(kind: MediaKind, event: Event) {
  setMediaChoice(kind, (event.target as HTMLSelectElement).value)
}
function usage(kind: MediaKind) {
  const time = lastMediaUse(kind)
  return time ? t('Last used: {time}', { time: formatDateTime(time) }) : t('No use recorded')
}
</script>

<style scoped>
h3 { font-size: 15px; margin: 0 0 8px; }
p, small { color: var(--c-text-secondary); }
p { margin: 8px 0 14px; }
small { display: block; font-size: 12px; }
small[role="alert"] { color: var(--c-error); }
.media-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; padding: 12px 0; border-top: 1px solid var(--c-border); }
.media-row > div { flex: 1 1 160px; overflow-wrap: anywhere; }
.ui-select { width: 180px; max-width: 100%; min-height: 34px; }
@media (max-width: 480px) { .ui-select { width: 100%; min-height: 40px; font-size: 16px; } }
</style>
