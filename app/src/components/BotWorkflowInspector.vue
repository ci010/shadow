<template>
  <div class="bot-inspection">
    <header class="bot-heading">
      <div class="bot-heading-main">
        <div class="bot-heading-title">
          <span :class="headerIcon" class="heading-icon" aria-hidden="true" />
          <h2>{{ displayName }}</h2>
        </div>
        <p class="heading-kind">{{ headerKind }}</p>
      </div>
      <HoverInfo :text="t('Close')" v-slot="{ triggerProps }">
        <button v-bind="triggerProps" class="btn btn-ghost btn-sm close-action" :aria-label="t('Close')" @click="$emit('close')">
          <span class="i-lucide-x" aria-hidden="true" />
        </button>
      </HoverInfo>
    </header>

    <div class="bot-body">
      <p v-if="referenceUnavailable" class="bot-notice warn" role="status">
        <span class="i-lucide-triangle-alert notice-icon" aria-hidden="true" />
        <span>{{ t('Selected object cannot be referenced. Refresh and select a current published object.') }}</span>
      </p>

      <section v-if="connection || entry.connectionSettingsId" class="bot-overview-card">
        <dl v-if="connection" class="connection-summary">
          <div class="summary-cell">
            <dt>{{ t('Platform') }}</dt>
            <dd class="summary-platform">{{ connection.platform }}</dd>
          </div>
          <div class="summary-cell">
            <dt>{{ t('Connection state') }}</dt>
            <dd>
              <span class="status-inline" :data-tone="healthTone(connection.health)">
                <span class="status-mark" aria-hidden="true" />
                <span>{{ channelStateLabel({ state: connection.health, configured: true }) }}</span>
              </span>
            </dd>
          </div>
          <div class="summary-cell">
            <dt>{{ t('Configuration') }}</dt>
            <dd :data-muted="!connection.enabled || undefined">{{ connection.enabled ? t('Enabled') : t('Disabled') }}</dd>
          </div>
        </dl>
        <nav class="bot-actions" :aria-label="t('Connection')">
          <RouterLink v-if="entry.connectionSettingsId" class="configure-link" :aria-label="t('Configure BOT connection')" :to="{ name: 'project-settings', params: { projectId, section: 'connections' }, query: { connectionId: entry.connectionSettingsId } }">
            <span class="i-lucide-sliders-horizontal action-icon" aria-hidden="true" />
            <span>{{ t('Configure BOT connection') }}</span>
            <span class="i-lucide-arrow-up-right trailing-icon" aria-hidden="true" />
          </RouterLink>
          <p v-else class="unavailable-note">{{ t('Connection unavailable') }}</p>
        </nav>
      </section>
      <nav v-else class="standalone-actions" :aria-label="t('Connection')">
        <p class="unavailable-note">{{ t('Connection unavailable') }}</p>
      </nav>

      <p class="bot-explanation">{{ explanationText }}</p>

      <template v-if="entry.sinkProjection">
        <section class="bot-section receiver-directory">
          <header class="section-header">
            <h3>{{ t('Message receivers') }} <span class="section-count">{{ entry.sinkProjection.receivers.length }}</span></h3>
          </header>
          <p v-if="!entry.sinkProjection.receivers.length" class="empty-note">{{ t('No received conversations yet') }}</p>
          <ul v-else class="receiver-list">
            <li v-for="receiver in entry.sinkProjection.receivers" :key="receiver.id" class="receiver-item" :data-selected="selectedNode === `receiver:${receiver.id}`">
              <button class="receiver-choice" :aria-pressed="selectedNode === `receiver:${receiver.id}`" @click="$emit('select', `receiver:${receiver.id}`)">
                <span :class="receiverIcon(receiver.kind)" class="choice-icon" aria-hidden="true" />
                <span class="receiver-name">{{ receiverLabel(receiver) }}</span>
                <span class="receiver-platform">{{ receiver.address.platform }}</span>
              </button>
              <div class="receiver-meta">
                <p v-if="receiverDescription(receiver.id)" class="receiver-evidence">{{ receiverDescription(receiver.id) }}</p>
                <RouterLink v-if="sinkNavigationLocation(receiver.navigation)" class="history-link" :to="sinkNavigationLocation(receiver.navigation)!">
                  <span>{{ sinkNavigationLabel(receiver.navigation) }}</span>
                  <span class="i-lucide-arrow-up-right" aria-hidden="true" />
                </RouterLink>
                <p v-else class="empty-note">{{ t('Channel metadata unavailable. Waiting for received content.') }}</p>
              </div>
            </li>
          </ul>
        </section>

        <section class="bot-section bot-group-heading">
          <header class="section-header">
            <h3>{{ t('Associated BOTs') }} <span class="section-count">{{ associatedBotCount }}</span></h3>
          </header>
          <p class="section-hint">{{ t('BOT associations are configuration, not execution evidence.') }}</p>
          <p v-if="!associatedBotCount" class="empty-note">{{ t('No BOT association recorded') }}</p>
        </section>
      </template>

      <div v-if="(!entry.sinkProjection || relatedNodes.length) && relatedNodes.length" class="bot-node-list">
        <section v-for="node in relatedNodes" :key="node.id" class="bot-section bot-node-card" :data-node="node.id" :data-selected="selectedNode === node.id">
          <h3 class="node-choice-heading">
            <button class="bot-choice" :aria-pressed="selectedNode === node.id" @click="$emit('select', node.id)">
              <span :class="nodeIcon(node.nodeType)" class="choice-icon" aria-hidden="true" />
              <span class="bot-choice-label">{{ node.nodeType === 'deployment' ? field(deployment(node.config), 'agent') || node.label : node.label }}</span>
              <span v-if="selectedNode === node.id" class="i-lucide-check selected-mark" aria-hidden="true" />
            </button>
          </h3>

          <div class="node-card-body">
            <dl v-if="node.nodeType === 'connection'" class="meta-rows">
              <div class="meta-row"><dt>{{ t('Platform') }}</dt><dd>{{ field(node.config, 'platform') || t('Unavailable') }}</dd></div>
              <div class="meta-row"><dt>{{ t('Connection state') }}</dt><dd><span class="status-inline" :data-tone="healthTone(field(node.config, 'health'))"><span class="status-mark" aria-hidden="true" /><span>{{ connectionState(node.config) }}</span></span></dd></div>
            </dl>

            <dl v-else-if="node.nodeType === 'deployment'" class="meta-rows">
              <div class="meta-row meta-row-stacked">
                <dt>{{ t('BOT entry configuration') }}</dt>
                <dd class="entry-target">{{ entryLabel(node) }}</dd>
              </div>
              <div class="meta-row">
                <dt>{{ t('Mode') }}</dt>
                <dd class="mode-value">{{ field(deployment(node.config), 'mode') || t('Unavailable') }}</dd>
              </div>
              <div class="meta-row">
                <dt>{{ t('Package state') }}</dt>
                <dd>
                  <span class="status-inline" :data-tone="packageTone(node.config)">
                    <span class="status-mark" aria-hidden="true" />
                    <span>{{ packageState(node.config) }}</span>
                  </span>
                </dd>
              </div>
              <template v-if="field(node.config, 'kind')">
                <div class="meta-row">
                  <dt>{{ t('Entry type') }}</dt>
                  <dd>{{ field(node.config, 'kind') === 'observation' ? t('Observation entry') : t('Conversation entry') }}</dd>
                </div>
                <div class="meta-row">
                  <dt>{{ t('Trigger') }}</dt>
                  <dd :data-muted="!field(node.config, 'trigger') || undefined">
                    <span v-if="field(node.config, 'trigger')" class="trigger-badge" :data-trigger="field(node.config, 'trigger')">
                      {{ triggerLabel(node.config) }}
                    </span>
                    <template v-else>{{ t('Unavailable') }}</template>
                  </dd>
                </div>
                <div class="meta-row">
                  <dt>{{ t('Configuration') }}</dt>
                  <dd :data-muted="boolField(node.config, 'enabled') === false || undefined">{{ flag(node.config, 'enabled', 'Enabled', 'Disabled') }}</dd>
                </div>
                <div class="meta-row">
                  <dt>{{ t('Subscription') }}</dt>
                  <dd :data-muted="boolField(node.config, 'subscribed') === false || undefined">{{ flag(node.config, 'subscribed', 'Subscribed', 'Not subscribed') }}</dd>
                </div>
                <div class="meta-row">
                  <dt>{{ t('Listener') }}</dt>
                  <dd :data-muted="boolField(node.config, 'listener') === false || undefined">{{ flag(node.config, 'listener', 'Listener projected', 'No listener') }}</dd>
                </div>
              </template>
            </dl>

            <p v-else class="node-summary-line">{{ node.nodeType === 'session' ? t('Existing conversation recorded') : t('Configured entry; receipt unknown') }}</p>

            <div v-if="node.nodeType === 'deployment' && executionSessions(node.config).length" class="execution-sessions">
              <h4>{{ t('Execution sessions') }}</h4>
              <p class="section-hint">{{ t('Existing BOT execution conversations, separate from passive message history. Not execution receipts.') }}</p>
              <div class="session-links">
                <RouterLink v-for="sessionId in executionSessions(node.config)" :key="sessionId" class="history-link session-link" :to="{ name: 'chat', params: { projectId, sessionId } }">
                  <span class="i-lucide-message-square session-icon" aria-hidden="true" />
                  <span class="session-id">{{ sessionId }}</span>
                  <span class="i-lucide-arrow-up-right" aria-hidden="true" />
                </RouterLink>
              </div>
            </div>

            <div v-if="(node.nodeType === 'deployment' && field(deployment(node.config), 'id')) || node.targetSessionId" class="node-actions">
              <OpenBotPromptButton v-if="node.nodeType === 'deployment' && field(deployment(node.config), 'id')" :api-base="apiBase" :project-id="projectId" :bot-id="field(deployment(node.config), 'id')" :revision="field(deployment(node.config), 'revision')" />
              <RouterLink v-if="node.targetSessionId" class="history-link" :to="{ name: 'chat', params: { projectId, sessionId: node.targetSessionId } }">
                <span>{{ t('Open conversation') }}</span>
                <span class="i-lucide-arrow-up-right" aria-hidden="true" />
              </RouterLink>
            </div>

            <p v-if="node.description" class="node-evidence">{{ node.description }}</p>
          </div>
        </section>
      </div>

      <details :key="entry.definition.id" class="bot-technical">
        <summary>
          <span class="trace-chevron i-lucide-chevron-right" aria-hidden="true" />
          <span>{{ t('Technical details') }}</span>
        </summary>
        <div class="technical-body">
          <template v-if="entry.sinkProjection">
            <dl class="technical-fields">
              <div class="meta-row meta-row-stacked"><dt>{{ t('Connection ID') }}</dt><dd><code>{{ entry.sinkProjection.connectionId }}</code></dd></div>
              <div class="meta-row meta-row-stacked"><dt>{{ t('Agent resource') }}</dt><dd><code>{{ entry.sinkProjection.sinkPath }}</code><br /><code>{{ entry.sinkProjection.guidePath }}</code></dd></div>
            </dl>
            <pre>{{ JSON.stringify(entry.sinkProjection.bots, null, 2) }}</pre>
          </template>
          <details v-for="node in entry.graph" :key="node.id" class="node-technical">
            <summary>
              <span class="trace-chevron i-lucide-chevron-right" aria-hidden="true" />
              <span>{{ node.label }} · {{ node.detail }}</span>
            </summary>
            <div class="node-technical-body">
              <p v-if="node.description">{{ node.description }}</p>
              <pre>{{ JSON.stringify(node.config, null, 2) }}</pre>
            </div>
          </details>
        </div>
      </details>
    </div>
  </div>
