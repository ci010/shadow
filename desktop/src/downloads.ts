import { randomUUID } from 'node:crypto'
import { link, mkdir, open, stat, unlink, type FileHandle } from 'node:fs/promises'
import { extname, isAbsolute, join } from 'node:path'
import type { BrowserWindow, IpcMain } from 'electron'
import { DOWNLOAD_CHANNEL, MAX_CHUNK } from './downloads-contract.js'
import type { RendererTarget } from './renderer-target.js'
import { trackTrustedDocument } from './trusted-document.js'

function filename(input: unknown): string {
  if (typeof input !== 'string' || input.length > 4096) throw new TypeError('Invalid download name')
  let name = (input.split(/[\\/]/).pop() ?? '').normalize('NFC')
    .replace(/[<>:"|?*\p{Cc}\p{Cf}]/gu, '_').trim().replace(/^[. ]+|[. ]+$/g, '') || 'download'
  if (/^(con(in\$|out\$)?|prn|aux|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(name)) name = '_' + name
  const extension = extname(name)
  if (Buffer.byteLength(extension) > 64) throw new TypeError('Invalid download extension')
  let base = name.slice(0, name.length - extension.length)
  if (Buffer.byteLength(base) > 160) {
    let size = 0
    base = Array.from(base).filter(char => (size += Buffer.byteLength(char)) <= 160).join('').trimEnd()
  }
  return base + extension
}

interface PartialDownload { file: FileHandle; path: string; name: string }

async function discard(part: PartialDownload) {
  try { await part.file.close() } finally { await unlink(part.path) }
}

// A rename could replace an existing destination. Link only the completed file,
// atomically failing on collisions (including symlinks and simultaneous saves).
async function publish(directory: string, part: PartialDownload, current: () => boolean) {
  await part.file.close()
  const ext = extname(part.name)
  const stem = part.name.slice(0, part.name.length - ext.length)
  for (let i = 0; i < 1000 && current(); i++) {
    const path = join(directory, i ? `${stem} (${i})${ext}` : part.name)
    try {
      await link(part.path, path)
      return path
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  throw new Error('Cannot publish download')
}

export function installDownloads(
  ipc: Pick<IpcMain, 'handle' | 'removeHandler'>,
  window: BrowserWindow,
  target: RendererTarget,
  directory: string,
  show: (path: string) => void,
) {
  if (!isAbsolute(directory)) throw new Error('Downloads directory must be absolute')
  const active = new Map<string, PartialDownload>()
  const finished = new Map<string, string>()
  let generation = 0
  // Serialize mutations, including teardown during an in-flight disk operation.
  let tail = Promise.resolve()
  function enqueue<T>(work: () => Promise<T>) {
    const result = tail.then(work)
    tail = result.then(() => {}, () => {})
    return result
  }
  const { trusted, stopTracking } = trackTrustedDocument(window, target, () => {
    generation++
    void enqueue(async () => {
      finished.clear()
      const results = await Promise.allSettled(Array.from(active.values(), discard))
      active.clear()
      if (results.some(result => result.status === 'rejected')) console.warn('Download cleanup failed')
    })
  })
  ipc.handle(DOWNLOAD_CHANNEL, async (event, ...args: unknown[]) => {
    if (!trusted(event)) throw new Error('Downloads require the trusted Main window')
    const epoch = generation
    const current = () => epoch === generation && trusted(event)
    const [action, id, data] = args
    return enqueue(async () => {
      if (!current()) throw new Error('Download document changed')
      if (typeof id !== 'string' || id.length > 4096) throw new TypeError('Invalid download argument')
      if (action === 'begin' && args.length === 2) {
        if (active.size >= 32) throw new Error('Too many active downloads')
        const name = filename(id)
        const key = randomUUID()
        const path = join(directory, `.shadow-${key}.part`)
        await mkdir(directory, { recursive: true })
        const file = await open(path, 'wx', 0o600)
        active.set(key, { file, path, name })
        return key
      }
      if (action === 'reveal' && args.length === 2) {
        const path = finished.get(id)
        if (!path || !(await stat(path)).isFile() || !current()) throw new Error('Download unavailable')
        show(path)
        return
      }
      const part = active.get(id)
      if (action === 'cancel' && args.length === 2) {
        if (part) {
          active.delete(id)
          await discard(part)
        }
        return
      }
      if (!part) throw new Error('Unknown download')
      let keep = false
      try {
        if (action === 'append' && args.length === 3 && data instanceof Uint8Array && data.byteLength <= MAX_CHUNK) {
          await part.file.writeFile(data)
          keep = true
        } else if (action === 'finish' && args.length === 2) {
          finished.set(id, await publish(directory, part, current))
          // Bound native path retention independently of renderer history.
          if (finished.size > 100) finished.delete(finished.keys().next().value!)
        } else {
          throw new TypeError('Invalid download operation')
        }
      } finally {
        if (!keep) {
          active.delete(id)
          await discard(part)
        }
      }
    }).catch(() => { throw new Error('Desktop download operation failed') })
  })
  let disposed = false
  function dispose() {
    if (!disposed) {
      disposed = true
      stopTracking()
      ipc.removeHandler(DOWNLOAD_CHANNEL)
      window.removeListener('closed', dispose)
    }
    return tail
  }
  window.once('closed', dispose)
  return dispose
}
