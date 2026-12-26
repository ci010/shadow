<template>
  <section class="workflow-manager" :aria-label="t('Workflows')" :aria-busy="loading">
    <header v-if="!snapshot || empty" class="workflow-heading">
      <button class="btn btn-sm workflow-refresh" :disabled="loading || busy" @click="refreshAll">{{ t('Refresh') }}</button>
    </header>
    <div v-if="error" class="workflow-message failure" role="alert"><p>{{ error }}</p><button class="btn btn-sm" :disabled="loading || busy" @click="refreshAll">{{ t('Retry') }}</button></div>
    <p v-if="snapshot?.botsUnavailable" class="workflow-message failure" role="alert">{{ t('BOT projection unavailable. Refresh to retry.') }}</p>
    <p v-if="snapshot?.bots?.warnings.length" class="workflow-message" role="status">{{ t('BOT inventory is incomplete. Some entries are unavailable or limited.') }}</p>
    <p v-if="snapshot?.runtimeError" class="workflow-message failure" role="alert">{{ t('Workflow persistence or execution needs attention. Check Main before retrying effects.') }}</p>
    <p v-if="blockedTotal > 0 && !retired" class="workflow-message warning" role="alert">{{ t('{count} workflow run(s) are blocked and waiting for review. Inspect each blocked workflow to retry or cancel.', { count: blockedTotal }) }}</p>
    <p v-if="loading && !snapshot" class="workflow-message" role="status">{{ t('Loading workflows…') }}</p>
    <div v-else-if="empty" class="workflow-empty">
      <h2>{{ t('No workflows yet') }}</h2><p>{{ t('Ask an Agent to create a workflow with a signal source, an explicit first-batch policy and typed actions. Its saved definition will appear here.') }}</p>
      <RouterLink class="btn" :to="chatLocation">{{ t('Open chat') }}</RouterLink>
    </div>
    <div v-else-if="snapshot" class="workflow-layout" :class="{ 'has-inspector': inspectorOpen }" :style="{ '--workflow-inspector-width': `${inspectorWidth}px` }">
      <WorkflowGraph ref="graphView" :flows="canvasFlows" :project-id="projectId" :selected-node-id="selectedBot ? botSelectedNode : inspectedNode" :selected-id="selectedBot?.definition.id ?? (inspectorOpen ? definition?.id : undefined)" @inspect="inspectFlow" @clear="closeInspector" @toggle="(id, enabled) => operate(enabled ? 'resume' : 'pause', id)">
        <template #toolbar-actions>
          <button class="btn btn-sm workflow-refresh" :disabled="busy" @click="refreshAll">{{ t('Refresh') }}</button>
        </template>
      </WorkflowGraph>
      <p v-if="documentQuery.bot && !selectedBot || documentQuery.workflow && !definition" class="workflow-message" role="status">{{ t('This workflow is not available. Choose a current definition from the list.') }}</p>
      <aside v-if="selectedBot" :id="inspectorId" ref="inspector" tabindex="-1" class="workflow-inspector" :aria-label="t('Workflow details')" @keydown.esc="closeInspector">
        <SidebarResizer edge="left" v-model="inspectorWidth" :bounds="{ min: 300, max: 560 }" :label="t('Resize details')" :controls="inspectorId" />
        <BotWorkflowInspector :api-base="apiBase" :reference-unavailable="!referenceSelection" :entry="selectedBot" :connection="snapshot?.bots?.connections.find(connection => connection.id === selectedBot?.connectionSettingsId)" :project-id="projectId" :selected-node="botSelectedNode" @select="inspectedNode = $event" @close="closeInspector" />
      </aside>
      <aside v-if="inspectorOpen && !selectedBot && definition && displayed" :id="inspectorId" ref="inspector" tabindex="-1" class="workflow-inspector" :aria-label="t('Workflow details')" @keydown.esc="closeInspector">
        <SidebarResizer edge="left" v-model="inspectorWidth" :bounds="{ min: 300, max: 560 }" :label="t('Resize details')" :controls="inspectorId" />
        <div class="workflow-inspection">
          <div class="inspector-toolbar">
            <div class="workflow-title">
              <div class="workflow-title-main">
                <div class="workflow-title-row">
                  <span :class="selectedControl?.enabled ? 'i-lucide-workflow' : 'i-lucide-circle-pause'" class="workflow-heading-icon" aria-hidden="true" />
                  <h2>{{ definition.name || definition.id }}</h2>
                </div>
                <p class="workflow-title-id">{{ t('Workflow ID') }} <code>{{ definition.id }}</code></p>
              </div>
              <HoverInfo :text="t('Close')" v-slot="{ triggerProps }">
                <button v-bind="triggerProps" class="btn btn-ghost btn-sm inspector-close" :aria-label="t('Close')" @click="closeInspector">
                  <span class="i-lucide-x" aria-hidden="true" />
                </button>
              </HoverInfo>
            </div>
          </div>

          <div class="inspector-body">
            <p v-if="retired" class="workflow-notice">{{ t('Retired schedule · Read-only history') }}</p>
            <section v-else class="workflow-overview-card">
              <dl class="workflow-summary-grid">
                <div class="summary-cell">
                  <dt>{{ t('Configuration') }}</dt>
                  <dd>
                    <span class="status-inline" :data-tone="selectedControl?.enabled ? 'success' : 'neutral'">
                      <span class="status-mark" aria-hidden="true" />
                      <span>{{ selectedControl?.enabled ? t('Enabled') : t('Paused') }}</span>
                    </span>
                  </dd>
                </div>
                <div v-if="sourceStatus" class="summary-cell">
                  <dt>{{ t('Signal source') }}</dt>
                  <dd :data-muted="!sourceStatus.enabled || undefined">{{ sourceStatus.enabled ? t('Enabled') : t('Paused') }}</dd>
                </div>
                <div v-if="sourceStatus?.nextAt && sourceStatus.kind !== 'schedule'" class="summary-cell summary-cell-wide">
                  <dt>{{ t('Next collection check') }}</dt>
                  <dd>{{ formatDateTime(sourceStatus.nextAt) }}</dd>
                </div>
              </dl>
              <div class="workflow-primary-control">
                <button class="btn btn-sm workflow-toggle-btn" :disabled="selectedControl?.disabled ?? true" @click="operate(selectedControl?.enabled ? 'pause' : 'resume', definition.id)">
                  <span :class="selectedControl?.enabled ? 'i-lucide-pause' : 'i-lucide-play'" class="btn-icon" aria-hidden="true" />
                  <span>{{ selectedControl?.busy ? t('Saving…') : selectedControl?.enabled ? t('Pause') : t('Resume') }}</span>
                </button>
              </div>
            </section>

            <p v-if="sourceStatus?.error" class="workflow-notice failure" role="alert">
              <span class="i-lucide-circle-alert notice-icon" aria-hidden="true" />
              <span>{{ t('Source collection failed. Inspect its authorized binding and source status in chat; no collector checkpoint was advanced for this failure.') }} <code>{{ sourceStatus.error }}</code></span>
            </p>
            <p v-if="runSnapshot && !runError && documentQuery.run && !selectedRun" class="workflow-notice" role="status">
              <span class="i-lucide-info notice-icon" aria-hidden="true" />
              <span>{{ t('This run is no longer retained. The current definition is shown instead.') }}</span>
            </p>
            <p v-if="notice" class="workflow-notice" role="status">
              <span class="i-lucide-check notice-icon" aria-hidden="true" />
              <span>{{ notice }}</span>
            </p>
            <p v-if="operationError" class="workflow-notice failure" role="alert">
              <span class="i-lucide-circle-alert notice-icon" aria-hidden="true" />
              <span>{{ operationError }}</span>
            </p>

            <p class="workflow-explanation">{{ t('A workflow run is not a model session. Deterministic actions can finish without starting a conversation.') }}</p>

            <WorkflowAutomationProfile v-if="!retired" :key="`${apiBase}:${definition.id}`" :api-base="apiBase" :definition="definition" :active="enabled" />

            <section class="inspector-section">
              <div class="workflow-map-heading">
                <h3>{{ selectedRun ? t('This run configuration') : t('Current configuration') }}</h3>
                <button v-if="selectedRun" class="btn btn-sm" @click="selectRun()">{{ t('Current configuration') }}</button>
              </div>
              <p v-if="selectedRun && selectedRun.definition.revision !== definition.revision" class="workflow-explanation">{{ t('This run retains its admitted definition. Later edits apply to future runs.') }}</p>
              <p v-if="!selectedRun && runSnapshot && !runError" class="workflow-explanation">{{ t('Latest retained run state') }}</p>

              <dl v-if="scheduleRows.length" class="meta-rows">
                <div v-for="row in scheduleRows" :key="row.label" class="meta-row">
                  <dt>{{ row.label }}</dt><dd>{{ row.value }}</dd>
                </div>
              </dl>

              <details class="graph-text" :open="!!inspectedNode">
                <summary>
                  <span class="trace-chevron i-lucide-chevron-right" aria-hidden="true" />
                  <span>{{ t('Node details') }}</span>
                  <span class="section-count">{{ graph.length }}</span>
                </summary>
                <ol class="node-detail-list">
                  <li v-for="node in graph" :key="node.id">
                    <details class="workflow-node" :data-state="node.status" :open="inspectedNode === node.id">
                      <summary>
                        <span class="trace-chevron i-lucide-chevron-right" aria-hidden="true" />
                        <span class="node-summary-copy">
                          <strong>{{ node.label }}</strong>
                          <span class="node-summary-detail">{{ node.detail }}</span>
                        </span>
                        <span class="workflow-state" :data-state="node.status">{{ workflowStatus(node.status) }}</span>
                      </summary>
                      <div class="node-detail-body">
                        <p v-if="node.targetSessionId" class="node-target-line">
                          <RouterLink class="inspector-link" :to="{ name: 'chat', params: { projectId, sessionId: node.targetSessionId } }">
                            <span>{{ t('Target session') }}: {{ node.targetSessionId }}</span>
                            <span class="i-lucide-arrow-up-right" aria-hidden="true" />
                          </RouterLink>
                        </p>
                        <p v-if="node.description" class="workflow-explanation">{{ node.description }}</p>
                        <pre>{{ JSON.stringify(node.config, null, 2) }}</pre>
                      </div>
                    </details>
                  </li>
                </ol>
              </details>

              <div v-if="githubTarget" class="workflow-target-card">
                <div class="target-links">
                  <RouterLink class="inspector-link" :to="{ name: 'chat', params: { projectId, sessionId: githubTarget.sessionId } }">
                    <span>{{ t('Target session') }}: {{ githubTarget.sessionId }}</span>
                    <span class="i-lucide-arrow-up-right" aria-hidden="true" />
                  </RouterLink>
                  <RouterLink class="inspector-link" :to="{ name: 'project-board', params: { projectId }, query: { work: githubTarget.workKey } }">
                    <span>{{ t('Open Work') }}: {{ githubTarget.workKey }}</span>
                    <span class="i-lucide-arrow-up-right" aria-hidden="true" />
                  </RouterLink>
                </div>
                <p class="workflow-explanation">{{ t('Inbox acceptance is not user visibility or completed Work.') }}</p>
              </div>

              <p v-if="displayed.gate" class="workflow-explanation">{{ displayed.gate.first === 'baseline' ? t('First successful collection establishes a baseline without actions.') : t('First successful collection acts on observations not seen before.') }}</p>

              <details class="workflow-definition">
                <summary>
                  <span class="trace-chevron i-lucide-chevron-right" aria-hidden="true" />
                  <span>{{ t('Source and definition details') }}</span>
                </summary>
                <div class="definition-body">
                  <dl class="meta-rows">
                    <div class="meta-row meta-row-stacked"><dt>{{ t('Source ID') }}</dt><dd><code>{{ displayed.source.id }}</code></dd></div>
                    <div class="meta-row meta-row-stacked"><dt>{{ t('Owner session') }}</dt><dd><code>{{ displayed.owner || t('Host managed') }}</code></dd></div>
                    <div class="meta-row meta-row-stacked"><dt>{{ t('Agent resource') }}</dt><dd><code>{{ `v:workflows/definitions/${encodeURIComponent(definition.id)}.json` }}</code></dd></div>
                  </dl>
                  <pre>{{ JSON.stringify(displayed, null, 2) }}</pre>
                </div>
              </details>
            </section>

            <section v-if="selectedRun" class="workflow-run-detail" :aria-label="t('Selected run')">
              <header class="run-detail-header">
                <h3>{{ t('Selected run') }}</h3>
                <span class="workflow-state" :data-state="selectedRun.status">
                  <span class="status-mark" aria-hidden="true" />
                  <span>{{ scheduleOutcome(selectedRun) ?? workflowStatus(selectedRun.status) }}</span>
                </span>
              </header>
              <dl class="meta-rows">
                <div class="meta-row meta-row-stacked"><dt>{{ t('Run ID') }}</dt><dd><code>{{ selectedRun.id }}</code></dd></div>
                <div class="meta-row"><dt>{{ t('Admitted') }}</dt><dd>{{ formatDateTime(selectedRun.timestamp) }}</dd></div>
                <div class="meta-row"><dt>{{ t('Current node attempts') }}</dt><dd class="tabular-num">{{ selectedRun.attempts }}</dd></div>
                <div v-for="row in scheduleRunRows" :key="row.label" class="meta-row">
                  <dt>{{ row.label }}</dt><dd>{{ row.value }}</dd>
                </div>
                <div v-if="selectedRun.output?.sessionId" class="meta-row meta-row-stacked"><dt>{{ t('Session ID') }}</dt><dd><code>{{ selectedRun.output.sessionId }}</code></dd></div>
              </dl>
              <p v-if="!retired && selectedRun.error" class="workflow-run-hint" :data-state="selectedRun.status">{{ workflowHint(selectedRun.error) }}</p>
              <p v-if="!retired && selectedRun.status === 'retry' && selectedRun.nextAt" class="workflow-explanation">{{ t('Next eligible retry') }}: {{ formatDateTime(selectedRun.nextAt) }}</p>
              <p v-if="selectedRun.output?.stale" class="workflow-explanation">{{ t('An older observation was ignored; the stored data is retained.') }}</p>
              <div class="workflow-actions">
                <RouterLink v-if="selectedRun.output?.sessionId" class="btn btn-sm" :to="{ name: 'chat', params: { projectId, sessionId: selectedRun.output.sessionId } }">{{ t('Open model session') }}</RouterLink>
                <RouterLink v-if="selectedRun.output?.workKey" class="btn btn-sm" :to="{ name: 'project-board', params: { projectId }, query: { work: selectedRun.output.workKey } }">{{ t('Open Work') }}</RouterLink>
                <button v-if="!retired && ['blocked', 'retry'].includes(selectedRun.status)" class="btn btn-sm" :disabled="busy || !!error" @click="requestRetry(selectedRun)">{{ t('Retry run') }}</button>
                <button v-if="!retired && ['queued', 'retry', 'blocked'].includes(selectedRun.status)" class="btn btn-sm" :disabled="busy || !!error" @click="operate('cancel', selectedRun.id)">{{ t('Cancel run') }}</button>
              </div>
              <div v-if="!retired && confirmation === selectedRun.id" class="workflow-confirm" role="alert">
                <p>{{ t('Confirm only after inspecting the destination. Retrying may duplicate an effect that already happened. Cancellation does not undo accepted effects.') }}</p>
                <div class="workflow-confirm-actions">
                  <button class="btn btn-sm" :disabled="busy" @click="operate('retry', selectedRun.id, true)">{{ t('I inspected effects — retry') }}</button>
                  <button class="btn btn-sm" :disabled="busy" @click="confirmation = ''">{{ t('Keep blocked') }}</button>
                </div>
              </div>
              <p v-if="!selectedRun.output?.sessionId" class="workflow-explanation">{{ t('No model session was recorded for this run.') }}</p>
            </section>

            <section class="workflow-runs" :aria-label="t('Recent workflow runs')">
              <header class="runs-header">
                <h3>{{ t('Recent workflow runs') }} <span v-if="runs.length" class="section-count">{{ runs.length }}</span></h3>
                <small>{{ t('Latest 30 retained runs') }}</small>
              </header>
              <p v-if="runError" role="alert" class="workflow-notice failure">
                <span class="i-lucide-circle-alert notice-icon" aria-hidden="true" />
                <span>{{ runError }}</span>
                <button class="btn btn-sm" @click="runLease?.refresh()">{{ t('Retry') }}</button>
              </p>
              <p v-else-if="!runSnapshot" class="workflow-explanation" role="status">{{ t('Loading workflow runs…') }}</p>
              <p v-else-if="!runs.length" class="workflow-explanation">{{ t('No runs have been admitted yet. A baseline or idle source may produce no run.') }}</p>
              <ol v-else class="runs-list">
                <li v-for="run in runs" :key="run.id" class="run-item" :data-selected="selectedRun?.id === run.id">
                  <button class="workflow-run-choice" :class="{ selected: selectedRun?.id === run.id }" :aria-pressed="selectedRun?.id === run.id" @click="selectRun(run.id)">
                    <time :datetime="run.timestamp">{{ formatDateTime(run.timestamp) }}</time>
                    <span class="workflow-state" :data-state="run.status">{{ scheduleOutcome(run) ?? workflowStatus(run.status) }}</span>
                    <code>{{ run.id }}</code>
                  </button>
                  <div class="run-item-meta">
                    <RouterLink v-if="run.output?.sessionId" class="run-session-link" :to="{ name: 'chat', params: { projectId, sessionId: run.output.sessionId } }">
                      <span class="i-lucide-message-square session-icon" aria-hidden="true" />
                      <span>{{ t('Open model session') }}: {{ run.output.sessionId }}</span>
                      <span class="i-lucide-arrow-up-right" aria-hidden="true" />
                    </RouterLink>
                    <p v-else class="workflow-explanation">{{ t('No model session was recorded for this run.') }}</p>
                  </div>
                </li>
              </ol>
            </section>

            <footer v-if="!retired" class="workflow-footer">
              <RouterLink class="inspector-link" :to="chatLocation">
                <span class="i-lucide-message-square-plus" aria-hidden="true" />
                <span>{{ t('Create or edit in chat') }}</span>
                <span class="i-lucide-arrow-up-right" aria-hidden="true" />
              </RouterLink>
              <p>{{ t('Pause, resume, retry and cancel are operational controls, not configuration edits. Pausing does not roll back accepted effects.') }}</p>
            </footer>
          </div>
        </div>
      </aside>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, useId, onActivated, onDeactivated, onUnmounted, ref, shallowRef, watch } from 'vue'
