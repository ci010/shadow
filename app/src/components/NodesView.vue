<template>
  <section class="nodes-page fade-in">
    <header class="nodes-heading">
      <component :is="embedded ? 'h2' : 'h1'" ref="heading" tabindex="-1">{{ t('Nodes') }}</component>
      <span v-if="loaded && activeNodes.length" class="counts">{{ t('{online} of {total} connected', { online: onlineCount, total: activeNodes.length }) }}</span>
      <span v-if="!canManage && !inviteOnly" class="counts">{{ t('Read only') }}</span>
      <span v-if="updatedAt && !error" class="updated">{{ t('Updated at {time}', { time: updatedAt }) }}</span>
      <button type="button" class="btn btn-sm ghost refresh" :disabled="loading" @click="refreshAll">
        <span class="i-lucide-refresh-cw" aria-hidden="true" />{{ error ? t('Retry') : t('Refresh') }}
      </button>
    </header>

    <RouterLink v-if="team.profile && !team.profile.completed" class="profile-link" :to="{ name: 'settings', params: { section: 'account' } }">
      <span class="i-lucide-user-round" aria-hidden="true" /><bdi>{{ team.user }}</bdi> · {{ t('Choose a display name') }}<span class="i-lucide-arrow-right" aria-hidden="true" />
    </RouterLink>
    <div class="nodes-group">
      <DeviceAdministration v-if="canManage || inviteOnly" ref="pairing" :key="String(inviteOnly)" :api-base="apiBase" :nodes="nodes"
        :invite-only="inviteOnly" :unavailable="inviteOnly && (!loaded || !!error)" embedded @changed="refresh" @members="members = $event" />
      <p v-if="error" class="inventory-error" role="alert">{{ error }}</p>
      <p v-else-if="loading && !loaded" class="inventory-status" role="status">{{ t('Loading devices…') }}</p>
      <p v-else-if="loaded && !activeNodes.length" class="inventory-status">{{ t('No active devices registered.') }}</p>
      <section v-if="removingNode" class="node-removal" aria-labelledby="node-removal-title">
        <h2 id="node-removal-title" ref="removalHeading" tabindex="-1">{{ t('Remove') }} {{ removingNode.displayName }}?</h2>
        <p>{{ t('This revokes trust and disconnects the device. Existing credentials will no longer reconnect; running remote tasks may be interrupted.') }}</p>
        <p>{{ t('Conversation history and files on Child are kept. Removing a device does not guarantee that commands already started on it have stopped.') }}</p>
        <p v-if="removalError" class="inventory-error" role="alert">{{ removalError }}</p>
        <div class="node-removal-actions">
          <button type="button" class="btn btn-sm" :disabled="removing" @click="cancelRemoval">{{ t('Cancel') }}</button>
          <button type="button" class="btn btn-sm remove-confirm" :disabled="removing" @click="removeDevice">{{ removing ? t('Removing…') : t('Remove device') }}</button>
        </div>
      </section>
      <p v-if="removalStatus" class="inventory-status" role="status">{{ removalStatus }}</p>
      <div class="node-admin-list" :aria-busy="loading">
        <article v-for="node in activeNodes" :key="node.nodeId" class="node-admin-row">
          <details class="node-info">
            <summary>
              <span class="machine-icon" :class="node.role === 'main' ? 'i-lucide-monitor' : 'i-lucide-laptop'" aria-hidden="true" />
              <span class="node-name">
                <span class="node-title"><bdi>{{ node.displayName }}</bdi><span v-if="node.nodeId === context.localNodeId" class="local-mark">{{ t('This machine') }}</span></span>
                <span class="node-meta">{{ node.role === 'main' ? t('Main') : t('Child') }}
                  <template v-if="node.occupancy"> · <span class="usage" :class="node.occupancy.state"><bdi>{{ usageLabel(node.occupancy) }}</bdi></span></template>
                  <template v-else-if="node.boundUser || members.has(node.nodeId)"> · {{ t('Linked account') }} <bdi>{{ memberLabel(node.boundUser || members.get(node.nodeId)!) }}</bdi></template>
                  <template v-else-if="node.implementationVersion"> · {{ t('Version') }} {{ node.implementationVersion }}</template>
                </span>
              </span>
              <span class="dir-count"><span class="i-lucide-folder" aria-hidden="true" />{{ t('{count} directories', { count: node.workdirs.length }, node.workdirs.length) }}</span>
              <span class="node-state" :class="node.connection"><span aria-hidden="true" />{{ connectionLabel(node.connection) }}</span>
              <span class="i-lucide-chevron-right disclosure" aria-hidden="true" />
            </summary>
            <div class="node-details">
              <dl class="node-facts">
                <div><dt>{{ t('Node ID') }}</dt><dd><code>{{ node.nodeId }}</code></dd></div>
                <div v-if="node.boundUser"><dt>{{ t('Linked account') }}</dt><dd><bdi>{{ memberLabel(node.boundUser) }}</bdi></dd></div>
                <div v-if="node.occupancy && node.occupancy.display !== 'unknown'"><dt>{{ t('Display') }}</dt><dd>{{ node.occupancy.display === 'headless' ? t('No display detected') : t('Display detected') }}</dd></div>
                <div v-if="node.occupancy?.observedAt"><dt>{{ t('Activity sample') }}</dt><dd>{{ formatDateTime(node.occupancy.observedAt) }}</dd></div>
                <div v-if="node.implementationVersion && (node.boundUser || members.has(node.nodeId))"><dt>{{ t('Version') }}</dt><dd>{{ node.implementationVersion }}</dd></div>
                <div v-if="node.lastSeen"><dt>{{ t('Last seen') }}</dt><dd>{{ formatDateTime(node.lastSeen) }}</dd></div>
                <div v-if="node.support.operations.length"><dt>{{ t('Device operations') }}</dt><dd><code>{{ node.support.operations.join(' · ') }}</code></dd></div>
              </dl>
              <details v-if="node.workdirs.length" class="node-capabilities">
                <summary>{{ t('Directories') }} · {{ node.workdirs.length }}</summary>
                <ul>
                  <li v-for="resource in node.workdirs" :key="resource.workdirId" class="capability-row">
                    <div class="capability-top"><strong>{{ resource.displayName }}</strong><code>{{ resource.workdirId }}</code>
                      <span :class="workdirAvailability(node, resource)">{{ availabilityLabel(workdirAvailability(node, resource)) }}</span>
                    </div>
                    <code v-if="resource.displayPath">{{ resource.displayPath }}</code>
                    <p>{{ t('Supported operations') }} <code>{{ resource.support.operations.join(' · ') }}</code></p>
                    <p v-if="resource.support.shell">{{ t('Available shells') }} <code>{{ resource.support.shell.shells.join(' · ') }}</code></p>
                  </li>
                </ul>
              </details>
              <p v-else>{{ t('No directories advertised.') }}</p>
              <p>{{ t('Support is not project permission. Select a registered project folder to use a directory.') }}</p>
              <p v-if="canManage && team.legacyChildren.some(child => child.node === node.nodeId && child.user === node.boundUser)">{{ t('This computer kept the original account. To change it, remove the device here, then pair again using an invitation from the new account.') }}</p>
              <button v-if="canManage && node.role === 'child' && node.nodeId !== context.localNodeId" type="button" class="btn btn-sm remove"
                :disabled="!!removingNode || !!error" :aria-label="t('Remove {displayName}', { displayName: node.displayName })" @click="confirmRemoval(node)">{{ t('Remove device…') }}</button>
            </div>
          </details>
          <p v-if="node.executionProtocol === 'upgrade-required'" class="inventory-error">{{ t('This device uses an incompatible execution protocol. Update Main and the device, then retry. No local folder was used.') }}</p>
        </article>
      </div>
      <details v-if="removedNodes.length" class="removed-devices">
        <summary>{{ t('Removed devices (') }}{{ removedNodes.length }})</summary>
        <p>{{ t('Trust revoked. Old credentials cannot reconnect. History and Child files are retained.') }}</p>
        <ul>
          <li v-for="node in removedNodes" :key="node.nodeId">
            <strong>{{ node.displayName }}</strong>
            <span>{{ t('Removed') }}</span>
            <code class="break-value">{{ node.nodeId }}</code>
          </li>
        </ul>
      </details>
    </div>
    <div class="nodes-group secondary-settings">
      <MobileAdministration v-if="canManage" ref="phone" :key="apiBase" :api-base="apiBase" />
      <DesktopRoleSettings compact />
    </div>
  </section>
