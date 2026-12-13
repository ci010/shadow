<template>
  <section class="bot-package" :aria-label="t('BOT deployments')">
    <header class="section-header">
      <div class="section-heading">
        <h3>{{ t('BOT deployments') }} <span v-if="deployments.length" class="section-count">{{ deployments.length }}</span></h3>
        <p class="section-subtitle">{{ t('Edit BOT.md and its companion files in a registered local Folder through conversation, then review the exact deployment confirmation. Source edits never change a running deployment.') }}</p>
      </div>
      <button type="button" class="refresh-btn" :disabled="loading" @click="refresh">
        <span class="i-lucide-refresh-cw btn-icon" :class="{ spinning: loading }" aria-hidden="true" />
        <span>{{ t('Refresh status') }}</span>
      </button>
    </header>

    <p v-if="error" class="error-banner" role="alert">{{ error }}</p>

    <details v-for="item in pending" :key="item.revision" class="pending-item">
      <summary>{{ t('Pending exact permissions and affected locations') }} · {{ item.revision.slice(0, 12) }}</summary>
      <pre>{{ JSON.stringify(item.facts, null, 2) }}</pre>
    </details>

    <p v-if="!loading && !deployments.length && !error" class="empty-state">{{ t('No directory BOT deployments.') }}</p>

    <div v-if="groups.length" class="connection-groups">
      <section v-for="group in groups" :key="group.key" class="connection-group" :data-connection-id="group.connectionId || undefined">
        <header class="group-header">
          <div class="group-identity">
            <span class="group-icon" :class="group.connection ? 'i-lucide-plug' : 'i-lucide-unlink'" aria-hidden="true" />
            <div class="group-title-block">
              <div class="group-title-row">
                <h4 class="group-title">{{ group.title }}</h4>
                <span v-if="group.platformLabel" class="meta-badge">{{ group.platformLabel }}</span>
                <span v-if="group.connection" class="connection-state" :data-state="group.connection.state">
                  <span class="state-dot" aria-hidden="true" />
                  <span>{{ channelStateLabel(botChannel(group.connection)) }}</span>
                </span>
                <span v-else-if="group.connectionId" class="meta-badge warn">{{ t('Connection unavailable') }}</span>
              </div>
              <p v-if="group.connectionId" class="group-id">{{ group.connectionId }}</p>
            </div>
          </div>
          <div class="group-meta">
            <span class="bot-count">{{ t('{count} BOTs', { count: group.entries.length }) }}</span>
            <RouterLink v-if="group.connection" class="group-link" :to="{ name: 'project-settings', params: { projectId, section: 'connections' }, query: { connectionId: group.connection.id } }">
              <span>{{ t('Configure') }}</span>
              <span class="i-lucide-arrow-up-right link-icon" aria-hidden="true" />
            </RouterLink>
          </div>
        </header>

        <ul class="bot-list">
          <li v-for="entry in group.entries" :key="`${group.key}:${entry.bot.id}`" class="bot-row">
            <div class="bot-row-main">
              <div class="bot-row-info">
                <div class="bot-name-line">
                  <span class="i-lucide-file-text bot-file-icon" aria-hidden="true" />
                  <strong class="bot-name">{{ entry.bot.id }}</strong>
                  <span v-if="entry.bot.botMode" class="meta-badge">{{ entry.bot.botMode === 'personal' ? t('Personal') : t('Service') }}</span>
                  <span v-if="entry.bindingCount > 0" class="binding-pill" :data-active="entry.enabledCount > 0 || undefined">
                    {{ entry.enabledCount > 0 ? t('{count} active', { count: entry.enabledCount }) : t('Disabled') }}
                  </span>
                </div>
                <p class="bot-source">
                  <span class="source-label">{{ t('Source:') }}</span>
                  <code>{{ entry.bot.source.folderId }}/{{ entry.bot.source.directory || '.' }}</code>
                </p>
              </div>
              <div class="bot-row-actions">
                <OpenBotPromptButton :api-base="apiBase" :project-id="projectId" :bot-id="entry.bot.id" :revision="entry.bot.revision" />
              </div>
            </div>
            <details class="bot-details">
              <summary>{{ t('Deployment details') }}</summary>
              <dl class="detail-grid">
                <div class="detail-row">
                  <dt>{{ t('Revision:') }}</dt>
                  <dd><code>{{ entry.bot.revision }}</code></dd>
                </div>
                <div class="detail-row">
                  <dt>{{ t('History:') }}</dt>
                  <dd>{{ t(entry.bot.mode === 'git' ? 'Internal isolated Git repository' : 'Current and previous only (Git unavailable)') }}</dd>
                </div>
                <div v-if="entry.bot.previous" class="detail-row">
                  <dt>{{ t('Previous:') }}</dt>
                  <dd><code>{{ entry.bot.previous }}</code></dd>
                </div>
              </dl>
            </details>
          </li>
        </ul>
      </section>
    </div>
  </section>
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { RouterLink } from 'vue-router'
import OpenBotPromptButton from './OpenBotPromptButton.vue'
import { t } from '../i18n.ts'
import { apiUrl } from '../api-url.ts'
import { channelDefinitions, channelStateLabel } from '../channel-settings.ts'
import { botChannel, createBotSettingsClient, type BotInstanceStatus } from '../bot-settings.ts'

