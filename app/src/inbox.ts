import { apiUrl } from './api-url.ts'
import { isRecord } from './folders-sidebar.ts'

export interface InboxThread {
  id: string
  title: string
  source: string
  updatedAt: number
  count: number
  unread: boolean
  lastId: string
}
export interface InboxFile { type: 'file'; key: string; name: string; mime: string; size: number }
export interface InboxMessage {
  id: string
  createdAt: number
  parts: ({ type: 'text'; text: string } | InboxFile)[]
}
export interface InboxDetail { thread: InboxThread; messages: InboxMessage[] }

function validSegment(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !/^(?:\.|\.\.)$|[\\/]/.test(value)
}
function segment(value: string) {
  if (!validSegment(value)) throw new Error('Invalid inbox identifier')
  return encodeURIComponent(value)
}
function timestamp(value: unknown) {
  return typeof value === 'number' && Number.isFinite(new Date(value).getTime())
}
function thread(value: unknown): value is InboxThread {
  return isRecord(value) && validSegment(value.id) && typeof value.title === 'string' && typeof value.source === 'string'
    && timestamp(value.updatedAt) && Number.isSafeInteger(value.count) && Number(value.count) >= 0
    && typeof value.unread === 'boolean' && typeof value.lastId === 'string'
}
function message(value: unknown): value is InboxMessage {
  return isRecord(value) && typeof value.id === 'string' && timestamp(value.createdAt) && Array.isArray(value.parts)
    && value.parts.every(part => isRecord(part) && (part.type === 'text' ? typeof part.text === 'string'
      : part.type === 'file' && validSegment(part.key) && typeof part.name === 'string' && typeof part.mime === 'string'
        && Number.isSafeInteger(part.size) && Number(part.size) >= 0))
}
export function previewKind(file: InboxFile) {
  if (/^image\/(png|jpeg|gif|webp|avif)$/i.test(file.mime)) return 'image'
  if (/^audio\/(mpeg|mp3|mp4|ogg|opus|wav|x-wav|webm|flac|aac|x-m4a)$/i.test(file.mime)) return 'audio'
  if (/^video\/(mp4|webm|ogg|quicktime)$/i.test(file.mime)) return 'video'
}

export function createInboxClient(base: string, request: typeof fetch = fetch) {
  async function get(path: string, signal: AbortSignal, init?: RequestInit) {
    const response = await request(apiUrl(base, `/api/inbox${path}`), {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]), ...init,
    })
    if (!response.ok) throw new Error(`Inbox: ${response.status}`)
    return response
  }
  return {
    async list(signal: AbortSignal): Promise<InboxThread[]> {
      const data: unknown = await (await get('', signal)).json()
      if (!isRecord(data) || !Array.isArray(data.threads) || !data.threads.every(thread)) throw new Error('Invalid inbox')
      return data.threads
    },
    async open(id: string, signal: AbortSignal): Promise<InboxDetail> {
      const data: unknown = await (await get(`/${segment(id)}`, signal)).json()
      if (!isRecord(data) || !thread(data.thread) || data.thread.id !== id || !Array.isArray(data.messages)
        || !data.messages.every(message)) throw new Error('Invalid inbox thread')
      return { thread: data.thread, messages: data.messages }
    },
    async read({ id, lastId }: InboxThread, signal: AbortSignal) {
      const data: unknown = await (await get(`/${segment(id)}/read`, signal, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lastId }),
      })).json()
      if (!isRecord(data) || data.ok !== true) throw new Error('Invalid inbox receipt')
    },
    async attachment(id: string, file: InboxFile, signal: AbortSignal) {
      const response = await get(`/${segment(id)}/attachments/${segment(file.key)}`, signal)
      const blob = await response.blob()
      return blob.slice(0, blob.size, previewKind(file) ? file.mime : 'application/octet-stream')
    },
  }
}