</template>

<script setup lang="ts">
import { t, formatDateTime } from '../i18n.ts'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { desktopTeam, memberLabel, team, teamMode } from '../team.ts'
import { useInstallationContext } from '../composables/useInstallationContext.ts'
import { workdirAvailability, fetchNodeInventory, type NodeInventoryEntry } from '../node-inventory.ts'
import DesktopRoleSettings from './DesktopRoleSettings.vue'
import MobileAdministration from './MobileAdministration.vue'
import DeviceAdministration from './DeviceAdministration.vue'
import { canAdministerDevices, canInviteDevices, revokeDevice } from './device-administration.ts'

const props = defineProps<{ apiBase: string; embedded?: boolean }>()
const context = useInstallationContext()
const canManage = computed(() => canAdministerDevices(context.value))
const inviteOnly = computed(() => context.value.mode === 'child' && canInviteDevices(context.value)
  && (!teamMode || desktopTeam.role === 'child'))
const pairing = ref<InstanceType<typeof DeviceAdministration>>()
const phone = ref<InstanceType<typeof MobileAdministration>>()
function refreshAll() {
  void pairing.value?.refresh?.()
  void phone.value?.refresh?.()
  return refresh()
}
const members = ref(new Map<string, string>())
const nodes = ref<readonly NodeInventoryEntry[]>([])
const activeNodes = computed(() => nodes.value.filter(node => node.connection !== 'revoked'))
const onlineCount = computed(() => activeNodes.value.filter(node => node.connection === 'connected').length)
const removedNodes = computed(() => nodes.value.filter(node => node.connection === 'revoked'))
const removingNode = ref<NodeInventoryEntry>()
const removing = ref(false)
const removalError = ref('')
const removalStatus = ref('')
const heading = ref<HTMLElement>()
const removalHeading = ref<HTMLElement>()
let removalController: AbortController | undefined
const loading = ref(false)
const loaded = ref(false)
const error = ref('')
const updatedAt = ref('')
let controller: AbortController | undefined
let timer: ReturnType<typeof setTimeout> | undefined
let mounted = false

