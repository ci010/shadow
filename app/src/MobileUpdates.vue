<template>
  <section v-if="updates" class="mobile-updates" :aria-label="t('App updates')">
    <strong>{{ t('App updates') }}</strong>
    <span v-if="status">{{ t('Version {version}', { version: status.version }) }}</span>
    <label v-if="status">
      <input type="checkbox" role="switch" :checked="status.automatic" :disabled="saving"
        @change="setAutomatic($event.target as HTMLInputElement)">
      {{ t('Check for updates on startup') }}
    </label>
    <p v-if="failed" role="alert">{{ t('Could not access update settings. Try again.') }}</p>
    <button v-if="failed && !status" type="button" @click="load">{{ t('Retry') }}</button>
    <button type="button" @click="check">{{ t('Check for updates') }}</button>
  </section>
</template>

<script setup lang="ts">
import { inject, onMounted, ref } from 'vue'
import { t } from './i18n.ts'
import { mobileUpdatesKey, type ShadowUpdates } from './mobile-updates.ts'

const updates = inject(mobileUpdatesKey, null)
const status = ref<Awaited<ReturnType<ShadowUpdates['status']>>>()
const saving = ref(false)
const failed = ref(false)

async function load() {
  failed.value = false
  try {
    status.value = await updates?.status()
  } catch {
    failed.value = true
  }
}
onMounted(load)

async function setAutomatic(input: HTMLInputElement) {
  if (!updates || !status.value || saving.value) return
  const enabled = input.checked
  saving.value = true
  failed.value = false
  try {
    await updates.setAutomatic({ enabled })
    status.value.automatic = enabled
  } catch {
    input.checked = status.value.automatic
    failed.value = true
  } finally {
    saving.value = false
  }
}

async function check() {
  // Native UI owns the check result and download prompt.
  if (status.value) failed.value = false
  try {
    await updates?.check()
  } catch {
    failed.value = true
  }
}
</script>

<style scoped>
.mobile-updates { margin-top: 20px; padding-top: 16px; border-top: 1px solid var(--c-border); font-size: 14px; }
span { display: block; margin-top: 4px; color: var(--c-text-secondary); overflow-wrap: anywhere; }
label { display: flex; align-items: center; gap: 10px; min-height: 48px; }
input { flex: none; width: 18px; height: 48px; accent-color: var(--c-primary); }
button { min-height: 48px; margin-top: 4px; padding: 10px 14px; border: 1px solid var(--c-border-soft); border-radius: var(--radius-control); background: var(--c-bg-card); color: var(--c-text); font: inherit; }
button:hover { background: var(--c-bg-muted); }
button:focus-visible, input:focus-visible { outline: 2px solid var(--c-primary); outline-offset: 3px; }
p { color: var(--c-error); }
</style>