const props = defineProps<{ apiBase: string; projectId: string; active: boolean }>()

type DeploymentBinding = { connectionId: string; platform: string; enabled: boolean }
type Deployment = {
  id: string
  revision: string
  previous?: string
  mode: 'git' | 'bounded'
  botMode?: 'service' | 'personal'
  source: { folderId: string; directory: string }
  bindings?: DeploymentBinding[]
}
type GroupEntry = { bot: Deployment; bindingCount: number; enabledCount: number }
type ConnectionGroup = {
  key: string
  connectionId?: string
  title: string
  platformLabel?: string
  connection?: BotInstanceStatus
  entries: GroupEntry[]
}

const pending = ref<Array<{ revision: string; facts: unknown }>>([])
const deployments = ref<Deployment[]>([])
const connections = ref<BotInstanceStatus[]>([])
const error = ref('')
const loading = ref(false)
let generation = 0
let controller: AbortController | undefined

const platformLabel = (platform?: string) =>
  platform ? (channelDefinitions.find(item => item.id === platform)?.label ?? platform) : undefined

const groups = computed<ConnectionGroup[]>(() => {
  if (!deployments.value.length) return []
  const byConnection = new Map<string, BotInstanceStatus>(connections.value.map(item => [item.id, item]))
  const grouped = new Map<string, ConnectionGroup>()
  const unassigned: GroupEntry[] = []

  for (const bot of deployments.value) {
    const bindings = bot.bindings ?? []
    if (!bindings.length) {
      unassigned.push({ bot, bindingCount: 0, enabledCount: 0 })
      continue
    }
    const perConnection = new Map<string, { platform: string; total: number; enabled: number }>()
    for (const binding of bindings) {
      const current = perConnection.get(binding.connectionId) ?? { platform: binding.platform, total: 0, enabled: 0 }
      current.total++
      if (binding.enabled) current.enabled++
      perConnection.set(binding.connectionId, current)
    }
    for (const [connectionId, stats] of perConnection) {
      let group = grouped.get(connectionId)
      if (!group) {
        const connection = byConnection.get(connectionId)
        group = {
          key: `connection:${connectionId}`,
          connectionId,
          title: connection?.displayName ?? connectionId,
          platformLabel: platformLabel(connection?.platform ?? stats.platform),
          connection,
          entries: [],
        }
        grouped.set(connectionId, group)
      }
      group.entries.push({ bot, bindingCount: stats.total, enabledCount: stats.enabled })
    }
  }

  const ordered = [...grouped.values()].sort((a, b) => a.title.localeCompare(b.title))
  if (unassigned.length) {
    ordered.push({
      key: 'unassigned',
      title: t('Unassigned BOTs'),
      entries: unassigned,
    })
  }
  return ordered
})

