import { Buffer } from 'node:buffer'

export interface ImportedEvent {
  line: number
  kind: 'user' | 'assistant' | 'call' | 'result'
  text: string
  tool?: string
  callId?: string
  status?: 'success' | 'failed' | 'unknown' | 'missing'
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function identifier(value: unknown): string {
  const id = string(value)
  // Do not truncate correlation keys into collisions.
  return id.length <= 512 && id.trim() ? id : ''
}

export function clipCopilot(text: string, limit: number): string {
  if (text.length <= limit) return text
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
}

function argumentsText(value: unknown, onOversize?: () => void): string {
  if (value === undefined) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    // JSON.parse can accept nesting beyond the serializer's stack limit.
    if (!onOversize) throw new Error('too_large')
    onOversize()
    return '…'
  }
}

/** The only records eligible to become ordinary historical chat messages. */
export function copilotMessage(row: unknown) {
  if (!record(row) || row.checkpoint === true || !record(row.data)) return
  const { data } = row
  const role = row.type === 'user.message' ? 'user' : row.type === 'assistant.message' ? 'assistant' : undefined
  if (!role || !string(data.content).trim()) return
  // Exclude generated continuation, skill and inter-agent prompts.
  if (role === 'user' && (data.isAutopilotContinuation === true || /^(skill-|agent-|system$)/i.test(string(data.source)))) return
  return { role, content: string(data.content) } as const
}

/** Project a single record without retaining other rows or executing requests. */
export function projectCopilotRow(
  row: unknown, line: number, add: (event: ImportedEvent) => void,
  options: { maxRequests?: number; onOversize?: () => void } = {},
) {
  function call(data: unknown) {
    if (!record(data)) return
    const callId = identifier(data.toolCallId)
    const tool = identifier(data.name) || identifier(data.toolName)
    if (!tool && !callId) return
    const event: ImportedEvent = { line, kind: 'call', text: argumentsText(data.arguments, options.onOversize) }
    if (tool) event.tool = tool
    if (callId) event.callId = callId
    add(event)
  }

  if (!record(row) || row.checkpoint === true || !record(row.data)) return
  const data = row.data
  const message = copilotMessage(row)
  if (message) add({ line, kind: message.role, text: message.content })
  switch (row.type) {
    case 'assistant.message':
      if (Array.isArray(data.toolRequests)) {
        if (data.toolRequests.length > (options.maxRequests ?? Infinity)) throw new Error('too_large')
        for (const request of data.toolRequests) call(request)
      }
      break
    case 'tool.execution_start':
      call(data)
      break
    case 'tool.execution_complete': {
      const callId = identifier(data.toolCallId)
      const error = record(data.error) ? string(data.error.message) : string(data.error)
      const output = record(data.result) ? string(data.result.content) : string(data.result)
      if (!callId && !error && !output) return
      const failed = data.success === false || !!error
      const event: ImportedEvent = {
        line, kind: 'result', text: error || output,
        status: failed ? 'failed' : data.success === true ? 'success' : 'unknown',
      }
      if (callId) event.callId = callId
      add(event)
      break
    }
  }
}

/** Display-only projection of github/copilot-sdk nodejs/src/generated/session-events.ts. */
export function parseCopilot(text: string) {
  const events: ImportedEvent[] = []
  const calls = new Map<string, ImportedEvent>()
  const results = new Map<string, ImportedEvent>()
  let skipped = 0
  let truncated = 0
  let incomplete = 0
  let records = 0
  let line = 0

  function add(event: ImportedEvent) {
    if (event.callId) {
      if (event.kind === 'call') {
        const prior = calls.get(event.callId)
        if (prior) {
          if (!prior.tool && event.tool) prior.tool = event.tool
          if (!prior.text) prior.text = event.text
          return
        }
        calls.set(event.callId, event)
      } else if (event.kind === 'result') {
        if (results.has(event.callId)) return
        results.set(event.callId, event)
      }
    }
    if (events.length >= 20_000) throw new Error('too_large')
    events.push(event)
  }

  // Avoid splitting a newline-heavy file into millions of array entries.
  for (const match of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    line++
    const raw = match[0].trim()
    if (!raw) continue
    if (++records > 100_000) throw new Error('too_large')
    let row: unknown
    try {
      row = JSON.parse(raw)
    } catch {
      skipped++
      continue
    }
    const before = events.length
    projectCopilotRow(row, line, add, { maxRequests: 20_000 })
    if (before === events.length) skipped++
  }

  const message = events.find(e => e.kind === 'user') ?? events.find(e => e.kind === 'assistant')
  if (!message) throw new Error('unsupported_format')
  const title = clipCopilot(message.text.trim().replace(/\s+/g, ' '), 100)
  // Pair after reading to preserve source order even for out-of-order records.
  let bytes = Buffer.byteLength(JSON.stringify(title)) + 128
  for (const event of events) {
    if (event.kind === 'call') {
      event.status = results.get(event.callId ?? '')?.status ?? 'missing'
      if (event.status === 'missing') incomplete++
    } else if (event.kind === 'result') {
      const request = calls.get(event.callId ?? '')
      if (!request) incomplete++
      else if (request.tool) event.tool = request.tool
    }
    if (event.text.length > 65_536) {
      event.text = clipCopilot(event.text, 65_536)
      truncated++
    }
    bytes += Buffer.byteLength(JSON.stringify(event)) + 1
    if (bytes > 8 * 1024 * 1024) throw new Error('too_large')
  }
  return { title, events, skipped, incomplete, truncated }
}
