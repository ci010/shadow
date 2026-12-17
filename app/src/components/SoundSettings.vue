<template>
  <section v-if="sounds" class="sound-settings" aria-labelledby="sound-settings-title">
    <h2 id="sound-settings-title">{{ t('Notification sounds') }}</h2>
    <p class="sound-help">{{ t('Get a sound for new final replies or questions that need your answer. Subagent completions stay silent.') }}</p>
    <label class="sound-toggle"><input type="checkbox" :checked="preferences.enabled" @change="setEnabled">{{ t('Enable notification sounds') }}</label>
    <fieldset :disabled="!preferences.enabled">
      <div class="sound-event">
        <label class="sound-toggle">
          <input type="checkbox" :checked="preferences.yield" @change="sounds.setPreferences({ yield: !preferences.yield })">
          <span>{{ t('Needs your answer') }}<small>{{ t('A conversation asks you a question.') }}</small></span>
        </label>
        <button type="button" class="btn" :aria-label="t('Preview {value1} sound', { value1: t('Needs your answer').toLowerCase() })" @click="sounds.preview('yield')">
          <span class="i-lucide-volume-2" aria-hidden="true" />{{ t('Preview') }}
        </button>
      </div>
      <label class="sound-toggle">
        <input type="checkbox" :checked="preferences.reply" @change="sounds.setPreferences({ reply: !preferences.reply })">
        {{ t('Final reply sound') }}
      </label>
      <div v-if="preferences.reply" role="radiogroup" :aria-label="t('Final reply sound')">
        <div v-for="item in tones" :key="item.tone" class="sound-event">
          <label class="sound-toggle">
            <input type="radio" :name="toneGroup" :value="item.tone" :checked="preferences.tone === item.tone" @change="sounds.setPreferences({ tone: item.tone })">
            <span>{{ item.label }}<small>{{ item.description }}</small></span>
          </label>
          <button type="button" class="btn" :aria-label="t('Preview {value1} sound', { value1: item.label.toLowerCase() })" @click="sounds.preview(item.tone)">
            <span class="i-lucide-volume-2" aria-hidden="true" />{{ t('Preview') }}
          </button>
        </div>
      </div>
      <label class="sound-volume" :for="volumeId">{{ t('Volume') }} <output :for="volumeId">{{ Math.round(preferences.volume * 100) }}%</output>
        <input :id="volumeId" type="range" min="0" max="100" step="5" :value="preferences.volume * 100" @input="setVolume">
      </label>
    </fieldset>
    <p v-if="sounds.error.value" class="sound-error" role="alert">{{ sounds.error.value }}</p>
    <p v-else-if="preferences.enabled && !sounds.ready.value" class="sound-help" role="status">{{ t('Use Preview to enable audio in this window. Browser and device mute settings still apply.') }}</p>
    <p class="sound-help">{{ t('Previews do not change your selection. Settings are saved on this device. Keep the app open to hear replies.') }}</p>
  </section>
  <section v-if="browserNotifications" class="sound-settings browser-notification-settings" aria-labelledby="browser-notifications-title">
    <h2 id="browser-notifications-title">{{ t('System notifications') }}</h2>
    <p class="sound-help">{{ t('Notify you with the conversation name when a task completes while this page is not focused. Separate from notification sounds.') }}</p>
    <button type="button" class="btn" :disabled="browserNotifications.requesting.value"
      :aria-pressed="browserNotifications.active.value" @click="browserNotifications.setEnabled(!browserNotifications.active.value)">
      {{ browserNotifications.requesting.value ? t('Requesting notification permission...') : browserNotifications.active.value ? t('Disable system notifications') : t('Enable system notifications') }}
    </button>
    <p v-if="browserNotifications.error.value" class="sound-error" role="alert">{{ browserNotifications.error.value }}</p>
    <p class="sound-help">{{ t('Requires browser permission and HTTPS or localhost. Keep this app open; closed or suspended pages cannot report completion. Browser and system notification settings still apply.') }}</p>
  </section>
</template>

<script setup lang="ts">
import { t } from '../i18n.ts'
import { computed, useId } from 'vue'
import { useNotificationSounds } from '../notification-sounds.ts'
import type { ReplyTone } from '../reply-tones.ts'
import { useBrowserTaskNotifications } from '../browser-task-notifications.ts'
const sounds = useNotificationSounds()
const browserNotifications = useBrowserTaskNotifications()
const volumeId = `sound-volume-${useId()}`
const toneGroup = useId()
const preferences = computed(() => sounds?.preferences.value ?? { enabled: false, yield: false, reply: false, tone: 'classic', volume: 0 })
const tones = computed<{ tone: ReplyTone; label: string; description: string }[]>(() => [
  { tone: 'classic', label: t('Classic'), description: t('Two short descending notes') },
  { tone: 'felt', label: t('Felt piano'), description: t('A warm, gently rising pair') },
  { tone: 'wood', label: t('Wood tap'), description: t('One short, rounded tap') },
  { tone: 'glass', label: t('Glass chime'), description: t('Bright notes with a shimmering tail') },
])
function setEnabled() {
  sounds?.setPreferences({ enabled: !preferences.value.enabled })
  if (preferences.value.enabled) void sounds?.unlock()
}
function setVolume(event: Event) {
  if (event.target instanceof HTMLInputElement) sounds?.setPreferences({ volume: Number(event.target.value) / 100 })
}
</script>

<style scoped>
.sound-settings { max-width: 680px; }
.browser-notification-settings { margin-top: 32px; }
h2 { margin: 0 0 16px; font-size: 20px; }
.sound-help { color: var(--c-text-secondary); font-size: 14px; line-height: 1.6; }
fieldset { min-width: 0; padding: 0; margin: 20px 0; border: 0; }
.sound-toggle { display: flex; align-items: flex-start; gap: 12px; min-height: 44px; padding: 10px 0; font-size: 14px; cursor: pointer; }
.sound-toggle input { flex-shrink: 0; margin-top: 4px; accent-color: var(--c-blue); }
.sound-toggle small { display: block; margin-top: 4px; font-size: 13px; line-height: 1.5; color: var(--c-text-secondary); }
.sound-event { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 0; border-top: 1px solid var(--c-border); }
.sound-volume { display: grid; grid-template-columns: 1fr auto; gap: 12px; margin-top: 24px; font-size: 14px; }
.sound-volume input { grid-column: 1 / -1; width: 100%; min-height: 44px; margin: 0; accent-color: var(--c-blue); }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; flex-shrink: 0; min-height: 44px; padding: 8px 12px; border: 1px solid var(--c-border); border-radius: var(--radius-control); background: var(--c-bg-card); color: var(--c-text); font: inherit; font-size: 13px; cursor: pointer; }
.btn span { width: 16px; height: 16px; }
.btn:hover:not(:disabled) { background: var(--c-bg-muted); }
fieldset:disabled { opacity: .6; }
fieldset:disabled .sound-toggle, .btn:disabled { cursor: default; }
button:focus-visible, input:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
.sound-error { color: var(--c-error); font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
@media (max-width: 420px) { .sound-event { flex-wrap: wrap; gap: 4px; } .sound-event .btn { margin-left: 25px; } }
</style>
