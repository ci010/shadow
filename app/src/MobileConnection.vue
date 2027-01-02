<template>
  <section v-if="connected" class="mobile-connection" :aria-label="t('Main connection')">
    <details>
      <summary>
        {{ t('Main connection') }}{{ session.resourceError.value ? t(' · File error') : '' }}
        <span v-if="showFallback && session.usingCellular?.value" class="fallback-active"> · {{ t('Mobile data fallback active') }}</span>
      </summary>
      <div class="connection-content">
        <strong>{{ t('Connected to Main') }}</strong>
        <p v-if="session.path.value">{{ t('Encrypted connection') }} · Iroh · {{ phonePathLabel(session.path.value) }}</p>
        <p v-else>{{ session.origin.value }}</p>
        <p v-if="!session.path.value && session.origin.value.startsWith('http:')" role="alert">{{ t('LAN HTTP: connection is not encrypted. Use only a trusted network.') }}</p>
        <p>{{ t('Sessions and tasks run on Main, not this device.') }}</p>
        <MobileMainPicker :session="session" />
        <template v-if="showFallback">
          <label class="lan-consent"><input type="checkbox" :checked="session.cellularFallback.value" aria-describedby="fallback-hint" @change="changeFallback" />{{ fallbackLabel }}</label>
          <p id="fallback-hint" class="hint">{{ fallbackHint }}</p>
        </template>
        <MobileKeepAlive :session="session" />
        <template v-if="offline && session.credentials()?.target">
          <label class="lan-consent"><input type="checkbox" :checked="offline.enabled.value" @change="offline.setEnabled(($event.target as HTMLInputElement).checked)" />{{ t('Save recent chats and text drafts on this phone') }}</label>
          <p class="hint">{{ t('Encrypted on this device. Offline reading requires screen lock verification and a connection within the last 24 hours. Turning this off removes saved copies.') }}</p>
          <p v-if="offline.failed.value" role="alert">{{ t('Local copies unavailable. Check device storage and try again.') }}</p>
        </template>
        <p v-if="session.resourceError.value" role="alert">{{ session.resourceError.value }}</p>
        <div class="connection-actions">
          <button @click="session.refresh()">{{ t('Retry connection') }}</button>
          <button @click="session.disconnect()">{{ disconnectLabel }}</button>
        </div>
        <MobileUpdates />
      </div>
    </details>
  </section>
  <MobileOfflineReader v-else-if="offline?.reading.value && session.offlineAllowed.value && session.view.value !== 'paused'" :cache="offline" />
  <!-- Keep one opaque, content-free surface from pause through verification. -->
  <main v-else-if="session.preserveChat.value && session.credentials()?.target && !session.retrying.value &&
    (session.view.value === 'paused' || session.view.value === 'loading')" class="mobile-resume">
    <div class="resume-header">Shadow</div>
    <div role="status"><span v-if="session.view.value === 'loading'">{{ t('Checking the secure connection…') }}</span></div>
    <div v-if="session.view.value === 'loading' && hasSaved" class="resume-picker">
      <MobileMainPicker :session="session" />
      <template v-if="showFallback">
        <label class="lan-consent"><input type="checkbox" :checked="session.cellularFallback.value" aria-describedby="fallback-hint" @change="changeFallback" />{{ fallbackLabel }}</label>
        <p id="fallback-hint" class="hint">{{ fallbackHint }}</p>
      </template>
    </div>
    <div class="resume-footer" aria-hidden="true" />
  </main>
  <main v-else class="mobile-auth-shell">
    <section class="mobile-auth-panel" aria-labelledby="mobile-auth-title" :aria-busy="session.busy.value && !(hasSaved && session.view.value === 'loading')">
      <LanguageSelector />
      <h1 id="mobile-auth-title">{{ session.view.value === 'choosing' ? t('Choose a Main') : session.view.value === 'pairing' ? t('Connect to Main') : session.view.value === 'error' ? t('Cannot connect to Main') : session.view.value === 'paused' ? t('Connection paused') : t('Connecting to Main') }}</h1>
      <p v-if="session.view.value !== 'choosing'">{{ t('This device is a Shadow client. Sessions and tasks run on your Main computer.') }}</p>
      <MobileMainPicker :session="session" />
      <form v-if="session.view.value === 'pairing'" @submit.prevent="pair">
        <template v-if="session.supportsIroh || hasSaved">
          <label for="main-name">{{ t('Main name on this phone (optional)') }}</label>
          <input id="main-name" v-model="mainName" maxlength="32" autocomplete="off" :disabled="session.busy.value" />
        </template>
        <p v-if="hasSaved" class="hint">{{ t('Join the same LAN as the new Main and paste its encrypted Android invitation.') }}</p>
        <p v-else-if="session.supportsIroh" class="hint">{{ t('For encrypted pairing, join the same LAN as Main and paste the Android invitation. Leave LAN HTTP off.') }}</p>
        <label v-if="!hasSaved" class="lan-consent"><input id="allow-lan-http" v-model="allowLanHttp" :disabled="session.busy.value" type="checkbox">{{ t('Allow LAN HTTP (unencrypted; trusted networks only)') }}</label>
        <p v-if="!hasSaved && allowLanHttp" role="alert">{{ t('HTTP is not encrypted. Pairing codes, credentials and conversations can be read or changed by others on the network. Use a private/loopback numeric IP only. HTTPS will never automatically downgrade.') }}</p>
        <label for="phone-pairing">{{ t('Phone pairing details') }}</label>
        <textarea id="phone-pairing" v-model="pairingText" rows="4" autocomplete="off" autocapitalize="off" :spellcheck="false" :disabled="session.busy.value" required aria-describedby="mobile-pair-help" />
        <p id="mobile-pair-help" class="hint">{{ t('On Main, open Nodes → Phone access and copy the phone pairing details. Paste everything here. Codes expire after five minutes and work once.') }}</p>
        <p v-if="session.error.value" class="connection-error" role="alert">{{ session.error.value }}</p>
        <button class="primary" type="submit" :disabled="session.busy.value || !pairingText.trim()">{{ session.busy.value ? t('Connecting…') : t('Connect device') }}</button>
      </form>
      <template v-else-if="session.view.value !== 'choosing'">
        <p v-if="session.error.value" class="connection-error" role="alert">{{ session.error.value }}</p>
        <p v-else role="status">{{ session.view.value === 'paused' ? t('Live updates are paused while the app is in the background.') : t('Checking the secure connection…') }}</p>
        <template v-if="showFallback">
          <label class="lan-consent"><input type="checkbox" :checked="session.cellularFallback.value" aria-describedby="fallback-hint" @change="changeFallback" />{{ fallbackLabel }}</label>
          <p id="fallback-hint" class="hint">{{ fallbackHint }}</p>
        </template>
        <button v-if="offline?.enabled.value && session.offlineAllowed.value && session.view.value === 'error'" class="unlock-offline" :disabled="offline.unlocking.value" @click="offline.unlock()">{{ t('Unlock saved conversations') }}</button>
        <p v-if="offline?.unlockFailed.value && session.offlineAllowed.value" role="alert">{{ t('No recent copy available or unlock cancelled. Check your screen lock or reconnect.') }}</p>
        <div class="connection-actions">
          <button v-if="!session.busy.value && session.view.value !== 'paused'" class="primary" @click="session.credentials() ? session.refresh() : session.load()">{{ t('Retry') }}</button>
          <button v-if="session.view.value !== 'paused' && session.credentials()" :disabled="session.busy.value && !session.retrying.value" @click="session.disconnect()">{{ disconnectLabel }}</button>
        </div>
      </template>
      <MobileUpdates v-if="session.view.value === 'pairing' || session.view.value === 'error'" />
    </section>
  </main>
