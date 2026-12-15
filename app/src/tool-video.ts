import { isRecord } from './folders-sidebar.ts'
import { t } from './i18n.ts'

function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function media(value: unknown, kind: 'frame' | 'audio') {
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
  const preview = completed && name === 'video.view' && isRecord(result.preview) ? result.preview : {}
  const items = Array.isArray(preview.frames) ? preview.frames : []
  // Bound historical receipts to the native reader's per-call frame limit.
  const frames = items.slice(0, 120).map(item => media(item, 'frame')).filter(item => item !== undefined)
  const audio = media(preview.audio, 'audio')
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