import { useWorkflowResourceStore } from '../stores/workflow.ts'
import { WorkflowInputReferencesKey, workflowInputReference, botInputReference } from '../workflow-input-references.ts'
import WorkflowGraph from './WorkflowGraph.vue'
import BotWorkflowInspector from './BotWorkflowInspector.vue'
import { botCanvas } from '../bot-workflows.ts'
import WorkflowAutomationProfile from './WorkflowAutomationProfile.vue'
import SidebarResizer from './SidebarResizer.vue'
import HoverInfo from './HoverInfo.vue'
import { useRoute, useRouter } from 'vue-router'
import { useAutomationCatalog } from '../composables/useAutomationCatalog.ts'
import { scheduleDetails, scheduleOutcome, scheduleRunDetails } from '../workflow-schedule.ts'
import { activeWorkflowDefinitions, retiredLearningWorkflow, workflowAutomation } from '../workflow-automation.ts'
import { canToggleAutomation } from '../automations.ts'
import { isRecord } from '../folders-sidebar.ts'
import { t, formatDateTime } from '../i18n.ts'
import { createWorkflowClient, recentWorkflowRuns, workflowConversation, workflowGraph, workflowHint, workflowStatus, type WorkflowRun, type WorkflowSnapshot } from '../workflows.ts'
const props = withDefaults(defineProps<{ apiBase: string; projectId: string; active?: boolean }>(), { active: true })
const emit = defineEmits<{ 'clear-selection': [] }>()
const route = useRoute(), router = useRouter()
// Other documents/routes must not clear an open Workflow's inspector.
const documentQuery = shallowRef(route.query)
watch(() => route.fullPath, () => {
  if (route.name === 'project-workflows' && route.params.projectId === props.projectId) documentQuery.value = route.query
})
const { owner } = useWorkflowResourceStore()
const resourceLease = shallowRef<ReturnType<typeof owner.acquire>>()
const snapshot = computed(() => resourceLease.value?.state.value.value)
const loading = computed(() => resourceLease.value?.state.value.loading ?? false)
const error = computed(() => resourceLease.value?.state.value.error ?? '')
const operationError = ref(''), busy = ref(false), confirmation = ref(''), notice = ref('')
const activated = ref(true), pageVisible = ref(typeof document === 'undefined' || !document.hidden)
const enabled = computed(() => props.active && activated.value && pageVisible.value)
const catalog = useAutomationCatalog(() => props.apiBase, () => enabled.value)
const operationId = ref('')
const activeDefinitions = computed(() => activeWorkflowDefinitions(snapshot.value?.definitions ?? []))
const definition = computed(() => typeof documentQuery.value.workflow === 'string' ? snapshot.value?.definitions.find(d => d.id === documentQuery.value.workflow) : activeDefinitions.value[0])
const retired = computed(() => retiredLearningWorkflow(definition.value?.id ?? ''))
const sourceStatus = computed(() => retired.value ? undefined : snapshot.value?.sources?.find(s => s.kind === definition.value?.source.kind && s.id === definition.value?.source.id))
const runLease = shallowRef<ReturnType<typeof owner.acquire>>()
const runSnapshot = computed(() => runLease.value?.state.value.value)
const runError = computed(() => runLease.value?.state.value.error ?? '')
const runs = computed(() => definition.value && runSnapshot.value ? recentWorkflowRuns(runSnapshot.value, definition.value.id) : [])
const runWorkflow = computed(() => typeof documentQuery.value.workflow === 'string' && !documentQuery.value.bot ? definition.value?.id : undefined)
const linkedRun = computed(() => typeof documentQuery.value.run === 'string' ? documentQuery.value.run : undefined)
watch(() => [props.apiBase, props.projectId, enabled.value, runWorkflow.value, linkedRun.value] as const,
  ([base, project, active, workflow, run], old, cleanup) => {
    // Keep the last snapshot for this inquiry when switching to the chat tab,
    // but release polling and never reuse it for a different workflow/run.
    if (!old || base !== old[0] || project !== old[1] || workflow !== old[3] || run !== old[4]) runLease.value = undefined
    if (!active || !workflow) return
    const lease = owner.acquire(base, project, { workflow, run })
    runLease.value = lease
    cleanup(lease.release)
  }, { immediate: true, flush: 'sync' })
