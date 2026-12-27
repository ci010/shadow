import type { Bus } from './bus.ts'
import type { OutboundMessage } from './events.ts'
import { isQQDeliveryKind } from '../slash-commands/receipt.ts'

// Neither the receipt nor the resolver travels on the wire. A queue retains
// the exact stamped object, including when two answers have identical text.
const dispatchers = new WeakMap<Bus, string>()
const pending = new WeakMap<OutboundMessage, {
  confirmed: number
  settle: (failure?: Failure) => void
}>()
type Failure = { kind: string; outcome: 'rejected' | 'unknown' }

export function registerQQDispatcher(bus: Bus, projectId: string): () => void {
  dispatchers.set(bus, projectId)
  return () => { dispatchers.delete(bus) }
}

/** Only after a validated QQ message POST, never after file upload alone. */
export function confirmQQPart(msg: OutboundMessage): void {
  const entry = pending.get(msg)
  if (entry) entry.confirmed++
}

export function settleQQDelivery(msg: OutboundMessage, failure?: Failure): void {
  pending.get(msg)?.settle(failure)
}

/** Register before enqueue. Timeout/abort ends observation, not delivery; never retry here. */
export function observeQQDelivery(bus: Bus, msg: OutboundMessage, signal: AbortSignal): Promise<string> | undefined {
  const address = msg.channelAddress
  if (msg.channel !== 'qq' || !msg.finalAnswer || msg.event !== 'response' || !msg.done || msg.inferenceError
    || address?.platform !== 'qq' || !address.botInstanceId || !address.projectId || address.projectId !== dispatchers.get(bus)
    || address.conversationId !== msg.chatId || !/^(group|c2c):./.test(msg.chatId)) return
  const text = Number(!!msg.content.trim())
  const attachments = msg.media?.length ?? 0
  if (!text && !attachments) return

  return new Promise(resolve => {
    const stop = () => settleQQDelivery(msg)
    // Even short replies can queue behind a large attachment batch.
    let interruption = ''
    const timer = setTimeout(() => {
      interruption = 'Observation timed out; delivery may still finish. '
      stop()
    }, 5 * 60_000)
    const entry = {
      confirmed: 0,
      settle(failure?: Failure) {
        pending.delete(msg)
        clearTimeout(timer)
        signal.removeEventListener('abort', stop)
        const count = Math.min(entry.confirmed, text + attachments)
        const sentText = Math.min(text, count)
        const counts = `${interruption}QQ API confirmed text=${sentText}/${text}, attachments=${count - sentText}/${attachments}.`
        if (count === text + attachments) {
          resolve(`Delivery confirmed. ${counts} This does not establish that anyone read the answer.`)
          return
        }
        const kind = isQQDeliveryKind(failure?.kind) ? failure.kind : 'unknown'
        const rejected = failure?.outcome === 'rejected'
        const status = count ? 'partial' : rejected ? 'rejected' : 'unknown'
        const current = count < text ? 'text' : `attachment ${count - text + 1}`
        resolve(`Delivery ${status}. ${counts} First unconfirmed part: ${current} ${rejected ? 'failed (rejected)' : 'uncertain (unknown)'}, kind=${kind}. Do not automatically resend.`)
      },
    }
    pending.set(msg, entry)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
  })
}
