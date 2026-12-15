import { trace, type Attributes } from '@opentelemetry/api'
import type { ProviderRequestStats } from './provider.ts'
import type { NativeVideoTurn } from './native-video-turn.ts'

const elapsed = (start: number) => Math.round(performance.now() - start)
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

/** Summary events on the owning agent.chat span, never prompt/history items.
 * Only host-issued references and local ordinals identify calls. Never log a
 * provider ID, raw argument, error message, media URL or decoder output. */
export class NativeToolTrace {
  private readonly span = trace.getActiveSpan()
  private round = 0
  private call = 0
  private outputs = 0
  private readonly videos = new Map<string, 'main' | 'child' | undefined>()
  private audioInputs = 0

  constructor(private readonly turn?: NativeVideoTurn) {}

  video(id: string, device?: 'main' | 'child') { this.videos.set(id, device) }
  audio() { this.audioInputs++ }

  /** One prepared round may result in multiple transport attempts. */
  prepare(stats: ProviderRequestStats) {
    const round = ++this.round
    const outputs = this.outputs
    this.outputs = 0
    let attempts = 0
    return () => {
      const attempt = ++attempts
      const start = performance.now()
      this.span?.addEvent('provider.round.start', {
        round, attempt, tool: 'video_read', execution: 'client', videos: [...this.videos.keys()].join(','),
        audioInputs: this.audioInputs, outputs, bytes: stats.wireBodyBytes, compression: stats.contentEncoding,
      })
      return (status: 'completed' | 'failed' | 'aborted', httpStatus?: number, response?: { output: unknown[], usage?: unknown }) => {
        const usage = record(response?.usage) ? response.usage : undefined
        // Count requests even if validation rejects the batch before execution.
        let readRequests = 0, metadataRequests = 0
        for (const item of response?.output ?? []) {
          if (!record(item)) continue
          if (item.type === 'video_read_call') readRequests++
          if (item.type === 'video_metadata_call') metadataRequests++
        }
        this.span?.addEvent('provider.round.end', {
          round, attempt, status, durationMs: elapsed(start), httpStatus,
          ...(response ? { readRequests, metadataRequests } : {}),
          inputTokens: count(usage?.input_tokens), outputTokens: count(usage?.output_tokens),
        })
      }
    }
  }

  describe(item: Record<string, unknown>) {
    const videoId = typeof item.video_id === 'string' && this.videos.has(item.video_id) ? item.video_id : undefined
    const tool = item.type === 'video_metadata_call' ? 'video_metadata' : 'video_read'
    const attrs: Attributes = { videoId, device: videoId ? this.videos.get(videoId) : undefined }
    if (tool === 'video_read') {
      const { modalities, frames, start_seconds, end_seconds } = item
      if (typeof start_seconds === 'number' && Number.isFinite(start_seconds)) attrs.startSeconds = start_seconds
      if (typeof end_seconds === 'number' && Number.isFinite(end_seconds)) attrs.endSeconds = end_seconds
      if (Array.isArray(modalities) && modalities.length <= 2 && modalities.every(m => m === 'frames' || m === 'audio')) attrs.modalities = modalities.join(',')
      if (record(frames)) {
        if (typeof frames.fps === 'number' && Number.isFinite(frames.fps)) attrs.fps = frames.fps
        for (const field of ['crop', 'size']) {
          const bounds = frames[field]
          if (!record(bounds)) continue
          for (const key of field === 'crop' ? ['x', 'y', 'width', 'height'] : ['width', 'height']) {
            const n = count(bounds[key])
            if (n !== undefined) attrs[`${field}.${key}`] = n
          }
        }
      }
    }
    return attrs
  }

  startCall(item: Record<string, unknown>) {
    const tool = item.type === 'video_metadata_call' ? 'video_metadata' : 'video_read'
    const identity = { round: this.round, call: ++this.call, tool }
    const start = performance.now()
    const attrs = { ...identity, ...this.describe(item) }
    this.span?.addEvent('native_tool.start', attrs)
    return (status: 'completed' | 'failed' | 'aborted', result: {
      reason?: 'binding' | 'request' | 'decode' | 'result'
      frames?: number, audio?: boolean, audioSeconds?: number, bytes?: number
      width?: number, height?: number, durationSeconds?: number, hasAudio?: boolean, sourceFps?: number
    }) => {
      // Same allowlisted facts for append-only context, even with OTel disabled.
      this.turn?.observe(attrs, { status, ...result })
      this.span?.addEvent('native_tool.end', { ...identity, status, durationMs: elapsed(start), ...result })
      // Includes the protocol's recoverable "unavailable" output. Only a subsequent
      // round.start proves a dispatch was attempted; round.end records its outcome.
      this.outputs++
      return { status, durationMs: elapsed(start), ...result }
    }
  }
}
