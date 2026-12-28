import { getCurrentInstance, inject, reactive, shallowReactive, type App } from 'vue'
import type { ShadowDownloads } from '../../../desktop/src/downloads-contract.ts'
import { t } from '../i18n.ts'
import { androidDownloadKey, androidSink, type AndroidDownload } from '../mobile-download.ts'
import { mobileSessionKey, type MobileSession } from '../mobile-client.ts'
import { mobileResourcePath, validateResourceTicket } from '../mobile-ticket.ts'
import { DownloadFailure, transfer, type DownloadJob, type DownloadSink } from '../download-transfer.ts'
import { useInstallationContext } from './useInstallationContext.ts'
export type { DownloadJob } from '../download-transfer.ts'

type Picker = (options: { suggestedName: string }) => Promise<FileSystemFileHandle>
type Host = Window & { shadowDownloads?: ShadowDownloads; showSaveFilePicker?: Picker }
type Task = {
  key: string
  job: DownloadJob
  controller: AbortController
  desktopId?: string
  destination?: Promise<{ handle: FileSystemFileHandle } | { error: unknown }>
  done: () => void
}

function browserSink(name: string, mime: string): DownloadSink {
  const chunks: BlobPart[] = []
  return {
    async append(bytes) { chunks.push(bytes.slice()) },
    async cancel() { chunks.length = 0 },
    async finish() {
      const url = URL.createObjectURL(new Blob(chunks, { type: mime }))
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
      const link = document.createElement('a')
      link.href = url
      link.download = name
      document.body.append(link)
      try { link.click() } finally { link.remove() }
      return 'handed-off'
    },
  }
}

