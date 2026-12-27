<script setup lang="ts">
import { computed, onActivated, onDeactivated, onMounted, ref, shallowRef, watch } from 'vue'
import { projectBase } from '../api-url.ts'
import { createFoldersClient, type FolderRecord } from '../folders-client.ts'
import { t } from '../i18n.ts'
import HoverInfo from './HoverInfo.vue'

const props = defineProps<{
  apiBase: string; projectId: string; selected?: FolderRecord; active: boolean; busy: boolean
}>()
const emit = defineEmits<{ select: [folder?: FolderRecord] }>()
const mounted = ref(false)
onMounted(() => { mounted.value = true })
onActivated(() => { mounted.value = true })
onDeactivated(() => { mounted.value = false })
const retry = ref(0)
const state = ref<'loading' | 'failed' | 'ready'>('loading')
const folders = shallowRef<FolderRecord[]>([])
const missing = computed(() => state.value === 'ready' && props.selected && !folders.value.some(f => f.id === props.selected?.id))

watch([mounted, () => props.active, () => props.apiBase, () => props.projectId, retry], async ([live, active, base, id], _, cleanup) => {
  folders.value = []
  state.value = 'loading'
  if (!live || !active || !id) return
  const request = new AbortController()
  cleanup(() => request.abort())
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)])
    const rows = await createFoldersClient(projectBase(base, id)).list(signal)
    if (request.signal.aborted) return
    folders.value = rows.filter(row => !row.projectId || row.projectId === id)
    state.value = 'ready'
  } catch {
    if (!request.signal.aborted) state.value = 'failed'
  }
})

function detail(folder: FolderRecord) {
  return folder.kind === 'remote' ? `${folder.workdir.nodeId} · ${folder.path}` : folder.path
}
</script>

<template>
  <div class="compose-workspaces" role="group" :aria-label="t('Workspace (optional)')">
    <div class="workspace-heading">
      <span>{{ t('Workspace (optional)') }}</span>
      <template v-if="selected">
        <span class="selection">{{ selected.name }}</span>
        <button type="button" class="clear-workspace" :disabled="busy" @click="emit('select', undefined)">{{ t('Clear') }}</button>
      </template>
    </div>
    <div v-if="state === 'loading'" role="status">{{ t('Loading…') }}</div>
    <div v-else-if="state === 'failed'" role="alert">
      {{ t('Could not load workspaces.') }}
      <button type="button" class="retry-workspaces" :disabled="busy" @click="retry++">{{ t('Retry') }}</button>
    </div>
    <div v-else-if="missing && selected" class="unavailable" role="alert">{{ t('Unavailable') }} · {{ detail(selected) }}</div>
    <div v-else-if="!folders.length" role="status">{{ t('No workspaces') }}</div>
    <div v-if="folders.length" class="workspace-list">
      <HoverInfo v-for="folder in folders" :key="folder.id" v-slot="{ triggerProps }" :text="`${folder.name} · ${detail(folder)}`">
        <button v-bind="triggerProps" type="button" class="workspace-row" :data-folder-id="folder.id"
          :aria-pressed="selected?.id === folder.id" :disabled="busy"
          @click="emit('select', selected?.id === folder.id ? undefined : folder)">
          <span :class="folder.kind === 'remote' ? 'i-lucide-monitor' : 'i-lucide-folder'" aria-hidden="true" />
          <span class="workspace-name">{{ folder.name }}</span>
          <span class="workspace-detail">
            <span v-if="folder.kind === 'remote'" class="workspace-node">{{ folder.workdir.nodeId }}</span>
            <span class="workspace-path">{{ folder.path }}</span>
          </span>
          <span v-if="selected?.id === folder.id" class="i-lucide-check" aria-hidden="true" />
        </button>
      </HoverInfo>
    </div>
  </div>
</template>

<style scoped>
.compose-workspaces { container-type: inline-size; display: flex; flex-direction: column; min-height: 0; width: calc(100% - 40px); max-width: var(--conversation-max-width); margin: 0 auto; font-size: 12px; line-height: 1.5; color: var(--c-text-secondary); }
.workspace-heading { display: flex; align-items: center; gap: 8px; min-height: 32px; }
.selection { min-width: 0; margin-left: auto; color: var(--c-primary); }
[role="alert"] { color: var(--c-error); overflow-wrap: anywhere; }
button { min-height: 32px; padding: 4px 8px; border: 0; border-radius: var(--radius-control); background: transparent; color: var(--c-primary); font: inherit; cursor: pointer; }
button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
button:disabled { opacity: .55; cursor: not-allowed; }
.workspace-list { min-height: 108px; overflow-y: auto; }
.workspace-row { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 36px; text-align: start; color: var(--c-text-secondary); }
.workspace-row [aria-hidden] { flex: none; font-size: 16px; }
.workspace-name { max-width: 42%; color: var(--c-text); font-size: 13px; font-weight: 500; }
.workspace-detail { flex: 1; }
.workspace-node::after { content: ' · '; }
.unavailable, .selection, .workspace-name, .workspace-detail { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.workspace-row[aria-pressed="true"] { background: var(--c-selection-bg); color: var(--c-primary); }
.workspace-row[aria-pressed="true"] .workspace-name { color: inherit; }
@media (hover: hover) {
  button:hover:enabled:not([aria-pressed="true"]) { background: var(--c-bg-muted); }
}
@container (max-width: 480px) {
  .workspace-row { display: grid; grid-template-columns: 16px minmax(0, 1fr) 16px; row-gap: 0; }
  .workspace-row > :first-child { grid-column: 1; grid-row: 1 / 3; }
  .workspace-name { grid-column: 2; grid-row: 1; max-width: none; }
  .workspace-detail { display: contents; }
  .workspace-node, .workspace-path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .workspace-path { grid-column: 2 / -2; grid-row: 2; }
  .workspace-row:has(.workspace-node) { grid-template-columns: 16px minmax(0, 1fr) 26% 16px; }
  .workspace-node { grid-column: 3; grid-row: 1; text-align: end; }
  .workspace-node::after { content: none; }
  .workspace-row > .i-lucide-check { grid-column: -2; grid-row: 1 / 3; }
}
@media (max-width: 700px), (pointer: coarse) {
  button, .workspace-heading, .workspace-row { min-height: 44px; }
}
@media (max-width: 700px) {
  .compose-workspaces { width: calc(100% - 24px); }
}
.mobile-chat .compose-workspaces { width: calc(100% - max(8px, var(--safe-area-inset-left, env(safe-area-inset-left, 0px))) - max(8px, var(--safe-area-inset-right, env(safe-area-inset-right, 0px)))); }
.mobile-chat .workspace-list { min-height: 0; scrollbar-width: thin; }
.mobile-chat .workspace-heading > :not(.selection) { flex: none; }
.mobile-chat .workspace-heading > :first-child { font-size: 13px; font-weight: 500; }
.mobile-chat .workspace-row { padding-block: 7px; }
.mobile-chat .workspace-name { font-size: 14px; }
</style>