async function confirmRemoval(node: NodeInventoryEntry) {
  removingNode.value = node
  removalError.value = ''
  removalStatus.value = ''
  await nextTick()
  removalHeading.value?.focus()
}

function cancelRemoval() {
  removingNode.value = undefined
  removalError.value = ''
  heading.value?.focus()
}

async function removeDevice() {
  const node = removingNode.value
  if (!node || removing.value || !canManage.value) return
  const current = new AbortController()
  removalController = current
  removing.value = true
  removalError.value = ''
  stop()
  try {
    await revokeDevice(props.apiBase, node.nodeId, AbortSignal.any([current.signal, AbortSignal.timeout(15_000)]))
    if (removalController !== current) return
    nodes.value = nodes.value.map(value => value.nodeId === node.nodeId ? { ...value, connection: 'revoked', workdirs: [], capabilities: [] } : value)
    removalStatus.value = t('{displayName} removed. History and Child files were kept.', { displayName: node.displayName })
    cancelRemoval()
  } catch (cause) {
    if (removalController === current) removalError.value = t('{value1} Main may have received the request; retry to confirm removal.', { value1: cause instanceof Error ? cause.message : t('Device removal failed.') })
  } finally {
    if (removalController === current) {
      removalController = undefined
      removing.value = false
      void refresh()
    }
  }
}

