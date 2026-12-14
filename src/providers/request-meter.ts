import { AsyncLocalStorage } from 'node:async_hooks'
import { streamAttempt } from './stream-observer.ts'

export interface ProviderAttempt {
  outcome: 'success' | 'failure' | 'cancelled'
  durationMs: number
  firstTextMs?: number
  headersMs?: number
  firstToolMs?: number
  maxTextGapMs?: number
  generationMs?: number
  outputTokens?: number
  mode?: 'stream' | 'nonstream'
}
interface Meter { attempts: ProviderAttempt[]; firstDispatchMs?: number; queueMs?: number; started: number }
const logical = new AsyncLocalStorage<Meter>()
const streaming = new AsyncLocalStorage<{ started: number; lastText?: number; attempt: ProviderAttempt }>()
export const requestMeter = () => ({ attempts: [] as ProviderAttempt[], started: performance.now(), firstDispatchMs: undefined as number | undefined, queueMs: undefined as number | undefined })
export const measureLogicalRequest = <T>(meter: Meter, request: () => T) => logical.run(meter, request)

/** Only visible answer text, never tool arguments, summaries or internal reasoning. */
export function observeStreamText(text: string) {
  const state = streaming.getStore()
  if (!state || !text.trim()) return
  const time = performance.now() - state.started
  state.attempt.firstTextMs ??= time
  if (state.lastText !== undefined) state.attempt.maxTextGapMs = Math.max(state.attempt.maxTextGapMs ?? 0, time - state.lastText)
  state.lastText = time
}

export function observeToolDelta() {
  const state = streaming.getStore()
  if (state) state.attempt.firstToolMs ??= performance.now() - state.started
}

export function observeResponseMode(mode: NonNullable<ProviderAttempt['mode']>) {
  const state = streaming.getStore()
  if (!state) return
  state.attempt.mode = mode
  state.attempt.headersMs ??= performance.now() - state.started
}

/** Counts actual elapsed wait under the provider retry scheduler, not body prep or network time. */
export function observeRetryWait(durationMs: number) {
  const meter = logical.getStore()
  if (meter) meter.queueMs = (meter.queueMs ?? 0) + durationMs
}

export async function measureProviderAttempt<T>(request: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (streaming.getStore()) return request()
  const meter = logical.getStore()
  const started = performance.now()
  if (meter) meter.firstDispatchMs ??= started - meter.started
  const attempt: ProviderAttempt = { outcome: 'success', durationMs: 0 }
  streamAttempt('start')
  try {
    return await streaming.run({ started, attempt }, request)
  } catch (error) {
    attempt.outcome = signal?.aborted ? 'cancelled' : 'failure'
    streamAttempt('discard')
    throw error
  } finally {
    attempt.durationMs = performance.now() - started
    if (attempt.firstTextMs !== undefined) attempt.generationMs = attempt.durationMs - attempt.firstTextMs
    meter?.attempts.push({ ...attempt })
  }
}