const githubTarget = computed(() => {
  const node = displayed.value?.nodes.find(n => n.kind === 'github-notify')
  const target = node?.subscription as { sessionId?: unknown; workKey?: unknown } | undefined
  return typeof target?.sessionId === 'string' && typeof target.workKey === 'string' ? { sessionId: target.sessionId, workKey: target.workKey } : undefined
})
const selectedRun = computed(() => runSnapshot.value?.runs.find(r => r.workflow === definition.value?.id && r.id === documentQuery.value.run))
const displayed = computed(() => selectedRun.value?.definition ?? definition.value)
const scheduleRunRows = computed(() => scheduleRunDetails(selectedRun.value))
const scheduleRows = computed(() => displayed.value ? scheduleDetails(displayed.value, selectedRun.value ? undefined : sourceStatus.value) : [])
const graph = computed(() => displayed.value ? workflowGraph(displayed.value, selectedRun.value ?? runSnapshot.value?.runs.find(r => r.definition.revision === displayed.value?.revision)) : [])
const inspector = ref<HTMLElement>(), inspectedNode = ref<string>(), inspectedFlow = ref<string>(), graphView = ref<InstanceType<typeof WorkflowGraph>>()
watch(() => documentQuery.value.workflow, id => { if (typeof id === 'string' && id !== inspectedFlow.value) inspectedNode.value = undefined })
const referenceHub = inject(WorkflowInputReferencesKey, undefined)
const inspectorId = useId(), inspectorWidth = ref(380)
const blockedTotal = computed(() => snapshot.value?.blockedCount ?? snapshot.value?.runs.filter(run => run.status === 'blocked').length ?? 0)
const botFlows = computed(() => botCanvas(snapshot.value?.bots))
const empty = computed(() => !!snapshot.value && !activeDefinitions.value.length && !botFlows.value.length && !retired.value)
const selectedBot = computed(() => botFlows.value.find(flow => flow.definition.id === documentQuery.value.bot || typeof documentQuery.value.bot === 'string' && Object.hasOwn(flow.selectionAliases ?? {}, documentQuery.value.bot)))
const botSelectedNode = computed(() => inspectedNode.value ?? (typeof documentQuery.value.bot === 'string' ? selectedBot.value?.selectionAliases?.[documentQuery.value.bot] : undefined))
watch(() => documentQuery.value.bot, () => { inspectedNode.value = undefined })
// Restore only nodes present in the displayed graph; stale links never select a neighbour.
watch(() => [documentQuery.value.node, graph.value, selectedBot.value] as const, ([node, nodes, bot]) => {
  if (typeof node !== 'string') return
  inspectedNode.value = undefined
  const available = bot ? bot.graph : nodes
  if (!available?.some(item => item.id === node)) return
  inspectedNodeScope.value = nodeScope.value
  inspectedNode.value = node
}, { flush: 'post' })
const inspectorOpen = computed(() => !!selectedBot.value || typeof documentQuery.value.workflow === 'string' && !!definition.value)
// The open document owns the selection, not the canvas viewport. This also
// supports one-pane layouts where switching to chat hides the canvas.
const nodeScope = computed(() => JSON.stringify([props.projectId, displayed.value?.id, displayed.value?.revision, linkedRun.value]))
const inspectedNodeScope = ref<string>()
const referenceSelection = computed(() => {
  if (!inspectorOpen.value || retired.value) return
  if (selectedBot.value) return botInputReference(props.projectId, selectedBot.value, botSelectedNode.value)
  if (linkedRun.value && !selectedRun.value) return
  if (inspectedNode.value && (nodeScope.value !== inspectedNodeScope.value)) return
  return displayed.value ? workflowInputReference(props.projectId, displayed.value, inspectedNode.value, selectedRun.value) : undefined
})
watch(referenceSelection, item => referenceHub?.select?.(item, () => { void closeInspector() }, props.projectId), { immediate: true, flush: 'sync' })
onUnmounted(() => referenceHub?.select?.(undefined, undefined, props.projectId))
async function closeInspector() {
  inspectedNode.value = undefined
  documentQuery.value = {}
  emit('clear-selection')
  // In a split workbench the current route can belong to the chat target.
  // Clear this document's selection without changing that chat (or its child).
  if (route.name === 'project-workflows' && route.params.projectId === props.projectId) await router.replace({ query: {} })
  await nextTick(); graphView.value?.focusCanvas()
}
const canvasFlows = computed(() => [...activeDefinitions.value.map(flow => {
  const selected = selectedRun.value?.workflow === flow.id ? selectedRun.value : undefined
  const job = workflowAutomation(catalog.jobs.value, flow.id)
  const schedule = flow.nodes.find(node => node.kind === 'schedule-action')
  const configured = job ? (job.toggleEnabled ?? job.configuredEnabled ?? job.enabled) : isRecord(schedule?.job) ? schedule.job.enabled !== false : true
  const source = snapshot.value?.sources?.find(source => source.kind === flow.source.kind && source.id === flow.source.id)
  const effective = flow.enabled && (job ? job.enabled : source?.enabled ?? configured)
  const available = !catalog.error.value && catalog.loaded.value && !catalog.loading.value
  const control = {
    enabled: flow.enabled && configured,
    disabled: busy.value || !!error.value || !available || !!job && !canToggleAutomation(job),
    busy: busy.value && operationId.value === flow.id,
    error: operationId.value === flow.id ? operationError.value : undefined,
    notice: job?.disabledByGlobal ? t('Learning is disabled globally. This control saves the workflow preference only.') : !available ? t('Workflow controls are unavailable. Refresh to retry.') : undefined,
  }
  return { definition: selected?.definition ?? flow, conversation: workflowConversation(flow, runSnapshot.value?.runs ?? [], available ? catalog.jobs.value : []), enabled: effective, control, snapshot: !!selected, run: selected ?? runSnapshot.value?.runs.find(run => run.workflow === flow.id && run.definition.revision === flow.revision) }
}), ...botFlows.value])
const selectedControl = computed(() => canvasFlows.value.find(flow => flow.definition.id === definition.value?.id)?.control)
async function inspectFlow(id: string, nodeId?: string) {
  inspectedFlow.value = id
  const run = selectedRun.value?.workflow === id ? selectedRun.value : undefined
  const clicked = run?.definition ?? snapshot.value?.definitions.find(flow => flow.id === id)
  const scope = JSON.stringify([props.projectId, clicked?.id, clicked?.revision, run?.id])
  await router.replace({ name: 'project-workflows', params: { projectId: props.projectId }, query: botFlows.value.some(flow => flow.definition.id === id) ? { bot: id } : { workflow: id, ...(run ? { run: run.id } : {}) } })
  inspectedNodeScope.value = scope
  inspectedNode.value = nodeId
  confirmation.value = ''; operationError.value = ''; notice.value = ''
  await nextTick(); inspector.value?.focus({ preventScroll: true })
}
const chatLocation = computed(() => ({ name: 'chat', params: { projectId: props.projectId } }))
let mutation: AbortController | undefined
function refreshAll() { catalog.refresh(); void refresh() }
async function refresh() { if (enabled.value) await Promise.all([resourceLease.value?.refresh(), runLease.value?.refresh()]) }

