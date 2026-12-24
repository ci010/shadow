<template>
  <section class="account" :aria-label="t('Account and devices')">
    <p v-if="detached" role="status">{{ t('Personal link removed. Ask Main to reconnect this computer.') }}</p>
    <p v-else-if="!panel && error === 'request'" role="alert">{{ t('Account request failed. Please try again.') }} <button class="btn" @click="load">{{ t('Retry') }}</button></p>
    <p v-else-if="!status" role="status">{{ t('Loading…') }}</p>
    <template v-if="status">
      <header class="surface profile" :class="{ highlight: team.profile && !team.profile.completed }">
        <div class="row">
          <MemberAvatar :user="status.user" :size="40" />
          <div class="detail">
            <h2>{{ team.profile && !team.profile.completed ? t('Choose a display name') : displayNameFor(status.user) }}</h2>
            <p><template v-if="team.profile && (!team.profile.completed || team.profile.displayName !== status.user)">{{ t('Sign-in ID') }}: <bdi>{{ status.user }}</bdi>{{ local ? ' · ' : '' }}</template>{{ local?.label }}</p>
          </div>
          <button v-if="team.profile?.completed && !editing" class="btn" :disabled="busy" @click="editProfile(true)">{{ t('Edit display name') }}</button>
          <button v-if="!desktopTeam.role" class="btn ghost" :disabled="busy" @click="logout">{{ t('Sign out') }}</button>
        </div>
        <form v-if="team.profile && (!team.profile.completed || editing)" class="profile-form" @submit.prevent="saveProfile">
          <div class="entry">
            <UiInput v-model="draft" :aria-label="t('Display name')" :aria-invalid="invalidName" aria-describedby="profile-note" autocomplete="nickname" :placeholder="status.user" :disabled="busy" />
            <button v-if="editing" type="button" class="btn" :disabled="busy" @click="editProfile(false)">{{ t('Cancel') }}</button>
            <button class="btn primary" :disabled="busy || invalidName">{{ t('Save') }}</button>
          </div>
          <p id="profile-note">{{ t('Leave blank to use {user}. Your sign-in ID stays the same.', { user: status.user }) }}</p>
          <p v-if="invalidName" role="alert">{{ t('Use up to 32 visible characters.') }}</p>
          <p v-else-if="error === 'profile'" role="alert">{{ t('Could not save. Try another display name or retry.') }}</p>
        </form>
      </header>
      <template v-if="desktopTeam.role === 'main' && team.portalUsers.length">
        <h3 class="heading">{{ t('Portal accounts awaiting access') }}</h3>
        <div class="surface">
          <p class="row warn">{{ t('These accounts cannot open the workbench yet. Review sharing before granting access.') }}</p>
          <div v-for="user in team.portalUsers" :key="user" class="row">
            <strong class="detail"><bdi>{{ user }}</bdi></strong>
            <button class="btn" :aria-label="`${t('Review access')} · ${user}`" :disabled="busy" @click="open({ kind: 'admit', user })">{{ t('Review access') }}</button>
          </div>
        </div>
      </template>
      <div class="heading">
        <h3>{{ t('Linked devices') }} <small>{{ status.devices.length }}</small></h3>
        <button class="btn primary" :disabled="busy" @click="open({ kind: 'add' })"><span class="i-lucide-monitor-smartphone" />{{ t('Add device') }}</button>
      </div>
      <p v-if="approved" role="status" class="success">{{ t('Sign-in approved.') }}</p>
      <div class="surface">
        <div v-for="device in status.devices" :key="device.id" class="row">
          <span class="icon" :class="device.kind === 'browser' ? 'i-lucide-globe' : 'i-lucide-monitor'" aria-hidden="true" />
          <div class="detail"><strong>{{ device.label }}</strong>
            <p>{{ device.kind === 'browser' ? t('Browser') : device.kind === 'child' ? t('Child') : t('Main') }}
              <span v-if="device.current" class="success"><span class="i-lucide-circle-check" /> {{ t('Current device') }}</span>
            </p>
          </div>
          <button v-if="device.kind !== 'main'" class="btn ghost" :aria-label="`${t('Unlink')} · ${device.label}`" :disabled="busy" @click="open({ kind: 'unlink', device })">{{ t('Unlink') }}</button>
        </div>
        <p v-if="!status.devices.length" class="row">{{ t('No linked devices.') }}</p>
      </div>
      <h3 class="heading">{{ t('Account recovery') }}</h3>
      <div class="surface">
        <div class="row">
          <span class="icon i-lucide-key-round" aria-hidden="true" />
          <div class="detail"><strong>{{ t('One-time recovery code (optional)') }}</strong>
            <p>{{ t('If you lose access to all your devices, sign in with your username and recovery code.') }}</p>
          </div>
          <button class="btn recovery" :disabled="busy" @click="open({ kind: 'rotate' })">{{ status.hasRecovery ? t('Replace recovery code') : t('Generate recovery code') }}</button>
        </div>
        <div class="row"><span class="icon i-lucide-user-round-check" aria-hidden="true" /><p>{{ t('Without a code, contact your team administrator to verify your identity.') }}</p></div>
      </div>
    </template>
    <Teleport to="body">
      <dialog ref="dialog" aria-labelledby="device-action-title" @cancel.prevent="close" @keydown.stop>
        <template v-if="panel">
          <template v-if="panel.kind === 'add' || panel.kind === 'expired'">
            <h2 id="device-action-title">{{ t('Add device') }}</h2>
            <form v-if="panel.kind === 'add'" @submit.prevent="lookup">
              <h3>{{ t('Add browser') }}</h3>
              <p>{{ browserUrl ? t('Open {url} in the new browser and enter its 8-digit code here.', { url: browserUrl }) : t('Main has not configured a web address. Browser linking is unavailable.') }}</p>
              <div class="entry">
                <UiInput v-model="code" autofocus :disabled="busy || !browserUrl" :aria-label="t('Confirmation code')" inputmode="numeric" autocomplete="off" placeholder="0000 0000" maxlength="16" />
                <button class="btn primary" :disabled="busy || !canReview">{{ t('Review device') }}</button>
              </div>
              <p v-if="error === 'lookup'" role="alert">{{ t('Could not verify the code. Check it or request a new one.') }}</p>
            </form>
            <p v-else role="alert">{{ t('Invitation expired. Generate a new one.') }}</p>
            <h3>{{ t('New computer (Child)') }}</h3>
            <p v-if="status?.childAvailable === false">{{ t('Ask Main to enable device connections under Settings → Nodes first.') }}</p>
            <p v-else>{{ t('Transfer the invitation privately. The new computer must grant local access and Main must give final approval.') }}</p>
            <button class="btn" :disabled="busy || status?.childAvailable === false" @click="offer">{{ t('Generate Child invitation') }}</button>
          </template>
          <template v-else-if="panel.kind === 'admit'">
            <h2 id="device-action-title">{{ t('Grant workbench access?') }}</h2>
            <strong><bdi>{{ panel.user }}</bdi></strong>
            <p>{{ t('This account can access all projects, read existing conversations and start new ones. Subscriptions do not limit access.') }}</p>
          </template>
          <template v-else-if="panel.kind === 'review'">
            <h2 id="device-action-title">{{ t('Allow this device to sign in?') }}</h2>
            <p>{{ t('Check the name and code. Only allow a device you are using.') }}</p>
            <dl>
              <div><dt>{{ t('New device') }}</dt><dd>{{ panel.device.label }}</dd></div>
              <div><dt>{{ t('Confirmation code') }}</dt><dd class="digits">{{ panel.code.slice(0, 4) }} {{ panel.code.slice(4) }}</dd></div>
            </dl>
          </template>
          <template v-else-if="panel.kind === 'unlink'">
            <h2 id="device-action-title">{{ t('Unlink this device?') }}</h2>
            <strong>{{ panel.device.label }}</strong>
            <p>{{ panel.device.kind === 'child' ? t('This removes your personal link only. It does not revoke the Child execution node.')
              : panel.device.current ? t('This browser will sign out and lose its local sign-in key.') : t('This browser will need to be linked again to sign in.') }}</p>
          </template>
          <template v-else-if="panel.kind === 'rotate'">
            <h2 id="device-action-title">{{ status?.hasRecovery ? t('Replace recovery code') : t('Generate recovery code') }}</h2>
            <p v-if="status?.hasRecovery" class="warn">{{ t('Your old recovery code will stop working immediately.') }}</p>
            <p>{{ t('Save this code privately. It will not be shown again.') }}</p>
          </template>
          <template v-else-if="panel.kind === 'offer' || panel.kind === 'recovery'">
            <h2 id="device-action-title">{{ panel.kind === 'offer' ? t('New computer (Child)') : t('One-time recovery code (optional)') }}</h2>
            <p v-if="panel.kind === 'offer'">{{ t('Transfer the invitation privately. The new computer must grant local access and Main must give final approval.') }} {{ t('Invitation expires at {time}.', { time: formatDateTime(panel.expiresAt) }) }}</p>
            <p v-else>{{ t('Save this code privately. It will not be shown again.') }}</p>
            <code dir="ltr">{{ panel.value }}</code>
            <p v-if="copyState === 'failed'" role="alert">{{ t('Could not copy. Select and copy the text manually.') }}</p>
          </template>
          <p v-if="error === 'request'" role="alert">{{ t('Account request failed. Please try again.') }}</p>
          <footer>
            <button v-if="panel.kind === 'offer' || panel.kind === 'recovery'" class="btn" @click="copy">{{ copyState === 'copied' ? t('Copied') : t('Copy') }}</button>
            <button class="btn" :disabled="busy" @click="close">{{ panel.kind === 'recovery' ? t('I saved it') : panel.kind === 'offer' ? t('Done') : t('Cancel') }}</button>
            <button v-if="panel.kind === 'admit'" class="btn primary" :disabled="busy" @click="confirm">{{ t('Grant access') }}</button>
            <button v-if="panel.kind === 'review' || panel.kind === 'unlink' || panel.kind === 'rotate'" class="btn" :class="panel.kind === 'unlink' ? 'danger' : 'primary'" :disabled="busy" @click="confirm">
              {{ panel.kind === 'review' ? t('Allow sign-in') : panel.kind === 'unlink' ? t('Unlink') : status?.hasRecovery ? t('Replace recovery code') : t('Generate recovery code') }}
            </button>
          </footer>
        </template>
      </dialog>
    </Teleport>
  </section>
