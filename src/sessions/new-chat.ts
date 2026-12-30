import { createChatToken } from '../shared/chat-id.ts'

/** Check generated IDs before publishing a binding. Explicit retry IDs instead
 * go through the caller's existing idempotency checks. */
export function newChatSessionId(occupied: (id: string) => unknown): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const id = `web:chat-${createChatToken()}`
    if (!occupied(id)) return id
  }
  throw new Error('Could not allocate an unused chat ID')
}