export function createDownloadManager(host: Host, apiBase: string, android: AndroidDownload | null, mobile: MobileSession | null) {
  const desktop = host.shadowDownloads
  const jobs = shallowReactive<DownloadJob[]>([])
  const byKey = shallowReactive(new Map<string, Task>())
  const queue: Task[] = []
  let running = 0, sequence = 0, disposed = false

  function key(value: string) {
    const url = new URL(value, host.location.href)
    url.hash = ''
    if (mobile) url.searchParams.delete('ticket')
    if (/\/api\/media$|\/raw$/.test(url.pathname)) url.searchParams.set('download', '1')
    return url.href
  }
  const job = (value: string) => byKey.get(key(value))?.job
  function forget(task: Task) {
    byKey.delete(task.key)
    jobs.splice(jobs.indexOf(task.job), 1)
  }
  function prune(limit: number) {
    let count = 0
    for (const task of [...byKey.values()].reverse()) {
      if (task.job.finishedAt !== undefined && ++count > limit) forget(task)
    }
  }
  function pump() {
    while (!disposed && running < 3 && queue.length) {
      const task = queue.shift()!
      running++
      void run(task).finally(() => {
        running--
        task.job.finishedAt = Date.now()
        task.destination = undefined
        task.done()
        prune(50)
        pump()
      })
    }
  }
  function start(resource: string, name: string) {
    const previous = byKey.get(resource)
    if (disposed || (previous && previous.job.finishedAt === undefined)) return Promise.resolve()
    if (previous) forget(previous)
    const controller = new AbortController()
    const state = reactive<DownloadJob>({ id: String(++sequence), name, status: 'queued', received: 0,
      speed: 0, canReveal: false, startedAt: Date.now() })
    // File pickers need the original user gesture, even when all network slots are occupied.
    const picker = !desktop && !mobile && !android && host.navigator?.userActivation?.isActive &&
      !host.navigator.userAgent.includes('Electron/') && host.showSaveFilePicker
    const destination = picker ? picker.call(host, { suggestedName: name }).then(handle => ({ handle }),
      (error: unknown) => ({ error })) : undefined
    return new Promise<void>(done => {
      const task: Task = { key: resource, job: state, controller, done, destination }
      byKey.set(resource, task)
      jobs.unshift(state)
      queue.push(task)
      pump()
    })
  }
  async function request(resource: string, headers: Headers, signal: AbortSignal) {
    let url = resource
    if (mobile && !resource.startsWith('blob:')) {
      const path = mobileResourcePath(resource, mobile.origin.value)
      if (!path) throw new Error('Invalid resource')
      const data = await mobile.resourceTicket(path, signal)
      url = validateResourceTicket(data, path, mobile.origin.value, !!mobile.credentials()?.target).url
    }
    return fetch(url, { headers, signal, credentials: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer' })
  }
  async function openSink(task: Task, mime: string, handle?: FileSystemFileHandle): Promise<DownloadSink> {
    const { name } = task.job
    if (android) return androidSink(android, name, mime, task.controller.signal)
    if (desktop) {
      const id = await desktop.begin(name)
      return {
        append: bytes => desktop.append(id, bytes), cancel: () => desktop.cancel(id),
        async finish() {
          await desktop.finish(id)
          task.desktopId = id
          task.job.canReveal = true
          return 'saved'
        },
      }
    }
    if (handle) {
      const file = await handle.createWritable()
      return { append: bytes => file.write(bytes.slice()), cancel: () => file.abort(),
        async finish() { await file.close(); return 'saved' } }
    }
    return browserSink(name, mime)
  }
  async function run(task: Task) {
    const { signal } = task.controller
    try {
      const target = await task.destination
      if (target && 'error' in target) throw target.error
      await transfer(task.job, signal, (headers, network) => request(task.key, headers, network),
        mime => openSink(task, mime, target?.handle))
    } catch (cause) {
      if (signal.aborted || (cause instanceof DOMException && cause.name === 'AbortError')) task.job.status = 'cancelled'
      else {
        task.job.error = cause instanceof DownloadFailure ? cause.message : t('Download failed. Please try again.')
        task.job.status = 'failed'
      }
    }
  }
  function cancel(id: string) {
    const task = find(id)
    if (!task || task.job.finishedAt !== undefined || task.job.status === 'saving') return
    task.controller.abort()
    const index = queue.indexOf(task)
    if (index >= 0) {
      queue.splice(index, 1)
      task.job.status = 'cancelled'
      task.job.finishedAt = Date.now()
      task.destination = undefined
      task.done()
      prune(50)
    }
  }
  const find = (id: string) => [...byKey.values()].find(task => task.job.id === id)
  return {
    jobs, job, cancel,
    pending: { has(value: string) { const state = job(value); return !!state && state.finishedAt === undefined } },
    errors: { has: (value: string) => !!job(value)?.error, get: (value: string) => job(value)?.error },
    async download(event: MouseEvent, value: string | undefined, name: string) {
      if (!value || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      const url = new URL(value, host.location.href)
      const localBlob = android && url.protocol === 'blob:' && url.origin === host.location.origin
      const origin = mobile?.origin.value || new URL(apiBase || host.location.href).origin
      if (!localBlob && !mobileResourcePath(url.href, origin)) return
      event.preventDefault()
      await start(key(value), name.split(/[\\/]/).pop() || 'download')
    },
    retry(id: string) {
      const task = find(id)
      if (task) return start(task.key, task.job.name)
    },
    async reveal(id: string) {
      const task = find(id)
      if (task?.desktopId) await desktop?.reveal(task.desktopId)
    },
    clearFinished() { prune(0) },
    dispose() {
      disposed = true
      for (const task of byKey.values()) cancel(task.job.id)
      byKey.clear()
      jobs.length = 0
    },
  }
}

// Share a manager across views, never across independently authenticated application roots.
const managers = new WeakMap<App, ReturnType<typeof createDownloadManager>>()
export function useFileDownload() {
  const app = getCurrentInstance()!.appContext.app
  let manager = managers.get(app)
  if (!manager) {
    const host = typeof window === 'undefined' ? { location: { href: 'http://localhost/' } } as Host : window
    manager = createDownloadManager(host, useInstallationContext().value.apiBase,
      inject(androidDownloadKey, null), inject(mobileSessionKey, null))
    managers.set(app, manager)
    app.onUnmount(manager.dispose)
  }
  return manager
}