</template>
<script setup lang="ts">
import OpenBotPromptButton from './OpenBotPromptButton.vue'
import { receiverLabel } from '../receiver-label.ts'
import { computed } from 'vue'
import { configuredTarget, type BotProjection } from '../bot-workflows.ts'
import type { WorkflowCanvasEntry } from '../workflow-canvas.ts'
import type { ChannelSinkReceiver } from '../../../src/channels/sink-contract.ts'
import { sinkNavigationLabel, sinkNavigationLocation } from '../connection-sinks.ts'
import { channelStateLabel } from '../channel-settings.ts'
import { t } from '../i18n.ts'
import HoverInfo from './HoverInfo.vue'

const props = defineProps<{ entry: WorkflowCanvasEntry; projectId: string; apiBase: string; connection?: BotProjection['connections'][number]; selectedNode?: string; referenceUnavailable?: boolean }>()
defineEmits<{ close: []; select: [id: string] }>()

const isConnectionEntry = computed(() => props.entry.graph?.[0]?.nodeType === 'connection')
const headerIcon = computed(() => isConnectionEntry.value ? 'i-lucide-plug' : 'i-lucide-package')
const headerKind = computed(() => isConnectionEntry.value ? t('Connection') : t('Published BOT / Agent'))
const displayName = computed(() => {
  const connection = props.connection
  if (connection?.displayName && connection.displayName !== connection.id) return connection.displayName
  const sink = props.entry.sinkProjection
  if (sink && props.entry.definition.name !== sink.connectionId) return props.entry.definition.name
  return isConnectionEntry.value ? t('Connection') : field(deployment(props.entry.graph?.[0]?.config), 'agent') || t('Published BOT / Agent')
})
const relatedNodes = computed(() => (props.entry.graph ?? []).filter(node => node.nodeType === 'deployment' || node.nodeType === 'session'))
const explanationText = computed(() =>
  props.entry.sinkProjection && !relatedNodes.value.some(node => node.nodeType === 'deployment')
    ? t('Records messages without model reactions')
    : t('Connection health is not delivery success. BOT entries show configuration; receipt and execution remain unknown.'))
