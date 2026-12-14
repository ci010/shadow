import { errMsg } from '../utils/truncate.ts'

/** Owned by one inference loop. No background registration, notification or cross-turn handles. */
export class DeferredCalls {
  private readonly stop = new AbortController()
  private readonly signal: AbortSignal
  private readonly pending: Promise<unknown>[] = []

  constructor(parent: AbortSignal) {
    this.signal = AbortSignal.any([parent, this.stop.signal])
  }

  get size(): number { return this.pending.length }

  async start(run: (signal: AbortSignal, admitted: (id: string) => void) => Promise<string>): Promise<string> {
    this.signal.throwIfAborted()
    if (this.size >= 4) return 'Error: collect deferred calls with call({wait:true}) before starting more (limit 4).'
    const admission = Promise.withResolvers<string>()
    // Native call admission is serialized. Do not let the parent advance until the
    // snapshot and child exist. Replays and pre-admission errors return directly.
    let sessionId: string | undefined
    const completion = run(this.signal, id => {
      sessionId = id
      admission.resolve(JSON.stringify({ status: 'deferred', sessionId: id }))
    })
    const result = await Promise.race([admission.promise, completion])
    if (sessionId) {
      this.pending.push(completion.then(text => JSON.parse(text)).catch(error => ({
        sessionId, status: 'failed', error: errMsg(error), sideEffectsMayHaveOccurred: true,
      })))
    }
    return result
  }

  private collecting = false
  get waiting(): boolean { return this.collecting }

  async collect(): Promise<string> {
    this.collecting = true
    try {
      const results = await Promise.all(this.pending)
      this.signal.throwIfAborted()
      this.pending.length = 0
      return JSON.stringify({ results })
    } finally {
      this.collecting = false
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.stop.abort()
    await Promise.allSettled(this.pending)
  }
}