</template>

<script setup lang="ts">
import { t } from './i18n.ts'
import { computed, inject, ref, watch } from 'vue'
import MobileMainPicker from './MobileMainPicker.vue'
import { clearClientDiagnostics } from './client-diagnostics.ts'
import MobileKeepAlive from './MobileKeepAlive.vue'
import MobileUpdates from './MobileUpdates.vue'
import MobileOfflineReader from './MobileOfflineReader.vue'
import { mobileOfflineKey } from './mobile-offline.ts'
import { phonePathLabel } from './mobile-iroh.ts'
import { parsePhonePairing } from './mobile-pairing.ts'
import type { MobileSession } from './mobile-client.ts'
import LanguageSelector from './components/LanguageSelector.vue'
const props = defineProps<{ session: MobileSession; connected?: boolean }>()
const offline = inject(mobileOfflineKey, null)
watch(props.session.view, view => {
  if (view === 'pairing') clearClientDiagnostics()
}, { immediate: true, flush: 'sync' })
const pairingText = ref('')
const allowLanHttp = ref(false)
const mainName = ref('')
const hasSaved = computed(() => !!props.session.mains?.value.length)
const showFallback = computed(() => {
  const { session } = props
  if (!session.supportsIroh || !session.cellularFallback || !session.currentMain?.value ||
      !['connected', 'loading', 'error'].includes(session.view.value)) return false
  // Authenticated route refreshes can add a relay while this panel stays mounted.
  const saved = session.mains.value.find(main => main.id === session.currentMain.value)
  return saved?.relay ?? !!session.credentials()?.target?.relayUrl
})
const fallbackLabel = computed(() => t('Use mobile data if Wi-Fi fails to connect'))
const fallbackHint = computed(() => t('Applies to all Mains on this phone with a relay. Data charges may apply.'))
function changeFallback(event: Event) {
  props.session.setCellularFallback((event.target as HTMLInputElement).checked)
}
const disconnectLabel = computed(() => hasSaved.value ? t('Disconnect current Main and revoke access') : t('Disconnect'))
watch(props.session.view, view => {
  if (view === 'pairing') return
  pairingText.value = mainName.value = ''
  allowLanHttp.value = false
}, { flush: 'sync' })
async function pair() {
  if (props.session.busy.value) return
  const submitted = pairingText.value
  pairingText.value = ''
  try {
    const lan = !hasSaved.value && allowLanHttp.value
    if (hasSaved.value && !submitted.trimStart().startsWith('Shadow-Phone/2')) {
      throw new Error(t('Only encrypted Android invitations can be added.'))
    }
    const details = parsePhonePairing(submitted, lan)
    if ('target' in details) {
      await props.session.pair(details.target, details.code, false, mainName.value.trim() || undefined)
    } else {
      if (hasSaved.value) throw new Error(t('Only encrypted Android invitations can be added.'))
      await props.session.pair(details.url, details.code, lan)
    }
  } catch (cause) {
    props.session.error.value = cause instanceof Error ? cause.message : ''
  }
}
</script>