const associatedBotCount = computed(() => new Set([
  ...(props.entry.sinkProjection?.bots.map(bot => bot.botId) ?? []),
  ...(props.entry.graph ?? []).filter(node => node.nodeType === 'deployment').map(node => field(deployment(node.config), 'id')).filter(Boolean),
]).size)

function field(config: unknown, key: string): string {
  const value = config && typeof config === 'object' ? (config as Record<string, unknown>)[key] : undefined
  return typeof value === 'string' ? value : ''
}
function boolField(config: unknown, key: string): boolean | undefined {
  const value = config && typeof config === 'object' ? (config as Record<string, unknown>)[key] : undefined
  return typeof value === 'boolean' ? value : undefined
}
function deployment(config: unknown): unknown {
  return config && typeof config === 'object' ? (config as Record<string, unknown>).deployment : undefined
}
function receiverDescription(receiverId: string): string {
  return props.entry.graph?.find(node => node.id === `receiver:${receiverId}`)?.description ?? ''
}
function receiverIcon(kind?: ChannelSinkReceiver['kind']): string {
  if (kind === 'direct') return 'i-lucide-message-square'
  if (kind === 'channel') return 'i-lucide-hash'
  return 'i-lucide-messages-square'
}
function nodeIcon(nodeType?: string): string {
  if (nodeType === 'deployment') return 'i-lucide-bot'
  if (nodeType === 'connection') return 'i-lucide-plug'
  return 'i-lucide-message-square'
}
function healthTone(state?: string): 'success' | 'warn' | 'error' | 'neutral' {
  if (state === 'connected') return 'success'
  if (state === 'restart-required') return 'warn'
  if (state === 'error') return 'error'
  return 'neutral'
}
function packageTone(config: unknown): 'success' | 'warn' | 'neutral' {
  const state = field(deployment(config), 'state')
  if (state === 'valid') return 'success'
  if (state === 'quarantined') return 'warn'
  return 'neutral'
}
function entryLabel(node: NonNullable<WorkflowCanvasEntry['graph']>[number]) {
  const receiver = props.entry.sinkProjection?.receivers.find(receiver => receiver.id === node.receiverId)
  return receiver ? receiverLabel(receiver) : configuredTarget({ platform: field(node.config, 'platform'), topic: field(node.config, 'topic'), kind: field(node.config, 'kind') })
}
function executionSessions(config: unknown): string[] {
  const ids = config && typeof config === 'object' ? (config as Record<string, unknown>).sessionIds : undefined
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
}
function packageState(config: unknown) {
  const state = field(deployment(config), 'state')
  return state === 'valid' ? t('Validated package') : state === 'quarantined' ? t('Quarantined package') : t('Unavailable')
}
function triggerLabel(config: unknown) {
  const value = field(config, 'trigger')
  return value === 'all' ? t('Any message trigger') : value === 'mention' ? t('Mention trigger') : t('Unavailable')
}
function flag(config: unknown, key: string, yes: Parameters<typeof t>[0], no: Parameters<typeof t>[0]) {
  const value = boolField(config, key)
  return value === true ? t(yes) : value === false ? t(no) : t('Unavailable')
}
function connectionState(config: unknown) {
  const state = field(config, 'health')
  return state ? channelStateLabel({ state: state as Parameters<typeof channelStateLabel>[0]['state'], configured: true }) : t('Unavailable')
}
</script>
<style scoped>
.bot-inspection {
  min-width: 0;
  color: var(--c-text);
  font-size: 13px;
  line-height: 1.5;
}

