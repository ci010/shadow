import { parseChannelSource, type ChannelSource } from '../../src/channels/passive-contract.ts'
import { DiscordChannelNavigationSchema, type DiscordChannelNavigation } from '../../src/channels/discord-navigation.ts'
import { t } from './i18n.ts'
import { rootSessionFamilies } from './folder-rail.ts'
import { conversationIconStage } from './session-activity.ts'
import type { FolderRecord } from '../../src/folders/contracts.ts'
import { isReasoningEffort, parseExecutionInference, type ExecutionInference, type ReasoningEffort } from '../../src/agent/llm-config.ts'
import { parseAutomationSessionRef, type AutomationSessionRef } from '../../src/cron/contracts.ts'
import { isExecutionStatus, persistentConversations, type ExecutionStatus } from './subagent-executions.ts'
import { isDirectConversation, parseConversationTopic } from './project-coordination.ts'
import { channelAddressFromSessionId, type ChannelAddress } from '../../src/bus/events.ts'

export const FOLDER_ACTIONS = [
  { id: 'open', get label() { return t('Open folder') } },
  { id: 'clone', get label() { return t('Clone repository') } },
] as const

export interface SidebarSession {
  executionInference?: ExecutionInference
  channelSource?: ChannelSource
  discordChannel?: DiscordChannelNavigation
  discordHistoryIds?: string[]
  groupObservation?: import('./service-groups.ts').ServiceGroup
  automation?: AutomationSessionRef
  automationReplyTo?: string
  sessionId: string
  projectId?: string
  channelAddress?: ChannelAddress
  sessionKind?: 'topic'
  topic?: string
  focus?: string
  createdBySessionId?: string
  teamParentSessionId?: string
  label: string
  /** Human title shared by sidebar and references; never an identifier fallback. */
  title?: string
  lastActivityAt?: string
  lastUserMessageAt?: string
  attentionEligible?: boolean
  finalReplyTimes?: string[]
  readThrough?: string
  description?: string
  folderId?: string
  touchedFolderIds?: string[]
  isDirectChat: boolean
  isCurrent: boolean
  parentSessionId: string | null
  contextParentSessionId?: string | null
  depth: number
  mode?: 'session' | 'task' | 'call'
  agentType?: string
  completed?: boolean
  hasCron?: boolean
  hasBackgroundTasks?: boolean
  executionStatus?: ExecutionStatus
  waitingForCall?: boolean
  parentToolCallId?: string
  config?: {
    model?: string
    thinking?: { type: 'enabled' | 'disabled' }
    contextWindow?: number
    reasoningEffort?: ReasoningEffort
  }
  inferenceDefaults?: {
    model: string
    thinking?: { type: 'enabled' | 'disabled' }
    contextWindow?: number
    reasoningEffort?: ReasoningEffort
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Only temporary executions nest; historical lineage does not own a conversation. */
export function sessionNavigationParent(session: SidebarSession | undefined): string | null {
  return session?.mode === 'task' || session?.mode === 'call' ? session.parentSessionId : null
}

// Team membership is a sidebar relationship, never execution ownership, fork
// lineage, or authorization to navigate via the task inspector.
function flattenSessions(sessions: SidebarSession[], teams = false): SidebarSession[] {
  const byId = new Map(sessions.map(s => [s.sessionId, s]))
  const children = new Map<string, SidebarSession[]>()
  const roots: SidebarSession[] = []
  for (const session of sessions) {
    const coordinator = teams && session.teamParentSessionId && byId.get(session.teamParentSessionId)
    const parent = coordinator && session.isDirectChat && session.mode === 'session' && coordinator.isDirectChat
      && coordinator.projectId === session.projectId && !coordinator.automation && !session.automation
      ? coordinator.sessionId : sessionNavigationParent(session)
    if (parent && byId.has(parent)) {
      const siblings = children.get(parent) ?? []
      siblings.push(session)
      children.set(parent, siblings)
    } else roots.push(session)
  }
  const visited = new Set<string>()
  const result: SidebarSession[] = []
  // Visit real roots first, then break any remaining cycles at a visible row.
  for (const root of [...roots, ...sessions]) {
    if (visited.has(root.sessionId)) continue
    const stack = [{ session: root, depth: 0 }]
    while (stack.length) {
      const { session, depth } = stack.pop()!
      if (visited.has(session.sessionId)) continue
      visited.add(session.sessionId)
      result.push({ ...session, depth })
      const rows = children.get(session.sessionId)
      if (rows) for (let i = rows.length - 1; i >= 0; i--) stack.push({ session: rows[i]!, depth: depth + 1 })
    }
  }
  return result
}

/** Graph name, coordination and topic titles have the same priority everywhere. */
export function sessionDisplayTitle(session: { topic?: unknown; name?: unknown; sessionId?: unknown; title?: unknown }, topic?: string): string {
  if (typeof session.topic === 'string' && session.topic.trim()) return session.topic.trim()
  if (typeof session.name === 'string' && session.name.trim()) return session.name
  if (topic?.trim()) return topic
  if (typeof session.title === 'string' && session.title.trim()) return session.title
  return t('New conversation')
}

export function parseSessionGraph(value: unknown, projectId?: string): SidebarSession[] {
  const invalid = () => new Error(t('Cannot read conversations from Main. Refresh to retry.'))
  if (!isRecord(value) || !Array.isArray(value.sessions) || !Array.isArray(value.nodes)) throw invalid()
  const physicalToLogical = new Map<string, string>()
  for (const node of value.nodes) {
    if (!isRecord(node) || typeof node.physicalId !== 'string' || typeof node.logicalId !== 'string'
      || (node.parentPhysicalId != null && typeof node.parentPhysicalId !== 'string')) throw invalid()
    physicalToLogical.set(node.physicalId, node.logicalId)
  }
  const parents = new Map<string, string>()
  for (const node of value.nodes) {
    const parent = physicalToLogical.get(node.parentPhysicalId)
    if (parent && parent !== node.logicalId) parents.set(node.logicalId, parent)
  }
  const sessionIds = new Set<string>()
  return flattenSessions(value.sessions.map((session: unknown) => {
    if (!isRecord(session) || typeof session.sessionId !== 'string' || !session.sessionId.trim() || sessionIds.has(session.sessionId)
      || (session.projectId !== undefined && (typeof session.projectId !== 'string' || !session.projectId))
      || (projectId !== undefined && session.projectId !== undefined && session.projectId !== projectId)
      || (projectId !== undefined && session.parentProjectId !== undefined && session.parentProjectId !== projectId)
      || (session.folderId !== undefined && typeof session.folderId !== 'string')
      || (session.title !== undefined && typeof session.title !== 'string')
      || (session.name !== undefined && (typeof session.name !== 'string' || !session.name.trim()))
      || (session.sessionKind !== undefined && session.sessionKind !== 'topic')
      || (session.createdBySessionId !== undefined && typeof session.createdBySessionId !== 'string')
      || (session.teamParentSessionId !== undefined && (typeof session.teamParentSessionId !== 'string' || !session.teamParentSessionId.trim()))
      || (session.mode !== undefined && session.mode !== 'session' && session.mode !== 'task' && session.mode !== 'call')
      || (session.agentType !== undefined && (typeof session.agentType !== 'string' || !session.agentType))
      || (session.parentSessionId !== undefined && session.parentSessionId !== null && (typeof session.parentSessionId !== 'string' || !session.parentSessionId))
      || (session.executionStatus !== undefined && !isExecutionStatus(session.executionStatus))
      || (session.hasCron !== undefined && typeof session.hasCron !== 'boolean')
      || (session.hasBackgroundTasks !== undefined && typeof session.hasBackgroundTasks !== 'boolean')
      || (session.waitingForCall !== undefined && typeof session.waitingForCall !== 'boolean')
      || (session.parentToolCallId !== undefined && (typeof session.parentToolCallId !== 'string' || !session.parentToolCallId))
      || (session.focus !== undefined && typeof session.focus !== 'string')
      || (session.description !== undefined && typeof session.description !== 'string')) throw invalid()
    const channelSource = parseChannelSource(session.channelSource, session.sessionId, projectId ?? session.projectId as string | undefined)
    let channelAddress: ChannelAddress | undefined
    // Navigation metadata only, never routing authority.
    try { channelAddress = channelSource ? { projectId: channelSource.projectId, botInstanceId: channelSource.connectionId, platform: channelSource.platform, conversationId: channelSource.conversationId } : channelAddressFromSessionId(session.sessionId.startsWith('channel-inbox:')
      ? `bot:${session.sessionId.slice('channel-inbox:'.length)}` : session.sessionId) }
    catch { throw invalid() }
    if (channelAddress && (projectId !== undefined && channelAddress.projectId !== projectId
      || session.projectId !== undefined && channelAddress.projectId !== session.projectId)) throw invalid()
    let automation: AutomationSessionRef | undefined
    if (session.automation !== undefined) {
      const value = session.automation
      if (!isRecord(value) || value.contextMode !== 'fresh'
        || typeof value.jobId !== 'string' || !value.jobId.trim()
        || typeof value.name !== 'string' || !value.name.trim()
        || typeof value.runId !== 'string' || !value.runId.trim()
        || typeof value.startedAt !== 'string' || !Number.isFinite(Date.parse(value.startedAt))) throw invalid()
      try { automation = parseAutomationSessionRef(value) }
      catch { throw invalid() }
    }
    sessionIds.add(session.sessionId)
    const direct = isDirectConversation(session.sessionId, session.mode as string | undefined)
    let touchedFolderIds: string[] | undefined
    if (session.touchedFolderIds !== undefined) {
      if (!Array.isArray(session.touchedFolderIds) || !session.touchedFolderIds.every(id => typeof id === 'string' && id.trim().length > 0)) throw invalid()
      const unique = [...new Set(session.touchedFolderIds)]
      if (unique.length > 0) touchedFolderIds = unique
    }
    const topic = parseConversationTopic(session.topic)
    const config = isRecord(session.config) ? session.config : undefined
    const defaults = session.inferenceDefaults
    if (defaults != null && (!isRecord(defaults) || typeof defaults.model !== 'string' || !defaults.model.trim()
      || (defaults.thinking !== undefined && (!isRecord(defaults.thinking) || (defaults.thinking.type !== 'enabled' && defaults.thinking.type !== 'disabled')))
      || (defaults.reasoningEffort !== undefined && !isReasoningEffort(defaults.reasoningEffort)))) throw invalid()
    const displayTitle = channelSource ? t('{name} · passive inbox', { name: channelSource.name ?? sessionDisplayTitle(session, topic) }) : sessionDisplayTitle(session, topic)
    return {
      sessionId: session.sessionId,
      projectId: session.projectId as string | undefined,
      ...(typeof session.readThrough === 'string' && session.readThrough.length === 24
        && Number.isFinite(Date.parse(session.readThrough)) && new Date(session.readThrough).toISOString() === session.readThrough
        ? { readThrough: session.readThrough } : {}),
      ...(Array.isArray(session.finalReplyTimes) && session.finalReplyTimes.length <= 100
        && session.finalReplyTimes.every(time => typeof time === 'string' && time.length <= 32 && Number.isFinite(Date.parse(time)))
        ? { finalReplyTimes: [...new Set<string>(session.finalReplyTimes)] } : {}),
      channelAddress,
      channelSource,
      discordChannel: session.discordChannel === undefined ? undefined : DiscordChannelNavigationSchema.parse(session.discordChannel),
      executionInference: parseExecutionInference(session.executionInference),
      inferenceDefaults: isRecord(defaults) && typeof defaults.model === 'string' ? {
        model: defaults.model,
        ...(typeof defaults.contextWindow === "number" ? { contextWindow: defaults.contextWindow } : {}),
        thinking: isRecord(defaults.thinking) ? { type: defaults.thinking.type === 'enabled' ? 'enabled' : 'disabled' } : undefined,
        reasoningEffort: isReasoningEffort(defaults.reasoningEffort) ? defaults.reasoningEffort : undefined,
      } : undefined,
      sessionKind: session.sessionKind as SidebarSession['sessionKind'],
      topic,
      focus: session.focus as string | undefined,
      createdBySessionId: session.createdBySessionId as string | undefined,
      ...(direct && session.mode === 'session' && typeof session.teamParentSessionId === 'string'
        ? { teamParentSessionId: session.teamParentSessionId } : {}),
      ...(session.attentionEligible !== undefined ? { attentionEligible: session.attentionEligible === true } : {}),
      automation,
      ...(direct && typeof session.automationReplyTo === 'string' && /^cron:\S+$/.test(session.automationReplyTo)
        ? { automationReplyTo: session.automationReplyTo } : {}),
      title: displayTitle,
      label: displayTitle,
      lastActivityAt: typeof session.lastActivityAt === 'string' && Number.isFinite(Date.parse(session.lastActivityAt)) ? session.lastActivityAt : undefined,
      lastUserMessageAt: typeof session.lastUserMessageAt === 'string' && Number.isFinite(Date.parse(session.lastUserMessageAt)) ? session.lastUserMessageAt : undefined,
      description: session.description as string | undefined,
      folderId: session.folderId as string | undefined,
      ...(touchedFolderIds ? { touchedFolderIds } : {}),
      isDirectChat: direct,
      isCurrent: !!session.current,
      parentSessionId: session.parentSessionId !== undefined ? session.parentSessionId as string | null : parents.get(session.sessionId) ?? null,
      contextParentSessionId: session.parentSessionId === null && session.mode !== 'task' && session.mode !== 'call'
        ? parents.get(session.sessionId) ?? null : undefined,
      depth: 0,
      mode: session.mode as SidebarSession['mode'],
      agentType: session.agentType as string | undefined,
      completed: session.completed === true,
      hasCron: session.hasCron === true,
      hasBackgroundTasks: session.hasBackgroundTasks === true,
      executionStatus: session.executionStatus as ExecutionStatus | undefined,
      waitingForCall: session.waitingForCall as boolean | undefined,
      parentToolCallId: session.parentToolCallId as string | undefined,
      config: config ? {
        ...(typeof config.contextWindow === "number" ? { contextWindow: config.contextWindow } : {}),
        model: typeof config.model === 'string' ? config.model : undefined,
        thinking: isRecord(config.thinking) && (config.thinking.type === 'enabled' || config.thinking.type === 'disabled')
          ? { type: config.thinking.type } : undefined,
        reasoningEffort: isReasoningEffort(config.reasoningEffort) ? config.reasoningEffort : undefined,
      } : undefined,
    }
  }))
}

export function automationSessionOwners(sessions: SidebarSession[]): Map<string, AutomationSessionRef> {
  const owners = new Map<string, AutomationSessionRef>()
  const children = new Map<string, string[]>()
  for (const session of sessions) {
    if (session.automation) owners.set(session.sessionId, session.automation)
    const parent = sessionNavigationParent(session)
    if (parent) {
      const siblings = children.get(parent) ?? []
      siblings.push(session.sessionId)
      children.set(parent, siblings)
    }
  }
  const pending = [...owners.keys()]
  for (let index = 0; index < pending.length; index++) {
    const id = pending[index]
    for (const child of children.get(id) ?? []) {
      if (owners.has(child)) continue
      owners.set(child, owners.get(id)!)
      pending.push(child)
    }
  }
  return owners
}

export const PROJECT_SESSION_LIMIT = 10

/** Cap only navigation rows, never the source graph or automation/execution metadata. */
export function recentSidebarSessions(sessions: SidebarSession[], activeSessionId: string, limit = PROJECT_SESSION_LIMIT,
  draftActivity: ReadonlyMap<string, number> = new Map(), orderActivity?: ReadonlyMap<string, number>): SidebarSession[] {
  if (limit <= 0) return []
  const recent = rootSessionFamilies(sortSidebarChats(sessions, new Map(), 'time', draftActivity, orderActivity))
  const visible = recent.slice(0, limit)
  const active = recent.find(rows => rows.some(session => session.sessionId === activeSessionId))
  if (active && !visible.includes(active)) visible[visible.length - 1] = active
  return visible.flat()
}

export function sidebarInventory(sessions: SidebarSession[]) {
  const owners = automationSessionOwners(sessions)
  const regular = persistentConversations(sessions).filter(session => !owners.has(session.sessionId))
  const automations = new Map<string, { id: string; name: string; sessions: SidebarSession[] }>()
  for (const session of sessions) {
    const owner = owners.get(session.sessionId)
    if (!owner) continue
    const group = automations.get(owner.jobId) ?? { id: owner.jobId, name: owner.name, sessions: [] }
    group.sessions.push(session)
    automations.set(owner.jobId, group)
  }
  return {
    regular, owners,
    automations: [...automations.values()].map(group => ({ ...group, sessions: flattenSessions(group.sessions) })),
  }
}

interface SidebarRanking {
  draftActivity?: ReadonlyMap<string, number>; orderActivity?: ReadonlyMap<string, number>
}

// Rank once per inventory/order change. Active pinning must preserve source order
// (including bot rows), and moving inside the top ten changes no row identities.
export function sidebarSelection(regular: SidebarSession[], ranking?: SidebarRanking) {
  if (!ranking) return (_active: string) => regular
  const ranked = sortSidebarChats(regular.filter(row => !row.channelAddress), new Map(), 'time', ranking.draftActivity, ranking.orderActivity)
  // A family consumes one recent slot. Selecting an older member pins its
  // entire branch, so the coordinator and its disclosure are always reachable.
  const rootByMember = new Map<string, string>()
  const families = rootSessionFamilies(ranked)
  for (const rows of families) {
    for (const row of rows) if (row.depth) rootByMember.set(row.sessionId, rows[0]!.sessionId)
  }
  const top = families.slice(0, PROJECT_SESSION_LIMIT).map(rows => rows[0]!.sessionId)
  const rootOf = (id: string) => rootByMember.get(id) ?? id
  const positions = new Map<string, number[]>()
  const bots: number[] = []
  regular.forEach((row, index) => {
    if (row.channelAddress) return bots.push(index)
    const id = rootOf(row.sessionId)
    const matches = positions.get(id)
    if (matches) matches.push(index)
    else positions.set(id, [index])
  })
  const select = (ids: string[]) => [...bots, ...[...new Set(ids)].flatMap(id => positions.get(id) ?? [])]
    .sort((a, b) => a - b).map(index => regular[index]!)
  const initial = select(top)
  return (active: string) => {
    const id = rootOf(active)
    return !positions.has(id) || top.includes(id) ? initial : select([...top.slice(0, -1), id])
  }
}

export function groupFolderSessions(folders: FolderRecord[], sessions: SidebarSession[], navigation?: SidebarRanking & { activeSessionId: string }) {
  const inventory = sidebarInventory(sessions)
  const regular = sidebarSelection(inventory.regular, navigation)(navigation?.activeSessionId ?? '')
  return groupVisibleSessions(folders, regular, inventory.automations)
}

export function groupVisibleSessions(folders: FolderRecord[], regular: SidebarSession[], automations: ReturnType<typeof sidebarInventory>['automations']) {
  const folderIds = new Set(folders.map(folder => folder.id))
  return {
    unified: flattenSessions(regular, true),
    folders: folders.map(folder => ({
      folder,
      sessions: flattenSessions(regular.filter(session => session.folderId === folder.id), true),
    })),
    chats: flattenSessions(regular.filter(session => !session.folderId || !folderIds.has(session.folderId)), true),
    automations,
  }
}

// Follow displayed preorder, not raw links which may form cycles. Each row
// represents itself and any hidden descendants for selection/activity rollup.
export function sidebarBranches(sessions: SidebarSession[], collapsed: ReadonlySet<string>) {
  let collapsedDepth = Infinity
  const groups: SidebarSession[][] = []
  for (const session of sessions) {
    if (session.depth <= collapsedDepth) {
      groups.push([])
      collapsedDepth = collapsed.has(session.sessionId) ? session.depth : Infinity
    }
    groups.at(-1)!.push(session)
  }
  return groups
}

export function visibleSessions(sessions: SidebarSession[], collapsed: ReadonlySet<string>): SidebarSession[] {
  return sidebarBranches(sessions, collapsed).map(rows => rows[0]!)
}

export function suggestCloneDirectory(url: string): string {
  const path = url.trim().split(/[?#]/)[0].replace(/\/+$/, '')
  const name = path.split(/[/:]/).at(-1)?.replace(/\.git$/i, '') ?? ''
  return name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/[. ]+$/, '')
}

export function isAbsoluteFolderPath(path: string): boolean {
  return /^(?:[a-zA-Z]:[\\/]|\\\\[^\\]+\\[^\\]+|\/)/.test(path.trim())
}

/** Compatibility name for the shared conversation presentation. */
export const sidebarSessionIconStage = conversationIconStage

export type ChatListSort = 'time' | 'folder'
export function sidebarChatActivity(session: SidebarSession, draftEditedAt = 0): number {
  const messageTime = Date.parse(session.lastActivityAt ?? '')
  return Math.max(Number.isFinite(messageTime) ? messageTime : 0, Number.isFinite(draftEditedAt) ? draftEditedAt : 0)
}

/** lastActivityAt is set when messages are persisted, not when a chat is merely opened. */
export function sortSidebarChats(sessions: SidebarSession[], folders: ReadonlyMap<string, string>, sort: ChatListSort,
  draftActivity: ReadonlyMap<string, number> = new Map(), orderActivity?: ReadonlyMap<string, number>): SidebarSession[] {
  const timestamp = (session: SidebarSession) => {
    return orderActivity?.get(session.sessionId) ?? sidebarChatActivity(session, draftActivity.get(session.sessionId))
  }
  const ranked = [...sessions].sort((a, b) => {
    if (sort === 'folder') {
      const folderKey = (session: SidebarSession) => session.folderId ? folders.get(session.folderId) ?? session.folderId : ''
      const folderOrder = folderKey(a).localeCompare(folderKey(b)) || (a.folderId ?? '').localeCompare(b.folderId ?? '')
      if (folderOrder) return folderOrder
    }
    return timestamp(b) - timestamp(a) || a.sessionId.localeCompare(b.sessionId)
  })
  if (!ranked.some(row => row.teamParentSessionId)) return ranked
  // Sort siblings first, then order each family by its most recent member.
  const rank = new Map(ranked.map((row, i) => [row.sessionId, i]))
  return rootSessionFamilies(flattenSessions(ranked, true))
    .map(rows => ({ rows, rank: rows.reduce((min, row) => Math.min(min, rank.get(row.sessionId)!), Infinity) }))
    .sort((a, b) => a.rank - b.rank).flatMap(family => family.rows)
}