function stop() {
  clearTimeout(timer)
  controller?.abort()
  controller = undefined
  loading.value = false
}

async function refresh() {
  stop()
  if (!mounted || document.hidden || removing.value) return
  const current = new AbortController()
  controller = current
  loading.value = true
  try {
    const result = await fetchNodeInventory(props.apiBase, context.value.mainWorkspace ? 'main' : context.value.mode, AbortSignal.any([current.signal, AbortSignal.timeout(10_000)]))
    if (controller !== current) return
    nodes.value = result.nodes
    loaded.value = true
    error.value = ''
    updatedAt.value = formatDateTime(new Date(), { hour: 'numeric', minute: '2-digit', second: '2-digit' })
  } catch (cause) {
    if (controller !== current) return
    nodes.value = []
    loaded.value = false
    error.value = cause instanceof Error && cause.message !== 'Failed to fetch' && cause.name !== 'TimeoutError'
      ? cause.message : t('Cannot reach the device inventory. Check the backend connection and retry.')
  } finally {
    if (controller === current) {
      controller = undefined
      loading.value = false
      if (mounted && !document.hidden) timer = setTimeout(refresh, 5_000)
    }
  }
}

function visibilityChanged() {
  if (document.hidden) stop()
  else void refresh()
}

watch(() => [props.apiBase, context.value.mode, canManage.value], () => {
  members.value.clear()
  removalController?.abort()
  removalController = undefined
  removing.value = false
  removingNode.value = undefined
  removalError.value = ''
  removalStatus.value = ''
  nodes.value = []
  loaded.value = false
  error.value = ''
  void refresh()
})
onMounted(() => {
  mounted = true
  document.addEventListener('visibilitychange', visibilityChanged)
  void refresh()
})
onUnmounted(() => {
  mounted = false
  removalController?.abort()
  removalController = undefined
  stop()
  document.removeEventListener('visibilitychange', visibilityChanged)
})

function usageLabel(usage: NonNullable<NodeInventoryEntry['occupancy']>): string {
  if (usage.state === 'locked') return t('Screen locked')
  if (usage.state === 'idle') return t('Device idle')
  if (usage.state === 'unknown') return t('Activity unknown')
  return usage.occupiedBy.length ? t('In use by {user}', { user: usage.occupiedBy.map(memberLabel).join(', ') }) : t('In use')
}

function connectionLabel(connection: NodeInventoryEntry['connection']): string {
  if (connection === 'offline') return t('Offline')
  if (connection === 'revoked') return t('Revoked')
  return t('Connected')
}

function availabilityLabel(availability: ReturnType<typeof workdirAvailability>): string {
  if (availability === 'online') return t('Online')
  if (availability === 'revoked') return t('Revoked')
  return t('Unavailable')
}
</script>