.bot-heading {
  position: sticky;
  top: -16px;
  z-index: 2;
  margin: -16px -16px 0;
  padding: 12px 16px;
  background: var(--c-bg-card);
  border-bottom: 1px solid var(--c-border);
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}

.bot-heading-main {
  min-width: 0;
  flex: 1;
}

.bot-heading-title {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.heading-icon {
  flex: 0 0 15px;
  width: 15px;
  height: 15px;
  color: var(--c-text-secondary);
}

.bot-heading h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  line-height: 20px;
  overflow-wrap: anywhere;
}

.heading-kind {
  margin: 2px 0 0;
  font-size: 12px;
  line-height: 16px;
  color: var(--c-text-muted);
}

.close-action {
  flex-shrink: 0;
  padding: 6px;
  min-width: 32px;
  border-color: transparent;
  background: transparent;
  color: var(--c-text-secondary);
}

.close-action:hover {
  border-color: transparent;
  background: var(--c-bg-muted);
  color: var(--c-text);
}

.bot-body {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding-top: 14px;
}

p {
  margin: 0;
  color: var(--c-text-secondary);
}

.bot-notice {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  font-size: 12px;
  line-height: 1.5;
  border: 1px solid var(--c-border);
  background: var(--c-bg-soft);
}

.bot-notice.warn {
  border-color: color-mix(in srgb, var(--c-warn) 40%, var(--c-border));
  background: var(--c-warn-bg);
  color: var(--c-warn);
}

