<template>
  <section class="device-administration" aria-labelledby="device-pairing-title">
    <header class="access-row">
      <span class="access-symbol i-lucide-network" aria-hidden="true" />
      <div class="access-label">
        <h2 id="device-pairing-title">{{ accessDenied ? t('Device pairing needs desktop access') : team ? t('Team device access') : t('Pair a Child device') }}</h2>
        <p v-if="inviteOnly">{{ team ? t('Invite a new person here. For your own computer, use your avatar → Add device.') : t('Pair a computer with Main. This does not create a team account.') }}</p>
        <p v-else-if="network" class="network-line">
          <span :class="{ 'device-error-text': network.state === 'error' }">{{ network.state === 'listening' ? t('Device listener is on') : network.state === 'error' ? t('Device listener could not start') : t('Device listener is off') }}</span>
          <code v-if="network.endpoint">{{ network.endpoint }}</code>
          <span v-if="network.state === 'listening'" class="warning">{{ t('Unencrypted HTTP') }}</span>
        </p>
        <p v-else-if="loading" role="status">{{ t('Loading device connection settings…') }}</p>
      </div>
      <div class="access-actions">
        <button v-if="!inviteOnly && (!embedded || loadError)" type="button" class="btn btn-sm device-button" :disabled="loading || !!action" @click="refresh">{{ loading ? t('Checking…') : accessDenied ? t('Retry desktop access') : t('Refresh pairing') }}</button>
        <button v-if="network?.state === 'listening'" type="button" class="btn btn-sm ghost device-button" :aria-expanded="showNetwork" @click="showNetwork = !showNetwork">
          {{ t('Connection settings') }}<span :class="showNetwork ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" aria-hidden="true" />
        </button>
        <button v-if="inviteOnly || network?.state === 'listening'" type="button" class="btn device-button invite-action" :class="{ primary: !remaining }" :disabled="!!action || !!loadError || unavailable" @click="createInvitation">
          <span :class="team ? 'i-lucide-user-plus' : 'i-lucide-plus'" aria-hidden="true" />
          {{ action === 'invitation' ? t('Creating invitation…') : invitation ? t('Create another invitation') : team ? t('Invite a new member') : t('Create invitation') }}
        </button>
      </div>
    </header>
    <p v-if="loadError" class="device-error" role="alert">{{ loadError }}</p>
    <p v-if="actionError" class="device-error" role="alert">{{ actionError }}</p>
    <div v-if="network" :hidden="network.state === 'listening' && !showNetwork" class="network-panel">
      <p v-if="network.error" class="device-error" role="alert">{{ network.error }}</p>
      <p v-if="network.state === 'listening'" class="device-hint">{{ t('Authenticated HTTP test connection · not encrypted. Only device traffic is exposed; Main’s app and administration stay on loopback. Turning this off disconnects remote devices.') }}</p>
      <button v-if="network.enabled" type="button" class="btn btn-sm device-button" :disabled="!!action || !!loadError" @click="disableNetwork">{{ t('Turn off listener') }}</button>
      <form v-if="network.state !== 'listening'" class="network-setup" @submit.prevent="enableNetwork">
        <p>{{ t('Enable a device-only connection on your trusted LAN or VPN. Main’s app gateway stays on loopback.') }}</p>
        <div class="network-fields">
          <label for="device-host">{{ t('Main’s network address') }}
            <UiSelect id="device-host" v-model="host" :disabled="!!action || !!loadError">
              <option v-if="!choices.length" value="">{{ t('No private IPv4 address available') }}</option>
              <option v-for="address in choices" :key="address.address" :value="address.address">{{ address.address }} — {{ address.name }}{{ address.address.startsWith('127.') ? t(' (this machine only)') : '' }}</option>
            </UiSelect>
          </label>
          <details>
            <summary>{{ t('Port settings') }}</summary>
            <label for="device-port">{{ t('Device port (1024–65535)') }}
              <input id="device-port" v-model.number="port" type="number" min="1024" max="65535" step="1" required :disabled="!!action || !!loadError" />
            </label>
          </details>
        </div>
        <p v-if="!choices.length" class="device-hint">{{ t('Connect Main to a private LAN or VPN, then refresh pairing.') }}</p>
        <p v-else-if="host.startsWith('127.')" class="device-hint">{{ t('Loopback cannot be reached from another machine. Connect to a LAN or VPN and refresh to select its address.') }}</p>
        <label class="consent warning">
          <input v-model="httpAcknowledged" type="checkbox" :disabled="!!action || !!loadError" />
          <span>{{ t('I understand this HTTP test connection is not encrypted. I will use only a trusted LAN/VPN, never expose this port to the public internet, and limit firewall access to trusted devices.') }}</span>
        </label>
        <button type="submit" class="device-button btn primary" :disabled="!canEnable">{{ action === 'network' ? t('Starting listener…') : t('Enable device connection') }}</button>
        <p class="device-hint">{{ t('This setting is saved and restored when Main restarts. Turn it off here when testing is finished.') }}</p>
      </form>

      <div v-if="network.sharedEndpoint && network.sharedEndpoint !== network.endpoint" class="network-state">
        <span>{{ t('Dev Tunnel endpoint') }}</span><code>{{ network.sharedEndpoint }}</code>
      </div>
      <div v-if="network.state === 'listening' && network.host !== '127.0.0.1' && network.sharedEndpoint !== `http://127.0.0.1:${network.port}`" class="network-state">
        <button type="button" class="device-button btn btn-sm" :disabled="!!action || !!loadError" @click="setLoopback(!network.enableLoopbackListener)">{{ network.enableLoopbackListener ? t('Turn off tunnel listener') : t('Enable tunnel listener') }}</button>
        <code v-if="network.loopbackEndpoint">{{ network.loopbackEndpoint }}</code>
        <template v-else-if="network.enableLoopbackListener">
          <span class="device-error-text" role="status">{{ t('Tunnel listener unavailable. Check whether the local device port is in use.') }}</span>
          <button type="button" class="device-button btn btn-sm" :disabled="!!action || !!loadError" @click="setLoopback(true)">{{ t('Retry tunnel listener') }}</button>
        </template>
      </div>
    </div>
    <div v-if="invitation" class="invitation-section">
      <div class="transfer-heading">
        <div>
          <h3>{{ t('Paste this invitation in the Child setup') }}</h3>
          <p class="device-hint">{{ team ? t('Send the complete invitation privately to the new member. Main must approve the request.') : t('Includes Main’s address and pairing details. Treat it like a password.') }}</p>
        </div>
        <button type="button" class="device-button btn primary" :disabled="!remaining || !!loadError || unavailable" @click="copy(invitationText, t('Pairing invitation'))"><span class="i-lucide-copy" aria-hidden="true" />{{ t('Copy pairing invitation') }}</button>
      </div>
      <details class="invitation-manual">
        <summary>{{ t('Manual transfer') }}</summary>
        <label for="device-invitation-text">{{ t('Complete invitation') }}</label>
        <textarea id="device-invitation-text" :value="remaining ? invitationText : ''" readonly rows="3" spellcheck="false" @focus="($event.target as HTMLTextAreaElement).select()"></textarea>
        <dl v-if="!team" class="invitation-values">
          <div><dt>{{ t('Main endpoint') }}</dt><dd><code>{{ invitationEndpoint }}</code><button type="button" class="device-button btn btn-sm" :disabled="!remaining" @click="copy(invitationEndpoint, 'Endpoint')">{{ t('Copy endpoint') }}</button></dd></div>
          <div><dt>{{ t('Invitation ID') }}</dt><dd><code>{{ invitation.offerId }}</code><button type="button" class="device-button btn btn-sm" :disabled="!remaining" @click="copy(invitation.offerId, 'Invitation ID')">{{ t('Copy ID') }}</button></dd></div>
          <div><dt>PIN</dt><dd><code>{{ remaining ? invitation.pin : t('Expired') }}</code><button type="button" class="device-button btn btn-sm" :disabled="!remaining" @click="copy(invitation.pin, 'PIN')">{{ t('Copy PIN') }}</button></dd></div>
        </dl>
      </details>
      <p v-if="remaining" class="device-hint">{{ t('Single use · Expires at {time}', { time: formatDateTime(invitation.expiresAt, { timeStyle: 'medium' }) }) }}</p>
      <p v-else class="device-hint" role="status">{{ t('This invitation expired. Create another if needed. Submitted requests can still be reviewed on Main.') }}</p>
      <p class="device-hint">{{ t('A new invitation does not cancel an unused earlier one; it remains valid until its expiry.') }}</p>
    </div>

    <p v-if="copyStatus" class="copy-status" role="status">{{ copyStatus }}</p>
    <p v-if="action" class="device-hint" role="status">{{ t('Request in progress.') }} <button type="button" class="btn btn-sm device-button" @click="cancelAction">{{ t('Cancel waiting') }}</button></p>
    <div v-if="pending.length" class="pending-section">
      <h3>{{ t('Verify pending devices') }}</h3>
      <p>{{ t('Only approve a request you recognize. Approval is not a connection; wait for Connected in the device inventory.') }}</p>
      <p v-if="!team">{{ t('An approved Child desktop can also operate this Main’s projects, sessions and application settings. Device removal revokes workspace access too. Approve only a desktop you trust with your Main workspace.') }}</p>
      <PendingDeviceApproval v-for="device in pending"
        :key="JSON.stringify([team, device.pendingId, device.deviceIdentityFingerprint, device.credentialId, device.member?.kind, device.member?.user, device.invitedBy, device.nodeId, device.displayName])"
        :device="device" :team="team" :disabled="!!action || !!loadError" :busy="action === `approve:${device.pendingId}`"
        :rejecting="action === `reject:${device.pendingId}`" @approve="approveDevice" @reject="rejectDevice" />
    </div>
    <p v-else-if="invitation && remaining && !inviteOnly && !approved.length && !loadError" class="device-hint">{{ t('Waiting for a Child request. Requests appear here automatically after the invitation is entered.') }}</p>
    <p v-for="device in approved" :key="device.nodeId" class="approval-progress" role="status">
      <template v-if="connection(device.nodeId) === 'connected'">{{ device.displayName }} {{ t('is connected. Its available capabilities are listed below.') }}</template>
      <template v-else-if="connection(device.nodeId) === 'revoked'">{{ device.displayName }} {{ t('has been revoked and cannot connect.') }}</template>
      <template v-else>{{ device.displayName }} {{ t('is approved, but not connected. Keep Child open and check its connection status, network, and firewall.') }}</template>
    </p>
  </section>
