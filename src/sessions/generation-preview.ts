import { WritePreview } from './generation-preview-write.ts'
import { randomUUID } from 'node:crypto'
import { withStreamObserver, type ProviderDelta } from '../providers/streaming.ts'
import { previewLimits, type GenerationEvent, type GenerationPreview, type PreviewTool } from '../shared/generation-preview.ts'
import type { SessionState } from './session-store.ts'

/** This is an observer for interactive chats, not a second channel for bot,
 * automation, bounded call or private background output. */
export function canPreviewGeneration(state: SessionState, channel: string) {
  if (state.channelBoundary || state.channelSource || state.automation || state.automaticWork || state.mode === 'call') return false
  if (state.mode === 'task') return state.sessionId.startsWith('virtual:') && !!state.workspaceRoot?.startsWith('web:')
  return channel === 'web' && state.sessionId.startsWith('web:')
}

export function writeContentPrefix(input: string): string | undefined {
  const write = new WritePreview()
  write.append(input)
  return write.snapshot().preview
}

const batchMs = 80
interface ToolProgress extends PreviewTool { write?: WritePreview }

/** Single logical inference. New HTTP attempts, including video continuations,
 * never append to a failed attempt's text. The getter returns exactly the last
 * published snapshot so a new subscriber can safely append the next batch. */
export class GenerationDraft implements Disposable {
  private published?: GenerationPreview
  private text = ''
  private summary = ''
  private startedAt = Date.now()
  private readonly tools = new Map<number, ToolProgress>()
  private truncated = false
  private timer?: ReturnType<typeof setTimeout>
  private closed = false

  constructor(private readonly turnId: string, private readonly responseId: string,
    private readonly send: (payload: GenerationEvent) => void, private readonly signal: AbortSignal) {
    signal.addEventListener('abort', this.dispose, { once: true })
  }

  get snapshot() { return this.published }

  observe<T>(request: () => Promise<T>): Promise<T> {
    return withStreamObserver(event => this.add(event), request, () => this.reset())
  }

  private add(event: ProviderDelta) {
    if (this.closed || this.signal.aborted) return
    if (event.type === 'tool') {
      if (!Number.isSafeInteger(event.index) || event.index < 0) return
      let tool = this.tools.get(event.index)
      if (!tool) {
        if (this.tools.size >= previewLimits.tools) { this.truncated = true; return }
        tool = { index: event.index, name: '', characters: 0, done: false }
        this.tools.set(event.index, tool)
      }
      if (event.name && tool.name !== event.name) {
        tool.name = event.name.slice(0, previewLimits.name)
        // Never start decoding halfway through a different tool's arguments.
        tool.write = tool.name === 'write' && !tool.characters ? new WritePreview() : undefined
      }
      if (event.argumentsDelta) {
        tool.characters += event.argumentsDelta.length
        tool.write?.append(event.argumentsDelta)
      }
      if (event.done) tool.done = true
    } else {
      if (!event.text) return
      const left = previewLimits[event.type] - this[event.type].length
      if (!left && this.truncated) return
      if (event.text.length > left) this.truncated = true
      this[event.type] += event.text.slice(0, left)
    }
    if (!this.published) this.flush()
    else if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; this.flush() }, batchMs)
      this.timer.unref()
    }
  }

  private flush() {
    if (this.closed || this.signal.aborted) return
    const previous = this.published
    const tools = [...this.tools.values()].map(({ write, ...tool }) => ({ ...tool, ...write?.snapshot() }))
    const preview: GenerationPreview = {
      turnId: this.turnId, responseId: this.responseId, attemptId: previous?.attemptId ?? randomUUID(),
      sequence: (previous?.sequence ?? 0) + 1, startedAt: this.startedAt, text: this.text, summary: this.summary,
      tools, ...(this.truncated ? { truncated: true } : {}),
    }
    this.published = preview
    if (!previous || preview.sequence % 25 === 0) this.send({ event: 'generation', kind: 'snapshot', preview })
    else this.send({ event: 'generation', kind: 'delta', preview: { ...preview,
      text: preview.text.slice(previous.text.length), summary: preview.summary.slice(previous.summary.length) } })
  }

  private reset(committed = false) {
    clearTimeout(this.timer)
    this.timer = undefined
    const last = this.published
    this.published = undefined
    this.startedAt = Date.now()
    this.text = this.summary = ''
    this.tools.clear()
    this.truncated = false
    if (last) this.send({ event: 'generation', kind: 'clear', sequence: last.sequence + 1,
      responseId: last.responseId, attemptId: last.attemptId, ...(committed && { committed: true as const }) })
  }

  private readonly dispose = () => this.finish(false)
  private finish(committed: boolean) {
    if (this.closed) return
    this.closed = true
    this.signal.removeEventListener('abort', this.dispose)
    this.reset(committed)
  }
  commit() { this.finish(true) }
  close() { this.dispose() }
  [Symbol.dispose]() { this.dispose() }
}