async function refresh() {
  const current = ++generation
  controller?.abort()
  if (!props.active) return
  const activeController = controller = new AbortController()
  loading.value = true
  error.value = ''
  try {
    const [packageResponse, connectionResult] = await Promise.all([
      fetch(apiUrl(props.apiBase, '/api/bot-package'), { signal: activeController.signal }),
      createBotSettingsClient(props.apiBase, props.projectId).listWithStatus(activeController.signal).catch(() => null),
    ])
    if (!packageResponse.ok) throw new Error(t('BOT deployment status unavailable.'))
    const data = await packageResponse.json()
    if (current === generation && !activeController.signal.aborted) {
      deployments.value = data.deployments ?? []
      pending.value = data.pending ?? []
      connections.value = connectionResult?.channels ?? []
    }
  } catch (e) {
    if (current === generation && !activeController.signal.aborted) {
      error.value = e instanceof Error ? e.message : t('BOT deployment status unavailable.')
    }
  } finally {
    if (current === generation) loading.value = false
  }
}

watch(() => [props.apiBase, props.projectId, props.active], () => {
  generation++
  controller?.abort()
  deployments.value = []
  pending.value = []
  connections.value = []
  error.value = ''
  void refresh()
}, { immediate: true })

onBeforeUnmount(() => {
  generation++
  controller?.abort()
})
</script>
<style scoped>
.bot-package { min-width: 0; overflow-wrap: anywhere; font-size: 13px; }
.section-header { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
.section-heading { min-width: 0; flex: 1 1 320px; }
h3 { margin: 0 0 6px; font-size: 15px; font-weight: 600; display: inline-flex; align-items: center; gap: 8px; }
.section-count { font-size: 12px; font-weight: 500; color: var(--c-text-muted); padding: 1px 6px; border: 1px solid var(--c-border); background: var(--c-bg-soft); }
.section-subtitle { margin: 0; color: var(--c-text-secondary); font-size: 13px; line-height: 1.5; max-width: 72ch; }
.refresh-btn {
  display: inline-flex; align-items: center; gap: 6px; min-height: 32px; padding: 5px 12px;
  border: 1px solid var(--c-border); border-radius: var(--radius-control); background: var(--c-bg-card);
  color: var(--c-text); font: inherit; font-weight: 500; cursor: pointer; flex-shrink: 0;
}
.refresh-btn:hover:not(:disabled) { background: var(--c-bg-muted); border-color: var(--c-border-hover); }
.refresh-btn:disabled { opacity: .6; cursor: not-allowed; }
.btn-icon { width: 14px; height: 14px; }
.btn-icon.spinning { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

.error-banner { margin: 0 0 12px; padding: 8px 12px; color: var(--c-error); background: var(--c-error-bg); border: 1px solid var(--c-error); }
.empty-state { margin: 16px 0; padding: 20px; border: 1px solid var(--c-border); background: var(--c-bg-card); color: var(--c-text-secondary); }
.pending-item { margin-bottom: 12px; padding: 8px 12px; border: 1px solid var(--c-border); background: var(--c-bg-soft); }
pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 300px; overflow: auto; font-size: 12px; background: var(--c-bg-muted); padding: 10px; margin: 8px 0 0; }

.connection-groups { display: grid; gap: 16px; }
.connection-group { border: 1px solid var(--c-border); background: var(--c-bg-card); }
.group-header {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
  padding: 12px 16px; background: var(--c-bg-soft); border-bottom: 1px solid var(--c-border);
}
.group-identity { display: flex; align-items: flex-start; gap: 10px; min-width: 0; }
.group-icon { width: 16px; height: 16px; margin-top: 2px; color: var(--c-text-muted); flex-shrink: 0; }
.group-title-block { min-width: 0; }
.group-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.group-title { margin: 0; font-size: 14px; font-weight: 600; color: var(--c-text); }
.group-id { margin: 2px 0 0; font-family: var(--font-mono, ui-monospace, monospace); font-size: 12px; color: var(--c-text-muted); }

.group-meta { display: flex; align-items: center; gap: 12px; flex-shrink: 0; }
.bot-count { font-size: 12px; color: var(--c-text-muted); }
.group-link {
  display: inline-flex; align-items: center; gap: 4px; min-height: 28px; padding: 3px 8px;
  border: 1px solid var(--c-border); background: var(--c-bg-card); color: var(--c-text);
  font-size: 12px; font-weight: 500; text-decoration: none;
}
.group-link:hover { background: var(--c-bg-muted); border-color: var(--c-border-hover); }
.link-icon { width: 13px; height: 13px; }

.meta-badge {
  display: inline-flex; align-items: center; padding: 1px 6px; font-size: 11px; font-weight: 500;
  color: var(--c-text-secondary); background: var(--c-bg-muted); border: 1px solid var(--c-border-soft, var(--c-border));
}
.meta-badge.warn { color: var(--c-warn); background: var(--c-warn-bg); border-color: transparent; }

.connection-state { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--c-text-secondary); }
.state-dot { width: 7px; height: 7px; background: currentColor; flex-shrink: 0; }
.connection-state[data-state="connected"] { color: var(--c-success); }
.connection-state[data-state="error"] { color: var(--c-error); }
.connection-state[data-state="restart-required"] { color: var(--c-warn); }

