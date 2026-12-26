<template>
  <details v-if="batch.entries.length || pending?.length" v-disclosure-motion class="tool-group tool-activity" :open="groupOpen" @toggle.self="onGroupToggle">
    <summary class="tool-activity-summary trace-header" :title="summaryTitle" @click="chooseGroup">
      <span class="activity-chevron i-lucide-chevron-right" aria-hidden="true" />
      <span v-if="batch.files" class="activity-icon i-lucide-file-diff" aria-hidden="true" />
      <span class="activity-title">{{ summaryTitle }}</span>
      <span v-if="backgroundFailure" class="activity-failed">{{ t('Failed') }}</span>
      <span v-if="batch.durationMs !== undefined" class="tool-duration">{{ formatToolDuration(batch.durationMs) }}</span>
      <LineChangeCounts v-if="batch.changes" :changes="batch.changes" :partial="batch.incomplete" />
      <span v-else-if="batch.files" class="activity-status">{{ t('Line counts unavailable') }}</span>
      <span v-if="pending?.length" class="activity-status">{{ pending.every(tool => tool.done) ? t('Ready') : t('Preparing…') }}</span>
      <span v-else-if="running" class="activity-status">{{ t('Running') }}</span>
    </summary>
    <div class="activity-list trace-guide">
      <template v-for="entry in batch.entries" :key="entry.index">
      <ReasoningItem v-if="entry.reasoning !== undefined" class="tool-entry" :data-msg-idx="entry.index"
        :text="entry.reasoning" :render-content="renderContent ?? (() => '')" :open="expanded.has(relative(entry.index))" :active="groupOpen"
        @update:open="$event ? expanded.add(relative(entry.index)) : expanded.delete(relative(entry.index))" @interact="chooseEntry">
      </ReasoningItem>
      <details v-else v-disclosure-motion class="tool-entry" :data-msg-idx="entry.index" :data-event-id="entry.background?.meta.attrs['event-id']" :open="expanded.has(relative(entry.index))" @toggle.self="setExpanded(entry.index, $event)">
        <summary class="tool-call-header" :title="entry.summary || entry.title" @click="chooseEntry">
          <span class="tool-disclosure-icon" aria-hidden="true">
            <span class="tool-icon activity-icon" :class="entry.reasoning !== undefined ? 'i-lucide-brain' : entry.path ? (matchedFileIcon(entry.path) ?? icons[entry.icon]) : icons[entry.icon]" />
            <span class="activity-chevron i-lucide-chevron-right" />
          </span>
          <span class="tool-name">{{ entry.title }}</span>
          <LineChangeCounts v-if="entry.changes" :changes="entry.changes" />
          <span v-else-if="entry.failed" class="activity-failed">{{ t('Failed') }}</span>
          <span v-else-if="entry.background" class="activity-status">{{ entry.background.meta.attrs.status === 'completed' ? t('Completed') : t('Unknown') }}</span>
          <span v-else-if="entry.video?.aborted" class="activity-status">{{ t('Cancelled') }}</span>
          <span v-else-if="entry.file" class="activity-status">{{ t('Counts unavailable') }}</span>
          <span v-if="entry.durationMs !== undefined" class="tool-duration">{{ formatToolDuration(entry.durationMs) }}</span>
          <span v-if="entry.summary && !entry.file" class="tool-args-summary">{{ entry.summary }}</span>
        </summary>
        <div v-if="groupOpen && expanded.has(relative(entry.index))" class="tool-entry-content">
          <BackgroundProcessDetails v-if="entry.background" :meta="entry.background.meta" :timestamp="entry.background.timestamp"
            :session-id="sessionId" :source="sourceForEvent?.(entry.background.meta)" @inspect="emit('inspect', $event)" @interact="chooseEntry" />
          <ToolFileDiffPreview v-else-if="entry.file && entry.toolCallId && apiBase !== undefined && sessionId"
            :api-base="apiBase" :session-id="sessionId" :tool-call-id="entry.toolCallId" :path="entry.path" :workdir="workdir"
            @open="emit('open', $event)" />
          <p v-else-if="entry.file" class="activity-status">{{ t('No historical file diff is available for this tool call.') }}</p>
          <ToolFileReadPreview v-else-if="entry.readPath && entry.result !== undefined"
            :path="entry.readPath" :source="entry.result" :images="entry.images" :line-numbers="entry.lineNumbers"
            :workdir="workdir" :preview-image="previewImage" @open="emit('open', $event)" />
          <ToolVideoPreview v-else-if="entry.video" :video="entry.video" :api-base="apiBase" :session-id="sessionId" :preview-image="previewImage" />
          <ToolPayload v-if="entry.background" boxed class="tool-result-content background-output" :source="entry.result || t('(Empty result)')" />
          <component v-else :is="hasPreview(entry) ? 'details' : 'div'" v-disclosure-motion class="tool-entry-details">
            <summary v-if="hasPreview(entry)" class="tool-details-header"><span class="activity-chevron i-lucide-chevron-right" aria-hidden="true" />{{ t('Details') }}</summary>
            <div v-if="entry.arguments" class="tool-arguments">
              <span class="activity-detail-label">{{ t('Arguments') }}</span>
              <ToolPayload boxed class="tool-call-detail" :source="entry.arguments" />
            </div>
            <details v-if="entry.result !== undefined" v-disclosure-motion class="tool-result" :open="!closedResults.has(relative(entry.index))" @toggle.self="setResultExpanded(entry.index, $event)">
              <summary class="tool-result-header"><span class="activity-chevron i-lucide-chevron-right" aria-hidden="true" />{{ t('Result') }}</summary>
              <ToolPayload v-if="!closedResults.has(relative(entry.index))" boxed class="tool-result-content" :source="entry.result || t('(Empty result)')" :images="entry.video ? undefined : entry.images" :preview-image="previewImage" :file-path="entry.readPath" :line-numbers="entry.lineNumbers" :search-result="entry.grep" />
            </details>
            <p v-if="entry.reasoning === undefined && entry.result === undefined" class="activity-status">{{ running ? t('Waiting for result…') : t('No result recorded') }}</p>
          </component>
        </div>
      </details>
      </template>
      <StreamingToolRow v-for="tool in pending" :key="`pending-${tool.index}`" class="tool-entry"
        :tool="tool" :active="groupOpen" @interact="chooseEntry" />
    </div>
  </details>
