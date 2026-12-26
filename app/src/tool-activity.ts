import type { ChatEventMeta } from './chat-events.ts'
import { i18n, t } from './i18n.ts'
import { videoDetails, videoReceipt, videoSummary, type VideoReceipt } from './tool-video.ts'
import { isRecord } from './folders-sidebar.ts'

export interface ToolActivityMessage {
  role?: string
  reasoningContent?: string
  reasoningText?: string
  isError?: boolean
  isSummary?: boolean
  isSystemEvent?: boolean
  eventMeta?: ChatEventMeta
  sessionSource?: unknown
  commandReceipt?: unknown
  event?: string
  content: string
  media?: string[]
  toolName?: string
  toolCallId?: string
  timestamp?: string
  toolCall?: { name: string; arguments: Record<string, unknown> }
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number }
}

export interface LineChanges {
  added: number
  removed: number
}

export interface ToolActivity {
  durationMs?: number
  index: number
  toolCallId?: string
  name: string
  title: string
  summary: string
  icon: 'write' | 'read' | 'search' | 'exec' | 'tool'
  arguments: string
  result?: string
  video?: VideoReceipt
  images?: string[]
  usage?: ToolActivityMessage['usage']
  path?: string
  readPath?: string
  lineNumbers?: boolean
  grep?: boolean
  file?: string
  changes?: LineChanges
  reasoning?: string
  background?: { meta: ChatEventMeta; timestamp?: string }
  failed: boolean
}

export interface ToolActivityBatch {
  end: number
  entries: ToolActivity[]
  usages?: Array<{ index: number; usage: NonNullable<ToolActivityMessage['usage']> }>
  files: number
  changes?: LineChanges
  durationMs?: number
  incomplete: boolean
}

