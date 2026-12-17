import { createHash, randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type InboxPart = { type: 'text'; text: string } | { type: 'file'; name: string; data: Uint8Array }
export type InboxFile = { type: 'file'; key: string; name: string; mime: string; size: number }
export interface InboxMessage {
  id: string
  createdAt: number
  parts: ({ type: 'text'; text: string } | InboxFile)[]
}
export interface InboxThread {
  id: string
  title: string
  source: string
  updatedAt: number
  count: number
  unread: boolean
  lastId: string
}

const previewTypes = new Map(Object.entries({
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', mp4: 'video/mp4', webm: 'video/webm',
}))

export function validateParts(parts: InboxPart[]) {
  let bytes = 0, text = 0, files = 0
  for (const part of parts) {
    if (part.type === 'text') text += Buffer.byteLength(part.text)
    else {
      if (!part.name.trim() || /^\.{1,2}$|[\\/:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(part.name) || Buffer.byteLength(part.name) > 255) throw new Error('Invalid Inbox filename')
      files++
      bytes += part.data.length
    }
  }
  if ((!files && !text) || files > 16 || bytes > 16 * 1024 * 1024 || text > 65536 || parts.length > 64) throw new Error('Invalid Inbox message size')
}

// A host-owned record, deliberately independent of both Agent session stores.
export class InboxStore {
  private readonly db: DatabaseSync
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT NOT NULL, updatedAt INTEGER NOT NULL,
        count INTEGER NOT NULL, unread INTEGER NOT NULL, lastId TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, thread TEXT NOT NULL REFERENCES threads(id), createdAt INTEGER NOT NULL, parts TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS thread_messages ON messages(thread);
      CREATE TABLE IF NOT EXISTS files (
        key TEXT PRIMARY KEY, thread TEXT NOT NULL REFERENCES threads(id), name TEXT NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL
      );`)
  }
  close() { this.db.close() }
  list(): InboxThread[] {
    return this.db.prepare('SELECT * FROM threads ORDER BY updatedAt DESC, rowid DESC').all().map(row => ({ ...row, unread: !!row.unread } as InboxThread))
  }
  get(id: string) {
    const row = this.db.prepare('SELECT * FROM threads WHERE id=?').get(id)
    if (!row) return undefined
    const thread = { ...row, unread: !!row.unread } as InboxThread
    const messages: InboxMessage[] = this.db.prepare('SELECT id,createdAt,parts FROM messages WHERE thread=? ORDER BY rowid').all(id)
      .map(m => ({ id: String(m.id), createdAt: Number(m.createdAt), parts: JSON.parse(String(m.parts)) }))
    return { thread, messages }
  }
  markRead(id: string, lastId: string) {
    // A later arrival must remain unread even if the UI still shows an old snapshot.
    return !!this.db.prepare('UPDATE threads SET unread=0 WHERE id=? AND lastId=?').run(id, lastId).changes
  }
  attachment(id: string, key: string) {
    return this.file(id, key)?.data
  }
  file(id: string, key: string) {
    return this.db.prepare('SELECT name,mime,data FROM files WHERE thread=? AND key=?').get(id, key) as
      { name: string; mime: string; data: Uint8Array } | undefined
  }
  append(instance: string, session: string, source: string, parts: InboxPart[]) {
    validateParts(parts)
    const threadId = createHash('sha256').update(JSON.stringify([instance, session])).digest('hex')
    const messageId = randomUUID()
    const now = Date.now()
    const first = parts.find(p => p.type === 'text' && p.text.trim()) ?? parts.find(p => p.type === 'file')
    if (!first) throw new Error('Empty Inbox message')
    const title = first.type === 'text' ? first.text.trim().split(/[\r\n]/)[0].slice(0, 120) : first.name
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare(`INSERT INTO threads VALUES(?,?,?,?,1,1,?) ON CONFLICT(id) DO UPDATE SET
        source=excluded.source, updatedAt=excluded.updatedAt, count=count+1, unread=1, lastId=excluded.lastId`)
        .run(threadId, title, source, now, messageId)
      const stored = parts.map(part => {
        if (part.type === 'text') return part
        const key = randomUUID()
        const mime = previewTypes.get(extname(part.name).slice(1).toLowerCase()) ?? 'application/octet-stream'
        this.db.prepare('INSERT INTO files VALUES(?,?,?,?,?)').run(key, threadId, part.name, mime, part.data)
        return { type: 'file', key, name: part.name, mime, size: part.data.length }
      })
      this.db.prepare('INSERT INTO messages VALUES(?,?,?,?)').run(messageId, threadId, now, JSON.stringify(stored))
      this.db.exec('COMMIT')
      return { delivered: true as const, threadId, messageId }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}

let active: InboxStore | undefined
export function configureInbox(store: InboxStore | undefined) { active = store }
export function inboxStore(): InboxStore {
  if (!active) throw new Error('Inbox is unavailable')
  return active
}
