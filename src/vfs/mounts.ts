import type { SkillRecallStore } from '../skills/recall.ts'
import { readSafe, safePath } from '../knowledge/service.ts'
import { activeRevision, notifyActive, type ActiveHook } from '../agent/learning/active-audit.ts'
import { MaintenanceGate } from '../agent/learning/maintenance-gate.ts'
import { readSessionEditPatch } from './session-edit-patch.ts'
import { SELF_EDIT_PATCH_ROUTE } from '../sessions/file-change-path.ts'
import { sessionEdits, sessionFiles } from './session-edits.ts'
import { SessionSearchCache } from './session-search.ts'
import { resultCall, sessionCallView, unknownCoordinate } from './session-coordinate.ts'
import { listRemoteFolderSkillResources } from '../skills/remote-folder.ts'
import { discoverFolderSkills, folderSkillsSummary, readFolderSkillResource, type FolderSkillScope } from '../skills/folder.ts'
import { delegationOwner } from '../sessions/execution-scope.ts'
import type { ChatMessage } from '../providers/provider.ts'
import type { SessionManager } from '../sessions/session-manager.ts'
import type { TopicService } from '../sessions/topics.ts'
import {
  backgroundExecutionId,
  backgroundTaskId,
  type BackgroundTaskManager,
} from '../agent/background-task.ts'
import { assertExecutionActor, assertOwnedExecution, assertOwnedHistoricalExecution } from '../sessions/execution-scope.ts'
import type { Skill, SkillsManager } from '../skills/loader.ts'
import { loadSingleSkill } from '../skills/parse.ts'
import type { ExecutionContext } from '../tools/context.ts'
import type { EventService } from '../events/service.ts'
import type { EventSubscription } from '../events/types.ts'
import type { VirtualFsHandler, VirtualFsListHandler, VirtualFsWriteHandler } from './virtual-fs.ts'
import { physicalSessionId } from '../sessions/session-identity.ts'
import type { SessionState } from '../sessions/session-store.ts'
import { renderSessionDirectory, sessionDirectory, sessionMetadata } from './session-index.ts'
import type { VirtualDirectory, VirtualDirectoryHandler } from './virtual-fs.ts'
import { lstat, readdir, readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { isNotFoundError } from '../utils/runtime.ts'
import type { A2aSessions } from '../a2a/sessions.ts'
import { applyReplacement, WriteTool } from '../tools/filesystem.ts'
import { formatSessionHistory, shortPhysicalReference } from '../sessions/history-view.ts'

// ── Helpers ──────────────────────────────────────────────────────────────

// ── Sessions ─────────────────────────────────────────────────────────────

export function createSessionsHandler(
  sessions: Pick<SessionManager, 'listSessions' | 'getSessionState' | 'getHistory'> & Partial<Pick<SessionManager, 'listHistorySessions' | 'readSessionState' | 'getFileChanges' | 'teamRoster' | 'searchHistoryVersion'>>,
  topics?: () => TopicService,
  remote?: Pick<A2aSessions, 'read' | 'entries' | 'canDiscover'>,
  overviews?: { lookup(actor: string, physical: string): { hit?: string; store(text: string): void } | undefined },
): {
  read: VirtualFsHandler
  list: VirtualFsListHandler
  directory: VirtualDirectoryHandler
} {
  const searchCache = new SessionSearchCache()
  const index = async (subpath: string, context: ExecutionContext): Promise<VirtualDirectory> => {
    if (subpath === 'team') {
      const members = sessions.teamRoster?.(context.sessionId, context.projectId) ?? []
      return { header: `Direct persistent members (${members.length}):`, items: members.map(member => JSON.stringify(member)) }
    }
    const summaries = await (sessions.listHistorySessions?.() ?? sessions.listSessions())
    const states: SessionState[] = []
    for (const summary of summaries) {
      context.signal.throwIfAborted()
      const state = await (sessions.readSessionState?.bind(sessions) ?? sessions.getSessionState.bind(sessions))(summary.sessionId)
      states.push({ config: {}, ...summary, ...state })
    }
    context.signal.throwIfAborted()
    const parentId = subpath.endsWith('/children') ? subpath.slice(0, -9) : undefined
    if (parentId !== undefined && !states.some(state => state.sessionId === parentId)) throw new Error('Unknown parent session.')
    const view = parentId !== undefined ? 'children' : subpath === 'all' ? 'all' : subpath === 'tasks' ? 'tasks' : 'root'
    const directory = sessionDirectory(states, view, parentId)
    const external = (view === 'root' || view === 'all') && remote?.canDiscover(context)
      ? remote.entries(context).filter(entry => !entry.name.includes('/')) : []
    directory.items.push(...external.map(entry => `Owned remote conversation (cached):\n${entry.content}`))
    return directory
  }
  const isIndex = (subpath: string) => !subpath || subpath === 'team' || subpath === 'all' || subpath === 'tasks' || subpath.endsWith('/children')
  const read: VirtualFsHandler = async (subpath, context) => {
    topics?.().assertActor(context.projectId, context.sessionId)
    context.signal.throwIfAborted()
    if (subpath.startsWith(SELF_EDIT_PATCH_ROUTE)) return readSessionEditPatch(subpath, context)
    if (subpath.startsWith('remote:')) {
      if (!remote) throw new Error('A2A is not configured in this Project.')
      return remote.read(subpath, context)
    }
    if (subpath.endsWith('/brief') && topics) {
      const summary = (await topics().summaries()).find(topic => topic.sessionId === subpath.slice(0, -6))
      if (!summary) throw new Error('Unknown Project session metadata.')
      return JSON.stringify(summary, null, 2)
    }
    if (isIndex(subpath)) return renderSessionDirectory(await index(subpath, context))

    const entries = await list(context, { subpath })
    const entry = entries.find(entry => entry.name === subpath)
    return entry?.content ?? `Session "${subpath}" not found or has no history.`
  }

  const list: VirtualFsListHandler = async (context, options) => {
    topics?.().assertActor(context.projectId, context.sessionId)
    context.signal.throwIfAborted()
    const requested = options?.subpath
    const rootSearch = options?.deferContent && !requested
    let yieldAt = performance.now() + 8
    // Patch bodies are available by exact self-scoped read only, never by listing or search.
    if (requested?.startsWith(SELF_EDIT_PATCH_ROUTE)) return []
    if (requested && /\/edits(?:\?|$)/.test(requested)) {
      return [{ name: requested, content: await sessionEdits(sessions, requested, context) }]
    }
    if (requested && /\/files(?:\?|$)/.test(requested)) {
      return [{ name: requested, content: await sessionFiles(sessions, requested, context) }]
    }
    // Explicit navigation views only: don't duplicate index text in global grep/glob.
    if (requested && !requested.startsWith('remote:') && isIndex(requested)) {
      return [{ name: requested, content: options?.content === false ? '' : renderSessionDirectory(await index(requested, context)) }]
    }
    const all = await (sessions.listHistorySessions?.() ?? sessions.listSessions())
    const entries = []
    if (!requested?.startsWith('remote:') && requested?.includes('?')) throw new Error('Session query parameters are not supported. Use /overview or /full and read.offset/read.limit, not index/page_size.')
    // Resolve display aliases against all known physical segments, never the current
    // segment alone. Ambiguity fails closed rather than selecting a different history.
    let resolved = requested
    const alias = requested?.split('/')[0]
    if (alias?.startsWith('~')) {
      if (!/^~[0-9a-f]{16}$/.test(alias)) throw new Error('Invalid physical session reference.')
      const matches = new Set<string>()
      for (const summary of all) {
        const state = await (sessions.readSessionState?.bind(sessions) ?? sessions.getSessionState.bind(sessions))(summary.sessionId)
        if (!state) continue
        for (let index = 0; index <= state.segmentIndex; index++) {
          context.signal.throwIfAborted()
          const physical = physicalSessionId(state, index)
          if (shortPhysicalReference(physical) === alias) matches.add(physical)
        }
      }
      if (matches.size !== 1) throw new Error('Unknown or ambiguous physical session reference; use the full physical ID.')
      resolved = [...matches][0] + requested!.slice(alias.length)
    }
    if (resolved && !resolved.startsWith('remote:') && /\/(?:calls|c)\//.test(resolved)) {
      const match = /^([^/]+)\/(calls|c)\/([^/]+)$/.exec(resolved)
      if (!match || match[1].includes(':')) throw new Error('Tool-call references require a physical session ID and an encoded call ID.')
      let callId = decodeURIComponent(match[3])
      const { messages } = await sessions.getHistory(match[1], { physicalId: match[1], maxMessages: Number.MAX_SAFE_INTEGER })
      context.signal.throwIfAborted()
      if (match[2] === 'c') {
        const coordinate = /^([1-9]\d*)\.([1-9]\d*)$/.exec(callId)
        const message = coordinate ? messages[Number(coordinate[1]) - 1] : undefined
        const call = message?.role === 'assistant' ? message.tool_calls?.[Number(coordinate![2]) - 1] : undefined
        if (!call) {
          const pair = coordinate && resultCall(messages, Number(coordinate[1]))
          throw new Error(unknownCoordinate + (pair?.hint ?? ' Copy an exact /c/ reference from /overview; only assistant calls have coordinates.'))
        }
        callId = call.id
      }
      const content = sessionCallView(messages, match[1], callId)
      return [{ name: requested!, content: options?.content === false ? '' : content }]
    }
    const overview = !resolved?.endsWith('/full')
    const subpath = requested?.startsWith('remote:') ? requested : resolved?.replace(/\/(overview|full)$/, '')
    const viewSuffix = requested?.match(/\/(overview|full)$/)?.[0] ?? ''
    const selected = (name: string) => !subpath || name === subpath || name.startsWith(`${subpath}/`)
    if (subpath?.startsWith('remote:')) {
      if (!remote) throw new Error('A2A is not configured in this Project.')
      return remote.entries(context, options)
    }
    // Handoff references name physical segments, not discoverable logical sessions.
    if (subpath && !/[:/?]/.test(subpath)) {
      const name = requested ?? subpath + viewSuffix
      context.signal.throwIfAborted()
      const cache = overview && options?.content !== false ? overviews?.lookup(context.sessionId, subpath) : undefined
      if (cache?.hit !== undefined) return [{ name, content: cache.hit }]
      const { messages, total } = await sessions.getHistory(subpath, {
        physicalId: subpath,
        maxMessages: Number.MAX_SAFE_INTEGER,
      })
      context.signal.throwIfAborted()
      if (total === 0) return []
      const content = options?.content === false ? '' : `Physical Session ID: ${subpath}\n\n${formatSessionHistory(messages, overview, subpath)}`
      cache?.store(content)
      return [{ name, content }]
    }
    if (remote?.canDiscover(context)) entries.push(...remote.entries(context, options))
    // Root grep uses history metadata as its canonical hit. Keep brief discovery
    // for glob and explicitly scoped reads/searches without duplicate global hits.
    const historyIds = new Set(all.map(session => session.sessionId))
    for (const summary of await topics?.().summaries() ?? []) {
      const includeBrief = options?.content === false || subpath?.endsWith('/brief') || !historyIds.has(summary.sessionId)
      if (includeBrief && selected(`${summary.sessionId}/brief`)) {
        entries.push({ name: `${summary.sessionId}/brief`, content: options?.content === false ? '' : JSON.stringify(summary, null, 2) })
      }
    }
    for (const s of all) {
      context.signal.throwIfAborted()
      if (!selected(s.sessionId)) continue
      entries.push({ name: `${s.sessionId}/edits`, content: options?.content === false ? '' : `Recorded edit index: v:sessions/${s.sessionId}/edits (paged; patch paths remain current-session only).` })
      entries.push({ name: `${s.sessionId}/files`, content: options?.content === false ? '' : `Recorded modified files: v:sessions/${s.sessionId}/files (paged; patch paths remain current-session only).` })
      if (options?.content === false) {
        entries.push({ name: s.sessionId + viewSuffix, content: '' })
        continue
      }
      const name = s.sessionId + viewSuffix
      const loadContent = async () => {
        // Most SQLite probes resolve synchronously. Let cancellation and other
        // runtime work run between sessions even on an entirely warm scan.
        if (rootSearch && performance.now() >= yieldAt) {
          await setImmediate()
          context.signal.throwIfAborted()
          yieldAt = performance.now() + 8
        }
        const state = await (sessions.readSessionState?.bind(sessions) ?? sessions.getSessionState.bind(sessions))(s.sessionId)
        context.signal.throwIfAborted()
        const parts = [s.sessionId]
        if (state?.originUser) parts.push(`by=${state.originUser}`)
        if (state?.parent?.id) parts.push(`parent=${state.parent.id}`)
        if (state?.mode && state.mode !== 'session') parts.push(`mode=${state.mode} status=${state.executionStatus ?? 'unknown'}`)
        if (s.lastActivityAt) parts.push(`last=${s.lastActivityAt}`)
        parts.push(`segments=${s.segmentIndex + 1}`)

        let historyText = rootSearch && state?.sessionId === s.sessionId && sessions.searchHistoryVersion
          ? await searchCache.overview(sessions, state, context) : undefined
        if (historyText === undefined) {
          context.signal.throwIfAborted()
          const { messages } = await sessions.getHistory(s.sessionId, { maxMessages: Number.MAX_SAFE_INTEGER })
          context.signal.throwIfAborted()
          historyText = formatSessionHistory(messages, overview, state ? physicalSessionId(state) : undefined)
        }
        return parts.join('  ') + '\n' + sessionMetadata({ config: {}, ...s, ...state }, false).join('\n')
          + `\nchildren: v:sessions/${s.sessionId}/children\n\n` + historyText
      }
      entries.push(rootSearch
        ? { name, content: '', loadContent }
        : { name, content: await loadContent() })
    }
    return entries
  }

  const directory: VirtualDirectoryHandler = async (subpath, context) => {
    topics?.().assertActor(context.projectId, context.sessionId)
    context.signal.throwIfAborted()
    return !subpath.startsWith('remote:') && isIndex(subpath) ? index(subpath, context) : null
  }
  return { read, list, directory }
}

// ── Background tasks ─────────────────────────────────────────────────────

export function createBgTasksHandler(
  backgroundTasks: BackgroundTaskManager,
  sessions: Pick<SessionManager, 'listSessions' | 'getSessionState' | 'getDelegationOwner' | 'assertFolderAccess' | 'getHistory'> & Partial<Pick<SessionManager, 'readSessionState' | 'assertHistoricalFolderAccess' | 'listHistoryStates' | 'listHistorySessions'>>,
  remote?: Pick<A2aSessions, 'read' | 'entries' | 'canDiscover'>,
): {
  read: VirtualFsHandler
  list: VirtualFsListHandler
} {
  const history = createSessionsHandler(sessions)
  const isRemoteExecution = (path: string) => /^remote:[^/]+\/executions\/[^/]+$/.test(path)
  const localSummary = async (executionId: string, ctx: ExecutionContext) => {
    const state = await assertOwnedHistoricalExecution(sessions, executionId, ctx)
    return {
      executionId, sessionId: state.sessionId, ownerSessionId: ctx.sessionId,
      kind: 'local', mode: state.mode, agentType: state.agentType,
      status: state.executionStatus ?? 'unknown', lastActivityAt: state.lastActivityAt,
      history: `v:sessions/${state.sessionId}`,
    }
  }
  const list: VirtualFsListHandler = async (ctx, options) => {
    assertExecutionActor(sessions, ctx)
    backgroundTasks.assertOwner(ctx)
    const selected = (name: string) => !options?.subpath || name === options.subpath || name.startsWith(`${options.subpath}/`)
    const content = (value: unknown) => options?.content === false ? '' : JSON.stringify(value, null, 2)
    const entries = backgroundTasks.listTasks(ctx.sessionId).filter(task => selected(backgroundExecutionId(task.id))).map(task => ({
      name: backgroundExecutionId(task.id),
      content: content({ ...task, executionId: backgroundExecutionId(task.id), ownerSessionId: task.sessionId }),
    }))
    for (const state of await (sessions.listHistoryStates?.() ?? sessions.listSessions())) {
      if (state.teamParentSessionId === ctx.sessionId && state.projectId === ctx.projectId) {
        const member = sessions.getSessionState(state.sessionId)
        if (!member?.team || member.teamParentSessionId !== ctx.sessionId) continue
        sessions.assertFolderAccess(state.sessionId)
        const { active, queue, history } = member.team
        for (const t of [...(active ? [active] : []), ...queue, ...history]) {
          if (!selected(t.taskId) || t.creatorSessionId !== ctx.sessionId || t.workerSessionId !== state.sessionId) continue
          entries.push({ name: t.taskId, content: content({ kind: 'team', sessionId: state.sessionId,
            executionId: t.taskId, taskId: t.taskId, revision: t.revision,
            status: t.workflow.terminal ?? (t.inputId ? t.status : 'queued'), history: `v:sessions/${state.sessionId}` }) })
        }
        continue
      }
      if ((state.mode !== 'task' && state.mode !== 'call') || state.projectId !== ctx.projectId ||
        !selected(state.sessionId)) continue
      const full = await (sessions.readSessionState?.(state.sessionId) ?? sessions.getSessionState(state.sessionId))
      if (delegationOwner(full) !== ctx.sessionId) continue
      ctx.signal.throwIfAborted()
      entries.push({ name: state.sessionId, content: content(await localSummary(state.sessionId, ctx)) })
    }
    if (options?.subpath?.startsWith('remote:') || remote?.canDiscover(ctx)) {
      if (!remote) throw new Error('A2A is not configured in this Project.')
      entries.push(...remote.entries(ctx, options).filter(entry => isRemoteExecution(entry.name)))
    }
    return entries
  }
  const read: VirtualFsHandler = async (subpath, ctx) => {
    assertExecutionActor(sessions, ctx)
    if (!subpath) {
      const entries = await list(ctx)
      return entries.length ? entries.map(entry => entry.content).join('\n\n') : 'No owned executions.'
    }
    if (subpath.startsWith('remote:')) {
      if (!remote) throw new Error('A2A is not configured in this Project.')
      if (!isRemoteExecution(subpath)) throw new Error('Read an execution from v:bg; conversations belong in v:sessions.')
      return remote.read(subpath, ctx)
    }
    if (subpath.startsWith('team:')) {
      const item = (await list(ctx, { subpath })).find(entry => entry.name === subpath)
      if (!item) throw new Error('Team execution not found for this coordinator')
      return item.content
    }
    if (subpath.startsWith('bg:')) {
      const taskId = backgroundTaskId(subpath)
      backgroundTasks.assertOwner(ctx, taskId)
      const output = await backgroundTasks.getTaskOutput(taskId)
      assertExecutionActor(sessions, ctx)
      backgroundTasks.assertOwner(ctx, taskId)
      return output
    }
    const executionId = subpath.split('?')[0]
    await assertOwnedHistoricalExecution(sessions, executionId, ctx)
    const output = await history.read(subpath, ctx)
    const summary = await localSummary(executionId, ctx)
    return `${JSON.stringify(summary, null, 2)}\n\n${output}`
  }

  return { read, list }
}

// ── Skills ───────────────────────────────────────────────────────────────

export function createSkillsHandler(
  skills: SkillsManager,
  registerTools?: (skill: Skill, context: ExecutionContext) => Promise<string[]>,
  folderScope?: (context: ExecutionContext) => FolderSkillScope | undefined,
  readRaw?: (subpath: string, context: ExecutionContext, continuation: boolean) => string,
  recall?: Pick<SkillRecallStore, 'record' | 'render'>,
): {
  read: VirtualFsHandler
  list: VirtualFsListHandler
} {
  const read: VirtualFsHandler = async (subpath, context, options) => {
    if (subpath === '.stats') {
      if (!context.admin) throw new Error('Skill recall statistics require administrator access')
      if (!recall) throw new Error('Skill recall statistics are not configured')
      return recall.render()
    }
    const record = (path: string, body?: string) => {
      if (!recall || (options?.offset ?? 1) > 1) return
      try { recall.record(path, context, body) } catch (error) {
        console.warn('[skills] Failed to record Skill recall', error)
      }
    }
    // Dot-prefixed names cannot be shared Skills, so this editing view cannot shadow one.
    if (subpath === '.raw' || subpath.startsWith('.raw/')) {
      if (!readRaw) throw new Error('Raw Skill editing reads are not configured')
      return readRaw(subpath.slice(5), context, (options?.offset ?? 1) > 1)
    }
    if (!subpath) {
      const names = skills.availableSkills(context.admin).map(skill => skill.meta.name)
      const scope = folderScope?.(context)
      const folderIndex = scope ? folderSkillsSummary(await discoverFolderSkills(scope, context.admin, context), scope) : ''
      return [names.map(n => `- ${n}`).join('\n') || 'No Project/global skills loaded.', folderIndex].filter(Boolean).join('\n\n')
    }

    if (subpath === 'folder' || subpath.startsWith('folder/')) {
      const scope = folderScope?.(context)
      if (!scope) return 'No selected folder skill scope.'
      const scoped = await discoverFolderSkills(scope, context.admin, context)
      const scopedPath = subpath.replace(/\/+$/, '')
      if (scopedPath === 'folder') return folderSkillsSummary(scoped, scope)
      const [name, ...parts] = scopedPath.slice('folder/'.length).split('/')
      const skill = scoped.find(skill => skill.meta.name === name)
      if (!skill) return `Unknown selected-folder skill: ${name}`
      if (parts.length) return readFolderSkillResource(skill, parts.join('/'), context)
      const recallPath = `folder/${scope.folderId}/${name}`
      if (scope.workdir) {
        const warning = skill.meta.toolsError || Object.keys(skill.meta.tools ?? {}).length
          ? '\n\nRemote skill tool execution is unavailable: declarations are not registered or executed on Main.' : ''
        record(recallPath)
        return `Selected-folder skill source: ${JSON.stringify(skill.dirPath)}; scope: ${JSON.stringify(scope)}\n\n${skill.body}${warning}`
      }
      if (skill.meta.toolsError) throw new Error(skill.meta.toolsError)
      if (Object.keys(skill.meta.tools ?? {}).length && !registerTools) throw new Error('Skill tool registration is not configured')
      const registered = await registerTools?.(skill, context) ?? []
      record(recallPath)
      return `Selected-folder skill source: ${JSON.stringify(skill.dirPath)}; scope: ${JSON.stringify(scope)}\n\n${skill.body}`
        + (registered.length ? `\nRegistered for this session: ${registered.join(', ')}. Invoke with invoke_tool; modules run lazily.` : '')
    }

    const slashIdx = subpath.indexOf('/')
    const name = slashIdx >= 0 ? subpath.slice(0, slashIdx) : subpath
    const rest = slashIdx >= 0 ? subpath.slice(slashIdx + 1) : ''

    const cached = skills.getSkill(name, context.admin)
    const skill = cached && !rest ? await loadSingleSkill(cached.dirPath, name) : cached
    if (skill?.meta.admin && !context.admin) return `Unknown skill or category: ${name}`
    const skillBody = skill?.body
    if (skillBody !== undefined) {
      if (rest) {
        const resource = await skills.getSkillResource(name, rest)
        return resource ?? `Resource not found: ${rest} in skill "${name}"`
      }
      let content = skillBody
      if (skill) {
        if (skill.meta.toolsError) throw new Error(`Invalid tools in skill "${name}": ${skill.meta.toolsError}`)
        if (Object.keys(skill.meta.tools ?? {}).length && !registerTools) {
          throw new Error(`Skill "${name}" declares tools, but skill tool registration is not configured`)
        }
        const registered = await registerTools?.(skill, context) ?? []
        if (registered.length) {
          content += `\n\nRegistered for this session: ${registered.join(', ')}. Call with invoke_tool({name, args}); no separate loading step is needed. Modules run lazily. After sleep, read this skill again.`
        }
      }
      const related = skills.getLearnedSkills().filter((s) => {
        if (s.meta.admin && !context.admin) return false
        const relatedNames = s.learnedMeta?.related?.split(',').map((n) =>
          n.trim()
        )
        return relatedNames?.includes(name)
      })
      if (related.length > 0) {
        content += `\n\n---\nRelated learnings for "${name}":\n`
        for (const s of related) {
          content += `\n--- ${s.meta.name} ---\n${s.body}\n`
        }
      }
      skills.markSkillUsed(name, context.sessionId)
      record(name, skillBody)
      return content
    }

    const detail = skills.getCategoryDetail(name, context.admin)
    if (detail) return detail

    return `Unknown skill or category: ${name}`
  }

  const list: VirtualFsListHandler = async (context, options) => {
    const entries = []
    const subpath = options?.subpath
    const scope = folderScope?.(context)
    if (scope) for (const skill of await discoverFolderSkills(scope, context.admin, context)) {
      const name = `folder/${skill.meta.name}`
      if (subpath && name !== subpath && !name.startsWith(`${subpath}/`) && !subpath.startsWith(`${name}/`)) continue
      entries.push({ name, content: options?.content === false ? '' : skill.body, warning: skill.meta.toolsError })
      for (const resource of await (skill.folderScope.workdir ? listRemoteFolderSkillResources(skill, context) : walkResourceFiles(skill.dirPath, context.signal))) {
        const path = `${name}/${resource}`
        if (subpath && path !== subpath && !path.startsWith(`${subpath}/`)) continue
        entries.push({ name: path, content: options?.content === false ? '' : await readFolderSkillResource(skill, resource, context) })
      }
    }
    for (const skill of skills.availableSkills(context.admin)) {
      context.signal.throwIfAborted()
      const name = skill.meta.name
      if (subpath && name !== subpath && !subpath.startsWith(`${name}/`)) continue
      entries.push({ name, content: options?.content === false ? '' : skill.body, warning: skill.meta.toolsError })
      for (const resource of await walkResourceFiles(skill.dirPath, context.signal)) {
        const path = `${name}/${resource}`
        if (subpath && path !== subpath && !path.startsWith(`${subpath}/`)) continue
        context.signal.throwIfAborted()
        entries.push({
          name: path,
          content: options?.content === false ? '' : await readFile(join(skill.dirPath, resource), 'utf8'),
        })
      }
    }
    return entries
  }

  return { read, list }
}

// ── Memory ───────────────────────────────────────────────────────────────

/**
 * Recursively collect file paths under `root`, relative to `root` and using
 * POSIX-style separators. Missing directories yield an empty list.
 */
async function walkResourceFiles(root: string, signal: AbortSignal, rel = ''): Promise<string[]> {
  signal.throwIfAborted()
  const out: string[] = []
  try {
    const dirents = await readdir(join(root, rel), { withFileTypes: true })
    for (const entry of dirents) {
      signal.throwIfAborted()
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        out.push(...await walkResourceFiles(root, signal, childRel))
      } else if (entry.isFile()) {
        out.push(childRel)
      }
    }
  } catch (error) {
    if (!isNotFoundError(error)) throw error
  }
  return out
}

