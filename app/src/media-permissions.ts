import { reactive, ref } from 'vue'
import type { IoSource } from '../../src/io/contracts.ts'
import { t } from './i18n.ts'

export const mediaKinds = ['microphone', 'camera', 'screen'] as const
export type MediaKind = typeof mediaKinds[number]
export type MediaChoice = 'allow' | 'block'

export function captureKinds(sources: readonly IoSource[]): MediaKind[] {
  const result = new Set<MediaKind>()
  for (const source of sources) {
    if (source.kind === 'microphone' || source.kind === 'camera' || source.kind === 'screen') result.add(source.kind)
    if (source.kind === 'camera' && source.audio) result.add('microphone')
  }
  return [...result]
}

export function mediaLabel(kind: MediaKind) {
  return kind === 'microphone' ? t('Microphone') : kind === 'camera' ? t('Camera') : t('Screen sharing')
}

// Per-origin, per-client preferences, never an OS grant or a substitute for Start.
// Keep usage separate so recording a timestamp cannot overwrite a concurrent block.
const key = (kind: MediaKind) => `shadow.media.${kind}`
const revision = ref(0)
const fallback = reactive(new Map<string, string>())
const blocks = new Set<(kind: MediaKind) => void>()
function read(name: string) {
  void revision.value
  if (fallback.has(name)) return fallback.get(name)
  try { return window.localStorage.getItem(name) } catch { return undefined }
}
function save(name: string, value: string) {
  try { window.localStorage.setItem(name, value); fallback.delete(name) }
  catch { fallback.set(name, value) }
  revision.value++
}
export function mediaChoice(kind: MediaKind): MediaChoice {
  return read(key(kind)) === 'block' ? 'block' : 'allow'
}
export function mediaUnsaved(kind: MediaKind) { return fallback.has(key(kind)) }
export function lastMediaUse(kind: MediaKind) { return Number(read(`${key(kind)}.used`)) || undefined }
export function noteMediaUse(kinds: readonly MediaKind[]) {
  for (const kind of kinds) save(`${key(kind)}.used`, String(Date.now()))
}
function revoke(kind: MediaKind) {
  for (const stop of blocks) stop(kind)
}
export function setMediaChoice(kind: MediaKind, choice: string) {
  if (choice !== 'allow' && choice !== 'block') return
  save(key(kind), choice)
  if (choice === 'block') revoke(kind)
}
export function blockedMessage(kind: MediaKind) {
  return t('{device} is blocked. Change access in Settings to use it.', { device: mediaLabel(kind) })
}
export function captureIssue(kinds: readonly MediaKind[]) {
  const blocked = kinds.find(kind => mediaChoice(kind) === 'block')
  return blocked && blockedMessage(blocked)
}
export function onMediaBlock(kinds: readonly MediaKind[], stop: (message: string) => void) {
  const handler = (kind: MediaKind) => { if (kinds.includes(kind)) stop(blockedMessage(kind)) }
  blocks.add(handler)
  return () => { blocks.delete(handler) }
}

if (typeof window !== 'undefined') window.addEventListener?.('storage', event => {
  if (event.key && !event.key.startsWith('shadow.media.')) return
  revision.value++
  // Do not lose a brief block followed by Allow before this tab resumes.
  for (const kind of mediaKinds) if (event.key === key(kind) && event.newValue === 'block') {
    if (fallback.get(key(kind)) !== 'block') fallback.delete(key(kind))
    revoke(kind)
  }
})
