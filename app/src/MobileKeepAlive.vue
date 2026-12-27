<template>
  <div v-if="session.credentials()?.target">
    <label for="mobile-keepalive">{{ t('Background connection limit') }}</label>
    <select id="mobile-keepalive" :value="keepAliveMs" aria-describedby="mobile-keepalive-help"
      @change="setKeepAliveMs(Number(($event.target as HTMLSelectElement).value))">
      <option v-for="{ ms, label } in keepAliveChoices" :key="ms" :value="ms">{{ t(label) }}</option>
    </select>
    <p id="mobile-keepalive-help">{{ t('Applies next time this app goes into the background. The system may close the connection sooner.') }}</p>
    <template v-if="service">
      <label class="service">
        <input id="mobile-residency" type="checkbox" role="switch" aria-describedby="mobile-service-help"
          :checked="service.active.value" :disabled="!keepAliveMs || service.pending.value"
          @click.prevent="service.toggle()">
        {{ t('Keep this chat connected on Android') }}
      </label>
      <p id="mobile-service-help">{{ t('Shows a service notification and uses more battery. The background limit still applies.') }}</p>
      <p v-if="service.failed.value" role="alert">{{ t('Could not confirm the service. Check notification settings and try again.') }}</p>
    </template>
  </div>
</template>

<script setup lang="ts">
import { t } from './i18n.ts'
import type { MobileSession } from './mobile-client.ts'
import { keepAliveChoices, keepAliveMs, setKeepAliveMs } from './mobile-keepalive.ts'
import { mobileResidency } from './mobile-residency.ts'

const props = defineProps<{ session: MobileSession }>()
const service = mobileResidency(props.session)
</script>

<style scoped>
label { font-size: 14px; font-weight: 600; }
select { width: 100%; min-height: 48px; margin: 6px 0; padding: 0 10px; border: 1px solid var(--c-control-border); background: var(--c-bg-input); color: var(--c-text); font-size: 16px; }
.service { display: flex; gap: 10px; align-items: center; min-height: 48px; }
input { flex: none; width: 18px; height: 18px; margin: 0; accent-color: var(--c-primary-bg); }
p { margin: 0 0 10px; font-size: 13px; line-height: 1.6; color: var(--c-text-secondary); overflow-wrap: anywhere; }
p[role=alert] { color: var(--c-warn); }
</style>