.notice-icon {
  flex: 0 0 14px;
  width: 14px;
  height: 14px;
  margin-top: 2px;
}

.bot-overview-card {
  border: 1px solid var(--c-border);
  background: var(--c-bg-soft);
}

.connection-summary {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 1px;
  margin: 0;
  background: var(--c-border-soft);
  border-bottom: 1px solid var(--c-border-soft);
}

.summary-cell {
  min-width: 0;
  padding: 9px 10px;
  background: var(--c-bg-soft);
}

.summary-cell dt {
  font-size: 11px;
  line-height: 15px;
  color: var(--c-text-muted);
  margin-bottom: 3px;
}

.summary-cell dd {
  margin: 0;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 18px;
  color: var(--c-text);
  overflow-wrap: anywhere;
}

.summary-cell dd[data-muted="true"] {
  color: var(--c-text-muted);
  font-weight: 400;
}

.summary-platform {
  text-transform: uppercase;
  letter-spacing: 0.03em;
  font-family: var(--font-mono);
  font-size: 12px;
}

.bot-actions {
  display: flex;
}

.standalone-actions {
  padding: 0;
}

.configure-link {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 36px;
  padding: 8px 10px;
  color: var(--c-text);
  background: transparent;
  font-size: 12.5px;
  font-weight: 500;
  text-decoration: none;
  transition: background-color 140ms ease-out, color 140ms ease-out;
}

.configure-link:hover {
  background: var(--c-bg-muted);
  color: var(--c-primary);
}

.action-icon {
  flex: 0 0 14px;
  width: 14px;
  height: 14px;
  color: var(--c-text-secondary);
}

.configure-link:hover .action-icon,
.configure-link:hover .trailing-icon {
  color: var(--c-primary);
}

.configure-link .trailing-icon {
  margin-inline-start: auto;
  flex: 0 0 14px;
  width: 14px;
  height: 14px;
  color: var(--c-text-muted);
}

.unavailable-note {
  padding: 8px 10px;
  font-size: 12px;
  color: var(--c-text-muted);
}

.standalone-actions .unavailable-note {
  padding: 0;
}

.bot-explanation {
  font-size: 12px;
  line-height: 1.55;
  color: var(--c-text-muted);
}

.status-inline {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--c-text);
}

.status-mark {
  flex: 0 0 6px;
  width: 6px;
  height: 6px;
  background: var(--c-text-muted);
}