function selectRun(id?: string) { inspectedNode.value = undefined; confirmation.value = ''; void router.replace({ query: { workflow: definition.value?.id, ...(id ? { run: id } : {}) } }) }
function requestRetry(run: WorkflowRun) { if (run.status === 'blocked') confirmation.value = run.id; else void operate('retry', run.id) }
async function operate(action: 'pause' | 'resume' | 'retry' | 'cancel', id: string, acknowledgeReplay = false) {
  if (busy.value || (action === 'retry' || action === 'cancel' ? retired.value : retiredLearningWorkflow(id))) return
  busy.value = true; operationId.value = id; operationError.value = ''; notice.value = ''
  const controller = mutation = new AbortController(), base = props.apiBase, project = props.projectId
  try {
    await createWorkflowClient(base, project).control(id, action, acknowledgeReplay, controller.signal)
    if (!controller.signal.aborted) { notice.value = t('Control saved. Accepted effects are not rolled back.'); confirmation.value = '' }
  } catch {
    if (!controller.signal.aborted) operationError.value = t('Control was not confirmed. Refresh and inspect the current state before trying again; the request may have been applied.')
  } finally { if (mutation === controller) { mutation = undefined; busy.value = false; catalog.refresh(); void refresh() } }
}
function visibility() { pageVisible.value = !document.hidden }
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', visibility)
watch(() => [props.apiBase, props.projectId, enabled.value] as const, ([base, project, active], _old, cleanup) => {
  mutation?.abort(); mutation = undefined; busy.value = false
  if (_old && (base !== _old[0] || project !== _old[1])) resourceLease.value = undefined
  operationError.value = ''; confirmation.value = ''; notice.value = ''
  if (!active) return
  const lease = owner.acquire(base, project)
  resourceLease.value = lease
  cleanup(lease.release)
}, { immediate: true, flush: 'sync' })
onActivated(() => { activated.value = true })
onDeactivated(() => { activated.value = false })
onUnmounted(() => { activated.value = false; mutation?.abort(); if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', visibility) })
</script>

<style scoped>
.workflow-manager { display: flex; flex: 1; flex-direction: column; min-height: 0; min-width: 0; color: var(--c-text); font-size: 13px; container-type: inline-size; }
.workflow-heading { display: flex; justify-content: flex-end; padding: 8px 20px; border-bottom: 1px solid var(--c-border); }
h2, h3, p { margin: 0; }
.workflow-refresh { margin-inline-start: auto; }
.workflow-layout { position: relative; display: grid; grid-template-columns: minmax(0, 1fr); min-height: 0; flex: 1; overflow: hidden; }
.workflow-layout.has-inspector { grid-template-columns: minmax(0, 1fr) var(--workflow-inspector-width); }
.workflow-inspector { position: relative; min-width: 0; overflow: auto; padding: 16px; border-left: 1px solid var(--c-border); background: var(--c-bg-card); }
.workflow-inspector:focus { outline: none; }
.workflow-inspector:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }

.workflow-inspection { min-width: 0; color: var(--c-text); font-size: 13px; line-height: 1.5; }
.inspector-toolbar {
  position: sticky;
  top: -16px;
  z-index: 2;
  margin: -16px -16px 0;
  padding: 12px 16px;
  background: var(--c-bg-card);
  border-bottom: 1px solid var(--c-border);
}
.workflow-title { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.workflow-title-main { min-width: 0; flex: 1; }
.workflow-title-row { display: flex; align-items: center; gap: 7px; min-width: 0; }
.workflow-heading-icon { flex: 0 0 15px; width: 15px; height: 15px; color: var(--c-text-secondary); }
.workflow-title h2 { font-size: 15px; font-weight: 600; line-height: 20px; overflow-wrap: anywhere; }
.workflow-title-id { margin-top: 3px; font-size: 11.5px; line-height: 16px; color: var(--c-text-muted); overflow-wrap: anywhere; }
.workflow-title-id code { font-family: var(--font-mono); font-size: 11.5px; color: var(--c-text-secondary); }
.inspector-close { flex-shrink: 0; padding: 6px; min-width: 32px; border-color: transparent; background: transparent; color: var(--c-text-secondary); }
.inspector-close:hover { border-color: transparent; background: var(--c-bg-muted); color: var(--c-text); }

.inspector-body { display: flex; flex-direction: column; gap: 16px; padding-top: 14px; }

.workflow-overview-card { border: 1px solid var(--c-border); background: var(--c-bg-soft); }
.workflow-summary-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1px;
  margin: 0;
  background: var(--c-border-soft);
  border-bottom: 1px solid var(--c-border-soft);
}
.workflow-summary-grid:has(> .summary-cell:only-child) { grid-template-columns: minmax(0, 1fr); }
.summary-cell { min-width: 0; padding: 9px 10px; background: var(--c-bg-soft); }
.summary-cell-wide { grid-column: 1 / -1; }
.summary-cell dt { font-size: 11px; line-height: 15px; color: var(--c-text-muted); margin-bottom: 3px; }
.summary-cell dd { margin: 0; font-size: 12.5px; font-weight: 500; line-height: 18px; color: var(--c-text); overflow-wrap: anywhere; }
.summary-cell dd[data-muted="true"] { color: var(--c-text-muted); font-weight: 400; }

.workflow-primary-control { display: flex; }
.workflow-toggle-btn {
  width: 100%;
  justify-content: flex-start;
  gap: 8px;
  min-height: 36px;
  padding: 8px 10px;
  border: 0;
  background: transparent;
  font-size: 12.5px;
  font-weight: 500;
  transition: background-color 140ms ease-out, color 140ms ease-out;
}
.workflow-toggle-btn:hover:not(:disabled) { background: var(--c-bg-muted); color: var(--c-primary); }
.btn-icon { flex: 0 0 14px; width: 14px; height: 14px; color: var(--c-text-secondary); }
.workflow-toggle-btn:hover:not(:disabled) .btn-icon { color: var(--c-primary); }

.status-inline { display: inline-flex; align-items: center; gap: 6px; min-width: 0; color: var(--c-text); }
.status-mark { flex: 0 0 6px; width: 6px; height: 6px; background: var(--c-text-muted); }
.status-inline[data-tone="success"] { color: var(--c-success); }
.status-inline[data-tone="success"] .status-mark { background: var(--c-success); }

.workflow-notice {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 9px 11px;
  border: 1px solid var(--c-border);
  background: var(--c-bg-soft);
  font-size: 12px;
  line-height: 1.5;
  color: var(--c-text-secondary);
  overflow-wrap: anywhere;
}
.workflow-notice.failure {
  border-color: color-mix(in srgb, var(--c-error) 40%, var(--c-border));
  background: var(--c-error-bg);
  color: var(--c-error);
}
.notice-icon { flex: 0 0 14px; width: 14px; height: 14px; margin-top: 2px; }

.workflow-explanation { font-size: 12px; color: var(--c-text-muted); line-height: 1.55; max-width: 75ch; overflow-wrap: anywhere; }

.inspector-section { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.workflow-map-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.workflow-map-heading h3,
.workflow-run-detail h3,
.workflow-runs h3 {
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  color: var(--c-text-secondary);
  display: flex;
  align-items: center;
  gap: 6px;
}

.section-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 17px;
  padding: 0 5px;
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--c-text-secondary);
  background: var(--c-bg-muted);
}