</template>
<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { formatDateTime, t } from '../i18n.ts'
import { identityAction } from '../identity-client.ts'
import { desktopTeam, displayNameFor, loadTeam, team } from '../team.ts'
import { useAccountDevices } from '../account-devices.ts'
import MemberAvatar from './MemberAvatar.vue'
import UiInput from './UiInput.vue'

const route = useRoute()
const router = useRouter()
const dialog = ref<HTMLDialogElement>()
const copyState = ref<'copied' | 'failed'>()
const { status, panel, busy, error, approved, detached, code, canReview, browserUrl, open, lookup, confirm, offer, close, load, logout,
  editing, draft, invalidName, editProfile, saveProfile } =
  useAccountDevices(async (action, data) => {
    const result = await identityAction(action, data)
    if (desktopTeam.role === 'main' && (action === 'status' || action === 'admit')) {
      // Portal redemptions can happen after desktop startup. A failed refresh
      // must not make a successful admission look like a failed operation.
      try { await loadTeam() } catch { team.portalUsers = [] }
    }
    return result
  }, team.user, desktopTeam.role, location.origin)
const local = computed(() => status.value?.devices.find(device => device.current))
onMounted(load)
watch(() => route.name === 'settings' && route.params.section === 'account' && route.query.add === '1' && status.value && !busy.value, add => {
  if (!add) return
  open({ kind: 'add' })
  const query = { ...route.query }
  delete query.add
  void router.replace({ query })
})
watch(panel, next => {
  copyState.value = undefined
  if (!next) dialog.value?.close()
  else if (!dialog.value?.open) dialog.value?.showModal()
  else dialog.value.querySelector<HTMLButtonElement>('footer button')?.focus()
}, { flush: 'post' })
async function copy() {
  const current = panel.value
  if (current?.kind !== 'offer' && current?.kind !== 'recovery') return
  try {
    await navigator.clipboard.writeText(current.value)
    if (panel.value === current) copyState.value = 'copied'
  } catch { if (panel.value === current) copyState.value = 'failed' }
}
</script>
<style scoped>
.account, dialog { font-size: 14px; color: var(--c-text); overflow-wrap: anywhere; line-height: 1.5; }
.account { container-type: inline-size; }
.surface, dialog { border: 1px solid var(--c-border); background: var(--c-bg-card); }
.row, .heading, .entry, footer, dl div { display: flex; align-items: center; gap: 12px; }
.row { padding: 14px 20px; }
.row + .row { border-top: 1px solid var(--c-border-soft); }
.detail { flex: 1; min-width: 0; }
.icon { flex: none; color: var(--c-text-secondary); font-size: 19px; }
h2, h3, p, dd { margin: 0; }
h2 { font-size: 17px; }
h3 { font-size: 15px; }
.heading { margin: 26px 0 12px; justify-content: space-between; flex-wrap: wrap; }
p, small { font-size: 13px; color: var(--c-text-secondary); font-weight: 400; }
.detail p { margin-top: 3px; }
.success { color: var(--c-success); }
.detail .success, small { margin-left: 8px; }
.warn { color: var(--c-warn); }
[role=alert], .danger { color: var(--c-error); }
dialog { width: min(440px, 100vw - 24px); box-sizing: border-box; padding: 24px; max-height: calc(100dvh - 32px); box-shadow: 0 8px 24px var(--c-shadow); }
dialog::backdrop { background: rgb(0 0 0 / 30%); }
dialog h2 { margin-bottom: 16px; }
dialog h3 { margin-top: 16px; }
dialog p { margin: 10px 0; }
dialog form { border-bottom: 1px solid var(--c-border); padding-bottom: 16px; }
.profile.highlight { background: var(--c-info-bg); border-color: var(--c-selection-border); }
.highlight h2 { color: var(--c-info); }
.profile .row { flex-wrap: wrap; }
.profile .detail { flex-basis: 140px; }
.profile-form { padding: 0 20px 16px; }
.profile-form p { margin-top: 6px; }
.profile-form input { font: inherit; letter-spacing: normal; }
.profile-form input::placeholder { color: var(--c-text-muted); }
@container (max-width: 500px) {
  .profile-form { padding: 0 12px 12px; }
  .profile-form input { font-size: 16px; }
}
.entry, footer { flex-wrap: wrap; gap: 8px; }
input { min-width: 0; flex: 1 1 130px; padding: 6px 10px; color: var(--c-text); background: var(--c-bg-input); border: 1px solid var(--c-control-border); }
input, .digits { font: 18px/1.4 monospace; letter-spacing: .06em; }
dl div { padding: 14px 0; border-bottom: 1px solid var(--c-border); justify-content: space-between; }
dd { text-align: right; font-weight: 600; }
code { display: block; user-select: all; padding: 12px; max-height: 24dvh; overflow: auto; background: var(--c-bg-muted); white-space: pre-wrap; }
footer { justify-content: flex-end; margin-top: 24px; }
@container (max-width: 500px) {
  .row { gap: 10px; padding: 12px; }
  .row .btn { padding-inline: 6px; }
  .recovery { max-width: 34%; }
}
@media (max-width: 700px) {
  dialog { padding: 18px; }
  .btn, input { min-height: 44px; box-sizing: border-box; }
}
</style>