.status-inline[data-tone="success"] {
  color: var(--c-success);
}

.status-inline[data-tone="success"] .status-mark {
  background: var(--c-success);
}

.status-inline[data-tone="warn"] {
  color: var(--c-warn);
}

.status-inline[data-tone="warn"] .status-mark {
  background: var(--c-warn);
}

.status-inline[data-tone="error"] {
  color: var(--c-error);
}

.status-inline[data-tone="error"] .status-mark {
  background: var(--c-error);
}

.bot-section {
  min-width: 0;
}

.section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bot-section h3 {
  margin: 0;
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

.section-hint,
.empty-note {
  margin-top: 6px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--c-text-muted);
}

.receiver-list {
  list-style: none;
  padding: 0;
  margin: 8px 0 0;
  border: 1px solid var(--c-border);
  background: var(--c-bg-soft);
}

.receiver-item {
  scroll-margin-top: 72px;
  border-top: 1px solid var(--c-border-soft);
  transition: background-color 140ms ease-out;
}

.receiver-item:first-child {
  border-top: 0;
}

.receiver-item[data-selected="true"] {
  background: color-mix(in srgb, var(--c-selection-bg) 40%, var(--c-bg-soft));
}

.receiver-choice {
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  text-align: start;
  color: var(--c-text);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.45;
  background: transparent;
  border: 0;
  border-bottom: 1px solid transparent;
  cursor: pointer;
  min-height: 34px;
  padding: 8px 10px 6px 10px;
  transition: background-color 140ms ease-out, color 140ms ease-out;
}

.receiver-choice:hover {
  background: var(--c-bg-muted);
}

.receiver-choice[aria-pressed="true"] {
  color: var(--c-primary);
  background: var(--c-selection-bg);
  border-bottom-color: var(--c-selection-border);
}

.choice-icon {
  flex: 0 0 15px;
  width: 15px;
  height: 15px;
  margin-top: 2px;
  color: var(--c-text-muted);
}

.receiver-choice[aria-pressed="true"] .choice-icon,
.bot-choice[aria-pressed="true"] .choice-icon {
  color: var(--c-primary);
}

.receiver-name {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}

.receiver-platform {
  flex-shrink: 0;
  color: var(--c-text-faint);
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 18px;
  text-transform: uppercase;
}

.receiver-meta {
  padding: 6px 10px 9px 33px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
}

.receiver-evidence {
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--c-text-muted);
}

.history-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 24px;
  font-size: 12px;
  font-weight: 500;
  color: var(--c-primary);
  text-decoration: none;
  text-underline-offset: 3px;
}

.history-link:hover {
  color: var(--c-primary-hover);
  text-decoration: underline;
}

.bot-group-heading {
  margin-top: 4px;
}

.bot-node-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.bot-node-card {
  scroll-margin-top: 72px;
  border: 1px solid var(--c-border);
  background: var(--c-bg-soft);
}

.bot-node-card[data-selected="true"] {
  border-color: var(--c-selection-border);
}

.node-choice-heading {
  margin: 0;
}

.bot-choice {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  text-align: start;
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--c-text);
  border: 0;
  border-bottom: 1px solid var(--c-border-soft);
  background: var(--c-bg-card);
  padding: 9px 12px;
  cursor: pointer;
  min-height: 38px;
  transition: background-color 140ms ease-out, color 140ms ease-out;
}

.bot-choice:hover {
  background: var(--c-bg-muted);
}

.bot-choice[aria-pressed="true"] {
  border-bottom-color: var(--c-selection-border);
  background: var(--c-selection-bg);
  color: var(--c-primary);
}

.bot-choice-label {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}

.selected-mark {
  flex: 0 0 14px;
  width: 14px;
  height: 14px;
  color: var(--c-primary);
}