</template>

<script setup lang="ts">
import { t } from '../i18n.ts'
import type { ImagePreview } from '../image-viewer.ts'
import { computed, reactive, ref, watch } from 'vue'
import { formatToolDuration, type ToolActivity, type ToolActivityBatch } from '../tool-activity.ts'
import { matchedFileIcon } from '../file-icons.ts'
import { vDisclosureMotion } from '../disclosure-motion.ts'
import type { ChatEventMeta } from '../chat-events.ts'
import type { SidebarSession } from '../folders-sidebar.ts'
import BackgroundProcessDetails from './BackgroundProcessDetails.vue'
import LineChangeCounts from './LineChangeCounts.vue'
import ReasoningItem from './ReasoningItem.vue'
import ToolPayload from './ToolPayload.vue'
import type { OpenFile } from '../file-workbench.ts'
import type { SessionDetails } from '../session-details.ts'
import ToolFileDiffPreview from './ToolFileDiffPreview.vue'
import ToolFileReadPreview from './ToolFileReadPreview.vue'
import type { createGenerationFeed } from '../generation-feed.ts'
import StreamingToolRow from './StreamingToolRow.vue'
import ToolVideoPreview from './ToolVideoPreview.vue'

function hasPreview(entry: ToolActivity) {
  return !!(entry.video || entry.file || (entry.readPath && entry.result !== undefined))
}
export interface ToolDisclosure {
  manualOpen?: boolean
  expanded: Set<number>
  closedResults: Set<number>
}
const props = defineProps<{ sourceForEvent?: (meta: ChatEventMeta) => SidebarSession | undefined; disclosure?: ToolDisclosure; anchor?: number; generationFeed?: ReturnType<typeof createGenerationFeed>; batch: ToolActivityBatch; renderContent?: (text: string) => string; defaultOpen?: boolean; running?: boolean; apiBase?: string; sessionId?: string; workdir?: SessionDetails['workdir']; previewImage?: (image: ImagePreview) => void }>()
const emit = defineEmits<{ inspect: [id: string]; interact: []; open: [file: OpenFile] }>()
const pending = computed(() => props.generationFeed?.current.value?.tools)
const backgroundFailure = computed(() => props.batch.entries.some(entry => entry.background && entry.failed))
const summaryTitle = computed(() => {
  if (!props.batch.entries.length) return t('Tool calls')
  const count = props.batch.entries.filter(entry => entry.reasoning === undefined && !entry.background).length
  const background = props.batch.entries.filter(entry => entry.background).length
  const title = count ? t('Execution process · {count} tool calls', { count }) : t('Execution process')
  if (!background) return title
  const label = t('Background commands: {count}', { count: background })
  return background === props.batch.entries.length ? label : [title, label].join(' · ')
})
const groupOpen = ref(!!props.defaultOpen)
// Persist only lightweight preferences, not tool payloads or DOM. A page
// prepended above a mounted group also changes its absolute source indices.
const manualOpen = ref(props.disclosure?.manualOpen)
const relative = (index: number) => index - (props.anchor ?? 0)
function chooseGroup() {
  emit('interact')
  manualOpen.value = !groupOpen.value
  if (props.disclosure) props.disclosure.manualOpen = manualOpen.value
}
function onGroupToggle(event: Event) {
  groupOpen.value = isOpen(event)
}
watch(() => props.defaultOpen, open => {
  groupOpen.value = manualOpen.value ?? !!open
}, { immediate: true })
const expanded = reactive(props.disclosure?.expanded ?? new Set<number>())
function chooseEntry() {
  emit('interact')
}
const closedResults = reactive(props.disclosure?.closedResults ?? new Set<number>())
function isOpen(event: Event): boolean {
  return event.currentTarget instanceof HTMLDetailsElement && event.currentTarget.open
}
function setExpanded(index: number, event: Event): void {
  if (isOpen(event)) expanded.add(relative(index))
  else expanded.delete(relative(index))
}
function setResultExpanded(index: number, event: Event): void {
  if (isOpen(event)) closedResults.delete(relative(index))
  else closedResults.add(relative(index))
}
const icons: Record<ToolActivity['icon'], string> = {
  write: 'i-lucide-file-pen-line',
  read: 'i-lucide-file',
  search: 'i-lucide-search',
  exec: 'i-lucide-terminal',
  tool: 'i-lucide-wrench',
}
</script>