.workflow-state {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 500;
  color: var(--c-text-secondary);
  flex-shrink: 0;
}
.workflow-state[data-state="completed"] { color: var(--c-success); }
.workflow-state[data-state="completed"] .status-mark { background: var(--c-success); }
.workflow-state[data-state="blocked"],
.workflow-run-hint[data-state="blocked"],
.workflow-message.warning { color: var(--c-warn); }
.workflow-state[data-state="blocked"] .status-mark { background: var(--c-warn); }
.workflow-state[data-state="retry"],
.workflow-state[data-state="failed"],
.failure { color: var(--c-error); }
.workflow-state[data-state="retry"] .status-mark,
.workflow-state[data-state="failed"] .status-mark { background: var(--c-error); }
.workflow-state[data-state="running"] { color: var(--c-info); }
.workflow-state[data-state="running"] .status-mark { background: var(--c-info); }

.graph-text,
.workflow-definition {
  border: 1px solid var(--c-border);
  background: var(--c-bg-soft);
}
.graph-text > summary,
.workflow-definition > summary {
  display: flex;
  align-items: center;
  gap: 6px;
  list-style: none;
  min-height: 36px;
  padding: 8px 10px;
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
  color: var(--c-text);
  overflow-wrap: anywhere;
  transition: background-color 140ms ease-out, color 140ms ease-out;
}
.graph-text > summary::-webkit-details-marker,
.workflow-definition > summary::-webkit-details-marker,
.workflow-node > summary::-webkit-details-marker { display: none; }
.graph-text > summary:hover,
.workflow-definition > summary:hover,
.workflow-node > summary:hover { background: var(--c-bg-muted); color: var(--c-text); }
.graph-text[open] > summary,
.workflow-definition[open] > summary { border-bottom: 1px solid var(--c-border-soft); }
.graph-text[open] > summary > .trace-chevron,
.workflow-definition[open] > summary > .trace-chevron,
.workflow-node[open] > summary > .trace-chevron { transform: rotate(90deg); }

