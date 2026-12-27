import { ref, type InjectionKey, type Ref } from 'vue'
import { apiUrl } from './api-url.ts'

export interface HistoryImageScope { apiBase: string; sessionId: string }
export const historyImageScopeKey: InjectionKey<Readonly<Ref<HistoryImageScope>>> = Symbol('history-image-scope')
export type HistoryImageVariant = 'thumb' | 'preview' | 'original'
const reference = /^shadow-image:([a-f0-9]{64}):(0|[1-9]\d*)$/
export function isHistoryImage(value: string): boolean { return reference.test(value) }
export function isHistoryImageScheme(value: string): boolean { return /^\s*shadow-image:/i.test(value) }

// Use the renderer's installed fetch adapter (including mobile authorization and
// Child routing). Never hand a protected URL or a session token to <img>.
function imageUrl(scope: HistoryImageScope, value: string, variant: HistoryImageVariant) {
  const match = reference.exec(value)
  if (!match || !scope.sessionId) throw new TypeError('Invalid history image')
  return apiUrl(scope.apiBase, '/api/media', {
    sessionId: scope.sessionId, imageId: match[1], segment: match[2], variant,
  }).href
}

// Cache budget, not a download limit. Deliver larger originals on demand
// without retaining them globally or evicting the cached previews.
const cacheBudgetBytes = 16 * 1024 * 1024
const cache = new Map<string, Blob>()
let bytes = 0
function retain(url: string, blob: Blob) {
  if (blob.size > cacheBudgetBytes) return
  cache.set(url, blob)
  bytes += blob.size
  while (cache.size > 96 || bytes > cacheBudgetBytes) {
    const oldest = cache.keys().next().value!
    bytes -= cache.get(oldest)!.size
    cache.delete(oldest)
  }
}

interface Job {
  url: string
  controller: AbortController
  consumers: Set<(blob?: Blob, error?: unknown) => void>
}
const jobs = new Map<string, Job>()
const queue: Job[] = []
let active = 0
export const historyImageEpoch = ref(0)

function finish(job: Job, blob?: Blob, error?: unknown) {
  if (jobs.get(job.url) !== job) return
  jobs.delete(job.url)
  if (blob) retain(job.url, blob)
  for (const done of job.consumers) done(blob, error)
}
async function run(job: Job) {
  active++
  try {
    const response = await fetch(job.url, {
      signal: AbortSignal.any([job.controller.signal, AbortSignal.timeout(60_000)]),
      cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    })
    if (!response.ok) throw new Error(`Image request failed: ${response.status}`)
    const blob = await response.blob()
    if (!blob.size || !/^image\/(?:png|jpeg|gif|webp|avif|bmp)(?:;|$)/i.test(blob.type)) throw new Error('Invalid image response')
    finish(job, blob)
  } catch (error) { finish(job, undefined, error) }
  finally { active--; pump() }
}
function pump() {
  while (active < 4 && queue.length) void run(queue.shift()!)
}

export function clearHistoryImages() {
  queue.length = 0
  cache.clear()
  bytes = 0
  for (const job of jobs.values()) {
    job.controller.abort()
    finish(job, undefined, job.controller.signal.reason)
  }
  historyImageEpoch.value++
}

/** Each consumer can leave independently; the last one cancels the transfer. */
export async function loadHistoryImage(scope: HistoryImageScope, value: string, variant: HistoryImageVariant, signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted()
  const url = imageUrl(scope, value, variant)
  const cached = cache.get(url)
  if (cached) {
    cache.delete(url)
    cache.set(url, cached)
    return cached
  }
  let job = jobs.get(url)
  if (!job) {
    job = { url, controller: new AbortController(), consumers: new Set() }
    jobs.set(url, job)
    // Viewer and edit requests should not wait behind a wall of thumbnails.
    if (variant === 'thumb') queue.push(job)
    else queue.unshift(job)
  }
  const current = job
  return new Promise((resolve, reject) => {
    function done(blob?: Blob, error?: unknown) {
      signal.removeEventListener('abort', abort)
      current.consumers.delete(done)
      if (blob) resolve(blob)
      else reject(error)
    }
    function abort() {
      done(undefined, signal.reason)
      if (current.consumers.size) return
      jobs.delete(url)
      const index = queue.indexOf(current)
      if (index !== -1) queue.splice(index, 1)
      current.controller.abort()
    }
    current.consumers.add(done)
    signal.addEventListener('abort', abort, { once: true })
    pump()
  })
}