/** History uses persisted ISO timestamps; live events use local receipt time, not execution timers. */
function timestampMs(value: string | undefined): number | undefined {
  if (!value) return
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

function elapsed(start: string | undefined, end: string | undefined): number | undefined {
  const a = timestampMs(start), b = timestampMs(end)
  return a !== undefined && b !== undefined && b >= a ? b - a : undefined
}

export function formatToolDuration(ms: number): string {
  if (ms < 1000) return `≈ ${Math.round(ms)} ms`
  if (ms < 60_000) return `≈ ${(ms / 1000).toFixed(1)} s`
  const seconds = Math.round(ms / 1000)
  return `≈ ${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

export function toolPayloadPath(source: string): string {
  try {
    JSON.parse(source)
    return 'payload.json'
  } catch {
    // Tool output and legacy arguments may be plain text, not JSON.
    return 'payload.txt'
  }
}

export function parseToolCall(message: ToolActivityMessage): { name: string; args: Record<string, unknown>; raw: string } {
  if (message.toolCall) return { name: message.toolCall.name, args: message.toolCall.arguments, raw: JSON.stringify(message.toolCall.arguments, null, 2) }
  const match = /^([^(\n]+)\(([\s\S]*)\)$/.exec(message.content)
  if (match) {
    try {
      const args: unknown = JSON.parse(match[2])
      if (isRecord(args)) return { name: match[1], args, raw: JSON.stringify(args, null, 2) }
    } catch { /* Legacy display text is not always JSON. Keep it visible. */ }
  }
  return { name: message.toolName || match?.[1] || message.content || t('Tool'), args: {}, raw: match?.[2] ?? '' }
}

export function resolveToolCall(message: ToolActivityMessage): ReturnType<typeof parseToolCall> {
  const call = parseToolCall(message)
  if (call.name === 'invoke_tool' && typeof call.args.name === 'string' && isRecord(call.args.args)) {
    return { name: call.args.name, args: call.args.args, raw: call.raw }
  }
  return call
}

export function parseLineChanges(result: string): LineChanges | undefined {
  const receipt = /^OK (?:write|edit|append) \+(\d+) -(\d+)(?: edit=[^\s]+)?$/.exec(result.split('\n', 1)[0])
  if (receipt) {
    const added = Number(receipt[1]), removed = Number(receipt[2])
    if (Number.isSafeInteger(added) && Number.isSafeInteger(removed)) return { added, removed }
    return
  }
  const lines = result.split('\n', 3)
  if (!/^Success: (?:write|edit|append) /.test(lines[0])
    || !/^UTF-8 bytes written: \d+; /.test(lines[1] ?? '')) return
  const match = /^Line changes: \+(\d+) -(\d+)\.$/.exec(lines[2] ?? '')
  if (!match) return
  const added = Number(match[1])
  const removed = Number(match[2])
  if (Number.isSafeInteger(added) && Number.isSafeInteger(removed)) return { added, removed }
}

// Regrouping the timeline on every new message should not reparse every embedded clip.
const videoResults = new WeakMap<ToolActivityMessage, { source: string; locale: string; video: VideoReceipt; result: string }>()
function presentation(name: string, message?: ToolActivityMessage) {
  if (name !== 'video.view' || !message) return { video: videoReceipt(name, message?.content), result: message?.content }
  const source = message.content
  const locale = i18n.global.locale.value
  const cached = videoResults.get(message)
  if (cached?.source === source && cached.locale === locale) return cached
  const parsed = { source, locale, video: videoReceipt(name, source)!, result: videoDetails(source) }
  videoResults.set(message, parsed)
  return parsed
}

function activity(message: ToolActivityMessage, index: number, result?: ToolActivityMessage): ToolActivity {
  const call = resolveToolCall(message)
  const { name, args } = call
  const path = typeof args.path === 'string' ? args.path : ''
  const basename = path.split(/[\\/]/).filter(Boolean).at(-1) || path
  const write = name === 'write'
  const read = /^(read|read_file|view)$/.test(name)
  const search = /^(search|grep|rg|glob|find_files)$/.test(name)
  const exec = /^(exec|shell|bash|powershell)$/.test(name)
  const description = typeof args.description === 'string' ? args.description : ''
  const title = write ? `${args.match !== undefined ? t('Edit') : String(args.flag ?? '').includes('a') ? t('Append') : t('Write')} ${basename || t('file')}`
    : read ? t('View {value1}', { value1: basename || t('file') }) : search ? t('Search files') : description || name
  const summary = write || read ? (path === basename ? '' : path)
    : typeof args.command === 'string' ? args.command
    : typeof args.pattern === 'string' ? args.pattern
    : Object.entries(args).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(', ')
  const { video, result: text } = presentation(name, result)
  const success = write && text !== undefined && /^(?:Success: (?:write|edit|append) |OK (?:write|edit|append)(?: |$))/.test(text)
  const failed = text !== undefined && /^(?:Error:|ERROR\b|Failed\b)/i.test(text.trimStart())
  return {
    durationMs: video?.durationMs ?? elapsed(message.timestamp, result?.timestamp),
    video,
    index, toolCallId: message.toolCallId, name, title, summary: videoSummary(name, args, video) ?? summary,
    arguments: call.raw, result: text, usage: result?.usage, images: result?.media,
    icon: write ? 'write' : read ? 'read' : search ? 'search' : exec ? 'exec' : 'tool',
    path: (write || read) && path ? path : undefined,
    readPath: read && path && !failed && !(typeof args.flag === 'string' && args.flag.includes('l')) ? path : undefined,
    lineNumbers: read && typeof args.flag === 'string' && args.flag.includes('n'),
    grep: /^(grep|rg)$/.test(name) || name === 'search' && (args.handler === 'grep' || args.handler === undefined && typeof args.space === 'string' && /^grep(?::|$)/.test(args.space)),
    file: success && path ? path : undefined,
    changes: success ? parseLineChanges(text) : undefined,
    failed: failed || !!video?.failed,
  }
}

export function pairToolResults(messages: readonly ToolActivityMessage[]): Map<number, number> {
  const pairs = new Map<number, number>()
  const pending: number[] = []
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (message.event === 'tool_call') pending.push(index)
    if (!isProcessMessage(message)) {
      for (let position = pending.length - 1; position >= 0; position--) {
        if (!messages[pending[position]].toolCallId) pending.splice(position, 1)
      }
    }
    if (message.event !== 'tool_result') continue
    const position = pending.findIndex(callIndex => message.toolCallId
      ? messages[callIndex].toolCallId === message.toolCallId
      : !messages[callIndex].toolCallId)
    if (position < 0) continue
    const [callIndex] = pending.splice(position, 1)
    pairs.set(callIndex, index)
  }
  return pairs
}

export function isProcessMessage(message: ToolActivityMessage): boolean {
  if (message.event === 'tool_call' || message.event === 'tool_result') return true
  return message.role === 'assistant' && !message.event && !message.content.trim() && !message.media?.length
    && !message.isError && !message.isSummary && !message.sessionSource && !message.commandReceipt
    && !!(message.reasoningContent || message.reasoningText || message.usage)
}

export function backgroundProcess(message: ToolActivityMessage): ChatEventMeta | undefined {
  const meta = message.eventMeta
  if (message.role === 'user' && message.isSystemEvent && !message.event && !message.isSummary && !message.commandReceipt
    && meta?.type === 'background-task-complete' && meta.source === 'background-task' && meta.attrs.kind === 'process') return meta
}

// Group callbacks for display only. They still interrupt legacy ID-less result pairing.
function inActivity(message: ToolActivityMessage) {
  return isProcessMessage(message) || !!backgroundProcess(message)
}

/** Prose, other events, and inline executions separate tool groups without losing ID pairing. */
export function groupToolActivity(messages: readonly ToolActivityMessage[], excluded: ReadonlySet<number> = new Set(), breakAfter: ReadonlySet<number> = new Set()): Map<number, ToolActivityBatch> {
  const groups = new Map<number, ToolActivityBatch>()
  const pairs = pairToolResults(messages)
  const pairedResults = new Set(pairs.values())
  for (let index = 0; index < messages.length;) {
    if (excluded.has(index) || !inActivity(messages[index])) { index++; continue }
    const start = index
    const entries: ToolActivity[] = []
    const usages: NonNullable<ToolActivityBatch['usages']> = []
    while (index < messages.length && (index === start || !breakAfter.has(index - 1)) && !excluded.has(index) && inActivity(messages[index])) {
      const message = messages[index]
      const meta = backgroundProcess(message)
      if (meta) {
        entries.push({ index, name: 'exec', title: t('Background command'), summary: meta.attrs.title ?? '',
          icon: 'exec', arguments: '', result: message.content, background: { meta, timestamp: message.timestamp },
          failed: /^failed\b/i.test(meta.attrs.status ?? '') })
        index++
      } else if (!message.event) {
        const reasoning = message.reasoningContent || message.reasoningText
        if (reasoning?.trim()) entries.push({ index, name: '', title: t('Thinking'), summary: '', arguments: '',
          reasoning, usage: message.usage, icon: 'tool', failed: false })
        else if (message.usage) usages.push({ index, usage: message.usage })
        index++
      } else if (message.event === 'tool_call') {
        const resultIndex = pairs.get(index)
        const result = resultIndex === undefined ? undefined : messages[resultIndex]
        entries.push(activity(message, index, result))
        index++
      } else if (pairedResults.has(index)) {
        index++
      } else {
        const { video, result } = presentation(message.toolName ?? '', message)
        entries.push({ index, video, durationMs: video?.durationMs, name: message.toolName || t('Tool'), title: t('{tool} result', { tool: message.toolName || t('Tool') }),
          summary: '', arguments: '', result, icon: 'tool', usage: message.usage, images: message.media,
          failed: !!video?.failed || /^Error:/i.test(message.content.trimStart()) })
        index++
      }
    }
    // Partial/orphaned intervals cannot establish the group's full wall time.
    const intervals = entries.filter(entry => entry.reasoning === undefined && !entry.background).map(entry => {
      const resultIndex = pairs.get(entry.index)
      const start = timestampMs(messages[entry.index].timestamp)
      const end = resultIndex === undefined ? undefined : timestampMs(messages[resultIndex].timestamp)
      return start !== undefined && end !== undefined && end >= start ? { start, end } : undefined
    })
    const durationMs = intervals.length && intervals.every(interval => interval !== undefined)
      ? Math.max(...intervals.map(interval => interval!.end)) - Math.min(...intervals.map(interval => interval!.start)) : undefined
    const changes = entries.filter(entry => entry.changes).map(entry => entry.changes!)
    if (entries.length) groups.set(start, {
      end: index,
      entries, usages, durationMs,
      files: new Set(entries.flatMap(entry => entry.file ? [entry.file] : [])).size,
      changes: changes.length ? changes.reduce((sum, next) => ({ added: sum.added + next.added, removed: sum.removed + next.removed }), { added: 0, removed: 0 }) : undefined,
      incomplete: entries.some(entry => !!entry.file && !entry.changes),
    })
  }
  return groups
}
