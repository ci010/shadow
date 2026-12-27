<template>
  <details class="network-panel" @toggle="resetDraft">
    <summary>{{ status.enabled ? t('Encrypted connection settings') : t('Set up a relay for remote access or when no LAN address is available') }}</summary>
    <div v-if="status.endpointId" class="network-state">{{ t('Main endpoint') }} <code>iroh://{{ status.endpointId }}</code></div>
    <div v-if="status.enabled" class="network-state">
      <button type="button" class="btn btn-sm device-button" :disabled="disabled" @click="saveSettings({ enabled: false })">{{ t('Turn off encrypted connections') }}</button>
      <span class="device-hint">{{ t('Computers using this connection will disconnect.') }}</span>
    </div>
    <h3>{{ t('Remote access (optional)') }}</h3>
    <p class="device-hint">{{ t('For access outside your LAN, use a relay you trust. Its management service receives the admin token.') }}</p>
    <form @submit.prevent="save" autocomplete="off">
      <div class="network-fields">
        <label>{{ t('Relay URL') }}
          <UiInput v-model="address" type="url" placeholder="https://relay.example.com" required spellcheck="false" :disabled="disabled" />
        </label>
        <label>{{ t('Relay admin token') }}
          <UiInput :key="revision" v-model="token" type="password" autocomplete="new-password" spellcheck="false" :disabled="disabled" :required="origin !== status.relayUrl" />
        </label>
      </div>
      <p v-if="address && !origin" class="device-error-text" role="alert">{{ t('Enter an HTTPS origin without credentials, port or path.') }}</p>
      <p v-else class="device-hint">{{ t('Enter a token when adding or changing the relay.') }}</p>
      <p v-if="status.relayUrl" class="warning">{{ t('Changing or removing the relay may leave remote devices offline. They may not switch automatically. Reconnect each original device on the same LAN as Main or use a new invitation from that Main.') }}</p>
      <div class="network-state">
        <button type="submit" class="btn btn-sm device-button" :disabled="disabled || !origin || (!token && origin !== status.relayUrl)">{{ status.enabled ? t('Save relay') : t('Enable with relay') }}</button>
        <button v-if="status.enabled && status.relayUrl" type="button" class="btn btn-sm device-button" :disabled="disabled" @click="remove">{{ t('Remove relay') }}</button>
      </div>
    </form>
  </details>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { t } from '../i18n.ts'
import { relayOrigin, type IrohSettings, type IrohStatus } from '../iroh-device.ts'
import UiInput from './UiInput.vue'

const props = defineProps<{ status: IrohStatus; disabled: boolean; saveSettings: (settings: IrohSettings) => void }>()
const address = ref(props.status.relayUrl ?? '')
const origin = computed(() => relayOrigin(address.value.trim()))
const token = ref('')
const revision = ref(0)
function clearToken() {
  token.value = ''
  revision.value++
}
function resetDraft() {
  clearToken()
  address.value = props.status.relayUrl ?? ''
}
watch(() => props.status.relayUrl, resetDraft)
// Never carry a typed credential to a different relay.
watch(origin, () => { if (token.value) clearToken() })
function save() {
  if (props.disabled || !origin.value || (!token.value && origin.value !== props.status.relayUrl)) return
  props.saveSettings({ enabled: true, relayUrl: origin.value, ...(token.value ? { adminToken: token.value } : {}) })
  clearToken()
}
function remove() {
  resetDraft()
  props.saveSettings({ enabled: true, relayUrl: null })
}
</script>

<style scoped src="./node-access.css"></style>
<style scoped src="./device-administration.css"></style>
<style scoped>
h3 { margin: 1rem 0 0.25rem; }
.network-fields label { flex: 1 1 14rem; }
.network-fields .ui-input { width: 100%; box-sizing: border-box; }
form p { margin-top: 0.5rem; }
</style>