.node-detail-list { list-style: none; margin: 0; padding: 0; }
.node-detail-list > li { border-top: 1px solid var(--c-border-soft); }
.node-detail-list > li:first-child { border-top: 0; }

.workflow-node > summary {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  list-style: none;
  min-height: 36px;
  padding: 8px 10px;
  cursor: pointer;
  color: var(--c-text);
  transition: background-color 140ms ease-out;
}
.workflow-node > summary > .trace-chevron { margin-top: 2px; color: var(--c-text-muted); }
.node-summary-copy { display: flex; flex-direction: column; gap: 1px; flex: 1; min-width: 0; }
.node-summary-copy strong { font-size: 12.5px; font-weight: 500; color: var(--c-text); overflow-wrap: anywhere; }
.node-summary-detail { font-size: 11.5px; color: var(--c-text-muted); overflow-wrap: anywhere; }
.node-detail-body { display: flex; flex-direction: column; gap: 8px; padding: 8px 10px 10px; background: var(--c-bg-card); border-top: 1px solid var(--c-border-soft); }
.node-target-line { font-size: 12px; }

.workflow-target-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--c-border-soft);
  background: var(--c-bg-soft);
}
.target-links { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }

.inspector-link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 26px;
  font-size: 12px;
  font-weight: 500;
  color: var(--c-primary);
  text-decoration: none;
  text-underline-offset: 3px;
  overflow-wrap: anywhere;
}
.inspector-link:hover { color: var(--c-primary-hover); text-decoration: underline; }