</template>

<script setup lang="ts">
import UiSelect from './UiSelect.vue'
import { t, formatDateTime } from '../i18n.ts'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { NodeInventoryEntry } from '../node-inventory.ts'
import { teamMode } from '../team.ts'
import { decodeChildInvitation, encodeChildInvitation } from '../device-pairing-invitation.ts'
import PendingDeviceApproval from './PendingDeviceApproval.vue'
import {
  defaultDeviceHost, deviceAdminRequest, deviceHostChoices, DeviceAdministrationAccessError, invitationRemaining,
  parseDeviceOffer, parseDeviceNetwork, parsePendingState, rejectPendingDevice, validateDeviceApproval,
  type DeviceInvitation, type DeviceNetwork, type PendingDevice, type deviceApprovalBody,
} from './device-administration.ts'

const props = defineProps<{ apiBase: string; nodes: readonly NodeInventoryEntry[]; embedded?: boolean; inviteOnly?: boolean; unavailable?: boolean }>()
const emit = defineEmits<{ changed: []; members: [members: Map<string, string>] }>()
const team = ref(teamMode)
const showNetwork = ref(false)
const network = ref<DeviceNetwork>()
const pending = ref<PendingDevice[]>([])
const approved = ref<Array<{ nodeId: string; displayName: string }>>([])
const invitation = ref<DeviceInvitation & { member?: { kind: 'new' } }>()
const invitationEndpoint = ref('')
const host = ref('')
const port = ref(3124)
const httpAcknowledged = ref(false)
const loading = ref(false)
const loadError = ref('')
const actionError = ref('')
const accessDenied = ref(false)
const action = ref('')
const copyStatus = ref('')
const now = ref(Date.now())
const choices = computed(() => network.value ? deviceHostChoices(network.value) : [])
const remaining = computed(() => invitation.value ? invitationRemaining(invitation.value, now.value) : 0)
const invitationText = computed(() => invitation.value ? encodeChildInvitation(invitationEndpoint.value, invitation.value, invitation.value.member) : '')
const canEnable = computed(() => !action.value && !loadError.value && httpAcknowledged.value
  && choices.value.some(choice => choice.address === host.value) && Number.isInteger(port.value) && port.value >= 1024 && port.value <= 65535)