<style scoped>
.tool-activity { container-type: inline-size; width: 100%; min-width: 0; border-radius: var(--radius-surface); color: var(--c-text-secondary); font-size: 13px; }
summary { list-style: none; cursor: pointer; }
summary::-webkit-details-marker { display: none; }
.tool-activity-summary, .tool-call-header { display: flex; align-items: center; gap: 8px; line-height: 20px; }
.tool-call-header { min-height: 32px; }
.tool-activity-summary { padding: 4px 8px; }
.activity-title, .tool-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.activity-title { flex: 0 1 auto; }
.activity-chevron { display: block; flex: 0 0 16px; width: 16px; height: 16px; transition: transform 200ms cubic-bezier(.22, 1, .36, 1); }
details[data-expanded="true"] > summary > .activity-chevron { transform: rotate(90deg); }
.tool-disclosure-icon { position: relative; flex: 0 0 16px; width: 16px; height: 16px; }
.tool-disclosure-icon > span { position: absolute; inset: 0; pointer-events: none; }
.tool-disclosure-icon > .tool-icon { transition: opacity 140ms ease-out; }
.tool-disclosure-icon > .activity-chevron { opacity: 0; transition: opacity 140ms ease-out, transform 200ms cubic-bezier(.22, 1, .36, 1); }
.tool-call-header:is(:hover, :focus-visible) > .tool-disclosure-icon > .tool-icon,
.tool-entry[data-expanded="true"] > summary > .tool-disclosure-icon > .tool-icon { opacity: 0; }
.tool-call-header:is(:hover, :focus-visible) > .tool-disclosure-icon > .activity-chevron,
.tool-entry[data-expanded="true"] > summary > .tool-disclosure-icon > .activity-chevron { opacity: 1; }
.tool-entry[data-expanded="true"] > summary > .tool-disclosure-icon > .activity-chevron { transform: rotate(90deg); }
.activity-list { margin-bottom: 8px; }
.tool-call-header { padding: 4px; border-radius: var(--radius-control); }
.tool-call-header:hover, summary:focus-visible { background: var(--c-bg-muted); color: var(--c-text); }
summary:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
.tool-activity-summary:hover { color: var(--c-text); }
.activity-icon { display: block; flex: 0 0 16px; width: 16px; height: 16px; }
.tool-args-summary { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: 'IBM Plex Mono', ui-monospace, monospace; font-size: 12px; color: var(--c-text-muted); }
.tool-name { flex: 0 1 auto; }
.tool-duration { flex-shrink: 0; color: var(--c-text-muted); font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.activity-status { color: var(--c-text-muted); font-size: 12px; }
.activity-status { flex-shrink: 0; }
.activity-failed { flex-shrink: 0; color: var(--c-error); font-size: 12px; }
.tool-entry-content { padding: 4px 8px 12px 28px; }
.tool-details-header { width: fit-content; padding: 4px 0; font-size: 12px; color: var(--c-text-muted); }
.tool-details-header, .tool-result-header { display: flex; align-items: center; gap: 4px; }
.activity-detail-label, .tool-result-header { color: var(--c-text-secondary); font-size: 12px; line-height: 24px; }
@container (max-width: 480px) {
  .tool-activity-summary { flex-wrap: wrap; column-gap: 6px; row-gap: 0; }
  .activity-title { flex: 1; }
  .tool-entry-content { padding-left: 8px; }
  .tool-args-summary { display: none; }
}
@media (prefers-reduced-motion: reduce) {
  .activity-chevron, .tool-disclosure-icon > .tool-icon, .tool-disclosure-icon > .activity-chevron { transition: none; }
}
</style>