.bot-list { list-style: none; margin: 0; padding: 0; }
.bot-row { padding: 12px 16px; border-top: 1px solid var(--c-border-soft, var(--c-border)); }
.bot-row:first-child { border-top: 0; }
.bot-row-main { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
.bot-row-info { min-width: 0; flex: 1 1 280px; }
.bot-name-line { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.bot-file-icon { width: 15px; height: 15px; color: var(--c-text-muted); flex-shrink: 0; }
.bot-name { font-size: 13px; font-weight: 600; color: var(--c-text); }
.binding-pill {
  font-size: 11px; padding: 1px 6px; color: var(--c-text-muted); background: var(--c-bg-muted);
}
.binding-pill[data-active="true"] { color: var(--c-success); background: var(--c-success-bg); }
.bot-source { margin: 4px 0 0; font-size: 12px; color: var(--c-text-secondary); display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; }
.source-label { color: var(--c-text-muted); }
.bot-source code { font-family: var(--font-mono, ui-monospace, monospace); font-size: 12px; color: var(--c-text-secondary); }
.bot-row-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }

.bot-details { margin-top: 8px; }
.bot-details summary { cursor: pointer; padding-block: 4px; font-size: 12px; color: var(--c-text-muted); user-select: none; }
.bot-details summary:hover { color: var(--c-text); }
.detail-grid { margin: 8px 0 0; padding: 10px 12px; background: var(--c-bg-soft); border: 1px solid var(--c-border-soft, var(--c-border)); display: grid; gap: 6px; font-size: 12px; }
.detail-row { display: grid; grid-template-columns: 76px minmax(0, 1fr); gap: 8px; }
.detail-row dt { color: var(--c-text-muted); }
.detail-row dd { margin: 0; color: var(--c-text-secondary); }
.detail-row code { font-family: var(--font-mono, ui-monospace, monospace); font-size: 11px; }

button:focus-visible, summary:focus-visible, a:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
@media (max-width: 700px), (pointer: coarse) {
  .refresh-btn, .group-link { min-height: 44px; }
  .detail-row { grid-template-columns: minmax(0, 1fr); gap: 2px; }
}
</style>
