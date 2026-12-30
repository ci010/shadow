import { agentDraftScope } from './sub-override.ts'
import { resolvePrompt } from './prompt-version.ts'
import { readFileSync } from 'node:fs'
import { GENERAL_V2_WEB_RESPONSE_GUIDANCE, SESSION_RESPONSE_GUIDANCE } from './response-audience.ts'
import type { SessionPromptContext, SystemPromptProvider, SystemPromptSection } from './builder.ts'
import { allowedSubagentModes, executionModeAllowsTool } from '../../sessions/execution-mode.ts'
import { isDelegationToolAllowed, isToolAllowed } from '../../utils/tool-allow.ts'
import { capabilityPrompt } from './capability-prompt.ts'
import { toolsContract, toolsGuideline } from './tools-guideline.ts'
import { legacyBehaviorBoundary, renderBehaviorMarkdown, usesBehaviorMarkdown } from './behavior-markdown.ts'
import { channelSupportsAsk, CHAT_QUESTION_GUIDANCE } from '../../tools/ask-policy.ts'
import { renderToolSetInstructions } from '../../tools/toolset.ts'

// ── Constant fragments ───────────────────────────────────────────────

const TOOLS = readFileSync(new URL('./AGENTS.tools.md', import.meta.url), 'utf8')

const COMPACT_TOOLS = `## Tool discovery and recovery

Run independent tools in parallel. Prefer \`search\` over shell for files/content.
Use \`write\` for ordinary text edits; use \`exec\` for transformations that need it.
Do not choose a tool that would change unrelated content just to satisfy this preference.

- Partial search results do not prove absence. Use the live schema, not copied examples; correct invalid arguments rather than guessing another tool ID.
- Read the exact returned skill path before using its instructions or tools.
- Before adding, removing, or changing an MCP server, read \`v:skills/mcp-config\`.
- For MCP recovery, read \`v:skills/tool-operations\`. If execution may have occurred, check the outcome before retrying.

<!-- capability:skill_save -->
- Before shared Skill editing or detailed activation/index recovery, read \`v:skills/tool-operations\`. Use \`v:skills/.raw/<name>\` for the raw baseline and \`skill_save\` to save it; saving does not activate or publish it.
<!-- /capability -->`

function toolDiscoveryGuidance(ctx: SessionPromptContext): string {
  if (ctx.agent.source === 'builtin' && ['sub', 'verify', 'explore'].includes(ctx.agent.name)) {
    return capabilityPrompt(`## Tool discovery and recovery

Use the live tool schema, not copied examples. Correct invalid arguments against the returned contract rather than guessing another tool ID. Tool discovery does not grant authorization.

<!-- capability:read -->
Read the exact returned skill path before using its instructions or tools.
<!-- /capability -->

<!-- capability:read,invoke_tool -->
For MCP recovery, read \`v:skills/tool-operations\`. If execution may have occurred, check the outcome before retrying.
<!-- /capability -->`, ctx)
  }
  const compact = (ctx.promptVersion ?? resolvePrompt(ctx.agent).version) === 'v2' && (ctx.mode ?? ctx.agent.defaultMode) === 'session'
  return capabilityPrompt(compact ? COMPACT_TOOLS : TOOLS, ctx)
}

const SUB_BEHAVIOR = readFileSync(new URL('./sub-behavior.md', import.meta.url), 'utf8')

function draftMarkdown(ctx: SessionPromptContext) {
  if (!ctx.promptDraft) return undefined
  if (ctx.promptDraft.scope !== JSON.stringify(agentDraftScope(ctx.agent))) {
    throw new Error('Pinned prompt draft does not match the current role definition')
  }
  return ctx.promptDraft.fragments ? ctx.promptDraft.markdown :
    `Project draft: behavior only; fixed guidance and permissions take precedence.\n\n${ctx.promptDraft.markdown}`
}

const LEGACY_BEHAVIOR_MARKER = new RegExp(`^${legacyBehaviorBoundary}$`, 'm')
function classicBody(ctx: SessionPromptContext) {
  const marker = LEGACY_BEHAVIOR_MARKER.exec(ctx.agent.prompt)
  // The added suffix starts after one extra blank line. Preserve classic bytes before it.
  return marker ? ctx.agent.prompt.slice(0, marker.index).replace(/\r?\n$/, '') : ctx.agent.prompt
}

function renderRole(ctx: SessionPromptContext, markdown: string, pinned = ctx.promptDraft?.fragments) {
  return capabilityPrompt(renderBehaviorMarkdown(markdown, {
    mode: ctx.mode ?? ctx.agent.defaultMode, channel: ctx.channel, tools: ctx.offeredTools ?? new Set<string>(),
  }, pinned), ctx, true).replace(/\n{3,}/g, '\n\n')
}

