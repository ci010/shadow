<template>
  <section class="phone-settings" aria-labelledby="phone-settings-title">
    <header class="access-row">
      <span class="access-symbol i-lucide-smartphone" aria-hidden="true" />
      <div class="access-label">
        <h2 id="phone-settings-title">{{ t('Phone access') }}</h2>
        <p v-if="network" class="phone-state" role="status">
          <span v-if="network.irohAvailable">{{ t('Encrypted connection') }} · Iroh</span>
          <span v-if="network.irohAvailable || network.irohSessions?.length">{{ t('{count} paired sessions', { count: network.irohSessions?.length ?? 0 }, network.irohSessions?.length ?? 0) }}</span>
          <span>HTTP(S) · {{ network.state === 'listening' ? t('Phone listener is on') : network.state === 'error' ? t('Phone listener could not start') : t('Phone listener is off') }}</span>
          <template v-if="network.state === 'listening'">
            <span>{{ t('{count} paired sessions', { count: network.sessions.length }, network.sessions.length) }}</span>
            <span v-if="network.endpoint?.startsWith('http:')" class="phone-warning">{{ t('Unencrypted HTTP') }}</span>
          </template>
        </p>
      </div>
      <div class="access-actions">
        <button v-if="network?.irohAvailable" type="button" class="btn btn-sm primary" :disabled="busy" @click="inviteAndroid">{{ t('Create encrypted Android invitation') }}</button>
        <button v-if="network" type="button" class="btn btn-sm ghost" :aria-expanded="expanded" @click="expanded = !expanded">
          {{ t('Phone access settings') }}<span :class="expanded ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" aria-hidden="true" />
        </button>
        <button v-if="network?.state === 'listening'" type="button" class="btn btn-sm" :disabled="busy" @click="createPairing">{{ t('Create phone pairing code') }}</button>
        <button v-if="error && !expanded" type="button" class="btn btn-sm" :disabled="busy" @click="refresh">{{ t('Refresh phone access') }}</button>
      </div>
    </header>
    <p v-if="network?.irohAvailable === false">{{ t('To pair Android over Iroh, enable encrypted connections and join the same LAN. No HTTP listener is needed.') }}</p>
    <p v-if="error" class="phone-error" role="alert">{{ error }}</p>
    <p v-if="status" role="status">{{ status }}</p>
    <p v-if="network?.error" class="phone-error" role="alert">{{ network.error }}</p>
    <div v-if="network && pairing" class="phone-section phone-pairing">
      <template v-if="remaining > 0">
        <h3>{{ t('Pair your phone') }}</h3>
        <p v-if="'target' in pairing">{{ t('For encrypted pairing, join the same LAN as Main and paste the Android invitation. Leave LAN HTTP off.') }}</p>
        <p v-else>{{ t('Copy the pairing details below and send them privately to your phone. Paste once in the Shadow phone app. For HTTP, also enable Allow LAN HTTP on the phone.') }}</p>
        <p class="phone-warning">{{ t('Pairing codes expire in five minutes and work once. Share only with your phone.') }}</p>
        <div class="phone-transfer">
          <label>{{ t('Phone pairing details') }}<textarea readonly :value="pairingText" rows="3" spellcheck="false" @focus="($event.target as HTMLTextAreaElement).select()" /></label>
          <button type="button" class="btn primary" :disabled="remaining <= 0" @click="copy">{{ t('Copy phone pairing details') }}</button>
          <span>{{ t('Expires at') }} {{ formatDateTime(pairing.expiresAt, { timeStyle: 'medium' }) }}</span>
        </div>
      </template>
      <p v-else role="status">{{ t('Phone pairing code expired. Create another code.') }}</p>
    </div>
    <div v-if="network?.irohSessions?.length" class="phone-section">
      <h3>{{ t('Paired phone sessions') }} · Iroh</h3>
      <div v-for="session in network.irohSessions" :key="session.id" class="phone-session">
        <div><code>{{ session.id }}</code><p>{{ t('Encrypted connection') }} · {{ phonePathLabel(session.path) }}</p></div>
        <button type="button" class="btn btn-sm" :disabled="busy" @click="revoke(session.id, true)">{{ t('Disconnect phone') }}</button>
      </div>
    </div>
    <div v-if="network && expanded" class="phone-section">
      <p>{{ t('Connect the Shadow phone app, not a Child execution device. Desktop administration stays on this computer.') }}</p>
      <h3>HTTP(S) · Android / iOS</h3>
      <code v-if="network.endpoint">{{ network.endpoint }}</code>
      <p v-if="network.endpoint?.startsWith('http:')" class="phone-warning">{{ t('LAN HTTP: connection is not encrypted. Use only a trusted network.') }}</p>
      <template v-if="network.state === 'listening'">
        <h3>{{ t('Paired phone sessions') }}</h3>
        <p v-if="!network.sessions.length">{{ t('No authenticated phone sessions. Refresh after pairing.') }}</p>
        <div v-for="session in network.sessions" :key="session.id" class="phone-session">
          <div><code>{{ session.id }}</code>
            <p v-if="session.expiresAt === null">{{ t('Paired until removed on this computer or disconnected on the phone.') }}</p>
            <p v-else>{{ t('Expires at') }} {{ formatDateTime(session.expiresAt) }}</p>
          </div>
          <button type="button" class="btn btn-sm" :disabled="busy" @click="revoke(session.id)">{{ t('Disconnect phone') }}</button>
        </div>
      </template>
      <button type="button" class="btn btn-sm" :disabled="busy" @click="refresh">{{ t('Refresh phone access') }}</button>
      <p v-if="network.managedByEnvironment">{{ t('Phone access is managed by SHADOW_MOBILE_* environment overrides. Remove them and restart Main to use app settings.') }}</p>
      <form v-else @submit.prevent="configure(true)">
        <p>{{ t('The private LAN address is selected automatically when enabled. Settings are restored after restart. Retry after changing Wi-Fi or Ethernet.') }}</p>
        <label>{{ t('Phone port (1024–65535)') }} <input v-model.number="port" class="ui-field" type="number" min="1024" max="65535" required :disabled="busy" /></label>
        <label class="phone-consent phone-warning"><input v-model="acknowledged" type="checkbox" :disabled="busy" />{{ t('LAN HTTP is not encrypted: pairing codes, tokens and conversations can be read on this network. Use only a trusted LAN, never forward this port to the internet.') }}</label>
        <div class="controls">
          <button class="btn" :class="{ primary: !network.enabled }" :disabled="busy || !acknowledged">{{ t('Enable / retry phone access') }}</button>
          <button v-if="network.enabled" type="button" class="btn" :disabled="busy" @click="configure(false)">{{ t('Turn off phone access') }}</button>
        </div>
      </form>
      <p>{{ t('If the phone cannot connect, check the same LAN, the selected address, port conflicts and OS firewall permission. Shadow does not change your firewall.') }}</p>
    </div>
  </section>
