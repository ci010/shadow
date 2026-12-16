import { isRecord } from './folders-sidebar.ts'
import { t } from './i18n.ts'

function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

interface VideoMedia { time: number; path?: string; url?: string }

// Also handle truncated historical results that cannot be parsed as JSON.
export function videoDetails(source: string): string {
  return source.replace(/("(?:image_url|audio_url)"\s*:\s*")[^"\n]*/g, '$1[media]')
}

function inlineMedia(value: unknown, kind: 'frame' | 'audio'): VideoMedia | undefined {
  if (!isRecord(value)) return
  const frame = kind === 'frame'
  const time = number(frame ? value.timestamp_seconds : value.start_seconds)
  const url = frame ? value.image_url : value.audio_url
  if (time === undefined || typeof url !== 'string') return
  const prefix = (frame ? /^data:image\/(?:jpeg|png);base64,/ : /^data:audio\/wav;base64,/).exec(url)
  if (!prefix) return
  // Avoid repeated groups and backtracking over multi-megabyte payloads.
  const body = url.slice(prefix[0].length)
  const end = body.length - (body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0)
  if (!end || body.length % 4 || /[^A-Za-z0-9+/]/.test(body.slice(0, end))) return
  return { time, url }
}

function media(value: unknown, kind: 'frame' | 'audio'): VideoMedia | undefined {
  if (!isRecord(value) || typeof value.path !== 'string') return
  const pattern = kind === 'frame' ? /^uploads\/native-video\/[a-f0-9]{64}\.(?:jpeg|png)$/ : /^uploads\/native-video\/[a-f0-9]{64}\.wav$/
  const time = number(value.time)
  if (time !== undefined && pattern.test(value.path)) return { path: value.path, time }
}

export function videoSummary(name: string, args: Record<string, unknown>, receipt?: VideoReceipt) {
  if (name !== 'video.view' && name !== 'video.metadata') return
  const clock = (time: number) => {
    const ms = Math.round(time * 1000)
    const minutes = String(Math.floor(ms / 60000)).padStart(2, '0')
    const seconds = String(Math.floor(ms / 1000) % 60).padStart(2, '0')
    return `${minutes}:${seconds}${ms % 1000 ? `.${String(ms % 1000).padStart(3, '0').replace(/0+$/, '')}` : ''}`
  }
  const start = number(args.startSeconds), end = number(args.endSeconds)
  return [typeof args.videoId === 'string' ? args.videoId : '',
    start !== undefined && end !== undefined ? `${clock(start)}–${clock(end)}` : '',
    number(args.fps) ? `${args.fps} fps` : '', receipt?.summary].filter(Boolean).join(' · ')
}

export function videoReceipt(name: string, source?: string) {
  if ((name !== 'video.view' && name !== 'video.metadata') || source === undefined) return
  let data: unknown
  try { data = JSON.parse(source) } catch { /* Legacy results remain available under Details. */ }
  const result = isRecord(data) ? data : {}
  const completed = result.status === 'completed'
  const view = completed && name === 'video.view'
  const output = view && isRecord(result.output) ? result.output : undefined
  const preview = output ?? (view && isRecord(result.preview) ? result.preview : {})
  const parseMedia = output ? inlineMedia : media
  const items = Array.isArray(preview.frames) ? preview.frames : []
  // Bound historical receipts to the native reader's per-call frame limit.
  const frames = items.slice(0, 120).map(item => parseMedia(item, 'frame')).filter(item => item !== undefined)
  const audio = parseMedia(preview.audio, 'audio')
  const count = number(result.frames)
  const summary: string[] = []
  if (number(result.width) && number(result.height)) summary.push(`${result.width} × ${result.height}`)
  const duration = number(result.durationSeconds), fps = number(result.sourceFps)
  if (duration !== undefined) summary.push(`${+duration.toFixed(3)} s`)
  if (fps) summary.push(`${+fps.toFixed(3)} fps`)
  if (typeof result.hasAudio === 'boolean') summary.push(result.hasAudio ? t('With audio') : t('No audio'))
  if (count !== undefined) summary.push(t('Frames: {count}', { count }))
  if (number(result.audioSeconds) !== undefined) summary.push(`${t('Audio')}: ${result.audioSeconds} s`)
  return {
    frames, audio, summary: summary.join(' · '), durationMs: number(result.durationMs),
    failed: result.status === 'failed', aborted: result.status === 'aborted',
    reason: typeof result.reason === 'string' ? result.reason : '',
    unavailable: !completed || result.previewUnavailable === true || (name === 'video.view'
      ? (!frames.length && !audio) || frames.length < Math.max(items.length, count ?? 0) || (!audio && !!(result.audio || preview.audio))
      : !summary.length),
  }
}

export type VideoReceipt = NonNullable<ReturnType<typeof videoReceipt>>