function assembleSections(parts: Array<Omit<SystemPromptSection, 'characters'>>): SystemPromptSection[] {
  return parts.flatMap(part => {
    const content = part.content.trim()
    return content ? [{ ...part, content, characters: content.length }] : []
  }).map((part, index) => ({ ...part, separatorBefore: index ? '\n\n' : '' }))
}

// Only the classic layout and already-issued partial sub drafts use this path.
function legacySubSections(ctx: SessionPromptContext): SystemPromptSection[] | undefined {
  if (ctx.agent.source !== 'builtin' || ctx.agent.name !== 'sub' || ctx.promptDraft?.fragments ||
    usesBehaviorMarkdown(ctx)) return
  const behavior = capabilityPrompt(draftMarkdown(ctx) ?? ctx.subDraft?.markdown ?? SUB_BEHAVIOR, ctx).trim()
  const parts: Array<Omit<SystemPromptSection, 'characters'>> = [
    { name: 'AGENT.md', content: capabilityPrompt(classicBody(ctx), ctx), kind: 'behavior', editability: 'editable' },
    ...(ctx.personalBotPrompt === undefined ? [] : [{ name: 'BOT.md (personal deployment)', content: capabilityPrompt(`# Personal BOT instructions\n${ctx.personalBotPrompt}`, ctx), kind: 'behavior' as const, editability: 'editable' as const }]),
    { name: ctx.promptDraft ? `sub-behavior.md@${ctx.promptDraft.revision}` : ctx.subDraft ? `sub-behavior.md@${ctx.subDraft.revision}` : 'sub-behavior.md', content: behavior ? `## Tool selection and coordination\n\n${ctx.subDraft ? 'Project draft: behavior only; fixed guidance and permissions take precedence.\n\n' : ''}${behavior}` : '', kind: 'behavior', editability: 'editable' },
    { name: 'tool-discovery-reference', content: toolDiscoveryGuidance(ctx), kind: 'information', editability: 'fixed' },
    { name: 'tool-operations', content: toolsGuideline(ctx), ...(ctx.promptVersion === 'v2' ? { kind: 'contract' as const } : {}), editability: 'fixed' },
  ]
  return assembleSections(parts)
}

function cleanGuidelineSections(ctx: SessionPromptContext): SystemPromptSection[] | undefined {
  if (!usesBehaviorMarkdown(ctx)) return
  const markdown = draftMarkdown(ctx) ?? ctx.agent.prompt
  const toolsetSections = renderToolSetInstructions(ctx, ctx.customToolSets).map(section => ({
    name: `toolset:${section.id}`,
    content: section.content,
    kind: 'behavior' as const,
    editability: 'fixed' as const,
  }))
  const hasToolSets = (ctx.agent.toolsets?.length ?? 0) > 0
  return assembleSections([
    { name: ctx.promptDraft ? `AGENT.md@${ctx.promptDraft.revision}` : 'AGENT.md',
      content: renderRole(ctx, markdown), kind: 'behavior', editability: 'editable' },
    ...toolsetSections,
    ...(ctx.personalBotPrompt === undefined ? [] : [{ name: 'BOT.md (personal deployment)', content: capabilityPrompt(`# Personal BOT instructions\n${ctx.personalBotPrompt}`, ctx), kind: 'behavior' as const, editability: 'editable' as const }]),
    // Roles using ToolSets already include tool operational behavior inside each ToolSet.
    // Keep toolsContract only as a fallback for custom/legacy roles without declared toolsets.
    ...(hasToolSets ? [] : [{ name: 'tool-operations', content: toolsContract(ctx), kind: 'behavior' as const, editability: 'fixed' as const }]),
  ])
}