.definition-body { display: flex; flex-direction: column; gap: 10px; padding: 10px; background: var(--c-bg-card); }

.meta-rows { display: flex; flex-direction: column; margin: 0; }
.meta-row {
  display: grid;
  grid-template-columns: minmax(0, 110px) minmax(0, 1fr);
  align-items: baseline;
  gap: 4px 12px;
  padding: 5px 0;
  border-bottom: 1px solid var(--c-border-soft);
}
.meta-row:first-child { padding-top: 0; }
.meta-row:last-child { padding-bottom: 0; border-bottom: 0; }
.meta-row-stacked { grid-template-columns: minmax(0, 1fr); gap: 2px; }
.meta-row dt { font-size: 12px; color: var(--c-text-muted); }
.meta-row dd { margin: 0; font-size: 12.5px; color: var(--c-text); overflow-wrap: anywhere; }
.tabular-num { font-variant-numeric: tabular-nums; }

pre {
  margin: 0;
  padding: 10px 12px;
  max-height: 260px;
  overflow: auto;
  border: 1px solid var(--c-border-soft);
  background: var(--c-bg-soft);
  color: var(--c-text-body);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
code { font-family: var(--font-mono); font-size: 12px; overflow-wrap: anywhere; }

.workflow-run-detail {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--c-selection-border);
  background: var(--c-bg-soft);
}
.run-detail-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--c-border-soft);
}
.workflow-run-hint { font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
.workflow-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.workflow-actions .btn { background: var(--c-bg-card); }
.workflow-actions .btn:hover:not(:disabled) { background: var(--c-bg-muted); }

.workflow-confirm {
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--c-warn) 50%, var(--c-border));
  background: var(--c-warn-bg);
}
.workflow-confirm p { margin: 0 0 10px; font-size: 12px; line-height: 1.5; color: var(--c-warn); }
.workflow-confirm-actions { display: flex; flex-wrap: wrap; gap: 8px; }

