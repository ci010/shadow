<template>
  <section class="audio-settings">
    <h2>{{ t('Audio input') }}</h2>
    <UiSelect v-if="projects.length" :aria-label="t('Project')" :value="projectId" @change="selection = ($event.target as HTMLSelectElement).value">
      <option v-for="item in projects" :key="item.id" :value="item.id">{{ item.name }} ({{ item.id }})</option>
    </UiSelect>
    <p v-else>{{ t('No Projects available.') }}</p>
    <template v-if="projectId">
      <div class="service">
        <span role="status">{{ loading ? t('Checking Project audio status…') : error ? '' : !status?.asr.ready ? t('Not configured') : status.asr.route === 'remote' ? t('Remote transcription') : t('Local transcription') }}</span>
        <button type="button" :disabled="loading" @click="refresh()">{{ t('Refresh audio status') }}</button>
      </div>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-if="status?.asr.ready && status.asr.route === 'remote'">{{ t('Recordings go to {target} ({model}). This service may forward audio to a third party.', { target: status.asr.target, model: status.asr.model }) }}</p>
      <p v-else-if="status?.tts.ready && !status.asr.ready">{{ t('Speech output is configured, but transcription still needs setup.') }}</p>
      <p>{{ t('Click to record; click again to transcribe. Hold microphone or Ctrl+Shift to talk.') }}</p>
      <label><input type="checkbox" :checked="enabled" @change="toggle" />{{ t('Send final text automatically in this Project') }}</label>
      <p>{{ enabled ? t('Busy chat or existing draft? Text stays in the composer.') : t('Review and edit the transcript before sending.') }}</p>
      <p v-if="saveFailed" role="alert">{{ t('Could not save the audio preference on this device.') }}</p>
      <details>
        <summary>{{ t('Change audio setup') }}</summary>
        <p>{{ t('On the Shadow host, follow docs/audio-setup.md for the selected command, then refresh audio status.') }}</p>
        <p>{{ t('Local · configure on this computer') }} <code>project-audio configure</code></p>
        <p>{{ t('Remote · configure an API') }} <code>project-audio configure-remote</code></p>
      </details>
    </template>
  </section>
</template>
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiSelect from './UiSelect.vue'
import { projectBase } from '../api-url.ts'
import { useAudioAutoSend } from '../audio-preference.ts'
import { audioStatusResource } from '../audio-status-resource.ts'
import type { AudioStatus } from '../audio-input.ts'
import { useLiveClientPool } from '../composables/useLiveClient.ts'
import { t } from '../i18n.ts'

const props = defineProps<{ apiBase: string; projects: { id: string; name: string }[]; currentProjectId?: string }>()
const pool = useLiveClientPool()
const selection = ref('')
const projectId = computed(() => props.projects.find(p => p.id === (selection.value || props.currentProjectId))?.id ?? props.projects[0]?.id)
const base = computed(() => projectId.value ? projectBase(props.apiBase, projectId.value) : '')
const { enabled, save } = useAudioAutoSend(() => base.value)
const saveFailed = ref(false)
function toggle(event: Event) {
  const input = event.target as HTMLInputElement
  saveFailed.value = !save(input.checked)
  input.checked = enabled.value
}
const status = ref<AudioStatus>(), loading = ref(false), error = ref('')
let refresh: () => Promise<void>
watch(base, (url, _, cleanup) => {
  status.value = undefined; error.value = ''; saveFailed.value = false
  if (!url) return
  const resource = audioStatusResource(pool, url)
  const controller = new AbortController()
  const unsubscribe = resource.subscribe(value => { status.value = value })
  cleanup(() => { controller.abort(); unsubscribe(); resource.release() })
  refresh = async () => {
    loading.value = true; error.value = ''
    try { await resource.read(controller.signal, true) }
    catch (e) { if (!controller.signal.aborted) error.value = e instanceof Error ? e.message : String(e) }
    finally { if (!controller.signal.aborted) loading.value = false }
  }
  void refresh()
}, { immediate: true })
</script>
<style scoped>
.audio-settings { font-size: 13px; line-height: 1.55; overflow-wrap: anywhere; }
h2 { margin: 0 0 16px; font-size: 16px; }
.service, label { display: flex; align-items: center; gap: 10px; margin-top: 20px; }
.service { flex-wrap: wrap; }
p { margin: 6px 0; color: var(--c-text-secondary); }
[role=alert] { color: var(--c-error); }
button { padding: 6px 10px; border: 1px solid var(--c-border); background: var(--c-bg-card); color: var(--c-text); font: inherit; cursor: pointer; }
button:hover { background: var(--c-bg-muted); }
input { margin: 0; accent-color: var(--c-primary); }
details { margin-top: 22px; border-top: 1px solid var(--c-border); padding-top: 14px; }
summary, label { cursor: pointer; }
code { display: block; color: var(--c-text); }
</style>
