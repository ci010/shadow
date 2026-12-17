import { z } from 'zod'
import { inboxPeers, inboxListenAddress, requestExposure } from './transport.ts'

const id = z.string().uuid()
const key = z.string().regex(/^[0-9a-f]{64}$/)
const attachment = z.object({ key, name: z.string().min(1).max(255).regex(/^[^/\\\x00-\x1f]+$/), mime: z.string().max(128) }).strict()
const title = z.string().max(1024)
const summary = z.object({ id, title }).strict()
export const exposureQuery = z.discriminatedUnion('op', [
  z.object({ op: z.literal('list') }).strict(),
  z.object({ op: z.literal('read'), id }).strict(),
  z.object({ op: z.literal('attachment'), id, key }).strict(),
])
export type ExposeQuery = z.infer<typeof exposureQuery>
const result = z.discriminatedUnion('op', [
  z.object({ op: z.literal('list'), sessions: z.array(summary) }).strict(),
  z.object({ op: z.literal('read'), title, messages: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string() }).strict()), attachments: z.array(attachment) }).strict(),
  z.object({ op: z.literal('attachment'), name: attachment.shape.name, mime: attachment.shape.mime, data: z.instanceof(Uint8Array) }).strict(),
])
export type ExposeResult = z.infer<typeof result>
export interface SessionSource {
  title(sessionId: string): string | undefined
  read(sessionId: string): Promise<Pick<Extract<ExposeResult, { op: 'read' }>, 'messages' | 'attachments'>>
  attachment(sessionId: string, key: string): Promise<Uint8Array | undefined>
}

/** Only the host knows how to enter a Project. Never route by a peer-supplied Project or logical ID. */
export interface ExposureSource extends SessionSource {
  published(): { id: string; sessionId: string }[]
}
export type ExposureSources = () => ExposureSource[]
let sources: ExposureSources = () => []
export function configureExposures(lookup: ExposureSources) { sources = lookup }

export function exposureStatus(publicId?: string): { exposed: boolean; id?: string; address?: string; path?: string } {
  if (!publicId || !id.safeParse(publicId).success) return { exposed: false }
  const address = inboxListenAddress()
  return { exposed: true, id: publicId, ...(address ? { address: `shadow:${address}/sessions/${publicId}` } : {}),
    path: `v:shadows/${address ?? 'self'}/sessions/${publicId}` }
}

function published() {
  return sources().flatMap(source => source.published().flatMap(({ id: publicId, sessionId }) => {
    if (!id.safeParse(publicId).success) return []
    const name = source.title(sessionId)
    return name === undefined ? [] : [{ source, sessionId, id: publicId, title: name.slice(0, 1024) }]
  }))
}

const unavailable = () => new Error('Exposed session or attachment unavailable')
export async function serveExposure(input: unknown): Promise<ExposeResult> {
  const query = exposureQuery.parse(input)
  const visible = published()
  if (query.op === 'list') return { op: 'list', sessions: visible.map(({ id, title }) => ({ id, title })) }
  const matches = visible.filter(item => item.id === query.id)
  if (matches.length !== 1) throw unavailable()
  const { source, sessionId, title } = matches[0]
  const current = () => sources().includes(source) && source.published().some(row => row.id === query.id && row.sessionId === sessionId)
    && source.title(sessionId) !== undefined
  const { messages, attachments } = await source.read(sessionId)
  // Recheck the exact generation after every async boundary, including unpublish + republish.
  if (!current()) throw unavailable()
  if (query.op === 'read') return result.parse({ op: 'read', title, messages, attachments })
  const file = attachments.find(file => file.key === query.key)
  if (!file) throw unavailable()
  const data = await source.attachment(sessionId, query.key)
  if (!data || data.length > 16 * 1024 * 1024 || !current()) throw unavailable()
  return { op: 'attachment', name: file.name, mime: file.mime, data: Uint8Array.from(data) }
}

export function listShadows() { return ['self', ...inboxPeers()] }
export async function readExposed(host: string, query: ExposeQuery, signal?: AbortSignal): Promise<ExposeResult> {
  signal?.throwIfAborted()
  if (host === 'self' || host === inboxListenAddress()) return serveExposure(query)
  const wire = await requestExposure(host, exposureQuery.parse(query), signal)
  signal?.throwIfAborted()
  if (wire && typeof wire === 'object' && 'data' in wire && typeof wire.data === 'string') {
    const bytes = Buffer.from(wire.data, 'base64')
    if (bytes.length > 16 * 1024 * 1024 || bytes.toString('base64') !== wire.data) throw unavailable()
    wire.data = bytes
  }
  const parsed = result.safeParse(wire)
  if (!parsed.success || parsed.data.op !== query.op) throw unavailable()
  return parsed.data
}