.workflow-runs { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.runs-header { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.runs-header small { font-size: 11px; font-weight: 400; color: var(--c-text-muted); }
.runs-list { list-style: none; margin: 0; padding: 0; border: 1px solid var(--c-border); background: var(--c-bg-soft); }
.run-item { border-top: 1px solid var(--c-border-soft); }
.run-item:first-child { border-top: 0; }
.run-item[data-selected="true"] { background: color-mix(in srgb, var(--c-selection-bg) 40%, var(--c-bg-soft)); }

.workflow-run-choice {
  width: 100%;
  padding: 8px 10px 6px;
  background: transparent;
  border: 0;
  border-bottom: 1px solid transparent;
  color: var(--c-text);
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  text-align: start;
  gap: 3px 12px;
  cursor: pointer;
  transition: background-color 140ms ease-out, color 140ms ease-out;
}
.workflow-run-choice:hover { background: var(--c-bg-muted); }
.workflow-run-choice.selected {
  background: var(--c-selection-bg);
  border-bottom-color: var(--c-selection-border);
}
.workflow-run-choice time { font-size: 12.5px; font-weight: 500; font-variant-numeric: tabular-nums; }
.workflow-run-choice.selected time { color: var(--c-primary); }
.workflow-run-choice code { grid-column: 1 / -1; font-size: 11.5px; color: var(--c-text-muted); }

.run-item-meta { padding: 4px 10px 8px; }
.run-session-link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 24px;
  font-size: 12px;
  font-weight: 500;
  color: var(--c-primary);
  text-decoration: none;
  text-underline-offset: 3px;
  overflow-wrap: anywhere;
}
.run-session-link:hover { color: var(--c-primary-hover); text-decoration: underline; }
.session-icon { flex: 0 0 13px; width: 13px; height: 13px; color: var(--c-text-muted); }

.workflow-message { padding: 12px 20px; }
.workflow-message p { margin-bottom: 8px; }
.workflow-empty { padding: 40px 24px; }
.workflow-empty p { margin: 12px 0 20px; max-width: 65ch; line-height: 1.6; color: var(--c-text-secondary); }
.workflow-footer {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  padding-top: 12px;
  border-top: 1px solid var(--c-border);
}
.workflow-footer p { font-size: 11.5px; color: var(--c-text-muted); line-height: 1.5; }

button:focus-visible, summary:focus-visible, a:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }

@media (prefers-reduced-motion: reduce) {
  .workflow-toggle-btn,
  .graph-text > summary,
  .workflow-definition > summary,
  .workflow-node > summary,
  .workflow-run-choice {
    transition: none;
  }
}

@container (max-width: 900px) {
  .workflow-layout.has-inspector { grid-template-columns: minmax(0, 1fr); }
  .workflow-inspector { position: absolute; inset: 0 0 0 auto; width: min(380px, 100%); box-sizing: border-box; z-index: 5; box-shadow: -8px 0 24px var(--c-shadow-soft); }
  .workflow-inspector :deep(.sidebar-resizer) { display: none; }
  .workflow-heading { padding-inline: 16px; }
}
@media (max-width: 700px), (pointer: coarse) {
  .workflow-run-choice,
  .inspector-close,
  .workflow-toggle-btn,
  .inspector-link,
  .run-session-link,
  summary,
  .btn { min-height: 44px; }
  .inspector-close { min-width: 44px; }
}
</style>