</template>
<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { formatDateTime, t } from '../i18n.ts'
import { encryptedPairing, phonePathLabel, type IrohPairing, type PhonePath } from '../mobile-iroh.ts'
import { formatPhonePairing } from '../mobile-pairing.ts'
import { deviceAdminRequest } from './device-administration.ts'
interface State {
  enabled: boolean; port: number; allowLanHttp: boolean; managedByEnvironment: boolean
  state: 'disabled' | 'listening' | 'error'; endpoint: string | null; error: string | null
  irohAvailable?: boolean
  irohSessions?: Array<{ id: string; expiresAt: null; path?: PhonePath }>
  sessions: Array<{ id: string; expiresAt: string | null }>
}
interface Pairing { url: string; code: string; expiresAt: string }
const props = defineProps<{ apiBase: string }>()
const network = ref<State>()
const expanded = ref(false)
defineExpose({ refresh })
const port = ref(3125), acknowledged = ref(false), busy = ref(false), error = ref(''), status = ref('')
const pairing = ref<Pairing | IrohPairing>(), now = ref(Date.now())
const remaining = computed(() => pairing.value ? Date.parse(pairing.value.expiresAt) - now.value : 0)
const pairingText = computed(() => pairing.value ? formatPhonePairing(pairing.value) : '')
const controller = new AbortController()
let revision = 0
let clock: ReturnType<typeof setInterval> | undefined
async function run(action: () => Promise<void>) {
  if (busy.value) return
  revision++
  busy.value = true; error.value = ''; status.value = ''
  try { await action() } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : t('Phone access request failed. Retry on the Main desktop.')
  } finally { busy.value = false }
}
async function request(path: string, method = 'GET', body?: unknown) {
  return await deviceAdminRequest(props.apiBase, `/nodes/v1/mobile/${path}`, controller.signal, method, body)
}
function apply(value: unknown, passive = false) {
  const state = value as State
  if (!state || !['disabled', 'listening', 'error'].includes(state.state) || !Array.isArray(state.sessions) || !Number.isInteger(state.port)) throw new Error(t('Phone access request failed. Retry on the Main desktop.'))
  if (state.irohAvailable !== undefined && (typeof state.irohAvailable !== 'boolean' || !Array.isArray(state.irohSessions) ||
    !state.irohSessions.every(item => item && typeof item.id === 'string' && item.expiresAt === null && (!item.path || ['direct', 'relay', 'connecting'].includes(item.path))))) throw new Error(t('Invalid encrypted connection status. Refresh and check Main.'))
  if (pairing.value && ('target' in pairing.value ? !state.irohAvailable : network.value?.endpoint !== state.endpoint || state.state !== 'listening')) pairing.value = undefined
  if (state.state === 'error') expanded.value = true
  network.value = state
  if (!passive) port.value = state.port
}
function refresh() { return run(async () => { apply(await request('settings')) }) }
function configure(enabled: boolean) { return run(async () => {
  pairing.value = undefined
  apply(await request('settings', 'PUT', { enabled, port: port.value, allowLanHttp: acknowledged.value }))
  acknowledged.value = false
}) }
function createPairing() { return run(async () => {
  const value = await request('pairing', 'POST') as Pairing
  if (!value || typeof value.url !== 'string' || typeof value.code !== 'string' || !Number.isFinite(Date.parse(value.expiresAt))) throw new Error(t('Phone access request failed. Retry on the Main desktop.'))
  formatPhonePairing(value)
  pairing.value = value; now.value = Date.now()
}) }
function inviteAndroid() { return run(async () => {
  pairing.value = undefined
  const value = await request('iroh/pairing', 'POST')
  if (!encryptedPairing(value)) throw new Error(t('Phone access request failed. Retry on the Main desktop.'))
  pairing.value = value; now.value = Date.now()
}) }
function revoke(id: string, encrypted = false) { return run(async () => { apply(await request(`${encrypted ? 'iroh/' : ''}sessions/${encodeURIComponent(id)}`, 'DELETE')) }) }
async function copy() {
  now.value = Date.now()
  if (remaining.value <= 0) return
  try { await navigator.clipboard.writeText(pairingText.value); status.value = t('Phone pairing details copied.') }
  catch { error.value = t('Clipboard unavailable. Select and copy the pairing details above.') }
}
// Reflect changes from the encrypted network controls and phones without
// resetting a port edit or overwriting a newer mutation with a late GET.
let ticks = 0
async function tick() {
  now.value = Date.now()
  if (++ticks % 5 || document.hidden || busy.value || network.value?.irohAvailable === undefined) return
  const id = ++revision
  try {
    const state = await request('settings')
    if (id === revision && !controller.signal.aborted) apply(state, true)
  } catch { /* Keep the last state; explicit refresh reports failures. */ }
}
onMounted(() => { void refresh(); clock = setInterval(tick, 1000) })
onUnmounted(() => { controller.abort(); clearInterval(clock); pairing.value = undefined })
</script>
<style scoped src="./node-access.css"></style>
<style scoped>
.phone-settings { padding: 16px 18px; display: grid; gap: 12px; min-width: 0; font-size: 13px; line-height: 1.55; overflow-wrap: anywhere; }
.phone-section, form { border-top: 1px solid var(--c-border-soft); padding-top: 14px; display: grid; gap: 10px; min-width: 0; }
.phone-state, .controls, .phone-session, .phone-transfer { display: flex; gap: 6px 12px; flex-wrap: wrap; align-items: center; }
.phone-session { justify-content: space-between; padding-block: 6px; }
.phone-session > div { flex: 1 1 240px; }
.phone-session p, .phone-transfer span { color: var(--c-text-secondary); font-size: 12px; }
p, h3 { margin: 0; }
p { color: var(--c-text-secondary); }
h3 { font-size: 13px; }
.phone-error { color: var(--c-error); }
.phone-warning { color: var(--c-warn); }
.phone-transfer label { width: 100%; }
.phone-consent { display: flex; align-items: flex-start; gap: 8px; }
.phone-consent input { width: 16px; height: 16px; flex: none; margin-top: 2px; accent-color: var(--c-primary-bg); }
input[type=number] { max-width: 100%; width: 8rem; }
textarea, code { font: 12px/1.6 var(--font-mono, 'IBM Plex Mono', monospace); user-select: text; }
textarea { display: block; width: 100%; background: var(--c-bg-input); color: var(--c-text); border: 1px solid var(--c-control-border); padding: 8px; margin-top: 6px; resize: vertical; }
button { justify-self: start; }
input:focus-visible, textarea:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
@container nodes (max-width: 560px) { .phone-settings { padding: 12px; } }
</style>