let poll: ReturnType<typeof setTimeout> | undefined
let clock: ReturnType<typeof setInterval> | undefined
let readController: AbortController | undefined
let actionController: AbortController | undefined
let mounted = false

function stopRead() {
  clearTimeout(poll)
  readController?.abort()
  readController = undefined
  loading.value = false
}

function applyNetwork(value: DeviceNetwork) {
  const first = !network.value
  if (invitationEndpoint.value && value.endpoint !== invitationEndpoint.value) {
    clearInvitation()
  }
  network.value = value
  if (first || !deviceHostChoices(value).some(choice => choice.address === host.value)) host.value = defaultDeviceHost(value)
  if (first) port.value = value.port
}

async function refresh() {
  stopRead()
  if (props.inviteOnly || !mounted || document.hidden || action.value) return
  const controller = new AbortController()
  readController = controller
  loading.value = true
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
    const [settings, requests] = await Promise.all([
      deviceAdminRequest(props.apiBase, '/nodes/v1/network', signal).then(parseDeviceNetwork),
      deviceAdminRequest(props.apiBase, '/nodes/v1/pending', signal).then(parsePendingState),
    ])
    if (readController !== controller) return
    applyNetwork(settings)
    // Even an older pending endpoint must not allow unidentified approvals on a team desktop.
    const useTeam = teamMode || requests.team
    if (team.value !== useTeam) clearInvitation()
    team.value = useTeam
    pending.value = requests.pending
    emit('members', requests.members)
    loadError.value = ''
    accessDenied.value = false
  } catch (cause) {
    if (readController !== controller) return
    emit('members', new Map())
    loadError.value = failure(cause)
    if (cause instanceof DeviceAdministrationAccessError) clearUnauthorizedState()
  } finally {
    if (readController === controller) {
      controller.abort()
      readController = undefined
      loading.value = false
      if (mounted && !document.hidden && !accessDenied.value) poll = setTimeout(refresh, 5_000)
    }
  }
}