/**
 * Browse and search the long-term memory store under `<workspace>/memory/`.
 *
 * - `read('')` → layered overview; directory subpaths / explicit list mode → raw file listing.
 * - a file subpath → the file's contents.
 * - `list` → every memory file with its content, powering glob/grep search.
 *
 * Wiki writes share the filesystem writer; source records and internal state stay read-only here.
 */
export function createMemoryHandler(workspace: string, projectId?: string,
  recall?: (entry: string, context: ExecutionContext, body: string) => void, onChange?: ActiveHook): {
  read: VirtualFsHandler
  list: VirtualFsListHandler
  write: VirtualFsWriteHandler
  directory: VirtualDirectoryHandler
} {
  const memoryRoot = join(workspace, 'memory')
  const maintenance = new MaintenanceGate(workspace)
  const visibleFiles = async (signal: AbortSignal, subpath = '') => (await walkResourceFiles(memoryRoot, signal, subpath)).filter(path => !maintenance.isHidden(`memory/${path}`))
  const writer = new WriteTool(workspace, true)

  const read: VirtualFsHandler = async (subpath, context, options) => {
    if (projectId !== undefined && context.projectId !== projectId) throw new Error('Memory belongs to a different Project.')
    if (!subpath || subpath === 'overview') return 'Project memory\n- Wiki originals: v:memory/topics/ (and concepts/, decisions/, identities/, tools/)\n- Historical logs (JSONL): v:memory/events/\n- Conversation agreements (private Web): v:sessions/self.json sessionNotes; not a profile or Wiki page.\n- Historical session context/raw edit ledgers (read-only): v:memory/sessions/; edit index: v:sessions/<id>/edits\n- Skills remain separate: v:skills/\nUse flag l, explicit directory reads, or glob/grep at v:memory/ for exhaustive discovery. Identity edits require profileBasis; read v:skills/project-knowledge before saving.'
    if (subpath.includes('..')) return 'Invalid path.'
    maintenance.assertReadable(`memory/${subpath}`)
    const target = subpath ? join(memoryRoot, subpath) : memoryRoot
    let info
    try {
      info = safePath(target)
    } catch (error) {
      if (isNotFoundError(error)) return `Not found: memory/${subpath}`
      throw error
    }
    if (info.isDirectory()) {
      const files = await visibleFiles(context.signal, subpath)
      if (files.length === 0) {
        return subpath ? `Empty: memory/${subpath}` : 'No memories yet.'
      }
      const base = subpath ? `memory/${subpath}` : 'memory'
      return [
        `${base}/ (${files.length} file(s)):`,
        ...files.map((f) => `- ${f}`),
      ]
        .join('\n')
    }
    if (info.nlink !== 1) throw new Error('Memory paths must be unlinked regular files')
    const body = await readFile(target, { encoding: 'utf8', signal: context.signal })
    if (body.trim() && (options?.offset ?? 1) <= 1 && /\.md$/i.test(subpath) && !/^(?:sessions|events)\//i.test(subpath)) recall?.(subpath, context, body)
    return body
  }

  const list: VirtualFsListHandler = async (context, options) => {
    if (projectId !== undefined && context.projectId !== projectId) throw new Error('Memory belongs to a different Project.')
    const files = await visibleFiles(context.signal)
    const entries: Array<{ name: string; content: string }> = []
    for (const f of files) {
      context.signal.throwIfAborted()
      if (options?.subpath && f !== options.subpath && !f.startsWith(`${options.subpath}/`)) continue
      const info = safePath(join(memoryRoot, f))
      if (info.nlink !== 1) throw new Error('Memory paths must be unlinked regular files')
      const content = options?.content === false ? '' : await readFile(join(memoryRoot, f), 'utf8')
      entries.push({ name: f, content })
    }
    return entries
  }

  const write: VirtualFsWriteHandler = async (subpath, request, context) => {
    context.signal.throwIfAborted()
    if (projectId !== undefined && context.projectId !== projectId) throw new Error('Memory belongs to a different Project.')
    if (context.remoteWorkdir) throw new Error('Memory writes require a local workdir.')
    if (context.tools.executionMode === 'call') throw new Error('Memory writes are unavailable in call mode.')
    const path = `memory/${subpath}`
    let before: string | undefined
    let previousRevision = 'unknown'
    const result = await maintenance.write([path], async () => {
      const parts = subpath.split('/')
      if (parts.some(part => !part || part.startsWith('.') || /[<>:"\\|?*\u0000-\u001f\u007f]/.test(part)
        || /[. ]$/.test(part) || /~\d/.test(part)
        || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part))) {
        throw new Error('Invalid memory path; use a relative wiki filename under v:memory/.')
      }
      if (['sessions', 'events'].includes(parts[0].toLowerCase()) || !/\.md$/i.test(parts.at(-1)!)) {
        throw new Error('Only wiki Markdown files are writable through v:memory/. Session records and internal state are read-only; use log to append logs.')
      }
      // Do not follow an alias into another Project, source records, or internal state.
      let target = resolve(workspace)
      for (const part of ['memory', ...parts]) {
        target = join(target, part)
        try {
          const info = await lstat(target)
          if (info.isSymbolicLink() || info.isFile() && info.nlink > 1) throw new Error('Memory writes cannot follow symlinks, junctions or hard links.')
        } catch (error) {
          if (!isNotFoundError(error)) throw error
        }
      }
      if (request.match !== undefined) {
        const text = await readFile(target, { encoding: 'utf8', signal: context.signal })
        if (!request.match || !text.includes(request.match)) throw new Error('Exact match not found in memory. Reread the file before editing.')
        const index = text.indexOf(request.match)
        if (!request.replaceAll && text.indexOf(request.match, index + request.match.length) !== -1) {
          throw new Error('Memory match is ambiguous; include more context or use flag "g".')
        }
        before = text
        if (onChange) previousRevision = activeRevision(text)
      } else if (onChange) {
        try {
          const snapshot = readSafe(target)
          before = snapshot.content
          previousRevision = snapshot.revision
        } catch (error) {
          if (isNotFoundError(error)) { before = ''; previousRevision = 'missing' }
        }
      }
      return writer.execute({ path: target, content: request.content, match: request.match, profileBasis: request.profileBasis,
        flag: request.replaceAll ? 'g' : '' }, context)
    })
    if (onChange && !context.layerfsWorkdir && /^OK (?:write|edit)\b/.test(result)) {
      let after = request.content
      notifyActive(onChange, context, () => {
        // Reuse the writer's line-ending rules, not a second, potentially racing disk read.
        if (request.match !== undefined) after = applyReplacement(before!, request.match, request.content, request.replaceAll)!
        return { path, previousRevision, revision: activeRevision(after) }
      }, () => before === undefined ? undefined : [before, after])
    }
    return result
  }

  const directory: VirtualDirectoryHandler = async (subpath, context) => {
    if (projectId !== undefined && context.projectId !== projectId) throw new Error('Memory belongs to a different Project.')
    if (subpath.includes('..')) throw new Error('Invalid memory directory path.')
    try { if (!safePath(join(memoryRoot, subpath)).isDirectory()) return null }
    catch (error) { if (isNotFoundError(error)) return null; throw error }
    const files = await visibleFiles(context.signal, subpath)
    return { header: 'Raw Project memory files (includes retained history):', items: files.map(file => `v:memory/${file}`) }
  }
  return {
    read: async (...args) => { const view = maintenance.visibilityRevision(); const value = await read(...args); maintenance.assertView(view); return value },
    list: async (...args) => { const view = maintenance.visibilityRevision(); const value = await list(...args); maintenance.assertView(view); return value },
    directory: async (...args) => { const view = maintenance.visibilityRevision(); const value = await directory(...args); maintenance.assertView(view); return value },
    write,
  }
}

// ── Event subscriptions ──────────────────────────────────────────────────

function formatSubscription(s: EventSubscription): string {
  const filters: string[] = []
  if (s.source) filters.push(`source=${s.source}`)
  if (s.channel) filters.push(`channel=${s.channel}`)
  if (s.chatId) filters.push(`chat=${s.chatId}`)
  if (s.cronJobId) filters.push(`cron=${s.cronJobId}`)
  if (s.delivery) filters.push(`urgency=${s.delivery.urgency}`)
  return `• ${s.id}: event=${s.event}${
    filters.length ? ` (${filters.join(', ')})` : ''
  }`
}

/**
 * List the current session's event subscriptions and registered event sources.
 *
 * - `read('')` → all subscriptions for the calling session.
 * - `read('sources')` → all registered event sources (with default urgency).
 * - a subscription-id subpath → details for that single subscription.
 * - `list` → subscriptions as entries, powering glob/grep search.
 */
export function createEventsHandler(events: EventService): {
  read: VirtualFsHandler
  list: VirtualFsListHandler
} {
  const read: VirtualFsHandler = (subpath, ctx) => {
    if (subpath === 'sources') {
      const sources = events.listSources()
      if (sources.length === 0) return 'No event sources registered.'
      return sources.map((s) =>
        `• ${s.source} (${s.kind})${s.delivery ? ` [urgency=${s.delivery.urgency}]` : ''}${
          s.description ? ` — ${s.description}` : ''
        }`
      ).join('\n')
    }
    if (subpath) {
      const sub = events.list().find((s) => s.id === subpath)
      return sub ? formatSubscription(sub) : `Subscription "${subpath}" not found.`
    }
    const list = events.list(ctx.sessionId)
    if (list.length === 0) return 'No event subscriptions for this session.'
    return list.map(formatSubscription).join('\n')
  }

  const list: VirtualFsListHandler = (ctx) => {
    return events.list(ctx.sessionId).map((s) => ({
      name: s.id,
      content: formatSubscription(s),
    }))
  }

  return { read, list }
}
