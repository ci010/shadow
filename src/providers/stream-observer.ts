import { AsyncLocalStorage } from 'node:async_hooks'

/** Internal provider signals. Argument fragments never cross the session boundary. */
export type ProviderDelta =
  | { type: 'text' | 'summary'; text: string }
  | { type: 'tool'; index: number; name?: string; argumentsDelta?: string; done?: boolean }

interface Observer {
  active: boolean
  delta: (event: ProviderDelta) => void
  attempt?: (phase: 'start' | 'discard') => void
}
const observers = new AsyncLocalStorage<Observer>()
export function streamRequested() { return observers.getStore()?.active === true }

/** Scope preview to one provider invocation, including internal HTTP retries. */
export async function withStreamObserver<T>(delta: Observer['delta'], request: () => Promise<T>, attempt?: Observer['attempt']): Promise<T> {
  const observer = { active: true, delta, attempt }
  try { return await observers.run(observer, request) }
  finally { observer.active = false }
}

export function streamAttempt(phase: 'start' | 'discard') {
  const observer = observers.getStore()
  if (observer?.active) {
    try { observer.attempt?.(phase) } catch { /* observation must never retry a provider call */ }
  }
}

export function deliverDelta(event: ProviderDelta) {
  const observer = observers.getStore()
  if (observer?.active) {
    try { observer.delta(event) } catch { /* the completed response is authoritative */ }
  }
}