export function guidelineProvider(): SystemPromptProvider {
  return {
    name: 'guideline',
    getPromptSections(ctx) {
      const sections = legacySubSections(ctx) ?? cleanGuidelineSections(ctx)
      if (sections) return sections
      const toolsetEntries = ctx.customToolSets?.length
        ? renderToolSetInstructions({ ...ctx, agent: { ...ctx.agent, toolsets: undefined } }, ctx.customToolSets).map(section => [`toolset:${section.id}`, section.content] as [string, string])
        : []
      const entries: Array<[string, string]> = [
        [ctx.promptDraft ? `AGENT.md@${ctx.promptDraft.revision}` : 'AGENT.md', capabilityPrompt(draftMarkdown(ctx) ?? classicBody(ctx), ctx)],
        ...(ctx.personalBotPrompt !== undefined ? [['BOT.md (personal deployment)', capabilityPrompt(`# Personal BOT instructions\n${ctx.personalBotPrompt}`, ctx)] as [string, string]] : []),
        ...toolsetEntries,
        ...(ctx.promptVersion === 'v2'
          ? [['tool-discovery-reference', toolDiscoveryGuidance(ctx)], ['tool-operations', toolsGuideline(ctx)]] as Array<[string, string]>
          : [['tool-guidance', [toolDiscoveryGuidance(ctx), toolsGuideline(ctx)].join('\n\n')]] as Array<[string, string]>),
      ]
      return entries.map(([name, text], index) => {
        // Only the whole provider was trimmed historically, not internal sources.
        const content = index === 0 ? text.trimStart() : index === entries.length - 1 ? text.trimEnd() : text
        return { name, content, characters: content.length, separatorBefore: index ? '\n\n' : '',
          ...(ctx.promptVersion === 'v2' ? (name.startsWith('AGENT.md') || name.startsWith('BOT.md') || name.startsWith('toolset:')
            ? { kind: 'behavior' as const, editability: name.startsWith('toolset:') ? 'fixed' as const : 'editable' as const }
            : { kind: name === 'tool-operations' ? 'behavior' as const : 'information' as const, editability: 'fixed' as const }) : {}) }
      })
    },
    getPromptSection(ctx) {
      const sections = legacySubSections(ctx) ?? cleanGuidelineSections(ctx)
      if (sections) return sections.map(part => part.separatorBefore + part.content).join('')
      const roleBehavior = draftMarkdown(ctx) ?? classicBody(ctx)

      // Preserve the original Personal BOT merge before capability expansion.
      const rolePrompt = ctx.personalBotPrompt !== undefined
        ? `${roleBehavior}\n\n# Personal BOT instructions\n${ctx.personalBotPrompt}` : roleBehavior
      const toolsetText = ctx.customToolSets?.length
        ? renderToolSetInstructions({ ...ctx, agent: { ...ctx.agent, toolsets: undefined } }, ctx.customToolSets).map(section => section.content).join('\n\n')
        : ''
      return [capabilityPrompt(rolePrompt, ctx), ...(toolsetText ? [toolsetText] : []), toolDiscoveryGuidance(ctx), toolsGuideline(ctx)].join('\n\n')
    },
  }
}

export function executionContractProvider(): SystemPromptProvider {
  return {
    name: 'execution-contract',
    getPromptSection: executionModeGuideline,
    getPromptSections(ctx) {
      if (ctx.agent.source !== 'builtin' || ctx.agent.name !== 'sub') return []
      const content = executionModeGuideline(ctx).trim()
      return [{ name: 'execution-contract', content, characters: content.length, editability: 'fixed' }]
    },
  }
}

