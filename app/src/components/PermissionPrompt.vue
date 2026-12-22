<template>
  <dialog v-if="prompt" :key="prompt.id" ref="dialog" aria-labelledby="permission-title" aria-describedby="permission-detail"
    @cancel.prevent="answer('dismiss')" @keydown.stop>
    <h2 id="permission-title">{{ describePermission(prompt.capability).name }}</h2>
    <p id="permission-detail">{{ describePermission(prompt.capability).detail }}</p>
    <dl>
      <dt>{{ t('Requested by Project') }}</dt><dd><bdi>{{ prompt.requestedBy }}</bdi></dd>
      <dt>{{ t('Device') }}</dt><dd><bdi>{{ prompt.deviceId }}</bdi></dd>
      <dt>{{ t('Resource') }}</dt><dd><bdi>{{ prompt.label }}</bdi> · <bdi>{{ prompt.resourceId.slice(0, 12) }}</bdi></dd>
    </dl>
    <p>{{ prompt.projectId ? t('Always allow and Block apply to this resource in this Project.') : t('Always allow and Block apply to this resource across all Projects.') }}</p>
    <p v-if="failed" role="alert">{{ t('Could not confirm your choice. Check your connection and try again.') }}</p>
    <div class="choices">
      <button type="button" class="btn ghost" autofocus :disabled="busy" @click="answer('dismiss')">{{ t('Dismiss') }}</button>
      <button type="button" class="btn" :disabled="busy" @click="answer('block')">{{ t('Block') }}</button>
      <button type="button" class="btn" :disabled="busy" @click="answer('allow')">{{ t('Always allow') }}</button>
      <button type="button" class="btn primary" :disabled="busy" @click="answer('once')">{{ t('Allow once') }}</button>
    </div>
  </dialog>
</template>
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { t } from '../i18n.ts'
import { createPermissionClient, describePermission, type PermissionPrompt, type PromptDecision } from '../permissions.ts'

const props = defineProps<{ apiBase: string }>()
const emit = defineEmits<{ resolved: [] }>()
const lifetime = new AbortController()
const client = createPermissionClient(props.apiBase, lifetime.signal)
const prompt = shallowRef<PermissionPrompt>()
const dialog = ref<HTMLDialogElement>()
const busy = ref(false)
const failed = ref(false)
let timer: ReturnType<typeof setTimeout> | undefined
let polling = false
let generation = 0
let failures = 0

watch(dialog, element => element?.showModal(), { flush: 'post' })
function show(queue: PermissionPrompt[]) {
  const next = queue.find(item => Date.parse(item.expiresAt) > Date.now())
  if (prompt.value?.id === next?.id) return
  dialog.value?.close()
  failed.value = false
  prompt.value = next
}
function schedule() {
  clearTimeout(timer)
  if (lifetime.signal.aborted || document.hidden || busy.value || polling) return
  timer = setTimeout(poll, 2000 * 2 ** failures)
}
async function poll() {
  clearTimeout(timer)
  if (document.hidden || busy.value || polling || lifetime.signal.aborted) return
  polling = true
  const current = generation
  try {
    const pending = await client.pending()
    if (!lifetime.signal.aborted && !document.hidden && current === generation) show(pending)
    failures = 0
  } catch {
    if (current !== generation) return
    failures = Math.min(failures + 1, 4)
    show([])
  } finally { polling = false; schedule() }
}
async function answer(decision: PromptDecision) {
  const current = prompt.value
  if (!current || busy.value || document.hidden || lifetime.signal.aborted) return
  if (Date.parse(current.expiresAt) <= Date.now()) { show([]); void poll(); return }
  clearTimeout(timer)
  generation++ // A poll started before this decision must not reopen the old prompt.
  busy.value = true
  try {
    const result = await client.snapshot({ action: 'resolve', id: current.id, decision })
    if (!lifetime.signal.aborted) {
      emit('resolved')
      show(document.hidden ? [] : result.pending)
    }
  } catch { failed.value = true }
  finally { busy.value = false; schedule() }
}
function visibility() {
  if (document.hidden) { clearTimeout(timer); show([]) }
  else void poll()
}
onMounted(() => {
  document.addEventListener('visibilitychange', visibility, { signal: lifetime.signal })
  void poll()
})
onBeforeUnmount(() => { clearTimeout(timer); lifetime.abort(); dialog.value?.close() })
</script>
<style scoped>
dialog { width: min(500px, calc(100vw - 32px)); max-height: calc(100dvh - 48px); margin: auto; padding: 22px; box-sizing: border-box; border: 0; background: var(--c-bg-card); color: var(--c-text); box-shadow: 0 10px 40px var(--c-shadow); font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; }
dialog::backdrop { background: var(--c-shadow); }
h2 { margin: 0; font-size: 18px; }
p { margin: 8px 0; color: var(--c-text-body); }
dl { display: grid; grid-template-columns: minmax(0, max-content) minmax(0, 1fr); gap: 4px 16px; margin: 16px 0; font-size: 13px; }
dt { color: var(--c-text-secondary); }
dd { margin: 0; }
[role=alert] { color: var(--c-error); }
.choices { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 20px; }
@media (max-width: 510px) {
  .choices { display: grid; grid-template-columns: 1fr 1fr; }
  .btn { white-space: normal; padding-inline: 6px; }
  dl { display: block; }
  dt { margin-top: 6px; }
}
</style>