.node-card-body {
  padding: 10px 12px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.meta-rows {
  display: flex;
  flex-direction: column;
  margin: 0;
}

.meta-row {
  display: grid;
  grid-template-columns: minmax(0, 92px) minmax(0, 1fr);
  align-items: baseline;
  gap: 4px 12px;
  padding: 5px 0;
  border-bottom: 1px solid var(--c-border-soft);
}

.meta-row:first-child {
  padding-top: 0;
}

.meta-row:last-child {
  padding-bottom: 0;
  border-bottom: 0;
}

.meta-row-stacked {
  grid-template-columns: minmax(0, 1fr);
  gap: 2px;
}

.meta-row dt {
  font-size: 12px;
  color: var(--c-text-muted);
}

.meta-row dd {
  margin: 0;
  font-size: 12.5px;
  color: var(--c-text);
  overflow-wrap: anywhere;
}

.meta-row dd[data-muted="true"] {
  color: var(--c-text-muted);
}

.entry-target {
  font-size: 12px;
  line-height: 1.45;
  color: var(--c-text-body);
}

.mode-value {
  font-family: var(--font-mono);
  font-size: 12px;
}

.trigger-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border: 1px solid var(--c-border);
  background: var(--c-bg-card);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 17px;
  color: var(--c-text);
}

.trigger-badge[data-trigger="all"] {
  border-color: var(--c-selection-border);
  background: var(--c-info-bg);
  color: var(--c-info);
}

.node-summary-line {
  font-size: 12px;
  color: var(--c-text-secondary);
}

.execution-sessions {
  padding-top: 8px;
  border-top: 1px solid var(--c-border-soft);
}

.execution-sessions h4 {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--c-text-secondary);
}

.execution-sessions .section-hint {
  margin-top: 3px;
  font-size: 11.5px;
}

.session-links {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 6px;
}

.session-link {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 30px;
  padding: 4px 8px;
  border: 1px solid var(--c-border-soft);
  background: var(--c-bg-card);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.4;
}

.session-link:hover {
  background: var(--c-bg-muted);
  text-decoration: none;
}

.session-icon {
  flex: 0 0 13px;
  width: 13px;
  height: 13px;
  color: var(--c-text-muted);
}

.session-id {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}

.node-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.node-actions :deep(.btn) {
  width: 100%;
  justify-content: center;
  background: var(--c-bg-card);
}

.node-actions :deep(.btn:hover:not(:disabled)) {
  background: var(--c-bg-muted);
}

.node-evidence {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--c-text-muted);
  padding-top: 8px;
  border-top: 1px solid var(--c-border-soft);
}

.bot-technical {
  margin-top: 2px;
  border-top: 1px solid var(--c-border);
}

.bot-technical > summary,
.node-technical > summary {
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  list-style: none;
  min-height: 38px;
  padding: 8px 4px;
  box-sizing: border-box;
  font-size: 12px;
  font-weight: 500;
  color: var(--c-text-secondary);
  overflow-wrap: anywhere;
  transition: background-color 140ms ease-out, color 140ms ease-out;
}

.bot-technical > summary::-webkit-details-marker,
.node-technical > summary::-webkit-details-marker {
  display: none;
}

.bot-technical > summary:hover,
.node-technical > summary:hover {
  background: var(--c-bg-muted);
  color: var(--c-text);
}

.bot-technical[open] > summary > .trace-chevron,
.node-technical[open] > summary > .trace-chevron {
  transform: rotate(90deg);
}

.technical-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-bottom: 8px;
}

.technical-fields {
  display: flex;
  flex-direction: column;
  margin: 0;
}

.node-technical {
  border-top: 1px solid var(--c-border-soft);
}

.node-technical-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 4px 0 10px;
}

.node-technical-body p {
  font-size: 12px;
}

code, pre {
  font-family: var(--font-mono);
  font-size: 12px;
  overflow-wrap: anywhere;
}

pre {
  margin: 0;
  padding: 10px 12px;
  border: 1px solid var(--c-border-soft);
  background: var(--c-bg-soft);
  color: var(--c-text-body);
  line-height: 1.6;
  white-space: pre-wrap;
  overflow: auto;
  max-height: 280px;
}

button:focus-visible,
a:focus-visible,
summary:focus-visible {
  outline: 2px solid var(--c-blue);
  outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
  .configure-link,
  .receiver-item,
  .receiver-choice,
  .bot-choice,
  .bot-technical > summary,
  .node-technical > summary {
    transition: none;
  }
}

@media (max-width: 700px), (pointer: coarse) {
  .configure-link,
  .receiver-choice,
  .history-link,
  .close-action,
  .bot-choice,
  .bot-technical > summary,
  .node-technical > summary {
    min-height: 44px;
  }

  .close-action {
    min-width: 44px;
  }
}
</style>
