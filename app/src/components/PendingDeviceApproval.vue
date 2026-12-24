<template>
  <article class="pending-device" :aria-label="t('Verify {displayName}', { displayName: device.displayName })">
    <h3>{{ team ? t('Allow this computer to join?') : device.displayName }}</h3>
    <p>{{ t('Requested') }} {{ formatDateTime(new Date(device.requestedAt)) }} {{ t('· Node') }} <code>{{ device.nodeId }}</code></p>
    <p>{{ t('Compare this entire fingerprint with the one shown on the Child machine. A matching name or PIN is not enough.') }}</p>
    <dl class="request-facts">
      <div v-if="device.member">
        <dt>{{ t('Member') }}</dt>
        <dd><strong>{{ device.member.user }}</strong><span>{{ device.member.kind === 'new' ? t('New member') : t('Existing member') }}</span></dd>
      </div>
      <div v-if="team && device.invitedBy"><dt>{{ t('Invited by') }}</dt><dd><bdi>{{ device.invitedBy }}</bdi></dd></div>
      <div v-if="team"><dt>{{ t('Device') }}</dt><dd><bdi>{{ device.displayName }}</bdi><span>{{ t('Child') }}</span></dd></div>
      <div><dt>{{ t('Device identity fingerprint') }}</dt><dd class="fingerprint">{{ device.deviceIdentityFingerprint }}</dd></div>
    </dl>
    <p v-if="team && device.member?.kind === 'new'" class="device-hint">{{ t('This account can access all projects, read existing conversations and start new ones. Subscriptions do not limit access.') }}</p>
    <p v-if="unidentified" class="device-error">{{ t('No member identified. Reject this request and ask the applicant to pair again with a team invitation.') }}</p>
    <label v-if="!unidentified" class="consent">
      <input v-model="verified" type="checkbox" :disabled="disabled" />
      <span>{{ team ? t('I verified the applicant and matched the entire fingerprint on the Child.') : t('I checked the fingerprint on the Child and it matches exactly.') }}</span>
    </label>
    <label v-if="!unidentified" class="consent">
      <input v-model="consented" type="checkbox" :disabled="disabled" />
      <span>{{ t('I trust this device and authorize Main to run tasks and access workdirs through the capabilities configured on this Child. Commands run with the Child’s OS-account permissions; a workdir is not a sandbox.') }}</span>
    </label>
    <p v-if="!device.credentialId" class="device-error">{{ t('This request has no credential identity. Pair again from an updated Child.') }}</p>
    <div class="decision-actions">
      <button v-if="team" type="button" class="btn device-button" :disabled="disabled" @click="emit('reject', device)">
        {{ rejecting ? t('Rejecting…') : t('Reject request') }}
      </button>
      <button type="button" class="btn device-button primary" :disabled="disabled || unidentified || !verified || !consented || !device.credentialId" @click="approve">
        {{ busy ? t('Approving…') : t('Approve device') }}
      </button>
    </div>
  </article>
</template>

<script setup lang="ts">
import { t, formatDateTime } from '../i18n.ts'
import { computed, ref } from 'vue'
import { deviceApprovalBody, type PendingDevice } from './device-administration.ts'

const props = defineProps<{ device: PendingDevice; disabled: boolean; busy: boolean; team: boolean; rejecting: boolean }>()
const emit = defineEmits<{ reject: [device: PendingDevice]; approve: [device: PendingDevice, body: ReturnType<typeof deviceApprovalBody>] }>()
const unidentified = computed(() => props.team && !props.device.member)
const verified = ref(false)
const consented = ref(false)
function approve() {
  if (props.disabled || unidentified.value || !verified.value || !consented.value || !props.device.credentialId) return
  emit('approve', props.device, deviceApprovalBody(props.device, verified.value, consented.value, props.team))
  verified.value = false
  consented.value = false
}
</script>

<style scoped src="./device-administration.css"></style>