function failure(cause: unknown): string {
  return cause instanceof Error && cause.message !== 'Failed to fetch' && cause.name !== 'TimeoutError'
    ? cause.message : t('Cannot reach Main’s device administration. Check the backend connection and retry.')
}

function clearUnauthorizedState() {
  accessDenied.value = true
  team.value = false
  emit('members', new Map())
  network.value = undefined
  pending.value = []
  approved.value = []
  clearInvitation()
  httpAcknowledged.value = false
}

async function mutate(name: string, run: (signal: AbortSignal) => Promise<void>) {
  if (action.value || loadError.value) return
  stopRead()
  const controller = new AbortController()
  actionController = controller
  action.value = name
  actionError.value = ''
  try {
    await run(AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]))
  } catch (cause) {
    if (actionController === controller) {
      if (props.inviteOnly) {
        clearInvitation()
        actionError.value = t('Could not create an invitation. Check your connection and ask Main to verify device access, then retry.')
      } else if (cause instanceof DeviceAdministrationAccessError) {
        clearUnauthorizedState()
        loadError.value = failure(cause)
      } else {
        actionError.value = t('{value1} The request may have reached Main; refresh before retrying.', { value1: failure(cause) })
      }
    }
  } finally {
    if (actionController === controller) {
      actionController = undefined
      action.value = ''
      emit('changed')
      if (!accessDenied.value) void refresh()
    }
  }
}

