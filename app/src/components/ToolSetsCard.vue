<template>
  <div class="toolsets-view">
    <div v-if="!toolsets.length" class="toolsets-empty">
      {{ emptyMessage || t('No active ToolSets for this session.') }}
    </div>
    <template v-else>
      <div class="toolsets-table-wrap">
        <table class="toolsets-table">
          <thead>
            <tr>
              <th>{{ t('ToolSet') }}</th>
              <th>{{ t('Tools') }}</th>
              <th>{{ t('Dynamic tools') }}</th>
              <th>{{ t('VFS') }}</th>
              <th>{{ t('Prompt contributions') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="ts in toolsets" :key="ts.id"
              :class="{ selected: selectedId === ts.id }"
              @click="toggleSelect(ts.id)">
              <td class="col-id">
                <div class="ts-id-row">
                  <code class="ts-id">{{ ts.id }}</code>
                  <span v-if="ts.kind === 'custom'" class="ts-kind">{{ t('Custom') }}</span>
                </div>
                <p v-if="ts.description" class="ts-desc">{{ ts.description }}</p>
              </td>
              <td class="col-tokens">
                <div v-if="ts.tools.length" class="token-list">
                  <code v-for="tool in ts.tools" :key="tool" class="token">{{ tool }}</code>
                </div>
                <span v-else class="token-empty">&mdash;</span>
              </td>
              <td class="col-tokens">
                <div v-if="ts.dynamicTools.length" class="token-list">
                  <code v-for="tool in ts.dynamicTools" :key="tool" class="token muted">{{ tool }}</code>
                </div>
                <span v-else class="token-empty">&mdash;</span>
              </td>
              <td class="col-tokens">
                <div v-if="ts.vfsPrefixes.length" class="token-list">
                  <code v-for="prefix in ts.vfsPrefixes" :key="prefix" class="token vfs">{{ prefix }}/</code>
                </div>
                <span v-else class="token-empty">&mdash;</span>
              </td>
              <td class="col-prompt">
                <div class="prompt-badges">
                  <span v-if="ts.informationSummary || ts.informationSections.length" class="prompt-item">
                    <span class="prompt-kind">{{ t('Information') }}</span>
                    <span class="prompt-text">{{ ts.informationSummary || ts.informationSections.join(', ') }}</span>
                  </span>
                  <span v-if="ts.behaviorInstruction" class="prompt-item">
                    <span class="prompt-kind">{{ t('Behavior') }}</span>
                    <span class="prompt-text">{{ behaviorHeadline(ts.behaviorInstruction) }}</span>
                  </span>
                  <span v-if="!ts.informationSummary && !ts.informationSections.length && !ts.behaviorInstruction" class="token-empty">&mdash;</span>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <section v-if="selected" class="toolset-detail" :aria-label="t('ToolSet details')">
        <header class="toolset-detail-header">
          <div class="toolset-detail-title">
            <code>{{ selected.id }}</code>
            <span v-if="selected.description">{{ selected.description }}</span>
          </div>
          <button type="button" class="toolset-detail-close" :aria-label="t('Close details')" @click="selectedId = ''">
            <span class="i-lucide-x" aria-hidden="true" />
          </button>
        </header>
        <div v-if="selected.informationContent" class="toolset-detail-block">
          <h4>{{ t('Injected Information') }}</h4>
          <pre class="selectable-text">{{ selected.informationContent }}</pre>
        </div>
        <div v-if="selected.behaviorInstruction" class="toolset-detail-block">
          <h4>{{ t('Injected Behavior') }}</h4>
          <pre class="selectable-text">{{ selected.behaviorInstruction }}</pre>
        </div>
        <p v-if="!selected.informationContent && !selected.behaviorInstruction" class="toolset-detail-none">
          {{ t('This ToolSet injects no inline prompt text in the current mode.') }}
        </p>
      </section>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { t } from '../i18n.ts'

export interface ToolSetSummary {
  id: string
  kind: 'builtin' | 'custom'
  description?: string
  tools: string[]
  dynamicTools: string[]
  vfsPrefixes: string[]
  informationSections: string[]
  informationSummary?: string
  behaviorInstruction?: string
  informationContent?: string
}

const props = withDefaults(defineProps<{
  toolsets: ToolSetSummary[]
  emptyMessage?: string
}>(), {
  emptyMessage: '',
})

const selectedId = ref('')
const selected = computed(() => props.toolsets.find(ts => ts.id === selectedId.value))

watch(() => props.toolsets, list => {
  if (selectedId.value && !list.some(ts => ts.id === selectedId.value)) {
    selectedId.value = ''
  }
})

function toggleSelect(id: string) {
  selectedId.value = selectedId.value === id ? '' : id
}

function behaviorHeadline(text: string): string {
  const first = text.split('\n').find(line => line.trim().length > 0)?.trim() ?? ''
  const cleaned = first.replace(/^#{1,6}\s+/, '')
  return cleaned.length > 72 ? `${cleaned.slice(0, 72)}…` : cleaned
}
</script>

<style scoped>
.toolsets-view { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.toolsets-empty { padding: 28px 12px; text-align: center; color: var(--c-text-secondary); font-size: 12px; line-height: 1.7; border: 1px solid var(--c-border); background: var(--c-bg-card); }
.toolsets-table-wrap { width: 100%; overflow-x: auto; border: 1px solid var(--c-border); background: var(--c-bg-card); }
.toolsets-table { width: 100%; border-collapse: collapse; font-size: 12px; text-align: left; }
.toolsets-table th { padding: 10px 12px; border-bottom: 1px solid var(--c-border); background: var(--c-bg-soft); color: var(--c-text-secondary); font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; white-space: nowrap; }
.toolsets-table td { padding: 10px 12px; border-bottom: 1px solid var(--c-border-soft); vertical-align: top; color: var(--c-text-body); }
.toolsets-table tbody tr { cursor: pointer; transition: background-color 120ms ease-out; }
.toolsets-table tbody tr:last-child td { border-bottom: 0; }
.toolsets-table tbody tr:hover { background: var(--c-bg-soft); }
.toolsets-table tbody tr.selected { background: var(--c-selection-bg); }
.col-id { min-width: 150px; max-width: 220px; }
.ts-id-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ts-id { font: 600 12px var(--font-mono); color: var(--c-text); }
.ts-kind { font-size: 10px; padding: 1px 5px; border: 1px solid var(--c-border); background: var(--c-bg-muted); color: var(--c-text-secondary); }
.ts-desc { margin: 4px 0 0; font-size: 11px; line-height: 1.45; color: var(--c-text-secondary); }
.col-tokens { min-width: 120px; }
.token-list { display: flex; flex-wrap: wrap; gap: 4px; }
.token { display: inline-block; padding: 2px 6px; background: var(--c-bg-code-inline); color: var(--c-text); font: 11px/1.4 var(--font-mono); white-space: nowrap; }
.token.muted { color: var(--c-text-secondary); background: var(--c-bg-soft); border: 1px solid var(--c-border-soft); }
.token.vfs { color: var(--c-primary); background: var(--c-info-bg); }
.token-empty { color: var(--c-text-faint); }
.col-prompt { min-width: 200px; }
.prompt-badges { display: flex; flex-direction: column; gap: 6px; }
.prompt-item { display: flex; align-items: baseline; gap: 6px; font-size: 11px; line-height: 1.45; }
.prompt-kind { flex-shrink: 0; font: 600 10px var(--font-mono); padding: 1px 5px; background: var(--c-bg-muted); color: var(--c-text-secondary); text-transform: uppercase; letter-spacing: .03em; }
.prompt-text { color: var(--c-text-body); overflow-wrap: anywhere; }
.toolset-detail { border: 1px solid var(--c-border); background: var(--c-bg-card); padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
.toolset-detail-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-bottom: 10px; border-bottom: 1px solid var(--c-border-soft); }
.toolset-detail-title { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; min-width: 0; }
.toolset-detail-title code { font: 600 13px var(--font-mono); color: var(--c-text); }
.toolset-detail-title span { font-size: 12px; color: var(--c-text-secondary); }
.toolset-detail-close { display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; background: transparent; color: var(--c-text-secondary); cursor: pointer; }
.toolset-detail-close:hover { background: var(--c-bg-muted); color: var(--c-text); }
.toolset-detail-block h4 { margin: 0 0 6px; font-size: 11px; font-weight: 600; color: var(--c-text-secondary); text-transform: uppercase; letter-spacing: .04em; }
.toolset-detail-block pre { margin: 0; padding: 12px; max-height: 360px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--c-bg-soft); border: 1px solid var(--c-border-soft); color: var(--c-text-body); font: 11px/1.6 var(--font-mono); }
.toolset-detail-none { margin: 0; font-size: 12px; color: var(--c-text-secondary); }
@media (prefers-reduced-motion: reduce) { .toolsets-table tbody tr { transition: none; } }
</style>
