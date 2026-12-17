import { shallowReactive } from 'vue'

interface DeliveryRow {
  role: string
  requestId?: string
  delivery?: string
}

export function waitingInput(row: DeliveryRow): row is DeliveryRow & { requestId: string } {
  return row.role === 'user' && !!row.requestId && (row.delivery === 'queue' || row.delivery === 'steer')
}

/** One instance per conversation selection. Keep acknowledged requests locked
 * while the old scheduling snapshot is still visible. */
export function createSendNow(sessionId: string, url: (path: string) => string, refresh: () => void) {
  const states = shallowReactive(new Map<string, 'sending' | 'accepted' | 'stale' | 'error'>())
  async function send(row: DeliveryRow) {
    if (!waitingInput(row)) return
    const id = row.requestId
    if (states.has(id) && states.get(id) !== 'error') return
    states.set(id, 'sending')
    try {
      const path = `/api/sessions/${encodeURIComponent(sessionId)}/input-delivery/${encodeURIComponent(id)}/send-now`
      const response = await fetch(url(path), { method: 'POST', signal: AbortSignal.timeout(30_000) })
      states.set(id, response.status === 200 ? 'accepted' : response.status === 409 ? 'stale' : 'error')
    } catch {
      states.set(id, 'error')
    }
    refresh()
  }
  return { states, send }
}