function cancelAction() {
  if (!actionController) return
  actionController.abort()
  actionController = undefined
  action.value = ''
  actionError.value = t('Stopped waiting. Main may still have applied the request. Refresh and check its state before retrying.')
  emit('changed')
  void refresh()
}

async function enableNetwork() {
  if (!canEnable.value) return
  await mutate('network', async signal => {
    const value = parseDeviceNetwork(await deviceAdminRequest(props.apiBase, '/nodes/v1/network', signal, 'PUT', {
      version: 1, enabled: true, host: host.value, port: port.value, allowInsecureLocalTransport: true,
      ...(network.value?.enableLoopbackListener ? { enableLoopbackListener: true } : {}),
    }))
    if (!signal.aborted) { applyNetwork(value); httpAcknowledged.value = false }
  })
}

async function setLoopback(enabled: boolean) {
  const settings = network.value
  if (settings?.state !== 'listening') return
  await mutate('loopback', async signal => {
    const value = parseDeviceNetwork(await deviceAdminRequest(props.apiBase, '/nodes/v1/network', signal, 'PUT', {
      version: 1, enabled: true, host: settings.host, port: settings.port,
      allowInsecureLocalTransport: settings.allowInsecureLocalTransport, enableLoopbackListener: enabled,
    }))
    if (!signal.aborted) applyNetwork(value)
  })
}

async function disableNetwork() {
  const settings = network.value
  if (!settings) return
  await mutate('disable', async signal => {
    const value = parseDeviceNetwork(await deviceAdminRequest(props.apiBase, '/nodes/v1/network', signal, 'PUT', {
      version: 1, enabled: false, host: settings.host, port: settings.port, allowInsecureLocalTransport: settings.allowInsecureLocalTransport,
      ...(settings.enableLoopbackListener ? { enableLoopbackListener: true } : {}),
    }))
    if (!signal.aborted) { applyNetwork(value); httpAcknowledged.value = false }
  })
}

async function requestInvitation(signal: AbortSignal) {
  if (props.inviteOnly && team.value) {
    const response = await deviceAdminRequest(props.apiBase, '/api/team/account/memberOffer', signal, 'POST', {})
    if (!response || typeof response !== 'object' || !('invitation' in response) || typeof response.invitation !== 'string'
      || !('expiresAt' in response)) throw new Error('Invalid invitation')
    const offer = decodeChildInvitation(response.invitation)
    if (offer.member?.kind !== 'new' || offer.expiresAt !== response.expiresAt) throw new Error('Invalid invitation')
    return { ...offer, member: offer.member }
  }
  // For device-only pairing, use Main's advertised address, never the Child's own host.
  const settings = props.inviteOnly ? parseDeviceNetwork(await deviceAdminRequest(props.apiBase, '/nodes/v1/network', signal)) : network.value
  if (settings?.state !== 'listening' || !settings.endpoint) throw new Error(t('Ask Main to enable device connections under Settings → Nodes first.'))
  signal.throwIfAborted()
  const offer = parseDeviceOffer(await deviceAdminRequest(props.apiBase, '/pair/v1/offers', signal, 'POST'), team.value)
  return { ...offer, endpoint: settings.endpoint }
}