<style scoped>
.nodes-page { color: var(--c-text); container: nodes / inline-size; font-size: 13px; line-height: 1.55; overflow-wrap: anywhere; }
h1, h2, p, dl, dd, ul { margin: 0; }
.nodes-heading { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; min-height: 36px; }
.nodes-heading :is(h1, h2) { font-size: 17px; font-weight: 600; }
.nodes-heading .counts, .updated { color: var(--c-text-secondary); font-size: 12px; font-variant-numeric: tabular-nums; }
.updated { margin-left: auto; color: var(--c-text-muted); }
.refresh { border-color: transparent; color: var(--c-text-secondary); }
.refresh span, .dir-count span { width: 14px; height: 14px; }
.nodes-heading :not(.updated) + .refresh { margin-left: auto; }
.nodes-group { background: var(--c-bg-card); border: 1px solid var(--c-border); }
.secondary-settings { margin-top: 24px; }
.secondary-settings:not(:has(> section)) { display: none; }
.secondary-settings > section + section, .node-admin-row + .node-admin-row, .device-administration ~ .node-admin-list:not(:empty), .removed-devices { border-top: 1px solid var(--c-border); }
.node-info > summary { display: grid; grid-template-columns: 22px minmax(0, 1fr) minmax(120px, 21%) minmax(95px, 15%) 16px; gap: 12px; padding: 14px 18px; align-items: center; list-style: none; cursor: pointer; }
.node-info > summary::-webkit-details-marker { display: none; }
.node-info > summary:hover, .node-info[open] > summary { background: var(--c-bg-soft); }
summary { cursor: pointer; }
summary:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
.machine-icon { width: 20px; height: 20px; color: var(--c-text-secondary); }
.profile-link { display: flex; align-items: center; gap: 8px; padding: 10px 16px; background: var(--c-info-bg); color: var(--c-primary); font-size: 13px; }
.profile-link:hover { text-decoration: underline; }
.node-name { display: grid; min-width: 0; gap: 3px; overflow-wrap: anywhere; }
.usage.active { color: var(--c-text); font-weight: 500; }
.node-title, .dir-count, .node-state { display: flex; align-items: center; gap: 8px; }
.node-title { flex-wrap: wrap; font-size: 14px; font-weight: 600; line-height: 20px; }
.local-mark { color: var(--c-text-secondary); border: 1px solid var(--c-border); font-size: 11px; line-height: 16px; font-weight: 500; padding: 0 5px; }
.node-meta, .dir-count, .node-state { color: var(--c-text-secondary); font-size: 12px; font-variant-numeric: tabular-nums; }
.node-state span { width: 7px; height: 7px; background: currentColor; }
.node-state.connected, .online { color: var(--c-success); }
.disclosure { width: 16px; height: 16px; color: var(--c-text-muted); }
.node-info[open] .disclosure { transform: rotate(90deg); }
.node-details { display: grid; gap: 8px; padding: 14px 18px 16px 52px; color: var(--c-text-secondary); font-size: 12px; }
.node-facts { display: grid; gap: 6px; }
.node-facts > div { display: grid; grid-template-columns: minmax(80px, 18%) minmax(0, 1fr); gap: 10px; }
.node-facts dd, .capability-top strong { color: var(--c-text); }
code { font: 12px/1.6 var(--font-mono, 'IBM Plex Mono', monospace); user-select: text; }
.node-capabilities, .removed-devices { font-size: 13px; color: var(--c-text-secondary); }
.node-capabilities summary, .removed-devices summary { padding-block: 7px; color: var(--c-text); font-weight: 500; }
.removed-devices { padding: 6px 18px; }
ul { padding: 0; list-style: none; }
.capability-row, .removed-devices li { border-top: 1px solid var(--c-border-soft); padding: 10px 0; font-size: 12px; }
.capability-top, .removed-devices li { display: flex; align-items: baseline; gap: 4px 10px; flex-wrap: wrap; }
.capability-top span { margin-left: auto; }
.inventory-status, .inventory-error, .node-removal { padding: 14px 18px; color: var(--c-text-secondary); }
.node-removal { background: var(--c-bg-soft); display: grid; gap: 8px; }
.node-removal h2 { font-size: 14px; color: var(--c-text); }
.node-removal-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.inventory-error, .remove, .remove-confirm { color: var(--c-error); }
.remove { justify-self: start; }
@container nodes (max-width: 560px) {
  .node-info > summary { grid-template-columns: 20px minmax(0, 1fr) auto 16px; gap: 4px 8px; padding: 12px; }
  .dir-count { grid-column: 2; grid-row: 2; }
  .node-state { grid-area: 1 / 3; }
  .disclosure { grid-area: 1 / 4; }
  .node-details { padding: 12px; }
  .node-facts > div { grid-template-columns: minmax(0, 1fr); gap: 0; }
  .updated { display: none; }
  .refresh { margin-left: auto; }
  .nodes-page .btn, .node-capabilities summary, .removed-devices summary { min-height: 44px; }
}
@media (pointer: coarse) { .node-capabilities summary, .removed-devices summary { min-height: 44px; } }
</style>