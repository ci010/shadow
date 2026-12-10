<template>
  <section class="provider-availability-settings">
    <h2>{{ t('Providers') }}</h2>
    <p class="settings-help">{{ t('Disable a configured provider to hide its models and stop routing requests to it across projects. Saved credentials are kept.') }}</p>
    <p v-if="loading" role="status">{{ t('Loading providers...') }}</p>
    <p v-if="error" class="settings-error" role="alert">
      {{ error }} <button type="button" class="btn" :disabled="loading || savingId !== ''" @click="load">{{ t('Reload providers') }}</button>
    </p>
    <p v-else-if="!loading && !providers.length" class="settings-help">{{ t('No providers configured yet.') }}</p>
    <ul v-else-if="providers.length" class="provider-toggle-list">
      <li v-for="item in providers" :key="item.id" class="provider-toggle-row">
        <label class="settings-checkbox">
          <input
            type="checkbox"
            :checked="!item.disabled"
            :disabled="loading || savingId === item.id"
            @change="toggle(item, !($event.target as HTMLInputElement).checked)"
          />
          <span class="provider-toggle-name">{{ item.name || item.id }}</span>
          <span v-if="item.name && item.name !== item.id" class="provider-toggle-meta">{{ item.id }}</span>
          <span class="provider-toggle-status">{{ item.disabled ? t('Disabled') : t('Enabled') }}</span>
        </label>
      </li>
    </ul>
    <p v-if="notice" class="settings-help" role="status">{{ notice }}</p>
  </section>
</template>

<script setup lang="ts">
import { onUnmounted, ref, watch } from 'vue'
import { isRecord } from '../folders-sidebar.ts'
import { t } from '../i18n.ts'
import { projectJson } from '../projects.ts'

export interface ProviderAvailabilityItem {
  id: string
  type: string
  name?: string
  disabled: boolean
}

const props = defineProps<{ apiBase: string }>()
const path = '/api/app/providers-availability'
const providers = ref<ProviderAvailabilityItem[]>([])
const loading = ref(false)
const savingId = ref('')
const error = ref('')
const notice = ref('')
let request: AbortController | undefined

function parseResponse(value: unknown): ProviderAvailabilityItem[] {
  if (!isRecord(value) || !Array.isArray(value.providers)) throw new Error('Invalid provider availability response')
  return value.providers.map(entry => {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.type !== 'string' || typeof entry.disabled !== 'boolean') {
      throw new Error('Invalid provider availability entry')
    }
    return {
      id: entry.id,
      type: entry.type,
      ...(typeof entry.name === 'string' && entry.name.trim() ? { name: entry.name } : {}),
      disabled: entry.disabled,
    }
  })
}

async function load() {
  request?.abort()
  const active = request = new AbortController()
  loading.value = true
  error.value = notice.value = ''
  try {
    const value = await projectJson(props.apiBase, path, { signal: active.signal, cache: 'no-store' })
    if (!active.signal.aborted) providers.value = parseResponse(value)
  } catch {
    if (!active.signal.aborted) error.value = t('Could not load providers.')
  } finally {
    if (request === active) loading.value = false
  }
}

async function toggle(item: ProviderAvailabilityItem, disabled: boolean) {
  if (loading.value || savingId.value) return
  const active = request = new AbortController()
  savingId.value = item.id
  error.value = notice.value = ''
  try {
    const value = await projectJson(props.apiBase, `${path}/${encodeURIComponent(item.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ disabled }),
      signal: active.signal,
    })
    if (active.signal.aborted) return
    providers.value = parseResponse(value)
    notice.value = disabled
      ? t('Provider {name} disabled.', { name: item.name || item.id })
      : t('Provider {name} enabled.', { name: item.name || item.id })
    window.dispatchEvent(new CustomEvent('shadow:config-changed'))
  } catch {
    if (!active.signal.aborted) error.value = t('Could not update provider state. Retry.')
  } finally {
    if (request === active) savingId.value = ''
  }
}

watch(() => props.apiBase, load, { immediate: true })
onUnmounted(() => request?.abort())
</script>

<style scoped>
.provider-availability-settings { margin-top: 32px; border-top: 1px solid var(--c-border); padding-top: 24px; }
h2 { margin: 0 0 12px; font-size: 20px; }
.settings-help { color: var(--c-text-secondary); font-size: 14px; line-height: 1.6; max-width: 70ch; }
.settings-error { color: var(--c-error); font-size: 13px; }
.provider-toggle-list { list-style: none; padding: 0; margin: 12px 0 0; display: grid; gap: 4px; max-width: 600px; }
.provider-toggle-row { border: 1px solid var(--c-border); border-radius: var(--radius-control); padding: 0 12px; background: var(--c-bg-card); }
.settings-checkbox { display: flex; align-items: center; gap: 10px; min-height: 44px; font-size: 14px; cursor: pointer; }
.settings-checkbox input { flex-shrink: 0; margin: 0; accent-color: var(--c-primary-bg); }
.provider-toggle-name { font-weight: 500; }
.provider-toggle-meta { color: var(--c-text-secondary); font-size: 12px; }
.provider-toggle-status { margin-left: auto; color: var(--c-text-secondary); font-size: 12px; }
.btn { min-height: 36px; padding: 7px 14px; border: 1px solid var(--c-border); border-radius: var(--radius-control); background: var(--c-bg-card); color: var(--c-text); font: inherit; font-size: 13px; cursor: pointer; }
.btn:hover:not(:disabled) { background: var(--c-bg-muted); }
.btn:disabled { opacity: .5; cursor: not-allowed; }
</style>