async function createInvitation() {
  if (props.unavailable) return
  await mutate('invitation', async signal => {
    const { endpoint, ...offer } = await requestInvitation(signal)
    if (signal.aborted || props.unavailable) return
    invitationEndpoint.value = endpoint
    invitation.value = offer
    now.value = Date.now()
    copyStatus.value = ''
  })
}

async function rejectDevice(device: PendingDevice) {
  if (!team.value) return
  await mutate(`reject:${device.pendingId}`, async signal => {
    await rejectPendingDevice(props.apiBase, device, signal)
    if (!signal.aborted) pending.value = pending.value.filter(value => value.pendingId !== device.pendingId)
  })
}

async function approveDevice(device: PendingDevice, body: ReturnType<typeof deviceApprovalBody>) {
  await mutate(`approve:${device.pendingId}`, async signal => {
    const value = await deviceAdminRequest(props.apiBase, `/nodes/v1/pending/${encodeURIComponent(device.pendingId)}/approve`, signal, 'POST', body)
    validateDeviceApproval(value, device)
    if (!signal.aborted) {
      pending.value = pending.value.filter(value => value.pendingId !== device.pendingId)
      approved.value = [...approved.value.filter(value => value.nodeId !== device.nodeId), { nodeId: device.nodeId, displayName: device.displayName }]
    }
  })
}

function connection(nodeId: string) { return props.nodes.find(node => node.nodeId === nodeId)?.connection }
async function copy(value: string, label: string) {
  now.value = Date.now()
  if (!remaining.value || props.unavailable || loadError.value) return
  try {
    await navigator.clipboard.writeText(value)
    if (mounted) copyStatus.value = t('{label} copied.', { label: label })
  } catch {
    if (mounted) copyStatus.value = t('Could not copy {value1}. Open Manual transfer and select and copy the value instead.', { value1: label.toLowerCase() })
  }
}

function visibilityChanged() {
  now.value = Date.now()
  if (document.hidden) { stopRead(); cancelAction() }
  else void refresh()
}
function clearInvitation() {
  invitation.value = undefined
  invitationEndpoint.value = ''
  copyStatus.value = ''
}
watch(() => props.unavailable, blocked => {
  if (blocked) { cancelAction(); clearInvitation() }
})
defineExpose({ refresh })
watch(() => props.apiBase, () => {
  stopRead()
  cancelAction()
  team.value = teamMode
  showNetwork.value = false
  network.value = undefined
  pending.value = []
  approved.value = []
  clearInvitation()
  httpAcknowledged.value = false
  loadError.value = ''
  actionError.value = ''
  accessDenied.value = false
  void refresh()
})
onMounted(() => {
  mounted = true
  document.addEventListener('visibilitychange', visibilityChanged)
  clock = setInterval(() => { now.value = Date.now() }, 1_000)
  void refresh()
})
onUnmounted(() => {
  mounted = false
  stopRead()
  actionController?.abort()
  actionController = undefined
  clearInterval(clock)
  document.removeEventListener('visibilitychange', visibilityChanged)
})
</script>

<style scoped src="./node-access.css"></style>
<style scoped src="./device-administration.css"></style>

<style scoped>
.network-fields .ui-select {
  max-width: 100%; min-width: 0; min-height: 36px; padding: 0.35rem 0.5rem;
  border: 1px solid var(--c-control-border); border-radius: var(--radius-control);
  background: var(--c-bg-input); color: var(--c-text); font: inherit;
}
.network-fields .ui-select:is(:focus-visible, :has(:focus-visible)) { outline: 2px solid var(--c-blue); outline-offset: 3px; }
@media (max-width: 600px) {
  .network-fields .ui-select { min-height: 44px; font-size: 16px; }
}
</style>