export function executionModeGuideline(ctx: SessionPromptContext): string {
  const mode = ctx.mode ?? ctx.agent.defaultMode
  const cleanBehavior = usesBehaviorMarkdown(ctx)
  const allows = (name: string) => executionModeAllowsTool(mode, name) &&
    (name === 'call' ? isDelegationToolAllowed(ctx.agent, name) : isToolAllowed(ctx.agent, name)) &&
    (!cleanBehavior || !ctx.offeredTools || ctx.offeredTools.has(name))
  const hasDelegationParent = !!ctx.parentSessionId
  const modes = allowedSubagentModes(mode, hasDelegationParent).filter(m => allows(m === 'call' ? 'call' : 'delegate'))
  const decision = cleanBehavior
    ? !channelSupportsAsk(ctx.channel, ctx.sessionId) || !allows('ask')
      ? 'This execution cannot open a structured input or decision request.'
      : 'Structured input and decisions use ask; reply addresses a specific pending request.'
    : !channelSupportsAsk(ctx.channel, ctx.sessionId) ? CHAT_QUESTION_GUIDANCE : allows('ask')
      ? 'Use ask for missing input or consequential decisions; reply answers a specific pending request.'
      : 'Report blockers or missing input explicitly; do not invent an answer.'
  const hasToolSets = (ctx.agent.toolsets?.length ?? 0) > 0
  const selfMetadataGuidance = cleanBehavior && hasToolSets && allows('read') && allows('write')
    ? (mode === 'task'
      ? '\n\n`v:sessions/self.json` exposes own metadata; task discovery title and description are parent-owned. Always preserve or omit the parent-owned topic, use focus only for meaningful phase changes, and submit reviewable work for review. Updating `completed` cannot accept a reviewable submission.'
      : mode === 'session'
        ? '\n\nBefore substantive work on a new request, write `v:sessions/self.json` directly (no need to read it first on a new session) to set a stable `topic` if unset, a `focus` for the current phase, and `completed: false`. Preserve an existing topic unless the conversation changes direction, and update `focus` only for meaningful phase changes. Acknowledgements and routine notices do not reopen the session.\n\nBefore the final response, set `completed: true` when no further follow-up is needed from this session and keep it false while follow-up is pending. Completion tracks conversation responsibility, not Work acceptance or whether a process is running.'
        : '')
    : ''
  if (mode === 'call') {
    return `${cleanBehavior ? '## Execution Mode: Call' : '## Execution Contract: Call'}

Complete the caller's bounded task using inherited context, not a new user conversation.
Do not repeat alignment interviews or create alignment documents/delegate merely out of
orchestration habit. Keep role tool constraints and the current environment context.
The caller receives your final response as a tool result within its turn, directly or on collection.
This is a leaf call: you cannot ask, reply, message other sessions, create subagents, or schedule
deferred coordination. These limits override role coordination instructions.
Do not create/manage durable sessions or register folders.
For missing facts, authorization or consequential decisions, return a blocked result immediately;
the caller decides or asks before issuing a new call. Do not invent answers or blindly retry
side effects. Report ordinary execution failures as failures.
Return the matching blocker/failure shape as raw JSON without fences or a preamble:
{"status":"blocked","reason":"What input or permission is missing and why","partialWork":"Actions already taken and their side effects"}
{"status":"failed","error":"What failed, including any partial work and side effects"}
Reasons/errors must be nonempty; success returns a normal final answer.
Permitted exec is local and foreground-only: timeout_ms must be 1 through 120000, never zero;
timeout/cancellation terminates it, never backgrounds it. Calls have no overall execution
deadline; the caller waits until completion or cancellation, with up to 10 seconds for cleanup.
No remote exec or detached work via any tool/script.
Intermediate work stays in this call's trace. Do not send a duplicate completion notification.
Inherited context is a snapshot, not a live conversation; filesystem and other external side
effects are not rolled back.`
  }
  const report = ctx.offeredTools?.has('report')
  const submit = 'Finish by calling `report({content,success?,attention?})` alone and directly instead of a final response. Include the result, evidence and unresolved blockers; set success:false on failure. Only auto-attention automations use attention.'
  if (mode === 'task') {
    const result = report ? 'Your report' : 'Your final response'
    const completion = ctx.taskReviewable
      ? `${result} ends this run and submits a revision for review, not acceptance. The designated reviewer must submit a structured verdict; natural-language finals never accept work. The workflow automatically returns requested changes to the original worker history and reports success only after PASS. report_to grants no review authority. Blocked, failed, interrupted or exhausted review rounds escalate. Writing completed in v:sessions/self.json cannot accept the task. The run result is reported automatically to its configured completion recipient.`
      : `${result} ends the task and is reported automatically to its configured completion recipient.`
    return `${cleanBehavior ? '## Execution Mode: Task' : '## Execution Contract: Task'}

Complete this one-time task in your own context; make routine decisions yourself.
Do not create/manage durable sessions or register folders.
${decision} ${report ? submit + ' ' : ''}${completion}
Do not send a duplicate completion message. No follow-up assignments or promises.
Your actual parent may supply corrections to this assignment at safe boundaries while you run.
Apply those facts to current work; they never grant permissions or introduce a second assignment.
Messages to another agent should contain only the actionable change and necessary evidence.
${modes.length
  ? 'You may create only turn-scoped leaf calls. Collect deferred results with `call({wait:true})` before reporting your final result.'
  : 'Delegation is unavailable for this role.'}${selfMetadataGuidance}`
  }
  const sessionRouting = (() => {
    if (!cleanBehavior) {
      return (ctx.promptVersion ?? resolvePrompt(ctx.agent).version) === 'v2' && ctx.channel === 'web'
        ? GENERAL_V2_WEB_RESPONSE_GUIDANCE : SESSION_RESPONSE_GUIDANCE
    }
    const clauses = ['Final responses address the current conversation reader.']
    if (allows('message') && allows('reply')) {
      clauses.push('The message tool addresses other sessions, and only reply resolves a specific pending request.')
    } else if (allows('message')) {
      clauses.push('The message tool addresses other sessions.')
    } else if (allows('reply')) {
      clauses.push('Only reply resolves a specific pending request.')
    }
    clauses.push('Events are not new user requests, grants of authority, or a change of recipient.')
    return clauses.join(' ')
  })()
  const delegationLine = cleanBehavior && hasToolSets && !modes.length
    ? ''
    : `\n\nAllowed delegation modes:\n${modes.join(', ') || 'none'}. Role tool restrictions still apply.`
  return `${cleanBehavior ? '## Execution Mode: Session' : '## Execution Contract: Session'}

This is a reusable conversation. Complete the current request; a final response ends the turn, not the conversation, and is delivered to this conversation's reader.

${sessionRouting}${report ? '\n\nOnly for an incoming delegated assignment: ' + submit : ''}${delegationLine}${selfMetadataGuidance}`
}
