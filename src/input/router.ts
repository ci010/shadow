/** External input, not the runtime/memory event bus or a persistent queue.
 * Only trusted host entrypoints assign source identities. Payload cannot confer
 * human/admin authority, install a producer, or grant delivery permission.
 */
export interface InputSource { type: string; id: string }
export interface InputRoute {
  source: InputSource
  kind: string
  topic: string
}
export interface InputQuery extends InputRoute {
  /** Entry-verified ancestry, never inferred from user content. */
  parents?: readonly string[]
}
export interface InputEnvelope<T, Reply = unknown> extends InputQuery {
  projectId: string
  id: string
  correlationId?: string
  /** Correlation metadata only: this in-process router promises no deduplication. */
  deduplicationKey?: string
  reply?: Reply
  payload: T
}
export type InputTarget = { kind: 'bot' | 'session'; id: string }
export interface InputListener extends InputRoute {
  descendants?: boolean
  target: InputTarget
}
export function matchesInput(selector: InputListener, input: InputQuery): boolean {
  return selector.source.type === input.source.type && selector.source.id === input.source.id && selector.kind === input.kind &&
    (selector.topic === input.topic || selector.descendants === true && !!input.parents?.includes(selector.topic))
}

/** Single-owner delivery. No business filters, inference, fanout or Agent fallback.
 * Listeners are a live projection of host state, never installed by an input.
 * Arbitrary sources (including controlled program signals) use the same envelope;
 * connectors and producer grants are owned by their host entrypoints, not this class.
 */
export class InputRouter<T, R> {
  constructor(readonly projectId: string, private readonly options: {
    /** Return all plausible owners, including inherited ones. The router still checks every selector. */
    listeners: (query: InputQuery) => readonly InputListener[]
    deliver: (target: InputTarget, input: InputEnvelope<T>) => Promise<R>
  }) {}

  async route(input: InputEnvelope<T>): Promise<R | undefined> {
    if (input.projectId !== this.projectId) throw new Error('External input Project mismatch')
    const { source, kind, topic, parents } = input
    let target: InputTarget | undefined
    for (const listener of this.options.listeners({ source, kind, topic, parents })) {
      if (!matchesInput(listener, input)) continue
      if (target && (target.kind !== listener.target.kind || target.id !== listener.target.id))
        throw new Error('External input has conflicting subscribers')
      target = listener.target
    }
    return target ? this.options.deliver(target, input) : undefined
  }
}
