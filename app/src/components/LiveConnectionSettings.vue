<template>
  <section class="live-settings" aria-labelledby="live-settings-title">
    <h2 id="live-settings-title">{{ t('Live connection') }}</h2>
    <p>{{ t('Saved on this client only. Changes apply when the next timer starts, without forcing a reconnect.') }}</p>
    <form @submit.prevent="save()" @input="result = ''">
      <label>
        <span>{{ t('No-message timeout (seconds)') }}</span>
        <small>{{ t('Reconnect if no frames, including heartbeats, arrive before this timeout.') }}</small>
        <input v-model.number="draft.heartbeat" type="number" required step="1" :min="liveTimeoutLimits.heartbeat[0]" :max="liveTimeoutLimits.heartbeat[1]">
      </label>
      <label>
        <span>{{ t('Subscription confirmation timeout (seconds)') }}</span>
        <small>{{ t('Reconnect if Main does not acknowledge the WebSocket subscription before this timeout.') }}</small>
        <input v-model.number="draft.subscription" type="number" required step="1" :min="liveTimeoutLimits.subscription[0]" :max="liveTimeoutLimits.subscription[1]">
      </label>
      <div class="actions">
        <button class="btn" type="submit">{{ t('Save') }}</button>
        <button class="btn" type="button" @click="save(true)">{{ t('Restore timeout defaults') }}</button>
      </div>
      <p v-if="result" role="status">{{ result === 'saved' ? t('Live connection settings saved.') : t('Could not save live connection settings on this client.') }}</p>
    </form>
  </section>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { t } from '../i18n.ts'
import { liveTimeoutDefaults, liveTimeoutLimits, readLiveTimeouts, saveLiveTimeouts } from '../live-timeouts.ts'

const draft = ref(readLiveTimeouts())
const result = ref('')
function save(reset = false) {
  const values = reset ? { ...liveTimeoutDefaults } : draft.value
  if (!saveLiveTimeouts(values)) { result.value = 'error'; return }
  draft.value = values
  result.value = 'saved'
}
</script>

<style scoped>
h2 { margin: 0 0 16px; font-size: 20px; }
p, small { color: var(--c-text-secondary); line-height: 1.6; }
form, label { display: grid; justify-items: start; }
form { gap: 16px; }
label { gap: 6px; }
input { width: 8rem; min-height: 36px; padding: 4px 8px; color: var(--c-text); background: var(--c-bg-input); border: 1px solid var(--c-control-border); }
.actions { display: flex; flex-wrap: wrap; gap: 8px; }
</style>
