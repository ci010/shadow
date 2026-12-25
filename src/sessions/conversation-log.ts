import { isCommandReceipt, type CommandReceipt } from '../slash-commands/receipt.ts'

/** Request-local side data for one display read, never a cross-request cache.
 * Fork ancestors are partial reads: only the selected, fully read segment can
 * supply receipts and usage. Keep message bodies and provider state out. */
export class ConversationLogRead {
  private receipts = new Map<string, CommandReceipt>()
  readonly usage: Record<string, unknown>[] = []
  complete = false

  constructor(readonly physicalId: string, private collectUsage = false) {}

  observe(record: Record<string, unknown>, limit: number) {
    if (record.event === 'command_result') {
      if (!isCommandReceipt(record.receipt)) throw new TypeError('Invalid persisted command receipt')
      this.receipts.set(record.receipt.id, record.receipt)
      if (this.receipts.size > limit) this.receipts.delete(this.receipts.keys().next().value!)
    }
    if (this.collectUsage && (record.type === 'model_usage' || record.role === 'assistant')) {
      const { type, role, id, sessionId, usage, responseContext } = record
      const responseId = responseContext && typeof responseContext === 'object' && 'responseId' in responseContext
        ? responseContext.responseId : undefined
      this.usage.push({ type, role, id, sessionId, usage, responseContext: { responseId } })
    }
  }

  results() { return [...this.receipts.values()] }

  usageFor(id: string) {
    return this.collectUsage && this.complete && this.physicalId === id ? this.usage : undefined
  }
}
