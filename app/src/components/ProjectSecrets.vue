<template>
  <section class="project-secrets">
    <h2>{{ t('Secrets') }}</h2>
    <p>{{ t('Only keys are shown. Secret values cannot be viewed here. Deleting a secret may interrupt bots that use it.') }}</p>
    <button class="btn" :disabled="busy || !available" @click="load">{{ t('Refresh') }}</button>
    <p v-if="!available" role="status">{{ t('Main is unavailable') }}</p>
    <p v-if="busy" role="status">{{ t('Loading...') }}</p>
    <p v-if="error" role="alert" class="error">{{ t('Could not manage secrets. Refresh to retry.') }}</p>
    <p v-if="notice" role="status">{{ t('Key deleted.') }}</p>
    <template v-if="loaded">
      <h3>{{ t('Stored secrets') }}</h3>
      <p v-if="!names.length">{{ t('No stored secrets.') }}</p>
      <ul><li v-for="name in names" :key="name"><code>{{ name }}</code><button class="btn" :disabled="busy || !available" @click="confirming = { kind: 'secret', id: name, key: name }">{{ t('Delete') }}</button></li></ul>
      <h3>{{ t('Sensitive cache') }}</h3>
      <p>{{ t('Temporary bot credentials held in memory. Expired entries disappear automatically; bots may recreate deleted entries. Scope identifies an isolated bot execution context.') }}</p>
      <p v-if="!entries.length">{{ t('No sensitive cache entries.') }}</p>
      <ul><li v-for="entry in entries" :key="entry.id"><div><code>{{ entry.key }}</code><small>{{ t('Scope') }}: {{ entry.scope }}</small><small>{{ t('Expires') }}: {{ formatDateTime(entry.expiresAt) }}</small></div><button class="btn" :disabled="busy || !available" @click="confirming = { kind: 'cache', id: entry.id, key: entry.key }">{{ t('Delete') }}</button></li></ul>
    </template>
    <div v-if="confirming" class="confirmation" role="group" :aria-label="t('Confirm key deletion')">
      <p>{{ t('Delete key {key}? This cannot be undone.', { key: confirming.key }) }}</p>
      <button class="btn danger" :disabled="busy || !available" @click="remove">{{ t('Confirm deletion') }}</button>
      <button class="btn" :disabled="busy" @click="confirming = undefined">{{ t('Cancel') }}</button>
    </div>
  </section>
</template>
<script setup lang="ts">
import { onActivated, onDeactivated, onBeforeUnmount, ref, watch } from 'vue'
import { t, formatDateTime } from '../i18n.ts'
import { createProjectSecretsClient, type CacheKey } from '../project-secrets.ts'
const props = defineProps<{ apiBase: string; available: boolean }>()
const names = ref<string[]>([]), entries = ref<CacheKey[]>([])
const busy = ref(false), loaded = ref(false), error = ref(false), notice = ref(false)
const confirming = ref<{ kind: 'secret' | 'cache'; id: string; key: string }>()
let controller: AbortController | undefined
async function load() {
  controller?.abort()
  const current = controller = new AbortController()
  busy.value = true; error.value = false; loaded.value = false
  try {
    const result = await createProjectSecretsClient(props.apiBase).list(current.signal)
    if (!current.signal.aborted) { names.value = result.names; entries.value = result.entries; loaded.value = true }
  } catch { if (!current.signal.aborted) error.value = true }
  finally { if (controller === current) busy.value = false }
}
async function remove() {
  if (!confirming.value || busy.value || !props.available) return
  const target = confirming.value
  const current = controller = new AbortController()
  busy.value = true; error.value = notice.value = false
  try {
    await createProjectSecretsClient(props.apiBase).remove(target.kind, target.id, current.signal)
    if (current.signal.aborted) return
    confirming.value = undefined; notice.value = true
    await load()
  } catch { if (!current.signal.aborted) error.value = true }
  finally { if (controller === current) busy.value = false }
}
watch(() => [props.apiBase, props.available], () => {
  controller?.abort(); busy.value = loaded.value = notice.value = error.value = false
  names.value = []; entries.value = []; confirming.value = undefined
  if (props.available) void load()
}, { immediate: true })
let deactivated = false
onDeactivated(() => {
  deactivated = true; controller?.abort()
  names.value = []; entries.value = []; confirming.value = undefined
  loaded.value = busy.value = false
})
onActivated(() => { if (deactivated && props.available) { deactivated = false; void load() } })
onBeforeUnmount(() => controller?.abort())
</script>
<style scoped>
.project-secrets h2 { margin: 0 0 16px; font-size: 20px; }
p, small { color: var(--c-text-secondary); font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }
h3 { margin-top: 28px; font-size: 15px; }
ul { list-style: none; padding: 0; }
li { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 0; border-bottom: 1px solid var(--c-border); }
li > div { min-width: 0; }
code { overflow-wrap: anywhere; font-size: 13px; }
small { display: block; }
.confirmation { margin-top: 24px; padding: 16px; border: 1px solid var(--c-border); }
.confirmation button + button { margin-left: 8px; }
.error, .danger { color: var(--c-error); }
</style>