<style scoped>
.mobile-resume {
  position: fixed; inset: 0; display: flex; flex-direction: column;
  padding: var(--safe-area-inset-top, env(safe-area-inset-top, 0px))
    var(--safe-area-inset-right, env(safe-area-inset-right, 0px))
    var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px))
    var(--safe-area-inset-left, env(safe-area-inset-left, 0px));
  background: var(--c-bg-card); color: var(--c-text);
}
.resume-header { padding: 14px 16px; font-size: 15px; font-weight: 600; border-bottom: 1px solid var(--c-border-soft); }
.mobile-resume [role=status] { flex: 1; display: grid; place-items: center; font-size: 14px; color: var(--c-text-muted); }
.mobile-resume { overflow: auto; }
.mobile-resume span, .resume-picker { animation: reveal-status 0s 800ms backwards; }
.mobile-resume .resume-picker { width: min(440px, 100%); padding: 0 16px; margin: auto; }
@keyframes reveal-status { from { visibility: hidden; } to { visibility: visible; } }
.resume-footer { margin: 12px; height: 48px; border: 1px solid var(--c-border-soft); border-radius: var(--radius-control); }
.unlock-offline { margin-bottom: 12px; width: 100%; }
.mobile-auth-shell { min-height: 100dvh; display: grid; place-items: center; padding: max(24px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right)) max(24px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left)); background: var(--c-bg-soft); color: var(--c-text); }
.mobile-auth-panel { width: min(440px, 100%); padding: 24px; border: 1px solid var(--c-border); background: var(--c-bg-card); }
.mobile-auth-panel > .language-selector { margin-bottom: 20px; }
h1 { margin: 0 0 14px; font-size: 24px; line-height: 1.25; font-weight: 600; }
p { margin: 0 0 18px; font-size: 14px; line-height: 1.6; color: var(--c-text-secondary); overflow-wrap: anywhere; }
form { display: grid; gap: 10px; }
.lan-consent { display: flex; gap: 10px; align-items: center; min-height: 48px; }
.lan-consent input { flex: none; width: 18px; padding: 0; }
label { font-size: 14px; font-weight: 600; }
input, textarea { width: 100%; min-width: 0; min-height: 48px; padding: 10px 12px; border: 1px solid var(--c-border-soft); border-radius: var(--radius-control); background: var(--c-bg-input); color: var(--c-text); font: inherit; font-size: 16px; }
.hint { font-size: 13px; margin: 0 0 10px; }
.connection-error { color: var(--c-error); }
.fallback-active { color: var(--c-warn); }
.connection-actions { display: flex; flex-wrap: wrap; gap: 10px; }
button, summary { min-height: 48px; padding: 12px 14px; border: 1px solid var(--c-border-soft); border-radius: var(--radius-control); background: var(--c-bg-card); color: var(--c-text); font: inherit; font-size: 14px; cursor: pointer; }
button.primary { background: var(--c-primary-bg); border-color: var(--c-primary-bg); color: var(--c-text-on-primary); }
button:not(:disabled):hover, summary:hover { background: var(--c-bg-muted); }
button.primary:not(:disabled):hover { background: var(--c-primary-bg-hover); }
button:disabled, input:disabled, textarea:disabled { opacity: .55; cursor: not-allowed; }
button:focus-visible, input:focus-visible, textarea:focus-visible, summary:focus-visible { outline: 2px solid var(--c-primary); outline-offset: 3px; }
.mobile-connection { position: relative; max-width: calc(100vw - 24px); color: var(--c-text); }
.connection-content { width: min(360px, calc(100vw - 24px)); padding: 16px; background: var(--c-bg-card); border: 1px solid var(--c-border); box-shadow: 0 8px 24px var(--c-shadow); }
summary { width: fit-content; margin-left: auto; }
.mobile-global-actions .mobile-connection { grid-column: 1 / -1; min-width: 0; }
.mobile-global-actions .mobile-connection summary,
.mobile-global-actions .connection-content { width: 100%; }
strong { display: block; margin-bottom: 8px; }
</style>
