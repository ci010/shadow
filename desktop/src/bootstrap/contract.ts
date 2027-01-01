import type { WizardState } from '../wizard/state-machine.js'

/** Values crossing the preload boundary. Pairing and launch authority stay in Main. */
export interface ChildPairInput {
  readonly endpoint: string
  readonly offerId: string
  readonly irohInvitation?: string
  readonly pin: string
  readonly displayName: string
  readonly dataDir: string
  readonly workdir: string
  readonly allowInsecureLocalTransport: boolean
  readonly executionConsent: true
}

export interface ChildSetupInfo {
  readonly dataDir: string
  readonly workdir: string
  readonly displayName: string
  readonly endpoint: string
  readonly allowInsecureLocalTransport: boolean
  readonly saved: boolean
  readonly endpointPinned?: boolean
  readonly fingerprint?: string
  readonly identityIssue?: 'identity-conflict' | 'identity-unreadable'
}

export type BootstrapCommandResult =
  | { readonly ok: true; readonly state: WizardState }
  | { readonly ok: false; readonly code: 'invalid-state' | 'invalid-selection' | 'write-failed' | 'launch-failed'; readonly state: WizardState }

export interface MainRuntimeContext {
  readonly version: 1
  readonly mode: 'main'
  readonly localNodeId: string
  readonly mainConnection: 'connected'
  readonly mainLatencyMs: null
  readonly apiBase: string
}

export type EnsureRuntimeResult =
  | { readonly ok: true; readonly context: MainRuntimeContext | ChildRuntimeContext }
  | { readonly ok: false; readonly code: 'invalid-state' | 'profile-missing' | 'runtime-unavailable'; readonly failure?: StartupFailure }

export interface ChildRuntimeContext {
  readonly version: 1
  readonly mode: 'child'
  readonly localNodeId: string
  readonly mainStorageScope?: string
  readonly mainConnection: 'connecting'
  readonly mainLatencyMs: null
  readonly apiBase: string
}

export const STARTUP_FAILURE_KINDS = [
  'spawn-error', 'configuration-error', 'port-conflict', 'readiness-timeout',
  'early-exit', 'main-unreachable', 'crash',
] as const

export type StartupFailureKind = typeof STARTUP_FAILURE_KINDS[number]

export interface StartupFailure {
  readonly role: 'main' | 'child'
  readonly kind: StartupFailureKind
  readonly elapsedMs?: number
}

export function startupFailure(input: unknown): StartupFailure | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const value = input as Record<string, unknown>
  if (
    (value.role !== 'main' && value.role !== 'child')
    || !STARTUP_FAILURE_KINDS.includes(value.kind as StartupFailureKind)
  ) return undefined
  return {
    role: value.role,
    kind: value.kind as StartupFailureKind,
    ...(typeof value.elapsedMs === 'number' && Number.isSafeInteger(value.elapsedMs) && value.elapsedMs >= 0
      ? { elapsedMs: value.elapsedMs } : {}),
  }
}
